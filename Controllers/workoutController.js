const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const WorkoutPlan = require("../Modals/WorkoutPlan");
const WorkoutSession = require("../Modals/WorkoutSession");
const PersonalRecord = require("../Modals/PersonalRecord");
const Exercise = require("../Modals/Exercise");
const FeedEvent = require("../Modals/FeedEvent");
const Group = require("../Modals/Group");
const Membership = require("../Modals/Membership");
const Notification = require("../Modals/Notification");
const User = require("../Modals/User");
const ProgressionIntention = require("../Modals/ProgressionIntention");
const ExerciseProgressionRule = require("../Modals/ExerciseProgressionRule");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const {
  getLocalDateString,
  getDayOfWeek,
  getISOWeekDetails,
  getWeekDates,
  addDaysToDateString,
} = require("../Utils/date");
const { POINTS_RULES, syncDailyHabitPoints } = require("../Utils/gamification");
const { recalculateUserStreak } = require("../Utils/streakService");
const { dispatchSocialActivityNotification } = require("../services/notificationService");
const {
  DEFAULT_PROGRESSION_RULE,
  normalizeExerciseKey,
  validateAndSanitizeExercisesPayload,
  computeUnassistedReps,
  evaluateDoubleProgression,
} = require("../Utils/progressionEngine");
const {
  finalizeCompletedWorkoutSession,
  hydrateSessionProgressionMeta,
} = require("../services/workoutCommitService");
const EXERCISE_SEED_DATA = require("../seed/exerciseSeedData");
const WORKOUT_TEMPLATES = require("../seed/workoutTemplatesData");

/**
 * Auto-seeds exercise library and default templates if DB is empty.
 */
const ensureExercisesSeeded = async () => {
  try {
    if (mongoose.connection.readyState !== 1) return;
    const count = await Exercise.countDocuments();
    const hasBrokenR2 = await Exercise.exists({ videoUrl: { $regex: "r2\\.dev" } });
    if (count < 100 || hasBrokenR2) {
      console.log("[WorkoutSeed] Syncing clean exercise catalog with verified videos & GIFs...");
      const catalogPath = path.join(__dirname, "../seed/comprehensiveExerciseCatalog.json");
      if (fs.existsSync(catalogPath)) {
        const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
        const ops = catalog.map((ex) => ({
          updateOne: {
            filter: { slug: ex.slug },
            update: { $set: ex },
            upsert: true,
          },
        }));
        for (let i = 0; i < ops.length; i += 500) {
          await Exercise.bulkWrite(ops.slice(i, i + 500), { ordered: false });
        }
        // Clear any lingering broken r2.dev video URLs
        await Exercise.updateMany(
          { videoUrl: { $regex: "r2\\.dev" } },
          { $set: { videoUrl: null, videoUrlFemale: null, mediaType: "gif" } }
        );
        console.log("[WorkoutSeed] Exercise library synced successfully.");
      } else {
        await Exercise.insertMany(EXERCISE_SEED_DATA);
      }
    }
  } catch (err) {
    console.error("[WorkoutSeed] Error seeding exercises:", err.message);
  }
};

// Seed on MongoDB connection established
if (mongoose.connection.readyState === 1) {
  ensureExercisesSeeded().catch(() => {});
} else {
  mongoose.connection.once("open", () => {
    ensureExercisesSeeded().catch(() => {});
  });
}

/**
 * Calculates estimated 1-Rep Max using the Epley formula: w * (1 + r / 30)
 */
const calculateEstimated1RM = (weight, reps) => {
  if (!weight || weight <= 0) return 0;
  if (!reps || reps <= 0) return 0;
  if (reps === 1) return weight;
  return Math.round(weight * (1 + reps / 30));
};

/**
 * Estimates calories burned for resistance training based on weight, duration, and volume.
 */
const calculateEstimatedCalories = (durationMinutes = 0, totalVolumeKg = 0) => {
  if (durationMinutes <= 0) return 0;
  // Baseline MET for weightlifting: ~5.5 to 6.5 kcal/min for average 70kg individual
  const baseBurn = durationMinutes * 6.5;
  // Volume density bonus: +1 kcal per 1000kg lifted
  const volumeBonus = Math.round(totalVolumeKg / 1000);
  return Math.round(baseBurn + volumeBonus);
};

/**
 * Sync habit points and trigger notifications when session is completed or rested.
 */
const syncWorkoutPointsAndNotify = async (user, sessionDate, session) => {
  const isCompletedOrRest =
    session.status === "completed" || session.status === "rest";
  const pts = !isCompletedOrRest
    ? 0
    : session.status === "completed"
    ? POINTS_RULES.WORKOUT_COMPLETED
    : POINTS_RULES.REST_DAY_HONORED;

  const isTodayDate =
    sessionDate === getLocalDateString(new Date(), user.timezone || "Asia/Kolkata");
  const eventName = isTodayDate
    ? isCompletedOrRest
      ? "workout-completed"
      : "squad-sync"
    : null;

  await syncDailyHabitPoints({
    userId: user._id,
    date: sessionDate,
    type: "workout",
    points: pts,
    meta: {
      status: session.status,
      workoutName: session.workoutName,
      durationMinutes: session.durationMinutes,
      totalVolumeKg: session.totalVolumeKg,
    },
    eventName,
    eventPayload: isTodayDate
      ? {
          userId: user._id,
          userName: user.name,
          workoutName: session.workoutName,
          status: session.status,
          durationMinutes: session.durationMinutes,
          totalVolumeKg: session.totalVolumeKg,
        }
      : null,
  });

  await recalculateUserStreak(user._id).catch(() => {});

  if (session.status === "completed") {
    dispatchSocialActivityNotification({
      actorId: user._id,
      actorName: user.name,
      actorImage: user.profileImage || "",
      type: "workout_completed",
      category: "workout",
      title: `💪 ${user.name} completed ${session.workoutName || "their workout"}`,
      body: `Crushed ${session.durationMinutes || 0} mins${
        session.totalVolumeKg ? ` • ${session.totalVolumeKg} kg volume` : ""
      }! Keep the squad streak burning.`,
      url: "/workouts",
      activityId: session._id ? session._id.toString() : "",
      data: {
        workoutName: session.workoutName,
        status: session.status,
        durationMinutes: session.durationMinutes,
        totalVolumeKg: session.totalVolumeKg,
      },
    }).catch(() => {});
  }
};

// ==========================================
// 1. EXERCISE LIBRARY CONTROLLERS
// ==========================================

// @desc Get all exercises with filtering, searching, favorites, and pagination
// @route GET /api/workouts/exercises
const getExercises = asyncHandler(async (req, res) => {
  await ensureExercisesSeeded();

  const {
    search,
    muscle,
    equipment,
    difficulty,
    category,
    mediaType,
    favoritesOnly,
    sortBy = "media",
    page = 1,
    limit = 24,
  } = req.query;

  const filter = {};
  const andConditions = [];

  if (search && search.trim()) {
    const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    andConditions.push({
      $or: [
        { name: { $regex: escaped, $options: "i" } },
        { alternativeNames: { $regex: escaped, $options: "i" } },
        { primaryMuscle: { $regex: escaped, $options: "i" } },
        { secondaryMuscles: { $regex: escaped, $options: "i" } },
        { equipment: { $regex: escaped, $options: "i" } },
        { description: { $regex: escaped, $options: "i" } },
      ],
    });
  }

  if (muscle && muscle !== "All") {
    andConditions.push({
      $or: [
        { primaryMuscle: muscle },
        { secondaryMuscles: muscle },
      ],
    });
  }

  if (andConditions.length > 0) {
    filter.$and = andConditions;
  }

  if (equipment && equipment !== "All") {
    filter.equipment = equipment;
  }

  if (difficulty && difficulty !== "All") {
    filter.difficulty = difficulty;
  }

  if (category && category !== "All") {
    filter.category = category;
  }

  if (mediaType && mediaType !== "all") {
    if (mediaType === "video") {
      filter.mediaType = "video";
    } else if (mediaType === "gif") {
      filter.mediaType = "gif";
    } else if (mediaType === "images") {
      filter.mediaType = "images";
    } else if (mediaType === "any_media") {
      filter.mediaType = { $in: ["video", "gif", "images"] };
    }
  }

  if (favoritesOnly === "true" || favoritesOnly === true) {
    filter.favoriteBy = req.user._id;
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 24));
  const skip = (pageNum - 1) * limitNum;

  let sortOption = { name: 1 };
  if (sortBy === "media") {
    // Show video first, then gif, then images, then alphabetical
    sortOption = { videoUrl: -1, gifUrl: -1, name: 1 };
  } else if (sortBy === "difficulty") {
    sortOption = { difficulty: 1, name: 1 };
  }

  const [total, exercises] = await Promise.all([
    Exercise.countDocuments(filter),
    Exercise.find(filter)
      .sort(sortOption)
      .skip(skip)
      .limit(limitNum)
      .lean(),
  ]);

  const formatted = exercises.map((ex) => ({
    ...ex,
    isFavorite: Array.isArray(ex.favoriteBy)
      ? ex.favoriteBy.some((id) => id.toString() === req.user._id.toString())
      : false,
  }));

  return sendSuccess(res, {
    exercises: formatted,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
      hasMore: pageNum * limitNum < total,
    },
  });
});

// @desc Get filter options and counts
// @route GET /api/workouts/exercises/filters
const getExerciseFilters = asyncHandler(async (req, res) => {
  const [totalCount, videoCount, gifCount, imagesCount, muscles, equipment, categories] =
    await Promise.all([
      Exercise.countDocuments(),
      Exercise.countDocuments({ mediaType: "video" }),
      Exercise.countDocuments({ mediaType: "gif" }),
      Exercise.countDocuments({ mediaType: "images" }),
      Exercise.distinct("primaryMuscle"),
      Exercise.distinct("equipment"),
      Exercise.distinct("category"),
    ]);

  return sendSuccess(res, {
    totalCount,
    mediaCounts: {
      video: videoCount,
      gif: gifCount,
      images: imagesCount,
    },
    muscles: muscles.sort(),
    equipment: equipment.sort(),
    categories: categories.sort(),
  });
});

// @desc Get single exercise by ID or slug with similar exercises
// @route GET /api/workouts/exercises/:idOrSlug
const getExerciseById = asyncHandler(async (req, res) => {
  const { idOrSlug } = req.params;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(idOrSlug);

  const query = isObjectId
    ? { $or: [{ _id: idOrSlug }, { slug: idOrSlug }] }
    : { slug: idOrSlug };

  const exercise = await Exercise.findOne(query).lean();
  if (!exercise) {
    return sendError(res, "Exercise not found", 404);
  }

  const isFavorite = Array.isArray(exercise.favoriteBy)
    ? exercise.favoriteBy.some((id) => id.toString() === req.user._id.toString())
    : false;

  // Find up to 4 similar exercises with the same primary muscle
  const similarExercises = await Exercise.find({
    _id: { $ne: exercise._id },
    primaryMuscle: exercise.primaryMuscle,
  })
    .sort({ videoUrl: -1, gifUrl: -1, name: 1 })
    .limit(4)
    .lean();

  return sendSuccess(res, {
    exercise: { ...exercise, isFavorite },
    similarExercises,
  });
});

// @desc Toggle exercise favorite
// @route POST /api/workouts/exercises/:id/favorite
const toggleFavoriteExercise = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid exercise ID format", 400);
  }

  const exercise = await Exercise.findById(req.params.id);
  if (!exercise) {
    return sendError(res, "Exercise not found", 404);
  }

  if (!Array.isArray(exercise.favoriteBy)) {
    exercise.favoriteBy = [];
  }

  const isFav = exercise.favoriteBy.some(
    (id) => id.toString() === req.user._id.toString()
  );

  if (isFav) {
    exercise.favoriteBy = exercise.favoriteBy.filter(
      (id) => id.toString() !== req.user._id.toString()
    );
  } else {
    exercise.favoriteBy.push(req.user._id);
  }

  await exercise.save();
  return sendSuccess(
    res,
    { isFavorite: !isFav },
    !isFav ? "Exercise added to favorites" : "Exercise removed from favorites"
  );
});

// @desc Create custom exercise
// @route POST /api/workouts/exercises/custom
const createCustomExercise = asyncHandler(async (req, res) => {
  const {
    name,
    description,
    primaryMuscle,
    secondaryMuscles,
    equipment,
    difficulty,
    category,
    instructions,
  } = req.body;

  if (!name || !primaryMuscle) {
    return sendError(res, "Exercise name and primary muscle are required", 400);
  }

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  const customExercise = await Exercise.create({
    name,
    slug: `${slug}-${Date.now()}`,
    description: description || `Custom exercise: ${name}`,
    primaryMuscle,
    secondaryMuscles: secondaryMuscles || [],
    equipment: equipment || "Other",
    difficulty: difficulty || "Intermediate",
    category: category || "Hypertrophy",
    instructions: instructions || ["Perform with controlled form."],
    isCustom: true,
    userId: req.user._id,
    favoriteBy: [req.user._id],
  });

  return sendSuccess(res, { exercise: customExercise }, "Custom exercise created", 201);
});

/**
 * Helper to resolve an exercise identifier (ObjectId, slug, or name) into canonical doc and search aliases
 */
const resolveExerciseAndAliases = async (identifier) => {
  if (!identifier) return { exerciseDoc: null, queryNames: [], matchConditions: [] };

  const raw = decodeURIComponent(identifier).trim();
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(raw);

  let exerciseDoc = null;
  if (isObjectId) {
    exerciseDoc = await Exercise.findById(raw).lean();
  }

  if (!exerciseDoc) {
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    exerciseDoc = await Exercise.findOne({
      $or: [
        { slug: raw.toLowerCase() },
        { name: new RegExp(`^${escaped}$`, "i") },
        { alternativeNames: new RegExp(`^${escaped}$`, "i") },
      ],
    }).lean();
  }

  const queryNames = exerciseDoc
    ? [exerciseDoc.name, ...(exerciseDoc.alternativeNames || [])]
    : [raw];

  const matchConditions = [];
  if (exerciseDoc?._id) {
    matchConditions.push({ "exercises.exerciseId": exerciseDoc._id });
  }

  for (const name of queryNames) {
    if (!name) continue;
    const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matchConditions.push({ "exercises.name": new RegExp(`^${escaped}$`, "i") });
  }

  return { exerciseDoc, queryNames, matchConditions };
};

// @desc Get user's latest completed performance for a specific exercise
// @route GET /api/workouts/exercises/:identifier/previous-performance
const getExercisePreviousPerformance = asyncHandler(async (req, res) => {
  const { identifier } = req.params;
  const { exerciseDoc, queryNames, matchConditions } = await resolveExerciseAndAliases(identifier);

  if (matchConditions.length === 0) {
    return sendSuccess(res, {
      hasPreviousPerformance: false,
      message: "First time performing this exercise. Your progress starts today!",
      exercise: null,
      previousSession: null,
      personalRecord: null,
      suggestion: "Set a strong benchmark for your first session!",
    });
  }

  // Find the most recent valid completed session containing this exercise
  const latestSession = await WorkoutSession.findOne({
    userId: req.user._id,
    status: "completed",
    $or: matchConditions,
  })
    .sort({ date: -1, endTime: -1, createdAt: -1 })
    .lean();

  // Query personal record for this exercise
  const canonicalName = exerciseDoc?.name || decodeURIComponent(identifier).trim();
  const pr = await PersonalRecord.findOne({
    userId: req.user._id,
    $or: [
      ...(exerciseDoc?._id ? [{ exerciseId: exerciseDoc._id }] : []),
      { exerciseName: new RegExp(`^${canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
    ],
  }).lean();

  if (!latestSession) {
    return sendSuccess(res, {
      hasPreviousPerformance: false,
      message: "First time performing this exercise. Your progress starts today!",
      exercise: exerciseDoc
        ? {
            _id: exerciseDoc._id,
            name: exerciseDoc.name,
            primaryMuscle: exerciseDoc.primaryMuscle,
            equipment: exerciseDoc.equipment,
            videoUrl: exerciseDoc.videoUrl,
            gifUrl: exerciseDoc.gifUrl,
          }
        : null,
      previousSession: null,
      personalRecord: pr
        ? {
            bestWeight: pr.bestWeight,
            bestReps: pr.bestReps,
            estimatedOneRepMax: pr.estimatedOneRepMax,
            achievedAt: pr.achievedAt,
          }
        : null,
      suggestion: "First time performing this exercise. Your progress starts today!",
    });
  }

  // Find the exact exercise inside the session
  const foundEx = (latestSession.exercises || []).find((e) => {
    if (exerciseDoc?._id && e.exerciseId && e.exerciseId.toString() === exerciseDoc._id.toString()) {
      return true;
    }
    const eName = (e.name || "").toLowerCase().trim();
    return queryNames.some((qn) => qn.toLowerCase().trim() === eName);
  });

  const completedSets = (foundEx?.sets || []).filter((s) => s.completed !== false);
  const bestWeight = completedSets.length > 0 ? Math.max(...completedSets.map((s) => s.weight || 0)) : 0;
  const bestReps = completedSets.length > 0 ? Math.max(...completedSets.map((s) => s.reps || 0)) : 0;
  const totalVolumeKg = completedSets.reduce((sum, s) => sum + (s.weight || 0) * (s.reps || 0), 0);

  const exKey = normalizeExerciseKey(canonicalName, exerciseDoc?._id);
  const [customRule, pendingIntention] = await Promise.all([
    ExerciseProgressionRule.findOne({ userId: req.user._id, exerciseKey: exKey }).lean(),
    ProgressionIntention.findOne({ userId: req.user._id, exerciseKey: exKey, status: "pending" })
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const effectiveRule = customRule || DEFAULT_PROGRESSION_RULE;
  const progression = evaluateDoubleProgression({
    previousSets: completedSets,
    currentSets: [],
    rule: effectiveRule,
  });

  // Progressive overload assistance suggestion
  let suggestion = progression?.recommendation || "";
  if (!suggestion && completedSets.length > 0) {
    const topSet = completedSets.reduce(
      (best, s) =>
        (s.weight || 0) > (best.weight || 0)
          ? s
          : (s.weight || 0) === (best.weight || 0) && (s.reps || 0) > (best.reps || 0)
          ? s
          : best,
      completedSets[0]
    );
    suggestion = `You previously completed ${topSet.weight || 0} kg × ${topSet.reps || 0}. Try matching this performance or adding 1 rep!`;
  } else if (!suggestion) {
    suggestion = "Maintain consistent form and track your sets today.";
  }

  return sendSuccess(res, {
    hasPreviousPerformance: true,
    message: `Last performed on ${latestSession.date} in ${latestSession.workoutName || "Workout"}`,
    exercise: exerciseDoc
      ? {
          _id: exerciseDoc._id,
          name: exerciseDoc.name,
          primaryMuscle: exerciseDoc.primaryMuscle,
          equipment: exerciseDoc.equipment,
          videoUrl: exerciseDoc.videoUrl,
          gifUrl: exerciseDoc.gifUrl,
        }
      : { name: foundEx?.name || canonicalName, primaryMuscle: foundEx?.primaryMuscle || "" },
    previousSession: {
      sessionId: latestSession._id,
      date: latestSession.date,
      workoutName: latestSession.workoutName || "Workout",
      setsCount: completedSets.length,
      sets: completedSets.map((s) => ({
        setNumber: s.setNumber,
        weight: s.weight || 0,
        reps: s.reps || 0,
        rpe: s.rpe || null,
        rir: s.rir !== undefined ? s.rir : null,
        assistedReps: s.assistedReps !== undefined ? s.assistedReps : null,
        setType: s.setType || "working",
        unassistedReps: computeUnassistedReps(s),
        isPR: Boolean(s.isPR),
      })),
      totalVolumeKg: Math.round(totalVolumeKg),
      bestWeight,
      bestReps,
    },
    personalRecord: pr
      ? {
          bestWeight: pr.bestWeight,
          bestReps: pr.bestReps,
          estimatedOneRepMax: pr.estimatedOneRepMax,
          achievedAt: pr.achievedAt,
        }
      : null,
    progressionRule: {
      minReps: effectiveRule.minReps,
      maxReps: effectiveRule.maxReps,
      incrementKg: effectiveRule.incrementKg,
      targetRirMin: effectiveRule.targetRirMin,
      isCustom: Boolean(customRule),
    },
    pendingIntention: pendingIntention || null,
    progression,
    suggestion,
  });
});

// @desc Get chronological workout performance history for a specific exercise
// @route GET /api/workouts/exercises/:identifier/history
const getExerciseHistory = asyncHandler(async (req, res) => {
  const { identifier } = req.params;
  const { exerciseDoc, queryNames, matchConditions } = await resolveExerciseAndAliases(identifier);

  if (matchConditions.length === 0) {
    return sendSuccess(res, {
      exerciseName: decodeURIComponent(identifier),
      history: [],
      totalSessions: 0,
    });
  }

  const sessions = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
    $or: matchConditions,
  })
    .sort({ date: -1, endTime: -1, createdAt: -1 })
    .limit(25)
    .lean();

  const history = sessions
    .map((s) => {
      const ex = (s.exercises || []).find((e) => {
        if (exerciseDoc?._id && e.exerciseId && e.exerciseId.toString() === exerciseDoc._id.toString()) {
          return true;
        }
        const eName = (e.name || "").toLowerCase().trim();
        return queryNames.some((qn) => qn.toLowerCase().trim() === eName);
      });

      if (!ex) return null;

      const completedSets = (ex.sets || []).filter((set) => set.completed !== false);
      if (completedSets.length === 0) return null;

      const maxWeight = Math.max(0, ...completedSets.map((set) => set.weight || 0));
      const maxReps = Math.max(0, ...completedSets.map((set) => set.reps || 0));
      const totalVolume = completedSets.reduce(
        (sum, set) => sum + (set.weight || 0) * (set.reps || 0),
        0
      );
      const estimated1RM = completedSets.reduce(
        (max, set) => Math.max(max, calculateEstimated1RM(set.weight || 0, computeUnassistedReps(set))),
        0
      );

      return {
        sessionId: s._id,
        date: s.date,
        workoutName: s.workoutName || "Workout",
        sets: completedSets.map((set) => ({
          setNumber: set.setNumber,
          weight: set.weight || 0,
          reps: set.reps || 0,
          rpe: set.rpe || null,
          rir: set.rir !== undefined ? set.rir : null,
          assistedReps: set.assistedReps !== undefined ? set.assistedReps : null,
          setType: set.setType || "working",
          unassistedReps: computeUnassistedReps(set),
          isPR: Boolean(set.isPR),
        })),
        totalVolumeKg: Math.round(totalVolume),
        maxWeight,
        maxReps,
        estimated1RM,
      };
    })
    .filter(Boolean);

  const canonicalName = exerciseDoc?.name || decodeURIComponent(identifier).trim();
  const exKey = normalizeExerciseKey(canonicalName, exerciseDoc?._id);
  const [pr, customRule, pendingIntention] = await Promise.all([
    PersonalRecord.findOne({
      userId: req.user._id,
      $or: [
        ...(exerciseDoc?._id ? [{ exerciseId: exerciseDoc._id }] : []),
        { exerciseName: new RegExp(`^${canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      ],
    }).lean(),
    ExerciseProgressionRule.findOne({ userId: req.user._id, exerciseKey: exKey }).lean(),
    ProgressionIntention.findOne({ userId: req.user._id, exerciseKey: exKey, status: "pending" })
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const effectiveRule = customRule || DEFAULT_PROGRESSION_RULE;
  const latestSets = history[0]?.sets || [];
  const prevSets = history[1]?.sets || [];
  const progression = evaluateDoubleProgression({
    previousSets: prevSets,
    currentSets: latestSets,
    rule: effectiveRule,
  });

  return sendSuccess(res, {
    exerciseName: canonicalName,
    exercise: exerciseDoc
      ? {
          _id: exerciseDoc._id,
          name: exerciseDoc.name,
          primaryMuscle: exerciseDoc.primaryMuscle,
          videoUrl: exerciseDoc.videoUrl,
          gifUrl: exerciseDoc.gifUrl,
        }
      : null,
    history,
    totalSessions: history.length,
    personalRecord: pr
      ? {
          bestWeight: pr.bestWeight,
          bestReps: pr.bestReps,
          estimatedOneRepMax: pr.estimatedOneRepMax,
          achievedAt: pr.achievedAt,
        }
      : null,
    progressionRule: {
      minReps: effectiveRule.minReps,
      maxReps: effectiveRule.maxReps,
      incrementKg: effectiveRule.incrementKg,
      targetRirMin: effectiveRule.targetRirMin,
      isCustom: Boolean(customRule),
    },
    pendingIntention: pendingIntention || null,
    progression,
  });
});

// ==========================================
// 2. WORKOUT PLAN MANAGEMENT
// ==========================================

// Helper to sanitize schedule and exercise objects before creating/updating plans
const sanitizeSchedule = (schedule) => {
  if (!Array.isArray(schedule)) return [];
  return schedule.map((day, idx) => ({
    dayOfWeek: typeof day.dayOfWeek === "number" ? day.dayOfWeek : (idx + 1) % 7,
    dayName: day.dayName || `Day ${idx + 1}`,
    workoutName: day.workoutName || "Workout",
    isRestDay: Boolean(day.isRestDay),
    targetMuscles: Array.isArray(day.targetMuscles) ? day.targetMuscles : [],
    exercises: day.isRestDay
      ? []
      : (Array.isArray(day.exercises) ? day.exercises : [])
          .filter((ex) => ex && (ex.name || typeof ex === "string"))
          .map((ex) => ({
            exerciseId: ex.exerciseId && mongoose.Types.ObjectId.isValid(ex.exerciseId) ? ex.exerciseId : null,
            name: (typeof ex === "string" ? ex : ex.name || "Exercise").trim() || "Exercise",
            primaryMuscle: ex.primaryMuscle || "",
            targetSets: Number(ex.targetSets) || 3,
            targetReps: Number(ex.targetReps) || 10,
            targetWeight: Number(ex.targetWeight) || 0,
            restSeconds: Number(ex.restSeconds) || 60,
            notes: ex.notes || "",
          })),
  }));
};

// @desc Get built-in split templates
// @route GET /api/workouts/templates
const getTemplates = asyncHandler(async (req, res) => {
  return sendSuccess(res, { templates: WORKOUT_TEMPLATES });
});

// @desc Apply built-in split template to user's plans
// @route POST /api/workouts/templates/apply
const applyTemplate = asyncHandler(async (req, res) => {
  const { templateKey, makeActive = true } = req.body;

  const template = WORKOUT_TEMPLATES.find((t) => t.templateKey === templateKey);
  if (!template) {
    return sendError(res, "Workout template not found", 404);
  }

  if (makeActive) {
    await WorkoutPlan.updateMany(
      { userId: req.user._id, isActive: true },
      { $set: { isActive: false } }
    );
  }

  const newPlan = await WorkoutPlan.create({
    userId: req.user._id,
    name: template.name,
    description: template.description || "",
    fitnessLevel: template.fitnessLevel || "Intermediate",
    goal: template.goal || "Hypertrophy",
    daysPerWeek: template.daysPerWeek || 4,
    isTemplate: false,
    templateKey: template.templateKey,
    schedule: sanitizeSchedule(template.schedule),
    isActive: !!makeActive,
  });

  return sendSuccess(res, { plan: newPlan }, `Applied ${template.name} as your plan!`, 201);
});

// @desc Get user's workout plans
// @route GET /api/workouts/my-plans
const getMyWorkoutPlans = asyncHandler(async (req, res) => {
  const plans = await WorkoutPlan.find({ userId: req.user._id })
    .sort({ isActive: -1, createdAt: -1 })
    .lean();
  return sendSuccess(res, { plans });
});

// @desc Create custom workout plan
// @route POST /api/workouts
const createWorkoutPlan = asyncHandler(async (req, res) => {
  const { name, description, fitnessLevel, goal, daysPerWeek, schedule, groupId, isActive } =
    req.body;

  if (isActive !== false) {
    await WorkoutPlan.updateMany(
      { userId: req.user._id, isActive: true },
      { $set: { isActive: false } }
    );
  }

  const cleanSchedule = sanitizeSchedule(schedule);

  const workoutPlan = await WorkoutPlan.create({
    userId: req.user._id,
    groupId: (groupId && mongoose.Types.ObjectId.isValid(groupId)) ? groupId : null,
    name: name ? name.trim() : "Custom Workout Plan",
    description: description || "",
    fitnessLevel: fitnessLevel || "Intermediate",
    goal: goal || "Hypertrophy",
    daysPerWeek: daysPerWeek || (cleanSchedule.length > 0 ? cleanSchedule.filter((s) => !s.isRestDay).length : 4),
    schedule: cleanSchedule,
    isActive: isActive !== false,
  });

  return sendSuccess(res, { workoutPlan }, "Workout plan created successfully", 201);
});

// @desc Update workout plan
// @route PUT /api/workouts/:id
const updateWorkoutPlan = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid plan ID format", 400);
  }

  const plan = await WorkoutPlan.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!plan) {
    return sendError(res, "Workout plan not found or unauthorized", 404);
  }

  const { name, description, fitnessLevel, goal, daysPerWeek, schedule, isActive, groupId } =
    req.body;

  if (name !== undefined) plan.name = name.trim() || plan.name;
  if (description !== undefined) plan.description = description;
  if (fitnessLevel !== undefined) plan.fitnessLevel = fitnessLevel;
  if (goal !== undefined) plan.goal = goal;
  if (daysPerWeek !== undefined) plan.daysPerWeek = daysPerWeek;
  if (schedule !== undefined) plan.schedule = sanitizeSchedule(schedule);
  if (groupId !== undefined) plan.groupId = (groupId && mongoose.Types.ObjectId.isValid(groupId)) ? groupId : null;

  if (isActive === true) {
    await WorkoutPlan.updateMany(
      { userId: req.user._id, _id: { $ne: plan._id } },
      { $set: { isActive: false } }
    );
    plan.isActive = true;
  } else if (isActive === false) {
    plan.isActive = false;
  }

  await plan.save();
  return sendSuccess(res, { plan }, "Workout plan updated");
});

// @desc Duplicate workout plan
// @route POST /api/workouts/:id/duplicate
const duplicateWorkoutPlan = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid plan ID format", 400);
  }

  const sourcePlan = await WorkoutPlan.findOne({
    _id: req.params.id,
    userId: req.user._id,
  }).lean();

  if (!sourcePlan) {
    return sendError(res, "Workout plan not found", 404);
  }

  const duplicated = await WorkoutPlan.create({
    userId: req.user._id,
    name: `${sourcePlan.name} (Copy)`,
    description: sourcePlan.description,
    fitnessLevel: sourcePlan.fitnessLevel,
    goal: sourcePlan.goal,
    daysPerWeek: sourcePlan.daysPerWeek,
    schedule: sourcePlan.schedule,
    isActive: false,
  });

  return sendSuccess(res, { plan: duplicated }, "Workout plan duplicated successfully", 201);
});

// @desc Activate a workout plan
// @route POST /api/workouts/:id/activate
const activateWorkoutPlan = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid plan ID format", 400);
  }

  const plan = await WorkoutPlan.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!plan) {
    return sendError(res, "Workout plan not found or unauthorized", 404);
  }

  await WorkoutPlan.updateMany(
    { userId: req.user._id },
    { $set: { isActive: false } }
  );

  plan.isActive = true;
  await plan.save();

  return sendSuccess(res, { plan }, `Plan '${plan.name}' is now active`);
});

// @desc Delete workout plan
// @route DELETE /api/workouts/:id
const deleteWorkoutPlan = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid plan ID format", 400);
  }

  const plan = await WorkoutPlan.findOneAndDelete({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!plan) {
    return sendError(res, "Workout plan not found or unauthorized", 404);
  }

  return sendSuccess(res, null, "Workout plan deleted");
});

// ==========================================
// 3. WORKOUT DASHBOARD & TODAY'S OVERVIEW
// ==========================================

// @desc Get complete workout dashboard data
// @route GET /api/workouts/dashboard
const getWorkoutDashboard = asyncHandler(async (req, res) => {
  const todayStr = getLocalDateString(new Date(), req.user.timezone);
  const dayOfWeek = getDayOfWeek(todayStr); // 0 = Sun..6 = Sat

  // Check for active in-progress session (started within last 24h)
  let activeSession = await WorkoutSession.findOne({
    userId: req.user._id,
    status: "in_progress",
  }).sort({ createdAt: -1 });

  if (activeSession) {
    activeSession = await hydrateSessionExercisesMedia(activeSession);
  }

  // Today's session (completed, rest, skipped, or in_progress)
  const todaySession = await WorkoutSession.findOne({
    userId: req.user._id,
    date: todayStr,
  });

  // Active workout plan
  const activePlan = await WorkoutPlan.findOne({
    userId: req.user._id,
    isActive: true,
  }).lean();

  let scheduledDay = null;
  if (activePlan && activePlan.schedule) {
    scheduledDay = activePlan.schedule.find((s) => s.dayOfWeek === dayOfWeek) || null;
  }

  // Check for previous completed session for today's scheduled workout day
  let previousDayWorkout = null;
  if (scheduledDay && !scheduledDay.isRestDay) {
    const prevMatchConditions = [];
    if (activePlan?._id) {
      prevMatchConditions.push({ workoutPlanId: activePlan._id, dayOfWeek });
      if (scheduledDay.workoutName) {
        prevMatchConditions.push({
          workoutPlanId: activePlan._id,
          workoutName: new RegExp(`^${scheduledDay.workoutName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
        });
      }
      if (scheduledDay.dayName) {
        prevMatchConditions.push({
          workoutPlanId: activePlan._id,
          planDayName: new RegExp(`^${scheduledDay.dayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
        });
      }
    }
    if (scheduledDay.workoutName) {
      prevMatchConditions.push({
        workoutName: new RegExp(`^${scheduledDay.workoutName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
      });
    }

    if (prevMatchConditions.length > 0) {
      const prevCompleted = await WorkoutSession.findOne({
        userId: req.user._id,
        status: "completed",
        "exercises.0": { $exists: true },
        date: { $ne: todayStr },
        $or: prevMatchConditions,
      })
        .sort({ date: -1, endTime: -1, createdAt: -1 })
        .lean();

      if (prevCompleted) {
        previousDayWorkout = {
          sessionId: prevCompleted._id,
          date: prevCompleted.date,
          workoutName: prevCompleted.workoutName,
          totalVolumeKg: prevCompleted.totalVolumeKg || 0,
          exercisesCount: (prevCompleted.exercises || []).length,
          exerciseNames: (prevCompleted.exercises || []).map((e) => e.name),
        };
      }
    }
  }

  // Weekly calendar strip calculation (Monday to Sunday)
  const { weekStart } = getISOWeekDetails(todayStr);
  const weekDates = getWeekDates(weekStart);

  const weekSessions = await WorkoutSession.find({
    userId: req.user._id,
    date: { $in: weekDates },
  }).lean();

  const sessionMap = new Map();
  weekSessions.forEach((s) => sessionMap.set(s.date, s));

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let completedCountThisWeek = 0;
  let totalVolumeKgThisWeek = 0;
  let totalDurationMinutesThisWeek = 0;
  let totalCaloriesBurnedThisWeek = 0;

  const weeklyCalendar = weekDates.map((dateStr) => {
    const dow = getDayOfWeek(dateStr);
    const dayPlan = activePlan?.schedule?.find((s) => s.dayOfWeek === dow);
    const session = sessionMap.get(dateStr);

    let status = "planned";
    if (session) {
      status = session.status;
      if (session.status === "completed") {
        completedCountThisWeek += 1;
        totalVolumeKgThisWeek += session.totalVolumeKg || 0;
        totalDurationMinutesThisWeek += session.durationMinutes || 0;
        totalCaloriesBurnedThisWeek += session.caloriesBurned || 0;
      }
    } else if (dayPlan?.isRestDay) {
      status = "rest";
    } else if (dateStr < todayStr) {
      status = "missed";
    }

    return {
      date: dateStr,
      dayOfWeek: dow,
      dayLabel: dayNames[dow],
      isToday: dateStr === todayStr,
      scheduledDay: dayPlan || null,
      session: session || null,
      status,
    };
  });

  const weeklyGoal = activePlan?.daysPerWeek || 4;
  const weeklyCompletionPercentage = Math.min(
    100,
    Math.round((completedCountThisWeek / (weeklyGoal || 1)) * 100)
  );

  // Last completed workout
  const lastCompletedSession = await WorkoutSession.findOne({
    userId: req.user._id,
    status: "completed",
  })
    .sort({ date: -1, createdAt: -1 })
    .lean();

  // Recent 5 workouts
  const recentWorkouts = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
  })
    .sort({ date: -1, createdAt: -1 })
    .limit(5)
    .lean();

  // User streak
  const user = await User.findById(req.user._id).select("currentStreak highestStreak").lean();

  return sendSuccess(res, {
    date: todayStr,
    dayOfWeek,
    hasActiveSession: !!activeSession,
    activeSession,
    todaySession,
    activePlan,
    scheduledDay,
    weeklyCalendar,
    weeklyStats: {
      completedWorkouts: completedCountThisWeek,
      weeklyGoal,
      completionPercentage: weeklyCompletionPercentage,
      totalVolumeKg: totalVolumeKgThisWeek,
      totalDurationMinutes: totalDurationMinutesThisWeek,
      estimatedCaloriesBurned: totalCaloriesBurnedThisWeek,
    },
    streak: {
      current: user?.currentStreak || 0,
      highest: user?.highestStreak || 0,
    },
    lastCompletedSession,
    recentWorkouts,
    previousDayWorkout,
  });
});

// @desc Backward-compatible GET /api/workouts/today
const getTodayWorkout = asyncHandler(async (req, res) => {
  const todayStr = getLocalDateString(new Date(), req.user.timezone);
  const dayOfWeek = getDayOfWeek(todayStr);

  const session = await WorkoutSession.findOne({
    userId: req.user._id,
    date: todayStr,
  });

  const activePlan = await WorkoutPlan.findOne({
    userId: req.user._id,
    isActive: true,
  });

  let scheduledDay = null;
  if (activePlan) {
    scheduledDay = activePlan.schedule.find((s) => s.dayOfWeek === dayOfWeek);
  }

  return sendSuccess(res, {
    date: todayStr,
    dayOfWeek,
    hasSession: !!session,
    session,
    scheduledDay,
    planName: activePlan?.name || null,
  });
});

// ==========================================
// 4. LIVE WORKOUT TRACKER & SESSION LIFECYCLE
// ==========================================

/**
 * Hydrates video, gif, instructions, and media details for exercises in a session if missing.
 */
const hydrateSessionExercisesMedia = async (session) => {
  if (!session || !Array.isArray(session.exercises)) return session;
  let modified = false;

  for (const ex of session.exercises) {
    if (!ex.videoUrl && !ex.gifUrl && (!ex.images || ex.images.length === 0)) {
      const { exerciseDoc } = await resolveExerciseAndAliases(ex.exerciseId || ex.name);
      if (exerciseDoc) {
        if (!ex.exerciseId && exerciseDoc._id) {
          ex.exerciseId = exerciseDoc._id;
          modified = true;
        }
        if (exerciseDoc.name && (!ex.name || ex.name === "Exercise")) {
          ex.name = exerciseDoc.name;
          modified = true;
        }
        if (exerciseDoc.primaryMuscle && !ex.primaryMuscle) {
          ex.primaryMuscle = exerciseDoc.primaryMuscle;
          modified = true;
        }
        if (exerciseDoc.videoUrl) {
          ex.videoUrl = exerciseDoc.videoUrl;
          modified = true;
        }
        if (exerciseDoc.videoUrlFemale) {
          ex.videoUrlFemale = exerciseDoc.videoUrlFemale;
          modified = true;
        }
        if (exerciseDoc.gifUrl) {
          ex.gifUrl = exerciseDoc.gifUrl;
          modified = true;
        }
        if (exerciseDoc.thumbnailUrl) {
          ex.thumbnailUrl = exerciseDoc.thumbnailUrl;
          modified = true;
        }
        if (exerciseDoc.mediaType) {
          ex.mediaType = exerciseDoc.mediaType;
          modified = true;
        }
        if (exerciseDoc.images && exerciseDoc.images.length > 0) {
          ex.images = exerciseDoc.images;
          modified = true;
        }
        if (exerciseDoc.instructions && exerciseDoc.instructions.length > 0) {
          ex.instructions = exerciseDoc.instructions;
          modified = true;
        }
        if (exerciseDoc.equipment) {
          ex.equipment = exerciseDoc.equipment;
          modified = true;
        }
      }
    }
  }

  if (modified) {
    try {
      await session.save();
    } catch (e) {
      // ignore
    }
  }

  return session;
};

// @desc Get exercises from the most recent completed workout session for a recurring plan day/slot
// @route GET /api/workouts/previous-day-exercises
const getPreviousDayExercises = asyncHandler(async (req, res) => {
  const { planId, dayOfWeek, workoutName, dayName, excludeSessionId } = req.query;

  const parsedDayOfWeek =
    dayOfWeek !== undefined && dayOfWeek !== null && dayOfWeek !== ""
      ? Number(dayOfWeek)
      : null;

  // Base filter: user's completed sessions only with at least 1 exercise
  const baseFilter = {
    userId: req.user._id,
    status: "completed",
    "exercises.0": { $exists: true },
  };

  if (excludeSessionId && mongoose.Types.ObjectId.isValid(excludeSessionId)) {
    baseFilter._id = { $ne: new mongoose.Types.ObjectId(excludeSessionId) };
  }

  let previousSession = null;

  // Strategy 1: Match by specific workoutPlanId and dayOfWeek / planDayName / workoutName
  if (planId && mongoose.Types.ObjectId.isValid(planId)) {
    const planConditions = [];

    if (parsedDayOfWeek !== null) {
      planConditions.push({ dayOfWeek: parsedDayOfWeek });
    }
    if (dayName && dayName.trim()) {
      const escapedDayName = dayName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      planConditions.push({ planDayName: new RegExp(`^${escapedDayName}$`, "i") });
    }
    if (workoutName && workoutName.trim()) {
      const escapedWorkoutName = workoutName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      planConditions.push({ workoutName: new RegExp(`^${escapedWorkoutName}$`, "i") });
    }

    if (planConditions.length > 0) {
      previousSession = await WorkoutSession.findOne({
        ...baseFilter,
        workoutPlanId: new mongoose.Types.ObjectId(planId),
        $or: planConditions,
      })
        .sort({ date: -1, endTime: -1, createdAt: -1 })
        .lean();
    }
  }

  // Strategy 2: If no session found with planId, search by workoutName or planDayName for this user
  if (!previousSession && (workoutName || dayName)) {
    const nameConditions = [];
    if (workoutName && workoutName.trim()) {
      const escapedWorkoutName = workoutName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      nameConditions.push({ workoutName: new RegExp(`^${escapedWorkoutName}$`, "i") });
    }
    if (dayName && dayName.trim()) {
      const escapedDayName = dayName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      nameConditions.push({ planDayName: new RegExp(`^${escapedDayName}$`, "i") });
    }

    if (nameConditions.length > 0) {
      previousSession = await WorkoutSession.findOne({
        ...baseFilter,
        $or: nameConditions,
      })
        .sort({ date: -1, endTime: -1, createdAt: -1 })
        .lean();
    }
  }

  // Strategy 3: If still not found and parsedDayOfWeek is valid, find completed workout by dayOfWeek
  if (!previousSession && parsedDayOfWeek !== null) {
    previousSession = await WorkoutSession.findOne({
      ...baseFilter,
      dayOfWeek: parsedDayOfWeek,
    })
      .sort({ date: -1, endTime: -1, createdAt: -1 })
      .lean();
  }

  if (!previousSession) {
    return sendSuccess(res, {
      hasPreviousWorkout: false,
      message: "No previous completed workout found for this day.",
      previousSession: null,
      exercises: [],
    });
  }

  // Format and hydrate previous exercises
  const rawExercises = previousSession.exercises || [];
  const formattedExercises = [];

  for (const ex of rawExercises) {
    const completedSets = (ex.sets || []).filter((s) => s.completed !== false);
    const validSets = completedSets.length > 0 ? completedSets : ex.sets || [];

    const bestWeight = Math.max(0, ...validSets.map((s) => s.weight || 0));
    const sampleReps = validSets[0]?.reps || 10;
    const totalVolumeKg = validSets.reduce(
      (sum, s) => sum + (s.weight || 0) * (s.reps || 0),
      0
    );

    // Hydrate rich media from Exercise collection if missing
    let videoUrl = ex.videoUrl || "";
    let videoUrlFemale = ex.videoUrlFemale || "";
    let gifUrl = ex.gifUrl || "";
    let thumbnailUrl = ex.thumbnailUrl || "";
    let instructions = ex.instructions || [];
    let equipment = ex.equipment || "";
    let category = ex.category || "";
    let difficulty = ex.difficulty || "";

    if (!videoUrl && !gifUrl) {
      const { exerciseDoc } = await resolveExerciseAndAliases(ex.exerciseId || ex.name);
      if (exerciseDoc) {
        videoUrl = exerciseDoc.videoUrl || "";
        videoUrlFemale = exerciseDoc.videoUrlFemale || "";
        gifUrl = exerciseDoc.gifUrl || "";
        thumbnailUrl = exerciseDoc.thumbnailUrl || "";
        instructions = exerciseDoc.instructions || [];
        equipment = exerciseDoc.equipment || "";
        category = exerciseDoc.category || "";
        difficulty = exerciseDoc.difficulty || "";
      }
    }

    // Prepare starting sets for current workout (Option A / Option B)
    const startingSets = (validSets.length > 0
      ? validSets
      : [{ weight: 0, reps: 10 }]
    ).map((s, idx) => ({
      setNumber: idx + 1,
      weight: Number(s.weight) || 0,
      reps: Number(s.reps) || 10,
      completed: false,
      previousWeight: Number(s.weight) || 0,
      previousReps: Number(s.reps) || 10,
      isPR: false,
      notes: "",
    }));

    // Formatted last performed text, e.g. "40 kg, 3 × 12"
    let lastPerformedText = "";
    if (bestWeight > 0) {
      lastPerformedText = `${bestWeight} kg, ${startingSets.length} × ${sampleReps}`;
    } else {
      lastPerformedText = `${startingSets.length} × ${sampleReps} reps`;
    }

    formattedExercises.push({
      exerciseId: ex.exerciseId || null,
      name: ex.name,
      primaryMuscle: ex.primaryMuscle || "",
      videoUrl,
      videoUrlFemale,
      gifUrl,
      thumbnailUrl,
      instructions,
      equipment,
      category,
      difficulty,
      mediaType: videoUrl ? "video" : gifUrl ? "gif" : "text_only",
      notes: ex.notes || "",
      bestWeight,
      sampleReps,
      totalSets: startingSets.length,
      totalVolumeKg: Math.round(totalVolumeKg),
      lastPerformedText,
      sets: startingSets,
      previousPerformance: {
        lastDate: previousSession.date,
        workoutName: previousSession.workoutName || "Workout",
        sessionId: previousSession._id,
        sets: validSets.map((s) => ({
          setNumber: s.setNumber,
          weight: s.weight || 0,
          reps: s.reps || 0,
        })),
        bestWeight,
        bestReps: Math.max(0, ...validSets.map((s) => s.reps || 0)),
        totalVolumeKg: Math.round(totalVolumeKg),
      },
    });
  }

  return sendSuccess(res, {
    hasPreviousWorkout: true,
    previousSession: {
      _id: previousSession._id,
      date: previousSession.date,
      workoutName: previousSession.workoutName,
      planDayName: previousSession.planDayName || "",
      dayOfWeek: previousSession.dayOfWeek ?? getDayOfWeek(previousSession.date),
      durationMinutes: previousSession.durationMinutes || 0,
      totalVolumeKg: previousSession.totalVolumeKg || 0,
      totalReps: previousSession.totalReps || 0,
      exercisesCount: formattedExercises.length,
      exercises: formattedExercises,
    },
  });
});

// @desc Get squad mates' today workout plans & active/completed sessions so user can copy into their session
// @route GET /api/workouts/squad-today-plans
const getSquadTodayWorkoutPlans = asyncHandler(async (req, res) => {
  const { groupId } = req.query;
  const fallbackTz = req.user.timezone || "Asia/Kolkata";

  // 1. Find user's active memberships (optionally scoped to groupId)
  const myMembershipFilter = { userId: req.user._id, status: "active" };
  if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
    myMembershipFilter.groupId = new mongoose.Types.ObjectId(groupId);
  }

  const myMemberships = await Membership.find(myMembershipFilter)
    .populate("groupId", "name isActive")
    .lean();

  const validGroupMap = new Map();
  myMemberships.forEach((m) => {
    if (m.groupId && m.groupId.isActive !== false) {
      validGroupMap.set(m.groupId._id.toString(), m.groupId.name || "Squad");
    }
  });

  const groupIds = Array.from(validGroupMap.keys()).map(
    (id) => new mongoose.Types.ObjectId(id)
  );

  if (groupIds.length === 0) {
    return sendSuccess(res, {
      hasSquad: false,
      teammates: [],
    });
  }

  // 2. Fetch all active teammates across those groups (excluding current user)
  const mateMemberships = await Membership.find({
    groupId: { $in: groupIds },
    status: "active",
    userId: { $ne: req.user._id },
  })
    .populate("userId", "name profileImage timezone")
    .lean();

  // Deduplicate teammates by userId
  const mateMap = new Map();
  mateMemberships.forEach((m) => {
    const u = m.userId;
    if (!u?._id) return;
    const uId = u._id.toString();
    const grpName = validGroupMap.get(m.groupId.toString()) || "Squad";
    if (!mateMap.has(uId)) {
      mateMap.set(uId, {
        userId: u._id,
        name: u.name || "Teammate",
        profileImage: u.profileImage || "",
        timezone: u.timezone || fallbackTz,
        groupName: grpName,
      });
    }
  });

  const mates = Array.from(mateMap.values());
  if (mates.length === 0) {
    return sendSuccess(res, {
      hasSquad: true,
      teammates: [],
    });
  }

  const mateIds = mates.map((m) => m.userId);
  const mateDateMap = new Map();
  const uniqueDatesSet = new Set();
  mates.forEach((m) => {
    const todayStr = getLocalDateString(new Date(), m.timezone);
    mateDateMap.set(m.userId.toString(), {
      todayStr,
      dayOfWeek: getDayOfWeek(todayStr),
    });
    uniqueDatesSet.add(todayStr);
  });

  // 3. Fetch teammates' active WorkoutPlans and today's WorkoutSessions in parallel
  const [plans, sessions] = await Promise.all([
    WorkoutPlan.find({
      userId: { $in: mateIds },
      isActive: true,
    })
      .sort({ updatedAt: -1 })
      .lean(),
    WorkoutSession.find({
      userId: { $in: mateIds },
      date: { $in: Array.from(uniqueDatesSet) },
      status: { $in: ["in_progress", "completed", "planned", "rest"] },
    })
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean(),
  ]);

  const planByUser = new Map();
  plans.forEach((p) => {
    const key = p.userId.toString();
    if (!planByUser.has(key)) planByUser.set(key, p);
  });

  // Prefer sessions that actually have exercises, or in_progress/completed over planned
  const statusPriority = { in_progress: 4, completed: 3, planned: 2, rest: 1 };
  const sessionByUser = new Map();
  sessions.forEach((s) => {
    const key = s.userId.toString();
    const mateDate = mateDateMap.get(key)?.todayStr;
    if (s.date !== mateDate) return;

    const existing = sessionByUser.get(key);
    const hasEx = (s.exercises?.length || 0) > 0;
    const existingHasEx = (existing?.exercises?.length || 0) > 0;
    const prio = (statusPriority[s.status] || 0) + (hasEx ? 10 : 0);
    const existingPrio = existing
      ? (statusPriority[existing.status] || 0) + (existingHasEx ? 10 : 0)
      : -1;

    if (!existing || prio > existingPrio) {
      sessionByUser.set(key, s);
    }
  });

  // Helper to hydrate exercise with catalog media + requester's OWN previous performance/PRs
  const exerciseHydrationCache = new Map();
  const hydrateExerciseForRequester = async (rawEx, fromSession = false) => {
    const exName = (rawEx.name || "").trim() || "Exercise";
    const cacheKey = `${rawEx.exerciseId ? rawEx.exerciseId.toString() : ""}_${exName.toLowerCase()}`;

    let cached = exerciseHydrationCache.get(cacheKey);
    if (!cached) {
      const { exerciseDoc, queryNames, matchConditions } = await resolveExerciseAndAliases(
        rawEx.exerciseId || exName
      );

      // Look up requester's own latest completed session & PR for this exercise
      let latestUserSession = null;
      if (matchConditions.length > 0) {
        latestUserSession = await WorkoutSession.findOne({
          userId: req.user._id,
          status: "completed",
          $or: matchConditions,
        })
          .sort({ date: -1, endTime: -1, createdAt: -1 })
          .lean();
      }

      const canonicalName = exerciseDoc?.name || exName;
      const pr = await PersonalRecord.findOne({
        userId: req.user._id,
        $or: [
          ...(exerciseDoc?._id ? [{ exerciseId: exerciseDoc._id }] : []),
          {
            exerciseName: new RegExp(
              `^${canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
              "i"
            ),
          },
        ],
      }).lean();

      let previousPerformance = null;
      if (latestUserSession) {
        const foundPrevEx = (latestUserSession.exercises || []).find((e) => {
          if (
            exerciseDoc?._id &&
            e.exerciseId &&
            e.exerciseId.toString() === exerciseDoc._id.toString()
          ) {
            return true;
          }
          const eName = (e.name || "").toLowerCase().trim();
          return queryNames.some((qn) => qn.toLowerCase().trim() === eName);
        });
        const completedSets = (foundPrevEx?.sets || []).filter(
          (s) => s.completed !== false
        );
        if (completedSets.length > 0) {
          previousPerformance = {
            lastDate: latestUserSession.date,
            workoutName: latestUserSession.workoutName || "Workout",
            sessionId: latestUserSession._id,
            sets: completedSets.map((s) => ({
              setNumber: s.setNumber,
              weight: s.weight || 0,
              reps: s.reps || 0,
            })),
            bestWeight: Math.max(0, ...completedSets.map((s) => s.weight || 0)),
            bestReps: Math.max(0, ...completedSets.map((s) => s.reps || 0)),
            totalVolumeKg: Math.round(
              completedSets.reduce((sum, s) => sum + (s.weight || 0) * (s.reps || 0), 0)
            ),
          };
        }
      }

      cached = { exerciseDoc, pr, previousPerformance };
      exerciseHydrationCache.set(cacheKey, cached);
    }

    const { exerciseDoc, pr, previousPerformance } = cached;
    const prevSets = previousPerformance?.sets || [];

    // Build clean uncompleted sets using teammate's set count / reps template & requester's previous weight if any
    let cleanSets = [];
    if (fromSession && Array.isArray(rawEx.sets) && rawEx.sets.length > 0) {
      cleanSets = rawEx.sets.map((s, idx) => {
        const userPrev = prevSets[idx];
        const prevW = userPrev?.weight ?? pr?.bestWeight ?? 0;
        const prevR = userPrev?.reps ?? pr?.bestReps ?? 0;
        return {
          setNumber: idx + 1,
          reps: Number(s.reps) || Number(rawEx.targetReps) || 10,
          weight: userPrev?.weight || 0,
          completed: false,
          previousWeight: prevW,
          previousReps: prevR,
          rpe: s.rpe || 8,
          isPR: false,
          notes: "",
        };
      });
    } else {
      const targetSets = Math.max(1, Number(rawEx.targetSets) || 3);
      const targetReps = Math.max(1, Number(rawEx.targetReps) || 10);
      for (let i = 0; i < targetSets; i++) {
        const userPrev = prevSets[i];
        const prevW = userPrev?.weight ?? pr?.bestWeight ?? 0;
        const prevR = userPrev?.reps ?? pr?.bestReps ?? 0;
        cleanSets.push({
          setNumber: i + 1,
          reps: targetReps,
          weight: userPrev?.weight || 0,
          completed: false,
          previousWeight: prevW,
          previousReps: prevR,
          rpe: 8,
          isPR: false,
          notes: "",
        });
      }
    }

    const videoUrl = rawEx.videoUrl || exerciseDoc?.videoUrl || "";
    const gifUrl = rawEx.gifUrl || exerciseDoc?.gifUrl || "";

    return {
      exerciseId: rawEx.exerciseId || exerciseDoc?._id || null,
      name: exerciseDoc?.name || exName,
      primaryMuscle: rawEx.primaryMuscle || exerciseDoc?.primaryMuscle || "Full Body",
      videoUrl,
      videoUrlFemale: rawEx.videoUrlFemale || exerciseDoc?.videoUrlFemale || "",
      gifUrl,
      thumbnailUrl: rawEx.thumbnailUrl || exerciseDoc?.thumbnailUrl || "",
      images:
        rawEx.images && rawEx.images.length > 0
          ? rawEx.images
          : exerciseDoc?.images || [],
      mediaType:
        rawEx.mediaType ||
        exerciseDoc?.mediaType ||
        (videoUrl ? "video" : gifUrl ? "gif" : "text_only"),
      instructions:
        rawEx.instructions && rawEx.instructions.length > 0
          ? rawEx.instructions
          : exerciseDoc?.instructions || [],
      equipment: rawEx.equipment || exerciseDoc?.equipment || "",
      difficulty: rawEx.difficulty || exerciseDoc?.difficulty || "",
      category: rawEx.category || exerciseDoc?.category || "",
      notes: rawEx.notes || "",
      targetSets: cleanSets.length,
      targetReps: cleanSets[0]?.reps || 10,
      sets: cleanSets,
      previousPerformance,
    };
  };

  // 4. Assemble each teammate's today's plan payload
  const teammates = [];
  for (const mate of mates) {
    const uIdStr = mate.userId.toString();
    const { todayStr, dayOfWeek } = mateDateMap.get(uIdStr);
    const activePlan = planByUser.get(uIdStr) || null;
    const todaySession = sessionByUser.get(uIdStr) || null;
    const scheduledDay = activePlan?.schedule?.find((s) => s.dayOfWeek === dayOfWeek) || null;

    let status = "none";
    let source = "none";
    let workoutName = "";
    let planName = activePlan?.name || "";
    let targetMuscles = [];
    let hydratedExercises = [];

    if (todaySession && Array.isArray(todaySession.exercises) && todaySession.exercises.length > 0) {
      source = todaySession.status === "in_progress" ? "live_session" : "completed_session";
      status = todaySession.status;
      workoutName =
        todaySession.workoutName ||
        scheduledDay?.workoutName ||
        scheduledDay?.dayName ||
        "Today's Workout";
      targetMuscles =
        todaySession.targetMuscles?.length > 0
          ? todaySession.targetMuscles
          : scheduledDay?.targetMuscles || [];

      for (const ex of todaySession.exercises) {
        hydratedExercises.push(await hydrateExerciseForRequester(ex, true));
      }
    } else if (scheduledDay && !scheduledDay.isRestDay && (scheduledDay.exercises?.length || 0) > 0) {
      source = "active_plan";
      status = todaySession?.status || "planned";
      workoutName =
        scheduledDay.workoutName ||
        scheduledDay.dayName ||
        activePlan?.name ||
        "Scheduled Workout";
      targetMuscles = scheduledDay.targetMuscles || [];

      for (const ex of scheduledDay.exercises) {
        hydratedExercises.push(await hydrateExerciseForRequester(ex, false));
      }
    } else if (scheduledDay?.isRestDay || todaySession?.status === "rest") {
      source = "rest";
      status = "rest";
      workoutName = scheduledDay?.workoutName || "Rest & Recovery Day";
      targetMuscles = [];
    }

    // Collect distinct primaryMuscles if targetMuscles was empty
    if (targetMuscles.length === 0 && hydratedExercises.length > 0) {
      const mSet = new Set(
        hydratedExercises.map((e) => e.primaryMuscle).filter(Boolean)
      );
      targetMuscles = Array.from(mSet);
    }

    teammates.push({
      userId: mate.userId,
      name: mate.name,
      profileImage: mate.profileImage,
      groupName: mate.groupName,
      date: todayStr,
      status,
      source,
      planName,
      workoutName,
      targetMuscles,
      exercisesCount: hydratedExercises.length,
      exercises: hydratedExercises,
    });
  }

  // Sort: mates with copyable exercises first, then rest days, then empty
  teammates.sort((a, b) => {
    const scoreA = a.exercisesCount > 0 ? 2 : a.status === "rest" ? 1 : 0;
    const scoreB = b.exercisesCount > 0 ? 2 : b.status === "rest" ? 1 : 0;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return (a.name || "").localeCompare(b.name || "");
  });

  return sendSuccess(res, {
    hasSquad: true,
    teammates,
  });
});

// @desc Get active in-progress workout session
// @route GET /api/workouts/sessions/active
const getActiveSession = asyncHandler(async (req, res) => {
  let session = await WorkoutSession.findOne({
    userId: req.user._id,
    status: "in_progress",
  }).sort({ createdAt: -1 });

  let exerciseMeta = {};
  if (session) {
    session = await hydrateSessionExercisesMedia(session);
    exerciseMeta = await hydrateSessionProgressionMeta(req.user._id, session.exercises);
  }

  return sendSuccess(res, {
    session: session || null,
    exerciseMeta,
    hasActive: !!session,
  });
});

// @desc Start a workout session
// @route POST /api/workouts/sessions/start
const startWorkoutSession = asyncHandler(async (req, res) => {
  const todayStr = getLocalDateString(new Date(), req.user.timezone);
  const {
    workoutPlanId,
    workoutName,
    targetMuscles,
    exercises,
    dayOfWeek,
    planDayName,
  } = req.body;

  // 1. Check if user already has an in-progress session to prevent duplicates
  const existingActive = await WorkoutSession.findOne({
    userId: req.user._id,
    status: "in_progress",
  });

  if (existingActive) {
    const hydrated = await hydrateSessionExercisesMedia(existingActive);
    const exerciseMeta = await hydrateSessionProgressionMeta(
      req.user._id,
      hydrated?.exercises || []
    );
    return sendSuccess(
      res,
      { session: hydrated, exerciseMeta, resumed: true },
      "Resumed existing in-progress session"
    );
  }

  // 2. Build initial exercise array
  let initialExercises = [];
  if (Array.isArray(exercises) && exercises.length > 0) {
    initialExercises = exercises.map((ex) => {
      let sets = [];
      if (Array.isArray(ex.sets) && ex.sets.length > 0) {
        sets = ex.sets.map((s, idx) => ({
          setNumber: s.setNumber || idx + 1,
          reps: Number(s.reps) || ex.targetReps || 10,
          weight: Number(s.weight) || 0,
          completed: false,
          previousWeight: Number(s.previousWeight) || Number(s.weight) || 0,
          previousReps: Number(s.previousReps) || Number(s.reps) || 0,
          rpe: s.rpe || 8,
          rir: s.rir !== undefined && s.rir !== null ? Number(s.rir) : null,
          assistedReps:
            s.assistedReps !== undefined && s.assistedReps !== null
              ? Number(s.assistedReps)
              : null,
          setType: s.setType === "warmup" ? "warmup" : "working",
          notes: s.notes || "",
        }));
      } else {
        const targetSets = ex.targetSets || 3;
        const targetReps = ex.targetReps || 10;
        const targetWeight = Number(ex.targetWeight) || 0;
        for (let i = 1; i <= targetSets; i++) {
          sets.push({
            setNumber: i,
            reps: targetReps,
            weight: targetWeight,
            completed: false,
            previousWeight: targetWeight,
            previousReps: targetReps,
            rpe: 8,
            rir: null,
            assistedReps: null,
            setType: "working",
            notes: "",
          });
        }
      }
      return {
        exerciseId: ex.exerciseId && mongoose.Types.ObjectId.isValid(ex.exerciseId) ? ex.exerciseId : null,
        name: (ex.name || "").trim() || "Exercise",
        primaryMuscle: ex.primaryMuscle || "",
        videoUrl: ex.videoUrl || "",
        videoUrlFemale: ex.videoUrlFemale || "",
        gifUrl: ex.gifUrl || "",
        thumbnailUrl: ex.thumbnailUrl || "",
        images: Array.isArray(ex.images) ? ex.images : [],
        mediaType: ex.mediaType || (ex.videoUrl ? "video" : ex.gifUrl ? "gif" : "text_only"),
        instructions: Array.isArray(ex.instructions) ? ex.instructions : [],
        equipment: ex.equipment || "",
        difficulty: ex.difficulty || "",
        category: ex.category || "",
        notes: ex.notes || "",
        sets,
      };
    });
  }

  // 3. Hydrate previous performance, records, AND rich media for each exercise
  if (initialExercises.length > 0) {
    for (const ex of initialExercises) {
      const exName = (ex.name || "").trim();
      if (!exName) continue;

      const { exerciseDoc, queryNames, matchConditions } = await resolveExerciseAndAliases(ex.exerciseId || exName);

      // Populate rich media from exercise database
      if (exerciseDoc) {
        if (!ex.exerciseId) ex.exerciseId = exerciseDoc._id;
        if (exerciseDoc.name) ex.name = exerciseDoc.name;
        if (exerciseDoc.primaryMuscle && !ex.primaryMuscle) ex.primaryMuscle = exerciseDoc.primaryMuscle;
        if (exerciseDoc.videoUrl) ex.videoUrl = exerciseDoc.videoUrl;
        if (exerciseDoc.videoUrlFemale) ex.videoUrlFemale = exerciseDoc.videoUrlFemale;
        if (exerciseDoc.gifUrl) ex.gifUrl = exerciseDoc.gifUrl;
        if (exerciseDoc.thumbnailUrl) ex.thumbnailUrl = exerciseDoc.thumbnailUrl;
        if (exerciseDoc.mediaType) ex.mediaType = exerciseDoc.mediaType;
        if (exerciseDoc.images && exerciseDoc.images.length > 0) ex.images = exerciseDoc.images;
        if (exerciseDoc.instructions && exerciseDoc.instructions.length > 0) ex.instructions = exerciseDoc.instructions;
        if (exerciseDoc.equipment && !ex.equipment) ex.equipment = exerciseDoc.equipment;
        if (exerciseDoc.difficulty && !ex.difficulty) ex.difficulty = exerciseDoc.difficulty;
        if (exerciseDoc.category && !ex.category) ex.category = exerciseDoc.category;
      }

      // Find the latest completed session containing this exercise
      let latestSession = null;
      if (matchConditions.length > 0) {
        latestSession = await WorkoutSession.findOne({
          userId: req.user._id,
          status: "completed",
          $or: matchConditions,
        })
          .sort({ date: -1, endTime: -1, createdAt: -1 })
          .lean();
      }

      // Query PR
      const canonicalName = exerciseDoc?.name || exName;
      const pr = await PersonalRecord.findOne({
        userId: req.user._id,
        $or: [
          ...(exerciseDoc?._id ? [{ exerciseId: exerciseDoc._id }] : []),
          { exerciseName: new RegExp(`^${canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        ],
      }).lean();

      if (latestSession) {
        const foundPrevEx = (latestSession.exercises || []).find((e) => {
          if (exerciseDoc?._id && e.exerciseId && e.exerciseId.toString() === exerciseDoc._id.toString()) return true;
          const eName = (e.name || "").toLowerCase().trim();
          return queryNames.some((qn) => qn.toLowerCase().trim() === eName);
        });

        const completedSets = (foundPrevEx?.sets || []).filter((s) => s.completed !== false);

        if (completedSets.length > 0) {
          ex.previousPerformance = {
            lastDate: latestSession.date,
            workoutName: latestSession.workoutName || "Workout",
            sessionId: latestSession._id,
            sets: completedSets.map((s) => ({
              setNumber: s.setNumber,
              weight: s.weight || 0,
              reps: s.reps || 0,
              rir: s.rir !== undefined ? s.rir : null,
              assistedReps: s.assistedReps !== undefined ? s.assistedReps : null,
              setType: s.setType || "working",
            })),
            bestWeight: Math.max(0, ...completedSets.map((s) => s.weight || 0)),
            bestReps: Math.max(0, ...completedSets.map((s) => s.reps || 0)),
            totalVolumeKg: Math.round(completedSets.reduce((sum, s) => sum + (s.weight || 0) * (s.reps || 0), 0)),
          };

          ex.sets.forEach((set, idx) => {
            if (completedSets[idx]) {
              set.previousWeight = completedSets[idx].weight || 0;
              set.previousReps = completedSets[idx].reps || 0;
            } else if (pr) {
              set.previousWeight = pr.bestWeight || 0;
              set.previousReps = pr.bestReps || 0;
            }
          });
        } else if (pr) {
          ex.sets.forEach((set) => {
            set.previousWeight = pr.bestWeight || 0;
            set.previousReps = pr.bestReps || 0;
          });
        }
      } else if (pr) {
        ex.sets.forEach((set) => {
          set.previousWeight = pr.bestWeight || 0;
          set.previousReps = pr.bestReps || 0;
        });
      }
    }
  }

  const session = await WorkoutSession.create({
    userId: req.user._id,
    workoutPlanId: workoutPlanId || null,
    date: todayStr,
    dayOfWeek: typeof dayOfWeek === "number" ? dayOfWeek : getDayOfWeek(todayStr),
    planDayName: planDayName || "",
    workoutName: workoutName || "Live Workout",
    status: "in_progress",
    startTime: new Date(),
    targetMuscles: targetMuscles || [],
    exercises: initialExercises,
    durationSeconds: 0,
    durationMinutes: 0,
    totalVolumeKg: 0,
    totalReps: 0,
    caloriesBurned: 0,
  });

  const exerciseMeta = await hydrateSessionProgressionMeta(
    req.user._id,
    session.exercises
  );

  return sendSuccess(
    res,
    { session, exerciseMeta, resumed: false },
    "Workout session started",
    201
  );
});

// @desc Live autosave for workout tracker (prevents progress loss)
// @route PUT /api/workouts/sessions/:id/live-save
const updateLiveSession = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Session not found or unauthorized", 404);
  }

  const { exercises, durationSeconds, notes, workoutName } = req.body;

  if (exercises !== undefined && Array.isArray(exercises)) {
    const exValidation = validateAndSanitizeExercisesPayload(exercises);
    if (!exValidation.valid) {
      return sendError(res, exValidation.errors[0] || "Invalid set values.", 400);
    }

    const existingMap = new Map();
    (session.exercises || []).forEach((ex) => {
      existingMap.set(ex.name?.toLowerCase().trim(), ex);
      if (ex.exerciseId) existingMap.set(ex.exerciseId.toString(), ex);
    });

    session.exercises = exValidation.exercises.map((newEx) => {
      const match =
        existingMap.get(newEx.exerciseId?.toString()) ||
        existingMap.get(newEx.name?.toLowerCase().trim());
      return {
        ...newEx,
        videoUrl: newEx.videoUrl || match?.videoUrl || "",
        videoUrlFemale: newEx.videoUrlFemale || match?.videoUrlFemale || "",
        gifUrl: newEx.gifUrl || match?.gifUrl || "",
        thumbnailUrl: newEx.thumbnailUrl || match?.thumbnailUrl || "",
        images: (newEx.images && newEx.images.length > 0) ? newEx.images : (match?.images || []),
        mediaType: newEx.mediaType || match?.mediaType || (newEx.videoUrl ? "video" : newEx.gifUrl ? "gif" : "text_only"),
        instructions: (newEx.instructions && newEx.instructions.length > 0) ? newEx.instructions : (match?.instructions || []),
        equipment: newEx.equipment || match?.equipment || "",
        category: newEx.category || match?.category || "",
        difficulty: newEx.difficulty || match?.difficulty || "",
      };
    });
  }

  if (durationSeconds !== undefined) {
    session.durationSeconds = durationSeconds;
    session.durationMinutes = Math.round(durationSeconds / 60);
  }
  if (notes !== undefined) session.notes = notes;
  if (workoutName !== undefined) session.workoutName = workoutName;

  await session.save();
  const exerciseMeta = await hydrateSessionProgressionMeta(
    req.user._id,
    session.exercises
  );
  return sendSuccess(res, { session, exerciseMeta }, "Session progress saved");
});

// @desc Finish and finalize a workout session with automatic PR detection & rewards
// @route POST /api/workouts/sessions/:id/finish
const finishWorkoutSession = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Session not found or unauthorized", 404);
  }

  const {
    exercises,
    durationSeconds,
    notes,
    rpe,
    visibility,
    plannedWeightChanges,
  } = req.body;

  if (exercises !== undefined) {
    const exValidation = validateAndSanitizeExercisesPayload(exercises);
    if (!exValidation.valid) {
      return sendError(res, exValidation.errors[0] || "Invalid set values.", 400);
    }
    session.exercises = exValidation.exercises;
  }
  if (notes !== undefined) session.notes = notes;
  if (rpe !== undefined) session.rpe = rpe;
  if (visibility !== undefined) session.visibility = visibility;

  const finalDurationSeconds =
    durationSeconds !== undefined
      ? durationSeconds
      : session.startTime
      ? Math.round((Date.now() - new Date(session.startTime).getTime()) / 1000)
      : 0;

  session.durationSeconds = finalDurationSeconds;
  session.durationMinutes = Math.max(1, Math.round(finalDurationSeconds / 60));
  session.endTime = new Date();
  session.status = "completed";

  const commitResult = await finalizeCompletedWorkoutSession({
    user: req.user,
    session,
    plannedWeightChanges: Array.isArray(plannedWeightChanges) ? plannedWeightChanges : [],
  });

  return sendSuccess(
    res,
    {
      session: commitResult.session,
      createdIntentions: commitResult.createdIntentions,
      summary: {
        durationMinutes: commitResult.session.durationMinutes,
        durationSeconds: commitResult.session.durationSeconds,
        totalVolumeKg: commitResult.session.totalVolumeKg,
        totalReps: commitResult.session.totalReps,
        caloriesBurned: commitResult.session.caloriesBurned,
        targetMuscles: commitResult.session.targetMuscles,
        newPersonalRecords: commitResult.newPersonalRecords,
      },
    },
    "Workout completed! Great effort!"
  );
});

// @desc Cancel an in-progress workout session
// @route POST /api/workouts/sessions/:id/cancel
const cancelWorkoutSession = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Session not found", 404);
  }

  // Delete session if it was never completed
  if (session.status === "in_progress" || session.status === "planned") {
    await WorkoutSession.findByIdAndDelete(session._id);
    return sendSuccess(res, null, "Workout session cancelled");
  }

  return sendError(res, "Cannot cancel an already completed workout session", 400);
});

// @desc Share completed workout session to squad feed with caption
// @route POST /api/workouts/sessions/:id/share
const shareWorkoutToFeed = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Session not found", 404);
  }

  const { caption } = req.body;

  const memberships = await Membership.find({
    userId: req.user._id,
    status: "active",
  }).lean();

  if (!memberships || memberships.length === 0) {
    return sendError(res, "You are not an active member of any squad to share with.", 400);
  }

  // Post FeedEvent to all squads
  for (const m of memberships) {
    await FeedEvent.create({
      groupId: m.groupId,
      userId: req.user._id,
      type: "workout_completed",
      title: `${req.user.name} finished ${session.workoutName || "a workout"}`,
      dateKey: session.date,
      dedupeKey: `workout_${session._id}_${m.groupId}`,
      meta: {
        sessionId: session._id,
        workoutName: session.workoutName,
        durationMinutes: session.durationMinutes,
        totalVolumeKg: session.totalVolumeKg,
        totalReps: session.totalReps,
        caloriesBurned: session.caloriesBurned,
        targetMuscles: session.targetMuscles,
        caption: caption || "",
      },
    }).catch(() => {});
  }

  session.sharedToFeed = true;
  await session.save();

  return sendSuccess(res, { session }, "Workout shared to your squad!");
});

// ==========================================
// 5. WORKOUT HISTORY & ANALYTICS
// ==========================================

// @desc Get workout history with date, search, muscle, and plan filters
// @route GET /api/workouts/sessions/history
const getWorkoutHistory = asyncHandler(async (req, res) => {
  const { startDate, endDate, timeRange, search, muscle, planId, page = 1, limit = 20 } = req.query;

  const query = {
    userId: req.user._id,
    status: { $in: ["completed", "rest"] },
  };

  const todayStr = getLocalDateString(new Date(), req.user.timezone);

  if (timeRange === "week") {
    const { weekStart, weekEnd } = getISOWeekDetails(todayStr);
    query.date = { $gte: weekStart, $lte: weekEnd };
  } else if (timeRange === "month") {
    const monthStart = todayStr.slice(0, 7) + "-01";
    query.date = { $gte: monthStart, $lte: todayStr };
  } else if (startDate && endDate) {
    query.date = { $gte: startDate, $lte: endDate };
  } else if (startDate) {
    query.date = { $gte: startDate };
  } else if (endDate) {
    query.date = { $lte: endDate };
  }

  const andConditions = [];

  if (search && search.trim()) {
    const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    andConditions.push({
      $or: [
        { workoutName: { $regex: escaped, $options: "i" } },
        { "exercises.name": { $regex: escaped, $options: "i" } },
        { notes: { $regex: escaped, $options: "i" } },
      ],
    });
  }

  if (muscle && muscle !== "All") {
    andConditions.push({
      $or: [
        { targetMuscles: muscle },
        { "exercises.primaryMuscle": muscle },
      ],
    });
  }

  if (andConditions.length > 0) {
    query.$and = andConditions;
  }

  if (planId && mongoose.Types.ObjectId.isValid(planId)) {
    query.workoutPlanId = planId;
  }

  const skip = (Number(page) - 1) * Number(limit);
  const total = await WorkoutSession.countDocuments(query);
  const sessions = await WorkoutSession.find(query)
    .populate("workoutPlanId", "name")
    .populate("submittedByUserId", "name profileImage")
    .sort({ date: -1, createdAt: -1 })
    .skip(skip)
    .limit(Number(limit))
    .lean();

  return sendSuccess(res, {
    sessions,
    pagination: {
      page: Number(page),
      limit: Number(limit),
      total,
      pages: Math.ceil(total / Number(limit)),
    },
  });
});

// @desc Get user's completed workout sessions for smart plan creation
// @route GET /api/workouts/sessions/completed-list
const getCompletedWorkoutSessions = asyncHandler(async (req, res) => {
  const sessions = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
  })
    .sort({ date: -1, createdAt: -1 })
    .limit(50)
    .lean();

  const list = sessions.map((s) => ({
    _id: s._id,
    workoutName: s.workoutName || "Workout",
    date: s.date,
    durationMinutes: s.durationMinutes || 0,
    totalVolumeKg: s.totalVolumeKg || 0,
    totalReps: s.totalReps || 0,
    targetMuscles: s.targetMuscles || [],
    exerciseCount: (s.exercises || []).length,
    exercises: (s.exercises || []).map((e) => ({
      exerciseId: e.exerciseId || null,
      name: e.name,
      primaryMuscle: e.primaryMuscle || "",
      setsCount: (e.sets || []).length,
      bestWeight: Math.max(0, ...(e.sets || []).map((set) => set.weight || 0)),
      sampleReps: (e.sets || [])[0]?.reps || 10,
    })),
  }));

  return sendSuccess(res, { sessions: list, count: list.length });
});

// @desc Get single workout session detail
// @route GET /api/workouts/sessions/:id
const getWorkoutSessionById = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  })
    .populate("submittedByUserId", "name profileImage")
    .lean();

  if (!session) {
    return sendError(res, "Workout session not found", 404);
  }

  return sendSuccess(res, { session });
});

// @desc Get comprehensive workout analytics (Volume, Frequency, Muscle breakdown)
// @route GET /api/workouts/analytics
const getWorkoutAnalytics = asyncHandler(async (req, res) => {
  const todayStr = getLocalDateString(new Date(), req.user.timezone);
  const past60DaysStr = addDaysToDateString(todayStr, -60);

  const completedSessions = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
    date: { $gte: past60DaysStr },
  })
    .sort({ date: 1 })
    .lean();

  // 1. Weekly volume trend (past 8 weeks)
  const weeklyVolumeMap = {};
  completedSessions.forEach((s) => {
    const { weekStart } = getISOWeekDetails(s.date);
    if (!weeklyVolumeMap[weekStart]) {
      weeklyVolumeMap[weekStart] = { week: weekStart, volumeKg: 0, count: 0, durationMinutes: 0 };
    }
    weeklyVolumeMap[weekStart].volumeKg += s.totalVolumeKg || 0;
    weeklyVolumeMap[weekStart].count += 1;
    weeklyVolumeMap[weekStart].durationMinutes += s.durationMinutes || 0;
  });

  const volumeTrend = Object.values(weeklyVolumeMap).sort((a, b) => a.week.localeCompare(b.week));

  // 2. Muscle group frequency breakdown
  const muscleDistribution = {};
  completedSessions.forEach((s) => {
    (s.targetMuscles || []).forEach((muscle) => {
      muscleDistribution[muscle] = (muscleDistribution[muscle] || 0) + 1;
    });
  });

  const muscleBreakdown = Object.entries(muscleDistribution).map(([muscle, count]) => ({
    muscle,
    count,
  }));

  // 3. Overall Totals (60d summary + all-time totals)
  const totalWorkouts = completedSessions.length;
  const totalVolume = completedSessions.reduce((acc, s) => acc + (s.totalVolumeKg || 0), 0);
  const totalDuration = completedSessions.reduce((acc, s) => acc + (s.durationMinutes || 0), 0);
  const avgDuration = totalWorkouts > 0 ? Math.round(totalDuration / totalWorkouts) : 0;

  const allCompletedSessions = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
  })
    .select("totalVolumeKg durationMinutes exercises")
    .lean();

  let allTimeVolumeKg = 0;
  let allTimeDurationMinutes = 0;
  allCompletedSessions.forEach((s) => {
    allTimeDurationMinutes += s.durationMinutes || 0;
    if (s.totalVolumeKg && s.totalVolumeKg > 0) {
      allTimeVolumeKg += s.totalVolumeKg;
    } else if (Array.isArray(s.exercises)) {
      let computedVol = 0;
      s.exercises.forEach((ex) => {
        (ex.sets || []).forEach((st) => {
          if (st.completed !== false) {
            computedVol += (Number(st.weight) || 0) * (Number(st.reps) || 0);
          }
        });
      });
      allTimeVolumeKg += Math.round(computedVol);
    }
  });

  return sendSuccess(res, {
    volumeTrend,
    muscleBreakdown,
    summary: {
      totalWorkouts,
      totalVolumeKg: totalVolume,
      totalDurationMinutes: totalDuration,
      avgDurationMinutes: avgDuration,
    },
    allTime: {
      totalWorkouts: allCompletedSessions.length,
      totalVolumeKg: Math.round(allTimeVolumeKg),
      totalDurationMinutes: allTimeDurationMinutes,
    },
  });
});

// @desc Get exercise-wise strength progression across time ranges
// @route GET /api/workouts/analytics/strength-progression
const getStrengthProgression = asyncHandler(async (req, res) => {
  const { exerciseId, exerciseName, identifier, timeRange = "90d" } = req.query;
  const todayStr = getLocalDateString(new Date(), req.user.timezone);

  // 1. Fetch all completed sessions for user to extract user exercises list & calculate progression
  const allCompletedSessions = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
  })
    .sort({ date: -1, endTime: -1, createdAt: -1 })
    .lean();

  // 2. Build unique list of exercises user has ever logged with completed sets
  const userExercisesMap = new Map();
  allCompletedSessions.forEach((session) => {
    (session.exercises || []).forEach((ex) => {
      const validSets = (ex.sets || []).filter(
        (s) => s.completed !== false && ((s.weight || 0) > 0 || (s.reps || 0) > 0)
      );
      if (validSets.length > 0 && ex.name) {
        const key = ex.name.toLowerCase().trim();
        if (!userExercisesMap.has(key)) {
          userExercisesMap.set(key, {
            id: ex.exerciseId ? ex.exerciseId.toString() : null,
            name: ex.name,
            primaryMuscle: ex.primaryMuscle || "Full Body",
            sessionCount: 1,
            lastTrainedDate: session.date,
          });
        } else {
          const entry = userExercisesMap.get(key);
          entry.sessionCount += 1;
        }
      }
    });
  });

  const userExercises = Array.from(userExercisesMap.values()).sort(
    (a, b) => b.sessionCount - a.sessionCount || b.lastTrainedDate.localeCompare(a.lastTrainedDate)
  );

  // 3. Determine target exercise
  const targetId =
    identifier ||
    exerciseId ||
    exerciseName ||
    (userExercises.length > 0 ? userExercises[0].name : "Barbell Bench Press");

  // 4. Resolve exercise and aliases
  const { exerciseDoc, queryNames } = await resolveExerciseAndAliases(targetId);

  // 5. Date filter calculation based on timeRange
  let startDateStr = null;
  if (timeRange === "7d") startDateStr = addDaysToDateString(todayStr, -7);
  else if (timeRange === "30d") startDateStr = addDaysToDateString(todayStr, -30);
  else if (timeRange === "90d" || timeRange === "3m") startDateStr = addDaysToDateString(todayStr, -90);
  else if (timeRange === "180d" || timeRange === "6m") startDateStr = addDaysToDateString(todayStr, -180);
  else if (timeRange === "365d" || timeRange === "1y") startDateStr = addDaysToDateString(todayStr, -365);
  // 'all' leaves startDateStr = null

  // Chronological progression data points
  const rawPoints = [];
  let allTimeMaxWeight = 0;
  let allTimeBestSet = null;

  // Process all sessions chronologically for accurate PR / previous best tracking
  const chronologicalSessions = [...allCompletedSessions].reverse();

  chronologicalSessions.forEach((s) => {
    const ex = (s.exercises || []).find((e) => {
      if (exerciseDoc?._id && e.exerciseId && e.exerciseId.toString() === exerciseDoc._id.toString()) return true;
      const eName = (e.name || "").toLowerCase().trim();
      return queryNames.some((qn) => qn.toLowerCase().trim() === eName);
    });

    if (!ex) return;

    const completedSets = (ex.sets || []).filter(
      (st) => st.completed !== false && ((st.weight || 0) > 0 || (st.reps || 0) > 0)
    );
    if (completedSets.length === 0) return;

    const maxWeight = Math.max(0, ...completedSets.map((st) => Number(st.weight) || 0));
    const totalVolume = completedSets.reduce(
      (sum, st) => sum + (Number(st.weight) || 0) * (Number(st.reps) || 0),
      0
    );
    const totalReps = completedSets.reduce((sum, st) => sum + (Number(st.reps) || 0), 0);

    // Find best set (highest weight; ties broken by reps)
    const sortedSets = [...completedSets].sort((a, b) => {
      const wDiff = (Number(b.weight) || 0) - (Number(a.weight) || 0);
      if (wDiff !== 0) return wDiff;
      return (Number(b.reps) || 0) - (Number(a.reps) || 0);
    });
    const bestSet = sortedSets[0] || { weight: 0, reps: 0 };
    const est1RM = Math.round((bestSet.weight || 0) * (1 + (bestSet.reps || 0) / 30) * 10) / 10;

    const point = {
      date: s.date,
      sessionId: s._id,
      workoutName: s.workoutName || "Workout Session",
      maxWeight,
      totalVolume: Math.round(totalVolume),
      totalReps,
      setsCount: completedSets.length,
      bestSet: {
        weight: bestSet.weight,
        reps: bestSet.reps,
      },
      estimated1RM: est1RM,
      sets: completedSets.map((st) => ({
        setNumber: st.setNumber,
        weight: st.weight,
        reps: st.reps,
        isPR: Boolean(st.isPR),
      })),
    };

    if (maxWeight > allTimeMaxWeight) {
      allTimeMaxWeight = maxWeight;
      allTimeBestSet = { ...bestSet, date: s.date };
    }

    rawPoints.push(point);
  });

  // Filter points within selected time range
  const progression = rawPoints.filter((pt) => {
    if (startDateStr && pt.date < startDateStr) return false;
    return true;
  });

  // Calculate Personal Record and Previous Best
  const canonicalName = exerciseDoc?.name || targetId;
  const prDoc = await PersonalRecord.findOne({
    userId: req.user._id,
    $or: [
      ...(exerciseDoc?._id ? [{ exerciseId: exerciseDoc._id }] : []),
      { exerciseName: new RegExp(`^${canonicalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
    ],
  }).lean();

  const currentPRWeight = prDoc?.bestWeight || allTimeMaxWeight;
  const currentPRReps = prDoc?.bestReps || allTimeBestSet?.reps || 0;

  // Find previous best weight prior to current PR session
  let previousBestWeight = 0;
  let previousBestReps = 0;
  for (let i = rawPoints.length - 1; i >= 0; i--) {
    const pt = rawPoints[i];
    if (pt.maxWeight < currentPRWeight && pt.maxWeight > previousBestWeight) {
      previousBestWeight = pt.maxWeight;
      previousBestReps = pt.bestSet?.reps || 0;
    }
  }
  if (previousBestWeight === 0 && rawPoints.length > 1) {
    previousBestWeight = rawPoints[rawPoints.length - 2].maxWeight;
    previousBestReps = rawPoints[rawPoints.length - 2].bestSet?.reps || 0;
  }

  // Range stats
  const periodMaxWeight = progression.length > 0 ? Math.max(...progression.map((p) => p.maxWeight)) : 0;
  const periodTotalVolume = progression.reduce((sum, p) => sum + p.totalVolume, 0);
  const periodTotalSets = progression.reduce((sum, p) => sum + p.setsCount, 0);

  const firstPoint = progression[0];
  const lastPoint = progression[progression.length - 1];
  const weightChange = firstPoint && lastPoint ? Math.round((lastPoint.maxWeight - firstPoint.maxWeight) * 10) / 10 : 0;
  const weightChangePercent =
    firstPoint && firstPoint.maxWeight > 0
      ? Math.round((weightChange / firstPoint.maxWeight) * 1000) / 10
      : 0;

  return sendSuccess(res, {
    exercise: {
      id: exerciseDoc?._id || null,
      name: canonicalName,
      primaryMuscle:
        exerciseDoc?.primaryMuscle ||
        userExercises.find((e) => e.name.toLowerCase() === targetId.toLowerCase())?.primaryMuscle ||
        "Full Body",
      equipment: exerciseDoc?.equipment || "",
    },
    timeRange,
    progression,
    stats: {
      currentPR: {
        weight: currentPRWeight,
        reps: currentPRReps,
        estimated1RM: prDoc?.estimatedOneRepMax || Math.round(currentPRWeight * (1 + currentPRReps / 30) * 10) / 10,
        date: prDoc?.achievedAt ? getLocalDateString(prDoc.achievedAt, req.user.timezone) : allTimeBestSet?.date || null,
      },
      previousBest: {
        weight: previousBestWeight,
        reps: previousBestReps,
      },
      maxWeight: periodMaxWeight,
      totalVolume: periodTotalVolume,
      totalSets: periodTotalSets,
      weightChange,
      weightChangePercent,
      totalSessionsInRange: progression.length,
    },
    userExercises,
  });
});

// @desc Get interactive body map data (Volume and sets per muscle group across 14 muscle groups)
// @route GET /api/workouts/analytics/muscle-map
const getMuscleMapData = asyncHandler(async (req, res) => {
  const { timeRange = "7d" } = req.query;
  const todayStr = getLocalDateString(new Date(), req.user.timezone);

  let filterDateStr = addDaysToDateString(todayStr, -7);
  if (timeRange === "30d") filterDateStr = addDaysToDateString(todayStr, -30);
  else if (timeRange === "90d" || timeRange === "3m") filterDateStr = addDaysToDateString(todayStr, -90);
  else if (timeRange === "all") filterDateStr = null;

  const sessions = await WorkoutSession.find({
    userId: req.user._id,
    status: "completed",
    ...(filterDateStr ? { date: { $gte: filterDateStr } } : {}),
  })
    .sort({ date: -1 })
    .lean();

  const CANONICAL_MUSCLES = [
    "Chest",
    "Shoulders",
    "Biceps",
    "Triceps",
    "Forearms",
    "Abs",
    "Obliques",
    "Upper Back",
    "Lower Back",
    "Lats",
    "Glutes",
    "Quadriceps",
    "Hamstrings",
    "Calves",
  ];

  const mapData = {};
  CANONICAL_MUSCLES.forEach((m) => {
    mapData[m] = {
      muscle: m,
      setsCount: 0,
      volumeKg: 0,
      workoutCount: 0,
      workoutIds: new Set(),
      lastTrainedDate: null,
      trainedRecently: false, // in past 48h
      intensityLevel: 0, // 0 = None, 1 = Light, 2 = Moderate, 3 = Intense
      recentExercisesMap: new Map(),
      weeklySetsMap: {},
    };
  });

  const MUSCLE_MAPPER = {
    chest: ["Chest"],
    pectorals: ["Chest"],
    "pectoralis major": ["Chest"],
    shoulders: ["Shoulders"],
    delts: ["Shoulders"],
    deltoids: ["Shoulders"],
    biceps: ["Biceps"],
    "biceps brachii": ["Biceps"],
    triceps: ["Triceps"],
    "triceps brachii": ["Triceps"],
    forearms: ["Forearms"],
    wrists: ["Forearms"],
    abs: ["Abs"],
    abdominals: ["Abs"],
    core: ["Abs"],
    waist: ["Abs"],
    obliques: ["Obliques"],
    "upper back": ["Upper Back"],
    traps: ["Upper Back"],
    trapezius: ["Upper Back"],
    rhomboids: ["Upper Back"],
    back: ["Upper Back", "Lats"],
    lats: ["Lats"],
    "latissimus dorsi": ["Lats"],
    "lower back": ["Lower Back"],
    "erector spinae": ["Lower Back"],
    spine: ["Lower Back"],
    glutes: ["Glutes"],
    "gluteus maximus": ["Glutes"],
    "gluteus medius": ["Glutes"],
    quads: ["Quadriceps"],
    quadriceps: ["Quadriceps"],
    legs: ["Quadriceps", "Hamstrings", "Calves"],
    "upper legs": ["Quadriceps", "Hamstrings"],
    hamstrings: ["Hamstrings"],
    "biceps femoris": ["Hamstrings"],
    calves: ["Calves"],
    gastrocnemius: ["Calves"],
    soleus: ["Calves"],
    "lower legs": ["Calves"],
    "full body": ["Chest", "Upper Back", "Quadriceps"],
  };

  const normalizeToCanonical = (rawMuscle) => {
    if (!rawMuscle) return ["Full Body"];
    const key = rawMuscle.toLowerCase().trim();
    return MUSCLE_MAPPER[key] || [rawMuscle];
  };

  const past2DaysStr = addDaysToDateString(todayStr, -2);

  sessions.forEach((s) => {
    const isVeryRecent = s.date >= past2DaysStr;
    const { weekStart } = getISOWeekDetails(s.date);

    (s.exercises || []).forEach((ex) => {
      const canonicalList = normalizeToCanonical(ex.primaryMuscle);
      const completedSets = (ex.sets || []).filter(
        (st) => st.completed !== false && ((st.weight || 0) > 0 || (st.reps || 0) > 0)
      );
      if (completedSets.length === 0) return;

      const setVolume = completedSets.reduce(
        (sum, st) => sum + (Number(st.weight) || 0) * (Number(st.reps) || 0),
        0
      );
      const maxWeight = Math.max(0, ...completedSets.map((st) => Number(st.weight) || 0));

      canonicalList.forEach((muscle) => {
        if (!mapData[muscle]) return;

        mapData[muscle].setsCount += completedSets.length;
        mapData[muscle].volumeKg += Math.round(setVolume);
        mapData[muscle].workoutIds.add(s._id.toString());

        if (!mapData[muscle].lastTrainedDate || s.date > mapData[muscle].lastTrainedDate) {
          mapData[muscle].lastTrainedDate = s.date;
        }

        if (isVeryRecent) {
          mapData[muscle].trainedRecently = true;
        }

        // Exercises breakdown for this muscle
        const exName = ex.name;
        if (!mapData[muscle].recentExercisesMap.has(exName)) {
          mapData[muscle].recentExercisesMap.set(exName, {
            name: exName,
            setsCount: completedSets.length,
            maxWeight,
            totalVolume: Math.round(setVolume),
            lastDate: s.date,
          });
        } else {
          const exEntry = mapData[muscle].recentExercisesMap.get(exName);
          exEntry.setsCount += completedSets.length;
          exEntry.maxWeight = Math.max(exEntry.maxWeight, maxWeight);
          exEntry.totalVolume += Math.round(setVolume);
          if (s.date > exEntry.lastDate) exEntry.lastDate = s.date;
        }

        // Weekly trend
        mapData[muscle].weeklySetsMap[weekStart] =
          (mapData[muscle].weeklySetsMap[weekStart] || 0) + completedSets.length;
      });
    });
  });

  // Calculate intensity levels and finalize structure
  const result = CANONICAL_MUSCLES.map((muscleName) => {
    const item = mapData[muscleName];
    const sets = item.setsCount;
    let intensityLevel = 0;
    if (sets >= 10) intensityLevel = 3; // Intense
    else if (sets >= 5) intensityLevel = 2; // Moderate
    else if (sets >= 1) intensityLevel = 1; // Light

    const recentExercises = Array.from(item.recentExercisesMap.values())
      .sort((a, b) => b.setsCount - a.setsCount)
      .slice(0, 5);

    const historyTrend = Object.entries(item.weeklySetsMap)
      .map(([week, count]) => ({ week, sets: count }))
      .sort((a, b) => a.week.localeCompare(b.week));

    return {
      muscle: item.muscle,
      setsCount: item.setsCount,
      volumeKg: item.volumeKg,
      workoutCount: item.workoutIds.size,
      lastTrainedDate: item.lastTrainedDate,
      trainedRecently: item.trainedRecently,
      intensityLevel,
      recentExercises,
      historyTrend,
    };
  });

  return sendSuccess(res, {
    timeRange,
    muscleMap: result,
    totalMusclesTrained: result.filter((m) => m.setsCount > 0).length,
  });
});

// @desc Get complete calendar fitness activity heatmap (52 weeks, daily streaks, volume, intensity)
// @route GET /api/workouts/analytics/activity-heatmap
const getActivityHeatmap = asyncHandler(async (req, res) => {
  const { year: reqYear } = req.query;
  const todayStr = getLocalDateString(new Date(), req.user.timezone);
  const currentYear = Number(todayStr.split("-")[0]);
  const targetYear = reqYear && reqYear !== "trailing" ? Number(reqYear) : currentYear;

  const isTrailing = reqYear === "trailing";
  let startDateStr = `${targetYear}-01-01`;
  let endDateStr = `${targetYear}-12-31`;

  if (isTrailing) {
    startDateStr = addDaysToDateString(todayStr, -364);
    endDateStr = todayStr;
  }

  // Fetch all sessions in date window
  const sessions = await WorkoutSession.find({
    userId: req.user._id,
    date: { $gte: startDateStr, $lte: endDateStr },
  })
    .sort({ date: 1 })
    .lean();

  // Index sessions by date
  const sessionMap = new Map();
  sessions.forEach((s) => {
    if (!sessionMap.has(s.date)) {
      sessionMap.set(s.date, [s]);
    } else {
      sessionMap.get(s.date).push(s);
    }
  });

  // Generate complete days array
  const days = [];
  let runnerStr = startDateStr;
  let totalActiveDays = 0;
  let totalWorkouts = 0;
  let totalYearVolume = 0;
  let totalYearMinutes = 0;

  // Day of week frequency tracker
  const weekdayCounts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };

  while (runnerStr <= endDateStr) {
    const daySessions = sessionMap.get(runnerStr) || [];
    const completedList = daySessions.filter((s) => s.status === "completed");
    const isRest = daySessions.some((s) => s.status === "rest");

    let level = 0;
    let workoutName = "";
    let durationMinutes = 0;
    let totalVolumeKg = 0;
    let exercisesCount = 0;
    let setsCount = 0;
    let targetMuscles = [];

    if (completedList.length > 0) {
      totalActiveDays++;
      totalWorkouts += completedList.length;

      const dayOfWeek = getDayOfWeek(runnerStr);
      weekdayCounts[dayOfWeek] += 1;

      workoutName = completedList.map((s) => s.workoutName || "Workout").join(", ");
      durationMinutes = completedList.reduce((sum, s) => sum + (s.durationMinutes || 0), 0);
      totalVolumeKg = completedList.reduce((sum, s) => sum + (s.totalVolumeKg || 0), 0);
      totalYearVolume += totalVolumeKg;
      totalYearMinutes += durationMinutes;

      completedList.forEach((s) => {
        exercisesCount += (s.exercises || []).length;
        (s.exercises || []).forEach((ex) => {
          setsCount += (ex.sets || []).filter((st) => st.completed !== false).length;
        });
        targetMuscles.push(...(s.targetMuscles || []));
      });

      targetMuscles = Array.from(new Set(targetMuscles));

      // Calculate intensity level: 1 (Light), 2 (Moderate), 3 (Solid), 4 (Intense)
      if (durationMinutes >= 75 || totalVolumeKg >= 12000) level = 4;
      else if (durationMinutes >= 50 || totalVolumeKg >= 6000) level = 3;
      else if (durationMinutes >= 30 || totalVolumeKg >= 2500) level = 2;
      else level = 1;
    } else if (isRest) {
      workoutName = "Rest Day";
      level = 0; // Distinct status
    }

    days.push({
      date: runnerStr,
      status: completedList.length > 0 ? "completed" : isRest ? "rest" : "none",
      level,
      workoutCount: completedList.length,
      workoutName,
      durationMinutes,
      totalVolumeKg: Math.round(totalVolumeKg),
      exercisesCount,
      setsCount,
      targetMuscles,
      isRest,
    });

    runnerStr = addDaysToDateString(runnerStr, 1);
  }

  // Calculate streaks
  let currentStreak = 0;
  let longestStreak = 0;
  let tempStreak = 0;

  // Compute longest streak across the generated days
  days.forEach((day) => {
    if (day.status === "completed") {
      tempStreak++;
      if (tempStreak > longestStreak) longestStreak = tempStreak;
    } else {
      tempStreak = 0;
    }
  });

  // Calculate current streak ending today or yesterday
  let checkDateStr = todayStr;
  const todayEntry = days.find((d) => d.date === checkDateStr);
  if (!todayEntry || todayEntry.status !== "completed") {
    // If today hasn't been completed yet, check if yesterday was active
    checkDateStr = addDaysToDateString(todayStr, -1);
  }

  while (true) {
    const entry = days.find((d) => d.date === checkDateStr);
    if (entry && entry.status === "completed") {
      currentStreak++;
      checkDateStr = addDaysToDateString(checkDateStr, -1);
    } else {
      break;
    }
  }

  const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  let maxDayCount = -1;
  let mostActiveDayOfWeek = "Monday";
  Object.entries(weekdayCounts).forEach(([dayNum, count]) => {
    if (count > maxDayCount) {
      maxDayCount = count;
      mostActiveDayOfWeek = WEEKDAY_NAMES[Number(dayNum)];
    }
  });

  return sendSuccess(res, {
    year: targetYear,
    startDate: startDateStr,
    endDate: endDateStr,
    days,
    stats: {
      totalActiveDays,
      totalWorkouts,
      currentStreak,
      longestStreak,
      totalVolumeKg: Math.round(totalYearVolume),
      totalMinutes: totalYearMinutes,
      mostActiveDayOfWeek: totalWorkouts > 0 ? mostActiveDayOfWeek : "None yet",
    },
  });
});

// @desc Get all personal records with history
// @route GET /api/workouts/records
const getPersonalRecords = asyncHandler(async (req, res) => {
  const records = await PersonalRecord.find({ userId: req.user._id })
    .sort({ bestWeight: -1, exerciseName: 1 })
    .lean();
  return sendSuccess(res, { records, total: records.length });
});

// @desc Backward-compatible quick attendance logger
// @route POST /api/workouts/attendance
const markAttendance = asyncHandler(async (req, res) => {
  const { status, workoutName } = req.body; // "completed" or "rest"
  const todayStr = getLocalDateString(new Date(), req.user.timezone);

  const session = await WorkoutSession.findOneAndUpdate(
    {
      userId: req.user._id,
      date: todayStr,
    },
    {
      $set: {
        status: status || "completed",
        workoutName: workoutName || (status === "rest" ? "Rest Day" : "Workout"),
      },
    },
    { upsert: true, new: true }
  );

  await syncWorkoutPointsAndNotify(req.user, todayStr, session);
  return sendSuccess(res, { session }, `Marked as ${status}`);
});

// @desc Backward-compatible session save/update (preserves existing POST /api/workouts/sessions)
const saveWorkoutSession = asyncHandler(async (req, res) => {
  const { workoutPlanId, date, workoutName, status, exercises, durationMinutes, notes } = req.body;
  const sessionDate = date || getLocalDateString(new Date(), req.user.timezone);

  let session = await WorkoutSession.findOne({
    userId: req.user._id,
    date: sessionDate,
  });

  if (session) {
    if (workoutPlanId) session.workoutPlanId = workoutPlanId;
    if (workoutName) session.workoutName = workoutName;
    if (status) session.status = status;
    if (exercises) session.exercises = exercises;
    if (durationMinutes !== undefined) {
      session.durationMinutes = durationMinutes;
      session.durationSeconds = durationMinutes * 60;
    }
    if (notes !== undefined) session.notes = notes;
    await session.save();
  } else {
    session = await WorkoutSession.create({
      userId: req.user._id,
      workoutPlanId: workoutPlanId || null,
      date: sessionDate,
      workoutName: workoutName || "Workout Session",
      status: status || "completed",
      exercises: exercises || [],
      durationMinutes: durationMinutes || 0,
      durationSeconds: (durationMinutes || 0) * 60,
      notes: notes || "",
    });
  }

  // Update PRs and sync habit points
  if (exercises && Array.isArray(exercises)) {
    for (const ex of exercises) {
      if (!ex.name || !ex.sets) continue;
      for (const set of ex.sets) {
        if (!set.completed) continue;
        const weight = Number(set.weight) || 0;
        const reps = Number(set.reps) || 0;
        const volume = weight * reps;
        const estimated1RM = calculateEstimated1RM(weight, reps);

        let pr = await PersonalRecord.findOne({
          userId: req.user._id,
          exerciseName: ex.name.trim(),
        });

        if (!pr) {
          await PersonalRecord.create({
            userId: req.user._id,
            exerciseName: ex.name.trim(),
            bestWeight: weight,
            bestReps: reps,
            bestVolume: volume,
            estimatedOneRepMax: estimated1RM,
            achievedAt: new Date(),
            sessionId: session._id,
          });
        } else {
          let updated = false;
          if (weight > pr.bestWeight) {
            pr.bestWeight = weight;
            updated = true;
          }
          if (reps > pr.bestReps) {
            pr.bestReps = reps;
            updated = true;
          }
          if (volume > pr.bestVolume) {
            pr.bestVolume = volume;
            updated = true;
          }
          if (estimated1RM > (pr.estimatedOneRepMax || 0)) {
            pr.estimatedOneRepMax = estimated1RM;
            updated = true;
          }
          if (updated) {
            pr.achievedAt = new Date();
            pr.sessionId = session._id;
            await pr.save();
          }
        }
      }
    }
  }

  await syncWorkoutPointsAndNotify(req.user, sessionDate, session);
  return sendSuccess(res, { session }, "Workout session saved successfully");
});

// @desc Edit and update a previously completed workout session
// @route PUT /api/workouts/sessions/:id
const updateCompletedWorkoutSession = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Workout session not found or unauthorized", 404);
  }

  const { workoutName, date, durationMinutes, notes, exercises } = req.body;

  if (workoutName !== undefined) session.workoutName = workoutName.trim() || session.workoutName;
  if (date !== undefined) session.date = date;
  if (notes !== undefined) session.notes = notes;
  if (durationMinutes !== undefined) {
    session.durationMinutes = Math.max(1, Number(durationMinutes) || 1);
    session.durationSeconds = session.durationMinutes * 60;
  }

  if (Array.isArray(exercises)) {
    const exValidation = validateAndSanitizeExercisesPayload(exercises);
    if (!exValidation.valid) {
      return sendError(res, exValidation.errors[0] || "Invalid set values.", 400);
    }

    // Sanitize exercises and recompute totals
    let totalVolumeKg = 0;
    let totalReps = 0;
    const trainedMusclesSet = new Set();

    const sanitizedExercises = exValidation.exercises.map((ex) => {
      const exName = (ex.name || "").trim() || "Exercise";
      const primaryMuscle = ex.primaryMuscle || "Full Body";
      trainedMusclesSet.add(primaryMuscle);

      const sets = (ex.sets || []).map((s, idx) => {
        const weight = Number(s.weight) || 0;
        const reps = Number(s.reps) || 0;
        const completed = s.completed !== false;

        if (completed) {
          totalVolumeKg += weight * reps;
          totalReps += reps;
        }

        return {
          setNumber: idx + 1,
          weight,
          reps,
          completed,
          rpe: s.rpe !== undefined && s.rpe !== null ? Number(s.rpe) : null,
          rir: s.rir !== undefined && s.rir !== null ? Number(s.rir) : null,
          assistedReps:
            s.assistedReps !== undefined && s.assistedReps !== null
              ? Number(s.assistedReps)
              : null,
          setType: s.setType === "warmup" ? "warmup" : "working",
          notes: s.notes || "",
          previousWeight: Number(s.previousWeight) || 0,
          previousReps: Number(s.previousReps) || 0,
          isPR: Boolean(s.isPR),
        };
      });

      return {
        exerciseId: ex.exerciseId && mongoose.Types.ObjectId.isValid(ex.exerciseId) ? ex.exerciseId : null,
        name: exName,
        primaryMuscle,
        notes: ex.notes || "",
        sets,
      };
    });

    session.exercises = sanitizedExercises;
    session.totalVolumeKg = Math.round(totalVolumeKg);
    session.totalReps = totalReps;
    session.targetMuscles = Array.from(trainedMusclesSet);
    session.caloriesBurned = calculateEstimatedCalories(
      session.durationMinutes,
      session.totalVolumeKg
    );
  }

  await session.save();

  // Recalculate streak in case date or session count changed
  await recalculateUserStreak(req.user._id).catch(() => {});

  return sendSuccess(res, { session }, "Workout session updated successfully");
});

// @desc Delete a completed workout session with data consistency checks
// @route DELETE /api/workouts/sessions/:id
const deleteCompletedWorkoutSession = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Workout session not found or unauthorized", 404);
  }

  // Safe deletion: remove session
  await WorkoutSession.findByIdAndDelete(session._id);

  // Clean up any PersonalRecord entries whose peak or history was registered by this session
  const prs = await PersonalRecord.find({
    userId: req.user._id,
    $or: [{ sessionId: session._id }, { "history.sessionId": session._id }],
  });

  for (const pr of prs) {
    pr.history = pr.history.filter(
      (h) => h.sessionId && h.sessionId.toString() !== session._id.toString()
    );

    if (pr.history.length > 0) {
      pr.bestWeight = Math.max(...pr.history.map((h) => h.weight || 0));
      pr.bestReps = Math.max(...pr.history.map((h) => h.reps || 0));
      pr.bestVolume = Math.max(...pr.history.map((h) => h.volume || 0));
      pr.estimatedOneRepMax = Math.max(...pr.history.map((h) => h.estimated1RM || 0));
      const latestHist = pr.history[pr.history.length - 1];
      pr.achievedAt = latestHist.achievedAt || new Date();
      pr.sessionId = latestHist.sessionId || null;
      await pr.save();
    } else {
      await PersonalRecord.findByIdAndDelete(pr._id);
    }
  }

  // Clean up any FeedEvent created for this session
  await FeedEvent.deleteMany({
    userId: req.user._id,
    "meta.sessionId": session._id,
  }).catch(() => {});

  // Recalculate streak
  await recalculateUserStreak(req.user._id).catch(() => {});

  return sendSuccess(res, null, "Workout session deleted successfully");
});

// @desc Backward-compatible PATCH /api/workouts/sessions/:id
const updateWorkoutSession = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid session ID format", 400);
  }

  const session = await WorkoutSession.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!session) {
    return sendError(res, "Session not found or unauthorized", 404);
  }

  const { status, exercises, durationMinutes, notes } = req.body;
  if (status) session.status = status;
  if (exercises) session.exercises = exercises;
  if (durationMinutes !== undefined) {
    session.durationMinutes = durationMinutes;
    session.durationSeconds = durationMinutes * 60;
  }
  if (notes !== undefined) session.notes = notes;

  await session.save();
  return sendSuccess(res, { session }, "Workout session updated");
});

// ==========================================
// 7. PROGRESSIVE OVERLOAD RULES & WEIGHT INTENTIONS
// ==========================================

// @desc Get per-exercise progression rule for current user
// @route GET /api/workouts/progression-rule/:identifier
const getExerciseProgressionRule = asyncHandler(async (req, res) => {
  const { identifier } = req.params;
  const { exerciseDoc } = await resolveExerciseAndAliases(identifier);
  const canonicalName = exerciseDoc?.name || decodeURIComponent(identifier).trim();
  const exKey = normalizeExerciseKey(canonicalName, exerciseDoc?._id);

  const customRule = await ExerciseProgressionRule.findOne({
    userId: req.user._id,
    exerciseKey: exKey,
  }).lean();

  const rule = customRule || DEFAULT_PROGRESSION_RULE;

  return sendSuccess(res, {
    exerciseKey: exKey,
    exerciseName: canonicalName,
    isCustom: Boolean(customRule),
    rule: {
      minReps: rule.minReps,
      maxReps: rule.maxReps,
      incrementKg: rule.incrementKg,
      targetRirMin: rule.targetRirMin,
    },
  });
});

// @desc Create or update user's progression rule for an exercise
// @route PUT /api/workouts/progression-rule/:identifier
const upsertExerciseProgressionRule = asyncHandler(async (req, res) => {
  const { identifier } = req.params;
  const { exerciseDoc } = await resolveExerciseAndAliases(identifier);
  const canonicalName =
    (req.body?.exerciseName || "").trim() ||
    exerciseDoc?.name ||
    decodeURIComponent(identifier).trim();
  const exKey = normalizeExerciseKey(canonicalName, exerciseDoc?._id);

  const minReps = Number(req.body?.minReps ?? DEFAULT_PROGRESSION_RULE.minReps);
  const maxReps = Number(req.body?.maxReps ?? DEFAULT_PROGRESSION_RULE.maxReps);
  const incrementKg = Number(req.body?.incrementKg ?? DEFAULT_PROGRESSION_RULE.incrementKg);
  const targetRirMin = Number(req.body?.targetRirMin ?? DEFAULT_PROGRESSION_RULE.targetRirMin);

  if (!Number.isInteger(minReps) || minReps < 1 || minReps > 50) {
    return sendError(res, "Minimum target reps must be between 1 and 50.", 400);
  }
  if (!Number.isInteger(maxReps) || maxReps < minReps || maxReps > 100) {
    return sendError(res, "Maximum target reps must be >= min reps and <= 100.", 400);
  }
  if (!Number.isFinite(incrementKg) || incrementKg < 0.25 || incrementKg > 50) {
    return sendError(res, "Weight increment must be between 0.25 kg and 50 kg.", 400);
  }
  if (!Number.isInteger(targetRirMin) || targetRirMin < 0 || targetRirMin > 5) {
    return sendError(res, "Target minimum RIR must be between 0 and 5.", 400);
  }

  const rule = await ExerciseProgressionRule.findOneAndUpdate(
    { userId: req.user._id, exerciseKey: exKey },
    {
      $set: {
        userId: req.user._id,
        exerciseId: exerciseDoc?._id || null,
        exerciseKey: exKey,
        exerciseName: canonicalName,
        minReps,
        maxReps,
        incrementKg,
        targetRirMin,
      },
    },
    { upsert: true, new: true }
  ).lean();

  return sendSuccess(res, {
    exerciseKey: exKey,
    exerciseName: canonicalName,
    isCustom: true,
    rule: {
      minReps: rule.minReps,
      maxReps: rule.maxReps,
      incrementKg: rule.incrementKg,
      targetRirMin: rule.targetRirMin,
    },
  });
});

// @desc Get user's next-workout weight progression intentions
// @route GET /api/workouts/intentions
const getProgressionIntentions = asyncHandler(async (req, res) => {
  const { status = "pending" } = req.query;
  const filter = { userId: req.user._id };
  if (status !== "all") {
    filter.status = status;
  }

  const intentions = await ProgressionIntention.find(filter)
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  return sendSuccess(res, { intentions });
});

// @desc Resolve (complete or dismiss) a pending next-workout weight intention
// @route POST /api/workouts/intentions/:id/resolve
const resolveProgressionIntention = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid intention ID format", 400);
  }

  const { action, appliedWeight, resolvedSessionId } = req.body || {};
  const nextStatus =
    action === "dismiss" || action === "dismissed" || action === "skip"
      ? "dismissed"
      : "completed";

  const intention = await ProgressionIntention.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });

  if (!intention) {
    return sendError(res, "Progression intention not found or unauthorized", 404);
  }

  if (intention.status !== "pending") {
    return sendSuccess(res, { intention }, "Intention already resolved");
  }

  intention.status = nextStatus;
  intention.resolvedAt = new Date();
  if (
    appliedWeight !== undefined &&
    appliedWeight !== null &&
    Number.isFinite(Number(appliedWeight)) &&
    Number(appliedWeight) >= 0
  ) {
    intention.appliedWeight = Number(appliedWeight);
  }
  if (resolvedSessionId && mongoose.Types.ObjectId.isValid(resolvedSessionId)) {
    intention.resolvedSessionId = resolvedSessionId;
  }

  await intention.save();
  return sendSuccess(res, { intention }, `Weight progression intention ${nextStatus}`);
});

module.exports = {
  // Exercises
  getExercises,
  getExerciseById,
  getExerciseFilters,
  toggleFavoriteExercise,
  createCustomExercise,
  getExercisePreviousPerformance,
  getExerciseHistory,
  // Progression Rules & Intentions
  getExerciseProgressionRule,
  upsertExerciseProgressionRule,
  getProgressionIntentions,
  resolveProgressionIntention,
  // Templates & Plans
  getTemplates,
  applyTemplate,
  getMyWorkoutPlans,
  createWorkoutPlan,
  updateWorkoutPlan,
  duplicateWorkoutPlan,
  activateWorkoutPlan,
  deleteWorkoutPlan,
  // Dashboard & Today
  getWorkoutDashboard,
  getTodayWorkout,
  getPreviousDayExercises,
  getSquadTodayWorkoutPlans,
  // Live Sessions
  getActiveSession,
  startWorkoutSession,
  updateLiveSession,
  finishWorkoutSession,
  cancelWorkoutSession,
  shareWorkoutToFeed,
  // History & Analytics
  getWorkoutHistory,
  getCompletedWorkoutSessions,
  getWorkoutSessionById,
  updateCompletedWorkoutSession,
  deleteCompletedWorkoutSession,
  getWorkoutAnalytics,
  getMuscleMapData,
  getStrengthProgression,
  getActivityHeatmap,
  getPersonalRecords,
  // Legacy
  saveWorkoutSession,
  updateWorkoutSession,
  markAttendance,
};
