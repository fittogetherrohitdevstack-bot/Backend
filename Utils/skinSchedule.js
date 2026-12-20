const { getDayOfWeek } = require("./date");

const ROUTINE_TYPE_ORDER = {
  am: 1,
  pm: 2,
  weekly: 3,
  custom: 4,
};

/**
 * Determines whether an active routine step is scheduled for a specific YYYY-MM-DD date.
 */
const isStepScheduledForDate = (step, routine, dateStr) => {
  if (!routine || routine.isActive === false) return false;
  if (!step || step.isActive === false) return false;

  const freq = step.frequency || "daily";
  if (freq === "daily") return true;

  const dow = getDayOfWeek(dateStr); // 0 = Sun, 1 = Mon ... 6 = Sat
  const rawDays = Array.isArray(step.weekdays) ? step.weekdays : [];

  if (freq === "weekdays") {
    const allowed = rawDays.length > 0 ? rawDays : [1, 2, 3, 4, 5];
    return allowed.includes(dow);
  }

  if (freq === "custom") {
    return rawDays.includes(dow);
  }

  return true;
};

/**
 * Builds deterministic snapshot steps & routine headers from active SkinRoutines for a date.
 */
const buildSnapshotForDate = (routines = [], dateStr) => {
  const sortedRoutines = [...(routines || [])].sort((a, b) => {
    const tA = ROUTINE_TYPE_ORDER[a.routineType] || 9;
    const tB = ROUTINE_TYPE_ORDER[b.routineType] || 9;
    if (tA !== tB) return tA - tB;
    return (a.order || 0) - (b.order || 0);
  });

  const routinesSnapshot = [];
  const steps = [];

  for (const routine of sortedRoutines) {
    if (!routine || routine.isActive === false) continue;

    const scheduledSteps = [...(routine.steps || [])]
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .filter((s) => isStepScheduledForDate(s, routine, dateStr));

    if (scheduledSteps.length === 0) continue;

    routinesSnapshot.push({
      routineId: routine._id,
      routineName: routine.name,
      routineType: routine.routineType || "custom",
      timeOfDay: routine.timeOfDay || "",
    });

    for (let idx = 0; idx < scheduledSteps.length; idx++) {
      const s = scheduledSteps[idx];
      const stepKey = `${routine._id.toString()}_${s.stepId}`;
      steps.push({
        stepKey,
        routineId: routine._id,
        routineName: routine.name,
        routineType: routine.routineType || "custom",
        stepId: s.stepId,
        order: s.order ?? idx,
        name: s.name,
        description: s.description || "",
        productName: s.productName || "",
        category: s.category || "other",
        scheduledTime: s.scheduledTime || routine.timeOfDay || "",
        estimatedMinutes: Number(s.estimatedMinutes) || 2,
        notes: s.notes || "",
        whyIncluded: s.whyIncluded || "",
        usageGuidance: s.usageGuidance || "",
        isOptional: Boolean(s.isOptional),
        status: "pending",
        completedAt: null,
        skippedAt: null,
        skipReason: "",
      });
    }
  }

  return { routinesSnapshot, steps };
};

/**
 * Merges active routines into TODAY's existing SkinDailyLog snapshot while strictly preserving
 * already completed/skipped statuses and timestamps (never discards today's ticks; never runs on past dates).
 */
const mergeTodaySnapshot = (existingLog, activeRoutines, dateStr) => {
  const { routinesSnapshot, steps: freshSteps } = buildSnapshotForDate(
    activeRoutines,
    dateStr
  );

  const existingByKey = new Map();
  const seenKeys = new Set();
  for (const oldStep of existingLog?.steps || []) {
    existingByKey.set(oldStep.stepKey, oldStep);
  }

  const mergedSteps = freshSteps.map((fresh) => {
    seenKeys.add(fresh.stepKey);
    const old = existingByKey.get(fresh.stepKey);
    if (old) {
      return {
        ...fresh,
        status: old.status || "pending",
        completedAt: old.completedAt || null,
        skippedAt: old.skippedAt || null,
        skipReason: old.skipReason || "",
      };
    }
    return fresh;
  });

  // Preserve any step from earlier today that was already completed or skipped even if user paused/removed it mid-day
  for (const oldStep of existingLog?.steps || []) {
    if (
      !seenKeys.has(oldStep.stepKey) &&
      (oldStep.status === "completed" || oldStep.status === "skipped")
    ) {
      mergedSteps.push(oldStep);
    }
  }

  return {
    routinesSnapshot,
    steps: mergedSteps,
  };
};

/**
 * Computes consistent completion metrics for a daily log.
 * Past pending steps are counted cleanly as uncompleted/missed when evaluating historical status.
 */
const computeSkinLogSummary = (steps = [], { isPastDate = false } = {}) => {
  const list = steps || [];
  let totalScheduled = list.length;
  let requiredScheduled = 0;
  let totalCompleted = 0;
  let requiredCompleted = 0;
  let totalSkipped = 0;
  let totalMissed = 0;

  let amTotal = 0;
  let amCompleted = 0;
  let pmTotal = 0;
  let pmCompleted = 0;

  for (const s of list) {
    const isCompleted = s.status === "completed";
    const isSkipped = s.status === "skipped";
    const isMissed =
      s.status === "missed" || (isPastDate && s.status === "pending");

    if (!s.isOptional) {
      requiredScheduled++;
      if (isCompleted) requiredCompleted++;
    }

    if (isCompleted) totalCompleted++;
    if (isSkipped) totalSkipped++;
    if (isMissed) totalMissed++;

    if (s.routineType === "am") {
      amTotal++;
      if (isCompleted) amCompleted++;
    } else if (s.routineType === "pm") {
      pmTotal++;
      if (isCompleted) pmCompleted++;
    }
  }

  // Overall daily score prioritizes required steps when present, otherwise all steps
  const denom = requiredScheduled > 0 ? requiredScheduled : totalScheduled;
  const numer = requiredScheduled > 0 ? requiredCompleted : totalCompleted;
  const overallPercent = denom > 0 ? Math.min(100, Math.round((numer / denom) * 100)) : 0;

  const amPercent = amTotal > 0 ? Math.round((amCompleted / amTotal) * 100) : 0;
  const pmPercent = pmTotal > 0 ? Math.round((pmCompleted / pmTotal) * 100) : 0;

  return {
    totalScheduled,
    requiredScheduled,
    totalCompleted,
    requiredCompleted,
    totalSkipped,
    totalMissed,
    amTotal,
    amCompleted,
    amPercent,
    pmTotal,
    pmCompleted,
    pmPercent,
    overallPercent,
    hadScheduledRoutine: totalScheduled > 0,
  };
};

/**
 * Resolves calendar visual state:
 * - green ("completed"): had scheduled routine & overallPercent === 100
 * - yellow ("partial"): had scheduled routine & 0 < overallPercent < 100 (or some completed)
 * - red ("missed"): had scheduled routine & 0 completed steps
 * - grey ("unscheduled"): no routine steps scheduled
 */
const resolveCalendarDayStatus = (summary) => {
  if (!summary || !summary.hadScheduledRoutine || summary.totalScheduled === 0) {
    return "unscheduled";
  }
  if (summary.overallPercent >= 100) {
    return "completed";
  }
  if (summary.totalCompleted > 0) {
    return "partial";
  }
  return "missed";
};

module.exports = {
  isStepScheduledForDate,
  buildSnapshotForDate,
  mergeTodaySnapshot,
  computeSkinLogSummary,
  resolveCalendarDayStatus,
};
