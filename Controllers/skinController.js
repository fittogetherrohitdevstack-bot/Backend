const crypto = require("crypto");
const mongoose = require("mongoose");
const SkinProfile = require("../Modals/SkinProfile");
const SkinRoutine = require("../Modals/SkinRoutine");
const SkinDailyLog = require("../Modals/SkinDailyLog");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const {
  getLocalDateString,
  isValidDateString,
  addDaysToDateString,
  getRecentDays,
} = require("../Utils/date");
const {
  buildSnapshotForDate,
  mergeTodaySnapshot,
  computeSkinLogSummary,
  resolveCalendarDayStatus,
} = require("../Utils/skinSchedule");
const {
  generatePersonalizedSkinRoutine,
  askSkinAssistant,
} = require("../services/aiSkinService");
const { createImportedRoutinesBatch } = require("../Utils/careJsonImport");

const ALLOWED_ROUTINE_TYPES = new Set(["am", "pm", "weekly", "custom"]);
const ALLOWED_CATEGORIES = new Set([
  "cleanser",
  "toner",
  "serum",
  "treatment",
  "moisturizer",
  "sunscreen",
  "exfoliant",
  "mask",
  "eye_care",
  "lip_care",
  "other",
]);

const sanitizeStepsInput = (rawSteps = []) => {
  if (!Array.isArray(rawSteps)) {
    return { valid: false, error: "Steps must be an array." };
  }

  const seenNames = new Set();
  const seenIds = new Set();
  const sanitized = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i] || {};
    const name = String(s.name || "").trim();
    if (!name) {
      return { valid: false, error: `Step #${i + 1} must have a name.` };
    }
    const lowerName = name.toLowerCase();
    if (seenNames.has(lowerName)) {
      return {
        valid: false,
        error: `Duplicate step "${name}" in the same routine is not allowed.`,
      };
    }
    seenNames.add(lowerName);

    let stepId = String(s.stepId || "").trim() || crypto.randomUUID();
    if (seenIds.has(stepId)) {
      stepId = crypto.randomUUID();
    }
    seenIds.add(stepId);

    const frequency = ["daily", "weekdays", "custom"].includes(s.frequency)
      ? s.frequency
      : "daily";
    let weekdays = Array.isArray(s.weekdays)
      ? s.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      : [];
    if (frequency === "weekdays" && weekdays.length === 0) {
      weekdays = [1, 2, 3, 4, 5];
    } else if (frequency === "daily" && weekdays.length === 0) {
      weekdays = [0, 1, 2, 3, 4, 5, 6];
    }

    sanitized.push({
      stepId,
      order: Number.isFinite(Number(s.order)) ? Number(s.order) : i,
      name: name.slice(0, 100),
      description: String(s.description || "").trim().slice(0, 400),
      productName: String(s.productName || "").trim().slice(0, 140),
      category: ALLOWED_CATEGORIES.has(s.category) ? s.category : "other",
      scheduledTime: String(s.scheduledTime || "").trim().slice(0, 20),
      frequency,
      weekdays: Array.from(new Set(weekdays)),
      estimatedMinutes: Math.min(60, Math.max(1, Number(s.estimatedMinutes) || 2)),
      notes: String(s.notes || "").trim().slice(0, 300),
      whyIncluded: String(s.whyIncluded || "").trim().slice(0, 350),
      usageGuidance: String(s.usageGuidance || "").trim().slice(0, 350),
      isOptional: Boolean(s.isOptional),
      isActive: s.isActive !== false,
    });
  }

  return { valid: true, steps: sanitized };
};

/**
 * Resolves or safely initializes TODAY's SkinDailyLog from active routines without touching past logs.
 */
const ensureTodaySkinLog = async (userId, todayStr, timezone) => {
  const activeRoutines = await SkinRoutine.find({ userId, isActive: true })
    .sort({ order: 1, createdAt: 1 })
    .lean();

  let logDoc = await SkinDailyLog.findOne({ userId, date: todayStr });

  if (!logDoc) {
    const { routinesSnapshot, steps } = buildSnapshotForDate(activeRoutines, todayStr);
    const summary = computeSkinLogSummary(steps, { isPastDate: false });
    if (steps.length === 0) {
      return { log: null, summary, activeRoutines };
    }
    try {
      logDoc = await SkinDailyLog.create({
        userId,
        date: todayStr,
        timezoneUsed: timezone,
        routinesSnapshot,
        steps,
        summary,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        logDoc = await SkinDailyLog.findOne({ userId, date: todayStr });
      } else {
        throw err;
      }
    }
  } else {
    const merged = mergeTodaySnapshot(logDoc.toObject(), activeRoutines, todayStr);
    const summary = computeSkinLogSummary(merged.steps, { isPastDate: false });
    logDoc.routinesSnapshot = merged.routinesSnapshot;
    logDoc.steps = merged.steps;
    logDoc.summary = summary;
    await logDoc.save();
  }

  return {
    log: logDoc,
    summary: logDoc?.summary || computeSkinLogSummary([], { isPastDate: false }),
    activeRoutines,
  };
};

// ==========================================
// 1. SKIN PROFILE (ONBOARDING & SETTINGS)
// ==========================================

// @route GET /api/skin/profile
const getSkinProfile = asyncHandler(async (req, res) => {
  const profile = await SkinProfile.findOne({ userId: req.user._id }).lean();
  return sendSuccess(res, {
    profile: profile || {
      userId: req.user._id,
      skinType: "unsure",
      concerns: [],
      currentProducts: "",
      allergiesOrSensitivities: [],
      existingRoutineSummary: "",
      sunExposure: "unspecified",
      preferredDurationMinutes: 5,
      preferredStepCount: 4,
      budgetPreference: "unspecified",
      onboardingCompleted: false,
    },
    hasProfile: Boolean(profile),
  });
});

// @route PUT /api/skin/profile
const upsertSkinProfile = asyncHandler(async (req, res) => {
  const {
    skinType,
    concerns,
    currentProducts,
    allergiesOrSensitivities,
    existingRoutineSummary,
    sunExposure,
    preferredDurationMinutes,
    preferredStepCount,
    budgetPreference,
    onboardingCompleted,
  } = req.body || {};

  const update = {};
  if (
    skinType !== undefined &&
    ["oily", "dry", "combination", "normal", "sensitive", "unsure"].includes(skinType)
  ) {
    update.skinType = skinType;
  }
  if (Array.isArray(concerns)) {
    update.concerns = concerns
      .map((c) => String(c).trim())
      .filter(Boolean)
      .slice(0, 15);
  }
  if (currentProducts !== undefined) {
    update.currentProducts = String(currentProducts || "").trim().slice(0, 600);
  }
  if (Array.isArray(allergiesOrSensitivities)) {
    update.allergiesOrSensitivities = allergiesOrSensitivities
      .map((a) => String(a).trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  if (existingRoutineSummary !== undefined) {
    update.existingRoutineSummary = String(existingRoutineSummary || "").trim().slice(0, 600);
  }
  if (
    sunExposure !== undefined &&
    ["low", "moderate", "high", "unspecified"].includes(sunExposure)
  ) {
    update.sunExposure = sunExposure;
  }
  if (preferredDurationMinutes !== undefined) {
    update.preferredDurationMinutes = Math.min(
      60,
      Math.max(1, Number(preferredDurationMinutes) || 5)
    );
  }
  if (preferredStepCount !== undefined) {
    update.preferredStepCount = Math.min(
      12,
      Math.max(1, Number(preferredStepCount) || 4)
    );
  }
  if (
    budgetPreference !== undefined &&
    ["budget", "mid_range", "flexible", "unspecified"].includes(budgetPreference)
  ) {
    update.budgetPreference = budgetPreference;
  }
  if (onboardingCompleted !== undefined) {
    update.onboardingCompleted = Boolean(onboardingCompleted);
  } else {
    update.onboardingCompleted = true;
  }

  const profile = await SkinProfile.findOneAndUpdate(
    { userId: req.user._id },
    { $set: update },
    { upsert: true, returnDocument: "after", runValidators: true }
  ).lean();

  return sendSuccess(res, { profile }, "Skin profile saved");
});

// ==========================================
// 2. SKIN ROUTINE CRUD & STEP REORDERING
// ==========================================

// @route GET /api/skin/routines
const getRoutines = asyncHandler(async (req, res) => {
  const routines = await SkinRoutine.find({ userId: req.user._id })
    .sort({ order: 1, createdAt: 1 })
    .lean();
  return sendSuccess(res, { routines });
});

// @route POST /api/skin/routines
const createRoutine = asyncHandler(async (req, res) => {
  const { name, routineType, timeOfDay, description, isActive, steps } = req.body || {};
  const cleanName = String(name || "").trim();
  if (!cleanName) {
    return sendError(res, "Routine name is required.", 400);
  }
  const type = ALLOWED_ROUTINE_TYPES.has(routineType) ? routineType : "custom";

  const stepValidation = sanitizeStepsInput(steps || []);
  if (!stepValidation.valid) {
    return sendError(res, stepValidation.error, 400);
  }

  const count = await SkinRoutine.countDocuments({ userId: req.user._id });
  const routine = await SkinRoutine.create({
    userId: req.user._id,
    name: cleanName.slice(0, 100),
    routineType: type,
    timeOfDay: String(timeOfDay || (type === "am" ? "07:30" : type === "pm" ? "21:30" : "20:00")).trim(),
    description: String(description || "").trim().slice(0, 400),
    isActive: isActive !== false,
    source: "manual",
    order: count,
    steps: stepValidation.steps,
  });

  // Sync TODAY's snapshot only (never past dates)
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { routine }, "Skin routine created", 201);
});

// @route PUT /api/skin/routines/:id
const updateRoutine = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const routine = await SkinRoutine.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });
  if (!routine) {
    return sendError(res, "Routine not found or unauthorized", 404);
  }

  const { name, routineType, timeOfDay, description, isActive, steps } = req.body || {};

  if (name !== undefined) {
    const cleanName = String(name || "").trim();
    if (!cleanName) return sendError(res, "Routine name cannot be empty.", 400);
    routine.name = cleanName.slice(0, 100);
  }
  if (routineType !== undefined && ALLOWED_ROUTINE_TYPES.has(routineType)) {
    routine.routineType = routineType;
  }
  if (timeOfDay !== undefined) {
    routine.timeOfDay = String(timeOfDay || "").trim().slice(0, 20);
  }
  if (description !== undefined) {
    routine.description = String(description || "").trim().slice(0, 400);
  }
  if (isActive !== undefined) {
    routine.isActive = Boolean(isActive);
  }
  if (steps !== undefined) {
    const stepValidation = sanitizeStepsInput(steps);
    if (!stepValidation.valid) {
      return sendError(res, stepValidation.error, 400);
    }
    routine.steps = stepValidation.steps;
  }

  await routine.save();

  // Only merge into TODAY; past daily logs remain permanently frozen snapshots
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { routine }, "Skin routine updated");
});

// @route PATCH /api/skin/routines/:id/toggle-active
const toggleRoutineActive = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const routine = await SkinRoutine.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });
  if (!routine) {
    return sendError(res, "Routine not found or unauthorized", 404);
  }

  routine.isActive = !routine.isActive;
  await routine.save();

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(
    res,
    { routine },
    routine.isActive ? "Routine reactivated" : "Routine paused"
  );
});

// @route PUT /api/skin/routines/:id/reorder-steps
const reorderRoutineSteps = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const { stepIds } = req.body || {};
  if (!Array.isArray(stepIds) || stepIds.length === 0) {
    return sendError(res, "stepIds array is required.", 400);
  }

  const routine = await SkinRoutine.findOne({
    _id: req.params.id,
    userId: req.user._id,
  });
  if (!routine) {
    return sendError(res, "Routine not found or unauthorized", 404);
  }

  const orderMap = new Map(stepIds.map((id, idx) => [String(id), idx]));
  routine.steps.sort((a, b) => {
    const oA = orderMap.has(a.stepId) ? orderMap.get(a.stepId) : 9999 + (a.order || 0);
    const oB = orderMap.has(b.stepId) ? orderMap.get(b.stepId) : 9999 + (b.order || 0);
    return oA - oB;
  });
  routine.steps.forEach((s, idx) => {
    s.order = idx;
  });

  await routine.save();

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { routine }, "Steps reordered");
});

// @route DELETE /api/skin/routines/:id
const deleteRoutine = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const deleted = await SkinRoutine.findOneAndDelete({
    _id: req.params.id,
    userId: req.user._id,
  });
  if (!deleted) {
    return sendError(res, "Routine not found or unauthorized", 404);
  }

  // Only refresh today's pending steps; completed/skipped today and ALL historical snapshots stay preserved!
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { deletedId: deleted._id }, "Skin routine deleted");
});

// ==========================================
// 3. DAILY TRACKER & HISTORY SNAPSHOTS
// ==========================================

// @route GET /api/skin/day?date=YYYY-MM-DD
const getDailySkinLog = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const requestedDate = req.query.date ? String(req.query.date).trim() : todayStr;

  if (!isValidDateString(requestedDate)) {
    return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
  }

  // PAST DATES: Strictly read immutable preserved snapshot — never regenerate from current routines
  if (requestedDate < todayStr) {
    const pastLog = await SkinDailyLog.findOne({
      userId: req.user._id,
      date: requestedDate,
    }).lean();

    if (!pastLog) {
      return sendSuccess(res, {
        date: requestedDate,
        todayStr,
        isToday: false,
        isPastDate: true,
        log: null,
        summary: computeSkinLogSummary([], { isPastDate: true }),
        calendarStatus: "unscheduled",
      });
    }

    const summary = computeSkinLogSummary(pastLog.steps || [], { isPastDate: true });
    return sendSuccess(res, {
      date: requestedDate,
      todayStr,
      isToday: false,
      isPastDate: true,
      log: { ...pastLog, summary },
      summary,
      calendarStatus: resolveCalendarDayStatus(summary),
    });
  }

  // FUTURE DATES: Show projected schedule without writing a log yet
  if (requestedDate > todayStr) {
    const activeRoutines = await SkinRoutine.find({ userId: req.user._id, isActive: true })
      .sort({ order: 1, createdAt: 1 })
      .lean();
    const { routinesSnapshot, steps } = buildSnapshotForDate(activeRoutines, requestedDate);
    const summary = computeSkinLogSummary(steps, { isPastDate: false });
    return sendSuccess(res, {
      date: requestedDate,
      todayStr,
      isToday: false,
      isPastDate: false,
      isFutureDate: true,
      log: steps.length > 0 ? { date: requestedDate, routinesSnapshot, steps, notes: "", summary } : null,
      summary,
      calendarStatus: "future",
    });
  }

  // TODAY: Merge active routines safely while preserving existing completions & timestamps
  const { log, summary } = await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, {
    date: todayStr,
    todayStr,
    isToday: true,
    isPastDate: false,
    log,
    summary,
    calendarStatus: resolveCalendarDayStatus(summary),
  });
});

// @route POST /api/skin/day/step-status
const updateDailyStepStatus = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const { date, stepKey, status, skipReason } = req.body || {};

  const targetDate = date ? String(date).trim() : todayStr;
  if (!isValidDateString(targetDate)) {
    return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
  }
  if (targetDate > todayStr) {
    return sendError(res, "Cannot mark skincare steps completed for future dates.", 400);
  }
  if (!stepKey || typeof stepKey !== "string") {
    return sendError(res, "stepKey is required.", 400);
  }
  if (!["completed", "pending", "skipped"].includes(status)) {
    return sendError(res, "status must be completed, pending, or skipped.", 400);
  }

  // Ensure today's log exists before step mutation
  if (targetDate === todayStr) {
    await ensureTodaySkinLog(req.user._id, todayStr, timezone);
  }

  const now = new Date();
  const updateFields = {
    "steps.$.status": status,
  };

  if (status === "completed") {
    updateFields["steps.$.completedAt"] = now;
    updateFields["steps.$.skippedAt"] = null;
    updateFields["steps.$.skipReason"] = "";
  } else if (status === "skipped") {
    updateFields["steps.$.completedAt"] = null;
    updateFields["steps.$.skippedAt"] = now;
    updateFields["steps.$.skipReason"] = String(skipReason || "").trim().slice(0, 250);
  } else {
    updateFields["steps.$.completedAt"] = null;
    updateFields["steps.$.skippedAt"] = null;
    updateFields["steps.$.skipReason"] = "";
  }

  const updated = await SkinDailyLog.findOneAndUpdate(
    {
      userId: req.user._id,
      date: targetDate,
      "steps.stepKey": stepKey,
    },
    { $set: updateFields },
    { returnDocument: "after" }
  );

  if (!updated) {
    return sendError(res, "Daily skincare log or step not found for that date.", 404);
  }

  const summary = computeSkinLogSummary(updated.steps, {
    isPastDate: targetDate < todayStr,
  });
  updated.summary = summary;
  await updated.save();

  return sendSuccess(
    res,
    {
      log: updated,
      summary,
      calendarStatus: resolveCalendarDayStatus(summary),
    },
    status === "completed"
      ? "Skincare step completed!"
      : status === "skipped"
      ? "Step marked as skipped"
      : "Step unchecked"
  );
});

// @route POST /api/skin/day/routine-status
const updateDailyRoutineGroupStatus = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const { date, routineType, routineId, status, skipReason } = req.body || {};

  const targetDate = date ? String(date).trim() : todayStr;
  if (!isValidDateString(targetDate)) {
    return sendError(res, "Invalid date format.", 400);
  }
  if (targetDate > todayStr) {
    return sendError(res, "Cannot modify future dates.", 400);
  }
  if (!["completed", "pending", "skipped"].includes(status)) {
    return sendError(res, "status must be completed, pending, or skipped.", 400);
  }

  if (targetDate === todayStr) {
    await ensureTodaySkinLog(req.user._id, todayStr, timezone);
  }

  const logDoc = await SkinDailyLog.findOne({ userId: req.user._id, date: targetDate });
  if (!logDoc) {
    return sendError(res, "Daily log not found for that date.", 404);
  }

  const now = new Date();
  let matched = 0;
  for (const st of logDoc.steps) {
    const typeMatch = routineType ? (st.routineType || "custom") === routineType : true;
    const idMatch = routineId ? String(st.routineId) === String(routineId) : true;
    if (typeMatch && idMatch) {
      matched++;
      st.status = status;
      if (status === "completed") {
        st.completedAt = now;
        st.skippedAt = null;
        st.skipReason = "";
      } else if (status === "skipped") {
        st.completedAt = null;
        st.skippedAt = now;
        st.skipReason = String(skipReason || "").trim().slice(0, 250);
      } else {
        st.completedAt = null;
        st.skippedAt = null;
        st.skipReason = "";
      }
    }
  }

  if (matched === 0) {
    return sendError(res, "No matching routine steps found for that section.", 404);
  }

  const summary = computeSkinLogSummary(logDoc.steps, {
    isPastDate: targetDate < todayStr,
  });
  logDoc.summary = summary;
  await logDoc.save();

  return sendSuccess(
    res,
    {
      log: logDoc,
      summary,
      calendarStatus: resolveCalendarDayStatus(summary),
    },
    status === "completed"
      ? "Routine steps marked done!"
      : status === "skipped"
      ? "Routine marked skipped"
      : "Routine reset to pending"
  );
});

// @route PUT /api/skin/day/notes
const updateDailyNotes = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const { date, notes } = req.body || {};
  const targetDate = date ? String(date).trim() : todayStr;

  if (!isValidDateString(targetDate)) {
    return sendError(res, "Invalid date format.", 400);
  }

  const cleanNotes = String(notes || "").trim().slice(0, 1000);

  if (targetDate === todayStr) {
    await ensureTodaySkinLog(req.user._id, todayStr, timezone);
  }

  const updated = await SkinDailyLog.findOneAndUpdate(
    { userId: req.user._id, date: targetDate },
    {
      $set: { notes: cleanNotes },
      $setOnInsert: { timezoneUsed: timezone },
    },
    { upsert: true, returnDocument: "after" }
  );

  return sendSuccess(res, { log: updated }, "Daily skincare notes saved");
});

// ==========================================
// 4. MONTHLY CALENDAR & HISTORICAL OVERVIEW
// ==========================================

// @route GET /api/skin/history/calendar?month=YYYY-MM
const getCalendarMonthHistory = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const targetMonth =
    req.query.month && /^\d{4}-\d{2}$/.test(String(req.query.month))
      ? String(req.query.month)
      : todayStr.slice(0, 7);

  const [year, month] = targetMonth.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  // If requesting current month, make sure today's log snapshot is synced if active routines exist
  if (targetMonth === todayStr.slice(0, 7)) {
    await ensureTodaySkinLog(req.user._id, todayStr, timezone);
  }

  const logs = await SkinDailyLog.find({
    userId: req.user._id,
    date: { $regex: `^${targetMonth}-` },
  }).lean();

  const logByDate = new Map(logs.map((l) => [l.date, l]));
  const days = [];

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${targetMonth}-${String(d).padStart(2, "0")}`;
    const log = logByDate.get(dateStr);

    if (dateStr > todayStr) {
      days.push({
        date: dateStr,
        day: d,
        status: "future",
        overallPercent: 0,
        amPercent: 0,
        pmPercent: 0,
        totalCompleted: 0,
        totalScheduled: 0,
        hasLog: false,
      });
      continue;
    }

    if (!log) {
      days.push({
        date: dateStr,
        day: d,
        status: "unscheduled",
        overallPercent: 0,
        amPercent: 0,
        pmPercent: 0,
        totalCompleted: 0,
        totalScheduled: 0,
        hasLog: false,
      });
      continue;
    }

    const summary = computeSkinLogSummary(log.steps || [], {
      isPastDate: dateStr < todayStr,
    });

    days.push({
      date: dateStr,
      day: d,
      status: resolveCalendarDayStatus(summary),
      overallPercent: summary.overallPercent,
      amPercent: summary.amPercent,
      pmPercent: summary.pmPercent,
      totalCompleted: summary.totalCompleted,
      totalScheduled: summary.totalScheduled,
      totalSkipped: summary.totalSkipped,
      totalMissed: summary.totalMissed,
      hasLog: true,
      hasNotes: Boolean(log.notes && log.notes.trim()),
    });
  }

  return sendSuccess(res, {
    month: targetMonth,
    todayStr,
    days,
  });
});

// ==========================================
// 5. PROGRESS & CONSISTENCY ANALYTICS
// ==========================================

// @route GET /api/skin/analytics
const getSkinAnalytics = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);

  // Sync today's snapshot cleanly first
  const { summary: todaySummary } = await ensureTodaySkinLog(
    req.user._id,
    todayStr,
    timezone
  );

  const ninetyDaysAgo = addDaysToDateString(todayStr, -89);
  const logs = await SkinDailyLog.find({
    userId: req.user._id,
    date: { $gte: ninetyDaysAgo, $lte: todayStr },
  })
    .sort({ date: 1 })
    .lean();

  const logByDate = new Map(logs.map((l) => [l.date, l]));

  // Aggregate accurate step-level and scheduled-day metrics
  let totalCompletedSteps = 0;
  let scheduledDaysCount = 0;
  let amDaysCount = 0;
  let amPercentSum = 0;
  let pmDaysCount = 0;
  let pmPercentSum = 0;

  let weeklyScheduledCount = 0;
  let weeklyPercentSum = 0;
  let monthlyScheduledCount = 0;
  let monthlyPercentSum = 0;

  const sevenDaysSet = new Set(getRecentDays(7, timezone));
  const thirtyDaysSet = new Set(getRecentDays(30, timezone));
  const missedCounter = new Map();

  for (const l of logs) {
    const isPast = l.date < todayStr;
    const sum = computeSkinLogSummary(l.steps || [], { isPastDate: isPast });

    totalCompletedSteps += sum.totalCompleted;

    if (sum.hadScheduledRoutine) {
      scheduledDaysCount++;
      if (sevenDaysSet.has(l.date)) {
        weeklyScheduledCount++;
        weeklyPercentSum += sum.overallPercent;
      }
      if (thirtyDaysSet.has(l.date)) {
        monthlyScheduledCount++;
        monthlyPercentSum += sum.overallPercent;
      }
    }

    if (sum.amTotal > 0) {
      amDaysCount++;
      amPercentSum += sum.amPercent;
    }
    if (sum.pmTotal > 0) {
      pmDaysCount++;
      pmPercentSum += sum.pmPercent;
    }

    // Track most frequently missed steps on past dates (never falsely count unlogged today as missed!)
    if (isPast) {
      for (const st of l.steps || []) {
        if (st.status === "missed" || st.status === "pending") {
          const k = `${st.name} (${(st.routineType || "custom").toUpperCase()})`;
          missedCounter.set(k, (missedCounter.get(k) || 0) + 1);
        }
      }
    }
  }

  // Accurate Current & Best Streaks (unscheduled days do NOT break streaks!)
  let currentStreak = 0;
  const last90 = getRecentDays(90, timezone); // oldest -> today
  for (let i = last90.length - 1; i >= 0; i--) {
    const dStr = last90[i];
    const log = logByDate.get(dStr);

    if (!log) continue; // unscheduled / rest day does not break streak

    const sum = computeSkinLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
    if (!sum.hadScheduledRoutine) continue;

    if (sum.overallPercent >= 100) {
      currentStreak++;
    } else if (dStr === todayStr) {
      // Today still in progress — don't prematurely reset yesterday's active streak
      continue;
    } else {
      break;
    }
  }

  let bestStreak = 0;
  let running = 0;
  for (const dStr of last90) {
    const log = logByDate.get(dStr);
    if (!log) continue;
    const sum = computeSkinLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
    if (!sum.hadScheduledRoutine) continue;
    if (sum.overallPercent >= 100) {
      running++;
      if (running > bestStreak) bestStreak = running;
    } else if (dStr !== todayStr) {
      running = 0;
    }
  }

  const weeklyChart = getRecentDays(7, timezone).map((dStr) => {
    const log = logByDate.get(dStr);
    if (!log) {
      return { date: dStr, label: dStr.slice(5), overallPercent: null, amPercent: null, pmPercent: null, scheduled: false };
    }
    const sum = computeSkinLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
    return {
      date: dStr,
      label: dStr.slice(5),
      overallPercent: sum.hadScheduledRoutine ? sum.overallPercent : null,
      amPercent: sum.amTotal > 0 ? sum.amPercent : null,
      pmPercent: sum.pmTotal > 0 ? sum.pmPercent : null,
      scheduled: sum.hadScheduledRoutine,
    };
  });

  const monthlyChart = getRecentDays(30, timezone).map((dStr) => {
    const log = logByDate.get(dStr);
    if (!log) {
      return { date: dStr, label: dStr.slice(5), overallPercent: null, scheduled: false };
    }
    const sum = computeSkinLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
    return {
      date: dStr,
      label: dStr.slice(5),
      overallPercent: sum.hadScheduledRoutine ? sum.overallPercent : null,
      scheduled: sum.hadScheduledRoutine,
    };
  });

  const mostMissedSteps = Array.from(missedCounter.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([label, missedCount]) => ({ label, missedCount }));

  return sendSuccess(res, {
    todayCompletionPercent: todaySummary.overallPercent,
    todayAmPercent: todaySummary.amPercent,
    todayPmPercent: todaySummary.pmPercent,
    currentStreak,
    bestStreak,
    totalCompletedSteps,
    scheduledDaysLogged: scheduledDaysCount,
    hasSufficientHistory: scheduledDaysCount >= 3,
    weeklyCompletionRate:
      weeklyScheduledCount > 0 ? Math.round(weeklyPercentSum / weeklyScheduledCount) : null,
    monthlyCompletionRate:
      monthlyScheduledCount > 0 ? Math.round(monthlyPercentSum / monthlyScheduledCount) : null,
    morningConsistency:
      amDaysCount > 0 ? Math.round(amPercentSum / amDaysCount) : null,
    nightConsistency:
      pmDaysCount > 0 ? Math.round(pmPercentSum / pmDaysCount) : null,
    mostMissedSteps,
    weeklyChart,
    monthlyChart,
  });
});

// ==========================================
// 6. AI PERSONALIZED ROUTINE & ASSISTANT
// ==========================================

// @route POST /api/skin/ai/generate-routine
const generateAiRoutine = asyncHandler(async (req, res) => {
  const savedProfile = await SkinProfile.findOne({ userId: req.user._id }).lean();
  const overrides = req.body?.profileOverrides || {};
  const mergedProfile = {
    ...(savedProfile || {}),
    ...overrides,
  };

  const generated = await generatePersonalizedSkinRoutine(
    mergedProfile,
    req.body?.customNote || ""
  );

  return sendSuccess(
    res,
    { preview: generated },
    "AI skincare routine preview generated — review and edit before saving"
  );
});

// @route POST /api/skin/ai/apply-generated
const applyAiGeneratedRoutines = asyncHandler(async (req, res) => {
  const { routines = [], replaceExistingOfSameType = false } = req.body || {};

  if (!Array.isArray(routines) || routines.length === 0) {
    return sendError(res, "At least one routine must be approved to save.", 400);
  }

  const created = [];
  const baseOrder = await SkinRoutine.countDocuments({ userId: req.user._id });

  for (let i = 0; i < routines.length; i++) {
    const raw = routines[i];
    if (!raw || !raw.name) continue;
    const type = ALLOWED_ROUTINE_TYPES.has(raw.routineType) ? raw.routineType : "custom";

    const stepCheck = sanitizeStepsInput(raw.steps || []);
    if (!stepCheck.valid) {
      return sendError(res, `${raw.name}: ${stepCheck.error}`, 400);
    }
    if (stepCheck.steps.length === 0) continue;

    if (replaceExistingOfSameType) {
      // Pause old routine of same type instead of wiping history references; today's completed items still stay preserved!
      await SkinRoutine.updateMany(
        { userId: req.user._id, routineType: type, isActive: true },
        { $set: { isActive: false } }
      );
    }

    const doc = await SkinRoutine.create({
      userId: req.user._id,
      name: String(raw.name).trim().slice(0, 100),
      routineType: type,
      timeOfDay: String(raw.timeOfDay || (type === "am" ? "07:30" : type === "pm" ? "21:30" : "20:00")).trim(),
      description: String(raw.description || "").trim().slice(0, 400),
      isActive: true,
      source: "ai",
      aiSummary: String(raw.aiSummary || "").trim().slice(0, 600),
      order: baseOrder + i,
      steps: stepCheck.steps,
    });
    created.push(doc);
  }

  await SkinProfile.findOneAndUpdate(
    { userId: req.user._id },
    { $set: { lastAiGeneratedAt: new Date() } },
    { upsert: true }
  ).catch(() => {});

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodaySkinLog(req.user._id, todayStr, timezone);

  return sendSuccess(
    res,
    { routines: created },
    `Saved ${created.length} skincare routine${created.length === 1 ? "" : "s"}!`,
    201
  );
});

// @route POST /api/skin/routines/import-json
const importRoutinesJson = asyncHandler(async (req, res) => {
  const result = await createImportedRoutinesBatch({
    userId: req.user._id,
    timezone: req.user.timezone || "Asia/Kolkata",
    body: req.body,
    RoutineModel: SkinRoutine,
    allowedRoutineTypes: ALLOWED_ROUTINE_TYPES,
    sanitizeStepsInput,
    ensureTodayLog: ensureTodaySkinLog,
    getLocalDateString,
    defaultTimes: { am: "07:30", pm: "21:30", weekly: "20:00", custom: "08:00" },
  });

  if (!result.ok) {
    return sendError(res, result.error, result.status || 400);
  }

  return sendSuccess(
    res,
    { routines: result.routines },
    `Imported ${result.routines.length} skincare routine${result.routines.length === 1 ? "" : "s"} from JSON!`,
    201
  );
});

// @route POST /api/skin/ai/assistant
const askAiSkinAssistant = asyncHandler(async (req, res) => {
  const question = String(req.body?.question || "").trim();
  if (!question) {
    return sendError(res, "Please enter a skincare question.", 400);
  }

  const [skinProfile, routines] = await Promise.all([
    SkinProfile.findOne({ userId: req.user._id }).lean(),
    SkinRoutine.find({ userId: req.user._id }).sort({ order: 1 }).lean(),
  ]);

  const reply = await askSkinAssistant({
    question,
    skinProfile,
    routines,
  });

  return sendSuccess(res, reply);
});

module.exports = {
  getSkinProfile,
  upsertSkinProfile,
  getRoutines,
  createRoutine,
  updateRoutine,
  toggleRoutineActive,
  reorderRoutineSteps,
  deleteRoutine,
  getDailySkinLog,
  updateDailyStepStatus,
  updateDailyRoutineGroupStatus,
  updateDailyNotes,
  getCalendarMonthHistory,
  getSkinAnalytics,
  generateAiRoutine,
  applyAiGeneratedRoutines,
  importRoutinesJson,
  askAiSkinAssistant,
};
