const { getDayOfWeek } = require("./date");

const ROUTINE_TYPE_ORDER = {
  am: 1,
  wash_day: 2,
  pm: 3,
  weekly: 4,
  custom: 5,
};

const isHairStepScheduledForDate = (step, routine, dateStr) => {
  if (!routine || routine.isActive === false) return false;
  if (!step || step.isActive === false) return false;

  const freq = step.frequency || "daily";
  if (freq === "daily") return true;

  const dow = getDayOfWeek(dateStr);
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

const buildHairSnapshotForDate = (routines = [], dateStr) => {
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
      .filter((s) => isHairStepScheduledForDate(s, routine, dateStr));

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
        estimatedMinutes: Number(s.estimatedMinutes) || 3,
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

const mergeTodayHairSnapshot = (existingLog, activeRoutines, dateStr) => {
  const { routinesSnapshot, steps: freshSteps } = buildHairSnapshotForDate(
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

const computeHairLogSummary = (steps = [], { isPastDate = false } = {}) => {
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
  let washTotal = 0;
  let washCompleted = 0;

  for (const s of list) {
    const isCompleted = s.status === "completed";
    const isSkipped = s.status === "skipped";
    const isMissed = s.status === "missed" || (isPastDate && s.status === "pending");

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
    } else if (s.routineType === "wash_day" || s.routineType === "weekly") {
      washTotal++;
      if (isCompleted) washCompleted++;
    }
  }

  const denom = requiredScheduled > 0 ? requiredScheduled : totalScheduled;
  const numer = requiredScheduled > 0 ? requiredCompleted : totalCompleted;
  const overallPercent = denom > 0 ? Math.min(100, Math.round((numer / denom) * 100)) : 0;

  const amPercent = amTotal > 0 ? Math.round((amCompleted / amTotal) * 100) : 0;
  const pmPercent = pmTotal > 0 ? Math.round((pmCompleted / pmTotal) * 100) : 0;
  const washPercent = washTotal > 0 ? Math.round((washCompleted / washTotal) * 100) : 0;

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
    washTotal,
    washCompleted,
    washPercent,
    overallPercent,
    hadScheduledRoutine: totalScheduled > 0,
  };
};

const resolveHairCalendarDayStatus = (summary) => {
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
  isHairStepScheduledForDate,
  buildHairSnapshotForDate,
  mergeTodayHairSnapshot,
  computeHairLogSummary,
  resolveHairCalendarDayStatus,
};
