const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const config = require("../Config/env");
const User = require("../Modals/User");
const Group = require("../Modals/Group");
const Membership = require("../Modals/Membership");
const FitnessProfile = require("../Modals/FitnessProfile");
const WaterLog = require("../Modals/WaterLog");
const WeightLog = require("../Modals/WeightLog");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const { getLocalDateString } = require("../Utils/date");
const {
  POINTS_RULES,
  syncDailyHabitPoints,
  calculateWaterPoints,
} = require("../Utils/gamification");
const { calculateTDEE } = require("../Utils/nutrition");
const { emitGroupActivity } = require("../Utils/socket");
const { useStreakFreeze, recalculateUserStreak } = require("../Utils/streakService");
const {
  validateImageFile,
  uploadProfileAvatar,
  deletePrivateProgressPhoto,
} = require("../Utils/cloudinary");
const { sendPasswordResetEmail } = require("../services/emailService");

const PRESET_AVATAR_IDS = new Set([
  "spark",
  "flame",
  "bolt",
  "dumbbell",
  "leaf",
  "wave",
  "mountain",
  "sun",
  "heart",
  "crown",
  "compass",
  "moon",
]);

const generateTokens = (user) => {
  const payload = { id: user._id, email: user.email, name: user.name };
  const accessToken = jwt.sign(payload, config.JWT_ACCESS_SECRET, {
    expiresIn: config.JWT_ACCESS_EXPIRES_IN,
  });
  const refreshToken = jwt.sign(payload, config.JWT_REFRESH_SECRET, {
    expiresIn: config.JWT_REFRESH_EXPIRES_IN,
  });
  return { accessToken, refreshToken };
};

const setCookieOptions = () => ({
  httpOnly: true,
  secure: config.NODE_ENV === "production",
  sameSite: config.NODE_ENV === "production" ? "none" : "lax",
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  domain: config.COOKIE_DOMAIN || undefined,
});

// @desc Check if email is available for registration
// @route POST /api/auth/check-email
const checkEmail = asyncHandler(async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = (email || "").trim().toLowerCase();
  const existing = await User.findOne({ email: normalizedEmail });
  return sendSuccess(
    res,
    { available: !existing },
    existing ? "An account with this email already exists" : "Email is available"
  );
});

// @desc Register user
// @route POST /api/auth/register
const register = asyncHandler(async (req, res) => {
  const {
    name,
    email,
    password,
    timezone,
    age,
    gender,
    height,
    currentWeight,
    targetWeight,
    fitnessGoal,
    fitnessGoals,
    experienceLevel,
    workoutPreferences,
    dietPreference,
    nutritionGoal,
    allergies,
    avatarId,
    profileImage,
    inviteCode,
    needsOnboarding,
  } = req.body;

  const normalizedEmail = (email || "").trim().toLowerCase();
  const existing = await User.findOne({ email: normalizedEmail });
  if (existing) {
    return sendError(res, "An account with this email already exists", 400);
  }

  let inviteGroup = null;
  if (inviteCode && String(inviteCode).trim()) {
    inviteGroup = await Group.findOne({
      inviteCode: String(inviteCode).trim().toUpperCase(),
      isActive: true,
    });
    if (inviteGroup) {
      const activeCount = await Membership.countDocuments({
        groupId: inviteGroup._id,
        status: "active",
      });
      if (activeCount >= inviteGroup.maxMembers) {
        inviteGroup = null; // still let them register cleanly, don't fail signup
      }
    }
  }

  // Resolve profile avatar
  let resolvedProfileImage = "";
  if (profileImage && typeof profileImage === "string") {
    resolvedProfileImage = profileImage.trim();
  } else if (avatarId && typeof avatarId === "string") {
    const cleanId = avatarId.replace(/^avatar:/, "").trim();
    if (PRESET_AVATAR_IDS.has(cleanId)) {
      resolvedProfileImage = `avatar:${cleanId}`;
    }
  }

  const user = await User.create({
    name: name.trim(),
    email: normalizedEmail,
    password,
    profileImage: resolvedProfileImage,
    timezone: timezone || config.DEFAULT_TIMEZONE,
    needsOnboarding: Boolean(needsOnboarding),
    onboardingCompleted: true,
  });

  // Calculate baseline targets safely without inventing fake body metrics
  const effectiveGender = gender && gender !== "prefer_not_to_say" ? gender : "male";
  const primaryGoal =
    fitnessGoal || (Array.isArray(fitnessGoals) && fitnessGoals[0]) || "maintenance";
  const tdeeCalc = calculateTDEE({
    gender: effectiveGender,
    age: age || 25,
    heightCm: height || 175,
    weightKg: currentWeight || 70,
    activityLevel: "moderate",
    goal: primaryGoal,
  });

  const profile = await FitnessProfile.create({
    userId: user._id,
    age: age || null,
    gender: gender || "prefer_not_to_say",
    height: height || null,
    currentWeight: currentWeight || null,
    targetWeight: targetWeight || null,
    fitnessGoal: primaryGoal,
    fitnessGoals: Array.isArray(fitnessGoals) ? fitnessGoals : fitnessGoal ? [fitnessGoal] : [],
    experienceLevel: experienceLevel || "beginner",
    workoutPreferences: workoutPreferences || {
      location: null,
      daysPerWeek: null,
      duration: null,
      equipment: [],
    },
    dietPreference: dietPreference || "non_vegetarian",
    nutritionGoal: nutritionGoal || null,
    allergies: Array.isArray(allergies) ? allergies : [],
    targets: tdeeCalc.targets,
    featureFlags: {
      reminders: true,
      weeklyTargets: true,
      photoCheckins: true,
    },
    featureFlagsConfigured: true,
    onboardingCompleted: true,
  });

  // If user provided a starting weight, seed initial weight log entry
  if (currentWeight && Number(currentWeight) >= 20 && Number(currentWeight) <= 400) {
    const todayStr = getLocalDateString(new Date(), user.timezone);
    await WeightLog.create({
      userId: user._id,
      date: todayStr,
      weightKg: Number(currentWeight),
      note: "Initial weigh-in from onboarding",
      timeOfDay: "morning",
    }).catch(() => {});
  }

  let joinedGroup = null;
  if (inviteGroup) {
    await Membership.create({
      groupId: inviteGroup._id,
      userId: user._id,
      role: "member",
      status: "active",
    });
    joinedGroup = {
      _id: inviteGroup._id,
      name: inviteGroup.name,
      inviteCode: inviteGroup.inviteCode,
    };
    emitGroupActivity(inviteGroup._id.toString(), "member-joined", {
      userId: user._id,
      userName: user.name,
    });
  }

  const { accessToken, refreshToken } = generateTokens(user);
  res.cookie("ft_refresh_token", refreshToken, setCookieOptions());

  return sendSuccess(
    res,
    {
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        profileImage: user.profileImage,
        timezone: user.timezone,
        currentStreak: user.currentStreak || 0,
        longestStreak: user.longestStreak || 0,
        lastLogDate: user.lastLogDate || "",
        streakFreeze: user.streakFreeze,
        socialPrivacy: user.socialPrivacy,
        needsOnboarding: user.needsOnboarding,
        onboardingCompleted: user.onboardingCompleted,
      },
      profile,
      joinedGroup,
      accessToken,
    },
    "User registered successfully",
    201
  );
});

// @desc Login user
// @route POST /api/auth/login
const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const normalizedEmail = (email || "").trim().toLowerCase();

  const user = await User.findOne({ email: normalizedEmail }).select("+password");
  if (!user) {
    return sendError(res, "Invalid email or password", 401);
  }

  const isMatch = await user.comparePassword(password);
  if (!isMatch) {
    return sendError(res, "Invalid email or password", 401);
  }

  const profile = await FitnessProfile.findOne({ userId: user._id });
  const { accessToken, refreshToken } = generateTokens(user);

  res.cookie("ft_refresh_token", refreshToken, setCookieOptions());

  return sendSuccess(res, {
    user: {
      _id: user._id,
      name: user.name,
      email: user.email,
      profileImage: user.profileImage,
      timezone: user.timezone,
      currentStreak: user.currentStreak || 0,
      longestStreak: user.longestStreak || 0,
      lastLogDate: user.lastLogDate || "",
      streakFreeze: user.streakFreeze,
      socialPrivacy: user.socialPrivacy,
      needsOnboarding: Boolean(user.needsOnboarding),
    },
    profile,
    accessToken,
  }, "Logged in successfully");
});

// @desc Refresh token
// @route POST /api/auth/refresh
const refresh = asyncHandler(async (req, res) => {
  const token = req.cookies.ft_refresh_token || req.body.refreshToken;
  if (!token) {
    return sendError(res, "Refresh token required", 401);
  }

  try {
    const decoded = jwt.verify(token, config.JWT_REFRESH_SECRET);
    const user = await User.findById(decoded.id);
    if (!user) {
      return sendError(res, "User not found", 401);
    }

    const { accessToken, refreshToken: newRefreshToken } = generateTokens(user);
    res.cookie("ft_refresh_token", newRefreshToken, setCookieOptions());

    return sendSuccess(res, { accessToken }, "Token refreshed successfully");
  } catch (err) {
    return sendError(res, "Invalid or expired refresh token", 401);
  }
});

// @desc Logout user
// @route POST /api/auth/logout
const logout = asyncHandler(async (req, res) => {
  res.clearCookie("ft_refresh_token", setCookieOptions());
  return sendSuccess(res, null, "Logged out successfully");
});

// @desc Get current user & profile
// @route GET /api/users/me
const getMe = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id);
  const profile = await FitnessProfile.findOne({ userId: req.user._id });
  return sendSuccess(res, { user, profile });
});

// @desc Update user profile & targets
// @route PUT /api/users/profile
const updateProfile = asyncHandler(async (req, res) => {
  const {
    name,
    timezone,
    bio,
    age,
    gender,
    height,
    currentWeight,
    targetWeight,
    fitnessGoal,
    activityLevel,
    experienceLevel,
    workoutPreferences,
    dietPreference,
    allergies,
    targets,
    privacy,
    featureFlags,
    targetDefaults,
    hideWeightNumbers,
    needsOnboarding,
  } = req.body;

  if (name || timezone || needsOnboarding !== undefined) {
    await User.findByIdAndUpdate(req.user._id, {
      ...(name && { name }),
      ...(timezone && { timezone }),
      ...(needsOnboarding !== undefined && { needsOnboarding: Boolean(needsOnboarding) }),
    });
    if (timezone) {
      const ReminderSetting = require("../Modals/ReminderSetting");
      await ReminderSetting.findOneAndUpdate(
        { userId: req.user._id },
        { $set: { timezone } }
      );
    }
  }

  let profile = await FitnessProfile.findOne({ userId: req.user._id });
  if (!profile) {
    profile = new FitnessProfile({ userId: req.user._id });
  }

  if (bio !== undefined) profile.bio = bio;
  if (age !== undefined) profile.age = age;
  if (gender !== undefined) profile.gender = gender;
  if (height !== undefined) profile.height = height;
  if (currentWeight !== undefined) profile.currentWeight = currentWeight;
  if (targetWeight !== undefined) profile.targetWeight = targetWeight;
  if (fitnessGoal !== undefined) profile.fitnessGoal = fitnessGoal;
  if (activityLevel !== undefined) profile.activityLevel = activityLevel;
  if (experienceLevel !== undefined) profile.experienceLevel = experienceLevel;
  if (workoutPreferences && typeof workoutPreferences === "object") {
    const existingWp = profile.workoutPreferences?.toObject ? profile.workoutPreferences.toObject() : (profile.workoutPreferences || {});
    profile.workoutPreferences = { ...existingWp, ...workoutPreferences };
  }
  if (dietPreference !== undefined) profile.dietPreference = dietPreference;
  if (allergies !== undefined) profile.allergies = allergies;
  if (targets) {
    const existingTargets = profile.targets?.toObject ? profile.targets.toObject() : (profile.targets || {});
    profile.targets = { ...existingTargets, ...targets };
  }
  if (privacy) {
    const existingPrivacy = profile.privacy?.toObject ? profile.privacy.toObject() : (profile.privacy || {});
    profile.privacy = { ...existingPrivacy, ...privacy };
  }
  if (featureFlags && typeof featureFlags === "object") {
    const existingFlags = profile.featureFlags?.toObject ? profile.featureFlags.toObject() : (profile.featureFlags || {});
    profile.featureFlags = {
      reminders: featureFlags.reminders !== undefined ? Boolean(featureFlags.reminders) : Boolean(existingFlags.reminders),
      weeklyTargets: featureFlags.weeklyTargets !== undefined ? Boolean(featureFlags.weeklyTargets) : Boolean(existingFlags.weeklyTargets),
      photoCheckins: featureFlags.photoCheckins !== undefined ? Boolean(featureFlags.photoCheckins) : Boolean(existingFlags.photoCheckins),
    };
    profile.featureFlagsConfigured = true;
  }
  if (targetDefaults && typeof targetDefaults === "object") {
    const existingDefaults = profile.targetDefaults?.toObject ? profile.targetDefaults.toObject() : (profile.targetDefaults || {});
    profile.targetDefaults = { ...existingDefaults, ...targetDefaults };
  }
  if (hideWeightNumbers !== undefined) {
    profile.hideWeightNumbers = Boolean(hideWeightNumbers);
  }

  await profile.save();
  const updatedUser = await User.findById(req.user._id);

  // Sync today's WaterLog target & water points if user updated their hydration target
  if (targets && targets.waterMl !== undefined && profile.targets?.waterMl) {
    const todayStr = getLocalDateString(
      new Date(),
      updatedUser?.timezone || req.user.timezone || "Asia/Kolkata"
    );
    const todayWaterLog = await WaterLog.findOne({
      userId: req.user._id,
      date: todayStr,
    });
    if (todayWaterLog) {
      todayWaterLog.targetMl = profile.targets.waterMl;
      await todayWaterLog.save();

      const totalConsumed = (todayWaterLog.entries || []).reduce(
        (sum, entry) => sum + (entry.amountMl || 0),
        0
      );
      const waterPoints = calculateWaterPoints(totalConsumed, todayWaterLog.targetMl);
      await syncDailyHabitPoints({
        userId: req.user._id,
        date: todayStr,
        type: "water",
        points: waterPoints,
        meta: { totalConsumed, targetMl: todayWaterLog.targetMl },
        eventName: "squad-sync",
      });
    }
  }

  return sendSuccess(res, { user: updatedUser, profile }, "Profile updated successfully");
});

// @desc Update feature flags and experience settings
// @route PUT /api/users/features
const updateFeatureSettings = asyncHandler(async (req, res) => {
  const { reminders, weeklyTargets, photoCheckins, hideWeightNumbers } = req.body;

  let profile = await FitnessProfile.findOne({ userId: req.user._id });
  if (!profile) {
    profile = new FitnessProfile({ userId: req.user._id });
  }

  const existingFlags = profile.featureFlags?.toObject
    ? profile.featureFlags.toObject()
    : (profile.featureFlags || {});

  profile.featureFlags = {
    reminders: reminders !== undefined ? Boolean(reminders) : Boolean(existingFlags.reminders),
    weeklyTargets: weeklyTargets !== undefined ? Boolean(weeklyTargets) : Boolean(existingFlags.weeklyTargets),
    photoCheckins: photoCheckins !== undefined ? Boolean(photoCheckins) : Boolean(existingFlags.photoCheckins),
  };
  profile.featureFlagsConfigured = true;

  if (hideWeightNumbers !== undefined) {
    profile.hideWeightNumbers = Boolean(hideWeightNumbers);
  }

  await profile.save();
  return sendSuccess(
    res,
    {
      featureFlags: profile.featureFlags,
      featureFlagsConfigured: profile.featureFlagsConfigured,
      hideWeightNumbers: profile.hideWeightNumbers,
      profile,
    },
    "Feature settings updated"
  );
});

// @desc Upload profile photo or choose preset avatar
// @route POST /api/users/avatar
const uploadAvatar = asyncHandler(async (req, res) => {
  const file =
    req.file ||
    req.files?.photo?.[0] ||
    req.files?.avatar?.[0] ||
    null;

  const existingUser = await User.findById(req.user._id).select("+profileImagePublicId");
  if (!existingUser) {
    return sendError(res, "User not found", 404);
  }
  const previousPublicId = existingUser.profileImagePublicId || "";

  let nextProfileImage = null;
  let nextPublicId = "";

  if (file) {
    const check = validateImageFile(file);
    if (!check.valid) {
      return sendError(res, check.message, 400);
    }

    try {
      const uploaded = await uploadProfileAvatar(file.buffer, {
        userId: String(req.user._id),
      });
      nextProfileImage = uploaded.url;
      nextPublicId = uploaded.publicId || "";
    } catch (err) {
      if (err?.statusCode === 503) {
        return sendError(
          res,
          "Photo storage isn't configured on the server yet. You can still choose any built-in avatar.",
          503
        );
      }
      throw err;
    }
  } else {
    const rawAvatarId = req.body?.avatarId;
    const rawImageUrl = req.body?.imageUrl;

    if (rawAvatarId) {
      const cleanId = String(rawAvatarId).replace(/^avatar:/, "").trim();
      if (!PRESET_AVATAR_IDS.has(cleanId)) {
        return sendError(res, "Unsupported preset avatar selected", 400);
      }
      nextProfileImage = `avatar:${cleanId}`;
      nextPublicId = "";
    } else if (typeof rawImageUrl === "string" && rawImageUrl.trim()) {
      const trimmed = rawImageUrl.trim();
      if (trimmed.startsWith("avatar:")) {
        const cleanId = trimmed.slice("avatar:".length).trim();
        if (!PRESET_AVATAR_IDS.has(cleanId)) {
          return sendError(res, "Unsupported preset avatar selected", 400);
        }
        nextProfileImage = `avatar:${cleanId}`;
        nextPublicId = "";
      } else if (/^https?:\/\//i.test(trimmed) || /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(trimmed)) {
        nextProfileImage = trimmed;
        nextPublicId = "";
      } else {
        return sendError(res, "Please provide a valid image URL or preset avatar", 400);
      }
    } else {
      return sendError(res, "Please upload a photo or pick an avatar", 400);
    }
  }

  existingUser.profileImage = nextProfileImage;
  existingUser.profileImagePublicId = nextPublicId;
  await existingUser.save();

  if (previousPublicId && previousPublicId !== nextPublicId) {
    await deletePrivateProgressPhoto(previousPublicId);
  }

  const cleanUser = await User.findById(req.user._id);
  return sendSuccess(res, { user: cleanUser }, "Profile picture updated successfully");
});

// @desc Remove profile photo / preset avatar (revert to initials)
// @route DELETE /api/users/avatar
const removeAvatar = asyncHandler(async (req, res) => {
  const existingUser = await User.findById(req.user._id).select("+profileImagePublicId");
  if (!existingUser) {
    return sendError(res, "User not found", 404);
  }
  const previousPublicId = existingUser.profileImagePublicId || "";

  existingUser.profileImage = "";
  existingUser.profileImagePublicId = "";
  await existingUser.save();

  if (previousPublicId) {
    await deletePrivateProgressPhoto(previousPublicId);
  }

  const cleanUser = await User.findById(req.user._id);
  return sendSuccess(res, { user: cleanUser }, "Profile photo removed");
});

// @desc Update social privacy settings (feed weight visibility, recap weight visibility, nudges)
// @route PUT /api/users/me/social-settings
const updateSocialSettings = asyncHandler(async (req, res) => {
  const { showWeightInFeed, showWeightInRecap, allowNudges } = req.body;
  const user = await User.findById(req.user._id);
  if (!user) {
    return sendError(res, "User not found", 404);
  }

  user.socialPrivacy = {
    showWeightInFeed:
      showWeightInFeed !== undefined
        ? Boolean(showWeightInFeed)
        : Boolean(user.socialPrivacy?.showWeightInFeed),
    showWeightInRecap:
      showWeightInRecap !== undefined
        ? Boolean(showWeightInRecap)
        : Boolean(user.socialPrivacy?.showWeightInRecap),
    allowNudges:
      allowNudges !== undefined
        ? Boolean(allowNudges)
        : user.socialPrivacy?.allowNudges !== false,
  };
  await user.save();

  return sendSuccess(
    res,
    { socialPrivacy: user.socialPrivacy, user },
    "Social privacy settings updated"
  );
});

// @desc Activate weekly streak freeze (1 per Mon-Sun week)
// @route POST /api/users/me/streak-freeze
const activateStreakFreeze = asyncHandler(async (req, res) => {
  const result = await useStreakFreeze(req.user._id, req.body?.targetDate || null);
  if (!result.ok) {
    return sendError(res, result.reason, 400);
  }
  return sendSuccess(
    res,
    result,
    `Streak freeze applied for ${result.frozenDate}! Your streak is safe ❄️`
  );
});

// @desc Request password reset token / OTP
// @route POST /api/auth/forgot-password
const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body;
  if (!email || !email.trim()) {
    return sendError(res, "Please provide an email address", 400);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await User.findOne({ email: normalizedEmail });

  // If user doesn't exist, return success for privacy/security without leaking existence
  if (!user) {
    return sendSuccess(
      res,
      {
        email: normalizedEmail,
        message: "If an account exists with this email, password reset instructions have been generated.",
      },
      "If an account exists with this email, password reset instructions have been generated."
    );
  }

  // Generate 6-digit OTP code (user-friendly) and a 32-byte secure crypto token (for direct links)
  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const rawToken = crypto.randomBytes(32).toString("hex");

  // Store SHA-256 hashed versions in database
  const hashedOtp = crypto.createHash("sha256").update(otp).digest("hex");
  const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");

  user.resetPasswordOtp = hashedOtp;
  user.resetPasswordToken = hashedToken;
  user.resetPasswordExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes expiry

  await user.save({ validateBeforeSave: false });

  // Dispatch real email via Resend
  await sendPasswordResetEmail({
    toEmail: user.email,
    userName: user.name,
    resetCode: otp,
    resetToken: rawToken,
  }).catch((err) => {
    console.error("[AUTH] Error sending email via Resend:", err.message);
  });

  const isDev = config.NODE_ENV !== "production";
  if (isDev) {
    console.log(`\n========================================`);
    console.log(`[AUTH] Password Reset Requested for: ${normalizedEmail}`);
    console.log(`[AUTH] 6-Digit OTP Code: ${otp}`);
    console.log(`[AUTH] Direct Reset Link: ${config.CLIENT_URL}/reset-password/${rawToken}`);
    console.log(`========================================\n`);
  }

  return sendSuccess(
    res,
    {
      email: normalizedEmail,
      expiresIn: "15 minutes",
      ...(isDev ? { devCode: otp, devToken: rawToken } : {}),
    },
    "Password reset instructions have been sent. Please check your verification code."
  );
});

// @desc Verify reset token validity
// @route GET /api/auth/reset-password/verify/:token
const verifyResetToken = asyncHandler(async (req, res) => {
  const { token } = req.params;
  if (!token) {
    return sendError(res, "Invalid reset token", 400);
  }

  const hashedToken = crypto.createHash("sha256").update(token).digest("hex");
  const user = await User.findOne({
    resetPasswordToken: hashedToken,
    resetPasswordExpires: { $gt: Date.now() },
  });

  if (!user) {
    return sendError(res, "Password reset link is invalid or has expired", 400);
  }

  return sendSuccess(res, { valid: true, email: user.email }, "Token is valid");
});

// @desc Reset user password using OTP or Token
// @route POST /api/auth/reset-password
const resetPassword = asyncHandler(async (req, res) => {
  const { email, code, token, newPassword } = req.body;

  if (!newPassword || newPassword.length < 6) {
    return sendError(res, "New password must be at least 6 characters long", 400);
  }

  let user = null;

  // 1. If token is provided, verify via token
  if (token && String(token).trim()) {
    const hashedToken = crypto
      .createHash("sha256")
      .update(String(token).trim())
      .digest("hex");

    user = await User.findOne({
      resetPasswordToken: hashedToken,
      resetPasswordExpires: { $gt: Date.now() },
    }).select("+password");
  }

  // 2. If code (and optional email) is provided, verify via OTP
  if (!user && code && String(code).trim()) {
    const hashedOtp = crypto
      .createHash("sha256")
      .update(String(code).trim())
      .digest("hex");

    const query = {
      resetPasswordOtp: hashedOtp,
      resetPasswordExpires: { $gt: Date.now() },
    };
    if (email && String(email).trim()) {
      query.email = String(email).trim().toLowerCase();
    }

    user = await User.findOne(query).select("+password");
  }

  if (!user) {
    return sendError(
      res,
      "Invalid or expired verification code. Please request a new password reset.",
      400
    );
  }

  // Update password (User pre('save') middleware will hash it with bcrypt)
  user.password = newPassword;
  user.resetPasswordToken = undefined;
  user.resetPasswordOtp = undefined;
  user.resetPasswordExpires = undefined;
  await user.save();

  // Generate fresh session tokens so user is immediately logged in
  const { accessToken, refreshToken } = generateTokens(user);
  res.cookie("refreshToken", refreshToken, setCookieOptions());

  const profile = await FitnessProfile.findOne({ userId: user._id }).lean();

  return sendSuccess(
    res,
    {
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        profileImage: user.profileImage,
        timezone: user.timezone,
        currentStreak: user.currentStreak,
        longestStreak: user.longestStreak,
      },
      profile,
      accessToken,
    },
    "Password has been reset successfully! You are now logged in."
  );
});

module.exports = {
  checkEmail,
  register,
  login,
  refresh,
  logout,
  getMe,
  updateProfile,
  updateFeatureSettings,
  uploadAvatar,
  removeAvatar,
  updateSocialSettings,
  activateStreakFreeze,
  forgotPassword,
  resetPassword,
  verifyResetToken,
};
