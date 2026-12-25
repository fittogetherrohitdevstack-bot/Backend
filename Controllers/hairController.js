const crypto = require("crypto");
const mongoose = require("mongoose");
const HairProfile = require("../Modals/HairProfile");
const HairRoutine = require("../Modals/HairRoutine");
const HairDailyLog = require("../Modals/HairDailyLog");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const {
  getLocalDateString,
  isValidDateString,
  addDaysToDateString,
  getRecentDays,
} = require("../Utils/date");
const {
  buildHairSnapshotForDate,
  mergeTodayHairSnapshot,
  computeHairLogSummary,
  resolveHairCalendarDayStatus,
} = require("../Utils/hairSchedule");
const {
  generatePersonalizedHairRoutine,
  askHairAssistant,
} = require("../services/aiHairService");
const { createImportedRoutinesBatch } = require("../Utils/careJsonImport");

const ALLOWED_ROUTINE_TYPES = new Set(["am", "pm", "wash_day", "weekly", "custom"]);
const ALLOWED_CATEGORIES = new Set([
  "oil_massage",
  "pre_wash",
  "shampoo",
  "conditioner",
  "hair_mask",
  "serum_tonic",
  "leave_in",
  "scalp_treatment",
  "heat_protectant",
  "supplement_habit",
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
      estimatedMinutes: Math.min(90, Math.max(1, Number(s.estimatedMinutes) || 3)),
      notes: String(s.notes || "").trim().slice(0, 300),
      whyIncluded: String(s.whyIncluded || "").trim().slice(0, 350),
      usageGuidance: String(s.usageGuidance || "").trim().slice(0, 350),
      isOptional: Boolean(s.isOptional),
      isActive: s.isActive !== false,
    });
  }

  return { valid: true, steps: sanitized };
};

const ensureTodayHairLog = async (userId, todayStr, timezone) => {
  const activeRoutines = await HairRoutine.find({ userId, isActive: true })
    .sort({ order: 1, createdAt: 1 })
    .lean();

  let logDoc = await HairDailyLog.findOne({ userId, date: todayStr });

  if (!logDoc) {
    const { routinesSnapshot, steps } = buildHairSnapshotForDate(activeRoutines, todayStr);
    const summary = computeHairLogSummary(steps, { isPastDate: false });
    if (steps.length === 0) {
      return { log: null, summary, activeRoutines };
    }
    try {
      logDoc = await HairDailyLog.create({
        userId,
        date: todayStr,
        timezoneUsed: timezone,
        routinesSnapshot,
        steps,
        summary,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        logDoc = await HairDailyLog.findOne({ userId, date: todayStr });
      } else {
        throw err;
      }
    }
  } else {
    const merged = mergeTodayHairSnapshot(logDoc.toObject(), activeRoutines, todayStr);
    const summary = computeHairLogSummary(merged.steps, { isPastDate: false });
    logDoc.routinesSnapshot = merged.routinesSnapshot;
    logDoc.steps = merged.steps;
    logDoc.summary = summary;
    await logDoc.save();
  }

  return {
    log: logDoc,
    summary: logDoc?.summary || computeHairLogSummary([], { isPastDate: false }),
    activeRoutines,
  };
};

// ==========================================
// 1. HAIR PROFILE
// ==========================================

const getHairProfile = asyncHandler(async (req, res) => {
  const profile = await HairProfile.findOne({ userId: req.user._id }).lean();
  return sendSuccess(res, {
    profile: profile || {
      userId: req.user._id,
      scalpType: "unsure",
      hairType: "unsure",
      porosity: "unsure",
      concerns: [],
      washFrequency: "unspecified",
      currentProducts: "",
      allergiesOrSensitivities: [],
      existingRoutineSummary: "",
      preferredDurationMinutes: 5,
      preferredStepCount: 4,
      budgetPreference: "unspecified",
      onboardingCompleted: false,
    },
    hasProfile: Boolean(profile),
  });
});

const upsertHairProfile = asyncHandler(async (req, res) => {
  const {
    scalpType,
    hairType,
    porosity,
    concerns,
    washFrequency,
    currentProducts,
    allergiesOrSensitivities,
    existingRoutineSummary,
    preferredDurationMinutes,
    preferredStepCount,
    budgetPreference,
    onboardingCompleted,
  } = req.body || {};

  const update = {};
  if (
    scalpType !== undefined &&
    ["oily", "dry", "balanced", "sensitive", "flaky_dandruff", "unsure"].includes(scalpType)
  ) {
    update.scalpType = scalpType;
  }
  if (
    hairType !== undefined &&
    ["straight", "wavy", "curly", "coily", "fine", "thick", "unsure"].includes(hairType)
  ) {
    update.hairType = hairType;
  }
  if (porosity !== undefined && ["low", "medium", "high", "unsure"].includes(porosity)) {
    update.porosity = porosity;
  }
  if (Array.isArray(concerns)) {
    update.concerns = concerns.map((c) => String(c).trim()).filter(Boolean).slice(0, 15);
  }
  if (
    washFrequency !== undefined &&
    ["daily", "alternate_days", "twice_weekly", "weekly", "custom", "unspecified"].includes(
      washFrequency
    )
  ) {
    update.washFrequency = washFrequency;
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
  if (preferredDurationMinutes !== undefined) {
    update.preferredDurationMinutes = Math.min(
      60,
      Math.max(1, Number(preferredDurationMinutes) || 5)
    );
  }
  if (preferredStepCount !== undefined) {
    update.preferredStepCount = Math.min(12, Math.max(1, Number(preferredStepCount) || 4));
  }
  if (
    budgetPreference !== undefined &&
    ["budget", "mid_range", "flexible", "unspecified"].includes(budgetPreference)
  ) {
    update.budgetPreference = budgetPreference;
  }
  update.onboardingCompleted =
    onboardingCompleted !== undefined ? Boolean(onboardingCompleted) : true;

  const profile = await HairProfile.findOneAndUpdate(
    { userId: req.user._id },
    { $set: update },
    { upsert: true, returnDocument: "after", runValidators: true }
  ).lean();

  return sendSuccess(res, { profile }, "Hair profile saved");
});

// ==========================================
// 2. HAIR ROUTINES CRUD & REORDERING
// ==========================================

const getRoutines = asyncHandler(async (req, res) => {
  const routines = await HairRoutine.find({ userId: req.user._id })
    .sort({ order: 1, createdAt: 1 })
    .lean();
  return sendSuccess(res, { routines });
});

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

  const count = await HairRoutine.countDocuments({ userId: req.user._id });
  const routine = await HairRoutine.create({
    userId: req.user._id,
    name: cleanName.slice(0, 100),
    routineType: type,
    timeOfDay: String(
      timeOfDay || (type === "am" ? "08:00" : type === "pm" ? "21:30" : "19:00")
    ).trim(),
    description: String(description || "").trim().slice(0, 400),
    isActive: isActive !== false,
    source: "manual",
    order: count,
    steps: stepValidation.steps,
  });

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { routine }, "Hair routine created", 201);
});

const updateRoutine = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const routine = await HairRoutine.findOne({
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

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { routine }, "Hair routine updated");
});

const toggleRoutineActive = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const routine = await HairRoutine.findOne({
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
  await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(
    res,
    { routine },
    routine.isActive ? "Routine reactivated" : "Routine paused"
  );
});

const reorderRoutineSteps = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const { stepIds } = req.body || {};
  if (!Array.isArray(stepIds) || stepIds.length === 0) {
    return sendError(res, "stepIds array is required.", 400);
  }

  const routine = await HairRoutine.findOne({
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
  await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { routine }, "Steps reordered");
});

const deleteRoutine = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid routine ID format", 400);
  }

  const deleted = await HairRoutine.findOneAndDelete({
    _id: req.params.id,
    userId: req.user._id,
  });
  if (!deleted) {
    return sendError(res, "Routine not found or unauthorized", 404);
  }

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, { deletedId: deleted._id }, "Hair routine deleted");
});

// ==========================================
// 3. DAILY TRACKER, ROUTINE BULK TOGGLE & NOTES
// ==========================================

const getDailyHairLog = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const requestedDate = req.query.date ? String(req.query.date).trim() : todayStr;

  if (!isValidDateString(requestedDate)) {
    return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
  }

  if (requestedDate < todayStr) {
    const pastLog = await HairDailyLog.findOne({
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
        summary: computeHairLogSummary([], { isPastDate: true }),
        calendarStatus: "unscheduled",
      });
    }

    const summary = computeHairLogSummary(pastLog.steps || [], { isPastDate: true });
    return sendSuccess(res, {
      date: requestedDate,
      todayStr,
      isToday: false,
      isPastDate: true,
      log: { ...pastLog, summary },
      summary,
      calendarStatus: resolveHairCalendarDayStatus(summary),
    });
  }

  if (requestedDate > todayStr) {
    const activeRoutines = await HairRoutine.find({ userId: req.user._id, isActive: true })
      .sort({ order: 1, createdAt: 1 })
      .lean();
    const { routinesSnapshot, steps } = buildHairSnapshotForDate(activeRoutines, requestedDate);
    const summary = computeHairLogSummary(steps, { isPastDate: false });
    return sendSuccess(res, {
      date: requestedDate,
      todayStr,
      isToday: false,
      isPastDate: false,
      isFutureDate: true,
      log:
        steps.length > 0
          ? { date: requestedDate, routinesSnapshot, steps, notes: "", summary }
          : null,
      summary,
      calendarStatus: "future",
    });
  }

  const { log, summary } = await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(res, {
    date: todayStr,
    todayStr,
    isToday: true,
    isPastDate: false,
    log,
    summary,
    calendarStatus: resolveHairCalendarDayStatus(summary),
  });
});

const updateDailyStepStatus = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const { date, stepKey, status, skipReason } = req.body || {};

  const targetDate = date ? String(date).trim() : todayStr;
  if (!isValidDateString(targetDate)) {
    return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
  }
  if (targetDate > todayStr) {
    return sendError(res, "Cannot mark hair care steps completed for future dates.", 400);
  }
  if (!stepKey || typeof stepKey !== "string") {
    return sendError(res, "stepKey is required.", 400);
  }
  if (!["completed", "pending", "skipped"].includes(status)) {
    return sendError(res, "status must be completed, pending, or skipped.", 400);
  }

  if (targetDate === todayStr) {
    await ensureTodayHairLog(req.user._id, todayStr, timezone);
  }

  const now = new Date();
  const updateFields = { "steps.$.status": status };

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

  const updated = await HairDailyLog.findOneAndUpdate(
    {
      userId: req.user._id,
      date: targetDate,
      "steps.stepKey": stepKey,
    },
    { $set: updateFields },
    { returnDocument: "after" }
  );

  if (!updated) {
    return sendError(res, "Daily hair care log or step not found for that date.", 404);
  }

  const summary = computeHairLogSummary(updated.steps, {
    isPastDate: targetDate < todayStr,
  });
  updated.summary = summary;
  await updated.save();

  return sendSuccess(
    res,
    {
      log: updated,
      summary,
      calendarStatus: resolveHairCalendarDayStatus(summary),
    },
    status === "completed"
      ? "Hair care step completed!"
      : status === "skipped"
      ? "Step marked as skipped"
      : "Step unchecked"
  );
});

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
    await ensureTodayHairLog(req.user._id, todayStr, timezone);
  }

  const logDoc = await HairDailyLog.findOne({ userId: req.user._id, date: targetDate });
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

  const summary = computeHairLogSummary(logDoc.steps, {
    isPastDate: targetDate < todayStr,
  });
  logDoc.summary = summary;
  await logDoc.save();

  return sendSuccess(
    res,
    {
      log: logDoc,
      summary,
      calendarStatus: resolveHairCalendarDayStatus(summary),
    },
    status === "completed"
      ? "Routine steps marked done!"
      : status === "skipped"
      ? "Routine marked skipped"
      : "Routine reset to pending"
  );
});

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
    await ensureTodayHairLog(req.user._id, todayStr, timezone);
  }

  const updated = await HairDailyLog.findOneAndUpdate(
    { userId: req.user._id, date: targetDate },
    {
      $set: { notes: cleanNotes },
      $setOnInsert: { timezoneUsed: timezone },
    },
    { upsert: true, returnDocument: "after" }
  );

  return sendSuccess(res, { log: updated }, "Daily hair care notes saved");
});

// ==========================================
// 4. CALENDAR & ANALYTICS
// ==========================================

const getCalendarMonthHistory = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const targetMonth =
    req.query.month && /^\d{4}-\d{2}$/.test(String(req.query.month))
      ? String(req.query.month)
      : todayStr.slice(0, 7);

  const [year, month] = targetMonth.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  if (targetMonth === todayStr.slice(0, 7)) {
    await ensureTodayHairLog(req.user._id, todayStr, timezone);
  }

  const logs = await HairDailyLog.find({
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
        washPercent: 0,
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
        washPercent: 0,
        totalCompleted: 0,
        totalScheduled: 0,
        hasLog: false,
      });
      continue;
    }

    const summary = computeHairLogSummary(log.steps || [], {
      isPastDate: dateStr < todayStr,
    });

    days.push({
      date: dateStr,
      day: d,
      status: resolveHairCalendarDayStatus(summary),
      overallPercent: summary.overallPercent,
      amPercent: summary.amPercent,
      pmPercent: summary.pmPercent,
      washPercent: summary.washPercent,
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

const getHairAnalytics = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);

  const { summary: todaySummary } = await ensureTodayHairLog(
    req.user._id,
    todayStr,
    timezone
  );

  const ninetyDaysAgo = addDaysToDateString(todayStr, -89);
  const logs = await HairDailyLog.find({
    userId: req.user._id,
    date: { $gte: ninetyDaysAgo, $lte: todayStr },
  })
    .sort({ date: 1 })
    .lean();

  const logByDate = new Map(logs.map((l) => [l.date, l]));

  let totalCompletedSteps = 0;
  let scheduledDaysCount = 0;
  let amDaysCount = 0;
  let amPercentSum = 0;
  let pmDaysCount = 0;
  let pmPercentSum = 0;
  let washDaysCount = 0;
  let washPercentSum = 0;

  let weeklyScheduledCount = 0;
  let weeklyPercentSum = 0;
  let monthlyScheduledCount = 0;
  let monthlyPercentSum = 0;

  const sevenDaysSet = new Set(getRecentDays(7, timezone));
  const thirtyDaysSet = new Set(getRecentDays(30, timezone));
  const missedCounter = new Map();

  for (const l of logs) {
    const isPast = l.date < todayStr;
    const sum = computeHairLogSummary(l.steps || [], { isPastDate: isPast });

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
    if (sum.washTotal > 0) {
      washDaysCount++;
      washPercentSum += sum.washPercent;
    }

    if (isPast) {
      for (const st of l.steps || []) {
        if (st.status === "missed" || st.status === "pending") {
          const k = `${st.name} (${(st.routineType || "custom").toUpperCase()})`;
          missedCounter.set(k, (missedCounter.get(k) || 0) + 1);
        }
      }
    }
  }

  let currentStreak = 0;
  const last90 = getRecentDays(90, timezone);
  for (let i = last90.length - 1; i >= 0; i--) {
    const dStr = last90[i];
    const log = logByDate.get(dStr);
    if (!log) continue;

    const sum = computeHairLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
    if (!sum.hadScheduledRoutine) continue;

    if (sum.overallPercent >= 100) {
      currentStreak++;
    } else if (dStr === todayStr) {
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
    const sum = computeHairLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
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
      return { date: dStr, label: dStr.slice(5), overallPercent: null, scheduled: false };
    }
    const sum = computeHairLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
    return {
      date: dStr,
      label: dStr.slice(5),
      overallPercent: sum.hadScheduledRoutine ? sum.overallPercent : null,
      scheduled: sum.hadScheduledRoutine,
    };
  });

  const monthlyChart = getRecentDays(30, timezone).map((dStr) => {
    const log = logByDate.get(dStr);
    if (!log) {
      return { date: dStr, label: dStr.slice(5), overallPercent: null, scheduled: false };
    }
    const sum = computeHairLogSummary(log.steps || [], { isPastDate: dStr < todayStr });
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
    todayWashPercent: todaySummary.washPercent,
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
    washConsistency:
      washDaysCount > 0 ? Math.round(washPercentSum / washDaysCount) : null,
    mostMissedSteps,
    weeklyChart,
    monthlyChart,
  });
});

// ==========================================
// 5. AI PERSONALIZED HAIR ROUTINE & ASSISTANT
// ==========================================

const generateAiRoutine = asyncHandler(async (req, res) => {
  const savedProfile = await HairProfile.findOne({ userId: req.user._id }).lean();
  const overrides = req.body?.profileOverrides || {};
  const mergedProfile = { ...(savedProfile || {}), ...overrides };

  const generated = await generatePersonalizedHairRoutine(
    mergedProfile,
    req.body?.customNote || ""
  );

  return sendSuccess(
    res,
    { preview: generated },
    "AI hair care plan generated — review and edit before saving"
  );
});

const applyAiGeneratedRoutines = asyncHandler(async (req, res) => {
  const { routines = [], replaceExistingOfSameType = false } = req.body || {};

  if (!Array.isArray(routines) || routines.length === 0) {
    return sendError(res, "At least one routine must be approved to save.", 400);
  }

  const created = [];
  const baseOrder = await HairRoutine.countDocuments({ userId: req.user._id });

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
      await HairRoutine.updateMany(
        { userId: req.user._id, routineType: type, isActive: true },
        { $set: { isActive: false } }
      );
    }

    const doc = await HairRoutine.create({
      userId: req.user._id,
      name: String(raw.name).trim().slice(0, 100),
      routineType: type,
      timeOfDay: String(
        raw.timeOfDay || (type === "am" ? "08:00" : type === "pm" ? "21:30" : "19:00")
      ).trim(),
      description: String(raw.description || "").trim().slice(0, 400),
      isActive: true,
      source: "ai",
      aiSummary: String(raw.aiSummary || "").trim().slice(0, 600),
      order: baseOrder + i,
      steps: stepCheck.steps,
    });
    created.push(doc);
  }

  await HairProfile.findOneAndUpdate(
    { userId: req.user._id },
    { $set: { lastAiGeneratedAt: new Date() } },
    { upsert: true }
  ).catch(() => {});

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  await ensureTodayHairLog(req.user._id, todayStr, timezone);

  return sendSuccess(
    res,
    { routines: created },
    `Saved ${created.length} hair care routine${created.length === 1 ? "" : "s"}!`,
    201
  );
});

const importRoutinesJson = asyncHandler(async (req, res) => {
  const result = await createImportedRoutinesBatch({
    userId: req.user._id,
    timezone: req.user.timezone || "Asia/Kolkata",
    body: req.body,
    RoutineModel: HairRoutine,
    allowedRoutineTypes: ALLOWED_ROUTINE_TYPES,
    sanitizeStepsInput,
    ensureTodayLog: ensureTodayHairLog,
    getLocalDateString,
    defaultTimes: { am: "08:00", pm: "21:30", wash_day: "19:00", weekly: "19:30", custom: "08:00" },
  });

  if (!result.ok) {
    return sendError(res, result.error, result.status || 400);
  }

  return sendSuccess(
    res,
    { routines: result.routines },
    `Imported ${result.routines.length} hair care routine${result.routines.length === 1 ? "" : "s"} from JSON!`,
    201
  );
});

const askAiHairAssistant = asyncHandler(async (req, res) => {
  const question = String(req.body?.question || "").trim();
  if (!question) {
    return sendError(res, "Please enter a hair care question.", 400);
  }

  const [hairProfile, routines] = await Promise.all([
    HairProfile.findOne({ userId: req.user._id }).lean(),
    HairRoutine.find({ userId: req.user._id }).sort({ order: 1 }).lean(),
  ]);

  const reply = await askHairAssistant({
    question,
    hairProfile,
    routines,
  });

  return sendSuccess(res, reply);
});

module.exports = {
  getHairProfile,
  upsertHairProfile,
  getRoutines,
  createRoutine,
  updateRoutine,
  toggleRoutineActive,
  reorderRoutineSteps,
  deleteRoutine,
  getDailyHairLog,
  updateDailyStepStatus,
  updateDailyRoutineGroupStatus,
  updateDailyNotes,
  getCalendarMonthHistory,
  getHairAnalytics,
  generateAiRoutine,
  applyAiGeneratedRoutines,
  importRoutinesJson,
  askAiHairAssistant,
};
