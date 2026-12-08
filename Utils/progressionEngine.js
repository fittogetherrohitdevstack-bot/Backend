const DEFAULT_PROGRESSION_RULE = {
  minReps: 8,
  maxReps: 12,
  incrementKg: 2.5,
  targetRirMin: 1,
};

const normalizeExerciseKey = (exerciseName = "", exerciseId = null) => {
  const cleanName = String(exerciseName || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (cleanName) return cleanName;
  if (exerciseId) return String(exerciseId).trim().toLowerCase();
  return "exercise";
};

const parseNullableNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
};

const validateAndSanitizeSet = (rawSet = {}, idx = 0) => {
  const errors = [];
  const weightNum = Number(rawSet.weight ?? 0);
  const repsNum = Number(rawSet.reps ?? 0);
  const rirVal = parseNullableNumber(rawSet.rir);
  const assistedVal = parseNullableNumber(rawSet.assistedReps);
  const setType = rawSet.setType === "warmup" ? "warmup" : "working";

  if (!Number.isFinite(weightNum) || weightNum < 0) {
    errors.push(`Set ${idx + 1}: weight cannot be negative.`);
  }
  if (!Number.isFinite(repsNum) || repsNum < 0) {
    errors.push(`Set ${idx + 1}: repetitions cannot be negative.`);
  }

  if (rirVal !== null) {
    if (!Number.isInteger(rirVal) || rirVal < 0 || rirVal > 5) {
      errors.push(`Set ${idx + 1}: RIR must be an integer between 0 and 5 (where 5 means 5+).`);
    }
  }

  if (assistedVal !== null) {
    if (!Number.isInteger(assistedVal) || assistedVal < 0) {
      errors.push(`Set ${idx + 1}: assisted reps cannot be negative.`);
    } else if (Number.isFinite(repsNum) && assistedVal > repsNum) {
      errors.push(`Set ${idx + 1}: assisted reps (${assistedVal}) cannot exceed total reps (${repsNum}).`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    set: {
      setNumber: Number(rawSet.setNumber) || idx + 1,
      weight: Number.isFinite(weightNum) ? Math.max(0, weightNum) : 0,
      reps: Number.isFinite(repsNum) ? Math.max(0, Math.round(repsNum)) : 0,
      completed: rawSet.completed !== false,
      rpe: rawSet.rpe !== null && rawSet.rpe !== undefined && rawSet.rpe !== "" ? Number(rawSet.rpe) : undefined,
      rir: rirVal !== null && Number.isInteger(rirVal) && rirVal >= 0 && rirVal <= 5 ? rirVal : null,
      assistedReps:
        assistedVal !== null && Number.isInteger(assistedVal) && assistedVal >= 0
          ? Math.min(assistedVal, Math.max(0, Math.round(repsNum || 0)))
          : null,
      setType,
      notes: typeof rawSet.notes === "string" ? rawSet.notes : "",
      previousWeight: Number(rawSet.previousWeight) || 0,
      previousReps: Number(rawSet.previousReps) || 0,
      isPR: Boolean(rawSet.isPR),
    },
  };
};

const validateAndSanitizeExercisesPayload = (exercises = []) => {
  if (!Array.isArray(exercises)) {
    return { valid: false, errors: ["Exercises must be an array."], exercises: [] };
  }

  const allErrors = [];
  const sanitizedExercises = exercises.map((ex, exIdx) => {
    const sets = Array.isArray(ex.sets) ? ex.sets : [];
    const sanitizedSets = sets.map((s, sIdx) => {
      const res = validateAndSanitizeSet(s, sIdx);
      if (!res.valid) {
        const label = (ex.name || `Exercise ${exIdx + 1}`).trim();
        res.errors.forEach((err) => allErrors.push(`${label} - ${err}`));
      }
      return res.set;
    });

    return {
      ...ex,
      name: (ex.name || "").trim() || "Exercise",
      sets: sanitizedSets,
    };
  });

  return {
    valid: allErrors.length === 0,
    errors: allErrors,
    exercises: sanitizedExercises,
  };
};

const computeUnassistedReps = (set = {}) => {
  const totalReps = Math.max(0, Number(set?.reps) || 0);
  const assisted =
    set?.assistedReps !== null && set?.assistedReps !== undefined
      ? Math.max(0, Number(set.assistedReps) || 0)
      : 0;
  return Math.max(0, totalReps - assisted);
};

const getWorkingSets = (sets = []) =>
  (sets || []).filter(
    (s) => s && s.completed !== false && s.setType !== "warmup" && (Number(s.reps) || 0) > 0
  );

const roundWeight = (kg) => Math.round((Number(kg) || 0) * 4) / 4;

/**
 * Evaluates Double Progression overload status using working sets, unassisted reps, and RIR.
 * Never counts warm-up sets or assisted reps toward rep-target mastery.
 */
const evaluateDoubleProgression = ({
  previousSets = [],
  currentSets = [],
  rule = DEFAULT_PROGRESSION_RULE,
} = {}) => {
  const safeRule = {
    minReps: Math.max(1, Number(rule?.minReps) || DEFAULT_PROGRESSION_RULE.minReps),
    maxReps: Math.max(
      Math.max(1, Number(rule?.minReps) || DEFAULT_PROGRESSION_RULE.minReps),
      Number(rule?.maxReps) || DEFAULT_PROGRESSION_RULE.maxReps
    ),
    incrementKg: Math.max(0.25, Number(rule?.incrementKg) || DEFAULT_PROGRESSION_RULE.incrementKg),
    targetRirMin:
      rule?.targetRirMin !== undefined && rule?.targetRirMin !== null
        ? Math.min(5, Math.max(0, Number(rule.targetRirMin)))
        : DEFAULT_PROGRESSION_RULE.targetRirMin,
  };

  const currWorking = getWorkingSets(currentSets);
  const prevWorking = getWorkingSets(previousSets);

  if (currWorking.length === 0 && prevWorking.length === 0) {
    return {
      status: "no_data",
      badge: "New Exercise",
      recommendation: "Log working sets to start tracking progressive overload.",
      rule: safeRule,
      suggestedNextWeight: null,
      metrics: {
        workingSetsCount: 0,
        avgUnassistedReps: 0,
        avgTotalReps: 0,
        avgRir: null,
        totalAssistedReps: 0,
      },
    };
  }

  // When evaluating before current sets are logged (pre-session preview), inspect prevWorking
  const activeSets = currWorking.length > 0 ? currWorking : prevWorking;
  const isEvaluatingCurrent = currWorking.length > 0;

  const workingWeights = activeSets.map((s) => Number(s.weight) || 0);
  const topWeight = workingWeights.length > 0 ? Math.max(...workingWeights) : 0;

  const unassistedCounts = activeSets.map((s) => computeUnassistedReps(s));
  const totalRepsCounts = activeSets.map((s) => Number(s.reps) || 0);
  const totalAssistedReps = activeSets.reduce(
    (sum, s) => sum + (s.assistedReps != null ? Number(s.assistedReps) || 0 : 0),
    0
  );

  const avgUnassistedReps =
    unassistedCounts.reduce((a, b) => a + b, 0) / activeSets.length;
  const avgTotalReps =
    totalRepsCounts.reduce((a, b) => a + b, 0) / activeSets.length;

  const recordedRirs = activeSets
    .map((s) => (s.rir !== null && s.rir !== undefined ? Number(s.rir) : null))
    .filter((v) => v !== null && Number.isFinite(v));
  const avgRir =
    recordedRirs.length > 0
      ? Number((recordedRirs.reduce((a, b) => a + b, 0) / recordedRirs.length).toFixed(1))
      : null;

  const allSetsHitTopTarget = activeSets.every(
    (s) => computeUnassistedReps(s) >= safeRule.maxReps
  );
  const allSetsControlledRir = activeSets.every(
    (s) => s.rir === null || s.rir === undefined || Number(s.rir) >= safeRule.targetRirMin
  );
  const anyAssistedUsedOnTarget = activeSets.some((s) => (Number(s.assistedReps) || 0) > 0);

  let repsDecreased = false;
  if (isEvaluatingCurrent && prevWorking.length > 0) {
    const prevTopWeight = Math.max(...prevWorking.map((s) => Number(s.weight) || 0));
    const prevAvgUnassisted =
      prevWorking.reduce((sum, s) => sum + computeUnassistedReps(s), 0) / prevWorking.length;
    // Compare when lifting roughly the same or lighter weight (a weight bump naturally lowers reps)
    if (topWeight <= prevTopWeight * 1.01 && avgUnassistedReps < prevAvgUnassisted - 0.5) {
      repsDecreased = true;
    }
  }

  let status = "keep_building";
  let badge = "Build Reps";
  let recommendation = "Keep the same weight and aim for one more repetition.";
  let suggestedNextWeight = topWeight > 0 ? topWeight : null;

  if (allSetsHitTopTarget && allSetsControlledRir && !anyAssistedUsedOnTarget && activeSets.length >= 2) {
    status = "ready_to_increase";
    badge = "Ready to Progress";
    recommendation = "Your target has been achieved. Consider increasing weight next session.";
    suggestedNextWeight = roundWeight(topWeight + safeRule.incrementKg);
  } else if (allSetsHitTopTarget && (!allSetsControlledRir || anyAssistedUsedOnTarget)) {
    status = "consolidate";
    badge = "Consolidate Technique";
    recommendation =
      "You reached your target reps, but with spotting or max exertion. Keep the same weight until every working set is completed cleanly unassisted.";
    suggestedNextWeight = topWeight > 0 ? topWeight : null;
  } else if (repsDecreased) {
    status = "rebuild";
    badge = "Rebuild Reps";
    recommendation =
      "Your reps decreased. Keep the current weight and focus on rebuilding repetitions.";
    suggestedNextWeight = topWeight > 0 ? topWeight : null;
  } else if (activeSets.length === 1 && allSetsHitTopTarget) {
    status = "keep_building";
    badge = "Verify Across Sets";
    recommendation =
      "Great set! Hit your target across all working sets with clean form before increasing weight.";
    suggestedNextWeight = topWeight > 0 ? topWeight : null;
  }

  return {
    status,
    badge,
    recommendation,
    rule: safeRule,
    suggestedNextWeight,
    metrics: {
      workingSetsCount: activeSets.length,
      avgUnassistedReps: Number(avgUnassistedReps.toFixed(1)),
      avgTotalReps: Number(avgTotalReps.toFixed(1)),
      avgRir,
      totalAssistedReps,
      topWeight,
    },
  };
};

module.exports = {
  DEFAULT_PROGRESSION_RULE,
  normalizeExerciseKey,
  validateAndSanitizeSet,
  validateAndSanitizeExercisesPayload,
  computeUnassistedReps,
  getWorkingSets,
  evaluateDoubleProgression,
};
