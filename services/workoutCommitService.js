const mongoose = require("mongoose");
const Exercise = require("../Modals/Exercise");
const PersonalRecord = require("../Modals/PersonalRecord");
const ProgressionIntention = require("../Modals/ProgressionIntention");
const ExerciseProgressionRule = require("../Modals/ExerciseProgressionRule");
const Notification = require("../Modals/Notification");
const { getLocalDateString } = require("../Utils/date");
const { POINTS_RULES, syncDailyHabitPoints } = require("../Utils/gamification");
const { recalculateUserStreak } = require("../Utils/streakService");
const { dispatchSocialActivityNotification } = require("./notificationService");
const {
  DEFAULT_PROGRESSION_RULE,
  normalizeExerciseKey,
  computeUnassistedReps,
  evaluateDoubleProgression,
} = require("../Utils/progressionEngine");

const calculateEstimated1RM = (weight, reps) => {
  if (!weight || weight <= 0 || !reps || reps <= 0) return 0;
  if (reps === 1) return Math.round(weight);
  return Math.round(weight * (1 + reps / 30));
};

const calculateEstimatedCalories = (durationMinutes = 0, totalVolumeKg = 0) => {
  const mins = Math.max(0, Number(durationMinutes) || 0);
  const vol = Math.max(0, Number(totalVolumeKg) || 0);
  const baseCals = mins * 5.2;
  const volumeCals = vol * 0.015;
  return Math.round(baseCals + volumeCals);
};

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

/**
 * Computes metrics, updates PersonalRecords (using unassisted reps & working sets),
 * saves session totals, processes ProgressionIntentions, resolves prior pending intentions,
 * and triggers PR notifications + points/streak sync.
 */
const finalizeCompletedWorkoutSession = async ({
  user,
  session,
  plannedWeightChanges = [],
  sourceSubmissionId = null,
}) => {
  let totalVolumeKg = 0;
  let totalReps = 0;
  const trainedMusclesSet = new Set(session.targetMuscles || []);
  const newPersonalRecords = [];
  const completedExerciseKeys = new Set();

  for (const ex of session.exercises || []) {
    const exName = (ex.name || "").trim() || "Exercise";
    const exKey = normalizeExerciseKey(exName, ex.exerciseId);
    if (ex.primaryMuscle) trainedMusclesSet.add(ex.primaryMuscle);

    let exerciseDoc = null;
    if (!ex.primaryMuscle || !ex.exerciseId) {
      exerciseDoc = await Exercise.findOne({
        name: new RegExp(`^${exName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
      }).lean();
      if (exerciseDoc?.primaryMuscle && !ex.primaryMuscle) {
        ex.primaryMuscle = exerciseDoc.primaryMuscle;
        trainedMusclesSet.add(exerciseDoc.primaryMuscle);
      }
      if (exerciseDoc?._id && !ex.exerciseId) {
        ex.exerciseId = exerciseDoc._id;
      }
    }

    let hasCompletedWorkingSet = false;

    for (const set of ex.sets || []) {
      if (!set.completed) continue;

      const weight = Number(set.weight) || 0;
      const reps = Number(set.reps) || 0;
      const unassistedReps = computeUnassistedReps(set);
      const isWarmup = set.setType === "warmup";
      const volume = weight * reps;

      totalVolumeKg += volume;
      totalReps += reps;

      if (!isWarmup && reps > 0) {
        hasCompletedWorkingSet = true;
      }

      // PR detection applies only to working sets with genuine unassisted reps
      if (!isWarmup && weight > 0 && unassistedReps > 0) {
        const estimated1RM = calculateEstimated1RM(weight, unassistedReps);
        let pr = await PersonalRecord.findOne({
          userId: user._id,
          exerciseName: exName,
        });

        if (!pr) {
          pr = await PersonalRecord.create({
            userId: user._id,
            exerciseId: ex.exerciseId || exerciseDoc?._id || null,
            exerciseName: exName,
            primaryMuscle: ex.primaryMuscle || "",
            bestWeight: weight,
            bestReps: unassistedReps,
            bestVolume: weight * unassistedReps,
            estimatedOneRepMax: estimated1RM,
            achievedAt: new Date(),
            sessionId: session._id,
            history: [
              {
                weight,
                reps: unassistedReps,
                estimated1RM,
                volume: weight * unassistedReps,
                achievedAt: new Date(),
                sessionId: session._id,
              },
            ],
          });
          set.isPR = true;
          const existingIdx = newPersonalRecords.findIndex((p) => p.exerciseName === exName);
          const firstPr = {
            exerciseName: exName,
            metric: "First Record",
            bestWeight: weight,
            bestReps: unassistedReps,
            estimatedOneRepMax: estimated1RM,
          };
          if (existingIdx >= 0) newPersonalRecords[existingIdx] = firstPr;
          else newPersonalRecords.push(firstPr);
        } else {
          let broken = false;
          let metric = "";

          if (weight > pr.bestWeight) {
            pr.bestWeight = weight;
            metric = "Max Weight";
            broken = true;
          }
          if (unassistedReps > pr.bestReps && weight >= pr.bestWeight * 0.9) {
            pr.bestReps = unassistedReps;
            metric = metric ? `${metric} & Reps` : "Max Reps";
            broken = true;
          }
          if (estimated1RM > (pr.estimatedOneRepMax || 0)) {
            pr.estimatedOneRepMax = estimated1RM;
            metric = metric ? `${metric} & 1RM` : "Estimated 1RM";
            broken = true;
          }
          if (weight * unassistedReps > pr.bestVolume) {
            pr.bestVolume = weight * unassistedReps;
          }

          if (broken) {
            pr.achievedAt = new Date();
            pr.sessionId = session._id;
            pr.history.push({
              weight,
              reps: unassistedReps,
              estimated1RM,
              volume: weight * unassistedReps,
              achievedAt: new Date(),
              sessionId: session._id,
            });
            await pr.save();
            set.isPR = true;

            const existingIdx = newPersonalRecords.findIndex((p) => p.exerciseName === exName);
            const updatedPr = {
              exerciseName: exName,
              metric,
              bestWeight: weight,
              bestReps: unassistedReps,
              estimatedOneRepMax: estimated1RM,
            };
            if (existingIdx >= 0) newPersonalRecords[existingIdx] = updatedPr;
            else newPersonalRecords.push(updatedPr);
          }
        }
      }
    }

    if (hasCompletedWorkingSet) {
      completedExerciseKeys.add(exKey);
    }
  }

  session.totalVolumeKg = Math.round(totalVolumeKg);
  session.totalReps = totalReps;
  session.targetMuscles = Array.from(trainedMusclesSet);
  session.caloriesBurned = calculateEstimatedCalories(
    session.durationMinutes,
    session.totalVolumeKg
  );

  await session.save();

  // Resolve any PRIOR pending intentions for exercises completed in this session
  // before inserting new intentions checked during this workout.
  const plannedMap = new Map();
  if (Array.isArray(plannedWeightChanges)) {
    for (const item of plannedWeightChanges) {
      if (!item || !item.applyNextSession) continue;
      const key = normalizeExerciseKey(item.exerciseName || item.exerciseKey, item.exerciseId);
      plannedMap.set(key, item);
    }
  }

  if (completedExerciseKeys.size > 0) {
    for (const key of completedExerciseKeys) {
      // Mark earlier pending intentions for this exercise as completed so they don't persist forever
      await ProgressionIntention.updateMany(
        {
          userId: user._id,
          exerciseKey: key,
          status: "pending",
          sourceSessionId: { $ne: session._id },
        },
        {
          $set: {
            status: plannedMap.has(key) ? "superseded" : "completed",
            resolvedAt: new Date(),
            resolvedSessionId: session._id,
          },
        }
      );
    }
  }

  // Persist new next-workout weight intentions saved at workout completion
  const createdIntentions = [];
  for (const [key, item] of plannedMap.entries()) {
    const proposed =
      item.proposedWeight !== null &&
      item.proposedWeight !== undefined &&
      item.proposedWeight !== ""
        ? Number(item.proposedWeight)
        : null;
    if (proposed !== null && (!Number.isFinite(proposed) || proposed < 0)) {
      continue;
    }

    await ProgressionIntention.updateMany(
      { userId: user._id, exerciseKey: key, status: "pending" },
      { $set: { status: "superseded", resolvedAt: new Date() } }
    );

    const intention = await ProgressionIntention.create({
      userId: user._id,
      exerciseId:
        item.exerciseId && mongoose.Types.ObjectId.isValid(item.exerciseId)
          ? item.exerciseId
          : null,
      exerciseKey: key,
      exerciseName: (item.exerciseName || key).trim(),
      sourceSessionId: session._id,
      sourceSubmissionId: sourceSubmissionId || null,
      currentWeight: Number(item.currentWeight) || 0,
      proposedWeight: proposed,
      note: typeof item.note === "string" ? item.note.slice(0, 250) : "",
      status: "pending",
    });
    createdIntentions.push(intention);
  }

  // PR In-App notification
  if (newPersonalRecords.length > 0) {
    const prNames = newPersonalRecords.map((p) => p.exerciseName).join(", ");
    await Notification.create({
      userId: user._id,
      type: "personal_record",
      category: "achievement",
      title: "🏆 New Personal Record!",
      body: `You set a new PR in ${prNames}! Keep breaking boundaries.`,
      url: "/workouts",
      activityId: session._id.toString(),
      data: { newPersonalRecords },
    }).catch(() => {});
  }

  await syncWorkoutPointsAndNotify(user, session.date, session);

  return {
    session,
    newPersonalRecords,
    createdIntentions,
  };
};

/**
 * Fetches pending ProgressionIntentions + custom ExerciseProgressionRules + overload status
 * for all exercises inside a workout session so Start/Resume UI hydrates effortlessly.
 */
const hydrateSessionProgressionMeta = async (userId, exercises = []) => {
  if (!userId || !Array.isArray(exercises) || exercises.length === 0) {
    return {};
  }

  const keys = Array.from(
    new Set(
      exercises.map((ex) => normalizeExerciseKey(ex.name, ex.exerciseId)).filter(Boolean)
    )
  );
  if (keys.length === 0) return {};

  const [rules, intentions] = await Promise.all([
    ExerciseProgressionRule.find({
      userId,
      exerciseKey: { $in: keys },
    }).lean(),
    ProgressionIntention.find({
      userId,
      exerciseKey: { $in: keys },
      status: "pending",
    })
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const ruleMap = new Map(rules.map((r) => [r.exerciseKey, r]));
  const intentionMap = new Map();
  intentions.forEach((intent) => {
    if (!intentionMap.has(intent.exerciseKey)) {
      intentionMap.set(intent.exerciseKey, intent);
    }
  });

  const metaByKey = {};
  for (const ex of exercises) {
    const key = normalizeExerciseKey(ex.name, ex.exerciseId);
    const rule = ruleMap.get(key) || DEFAULT_PROGRESSION_RULE;
    const prevSets = ex.previousPerformance?.sets || [];
    const currCompletedSets = (ex.sets || []).filter((s) => s.completed);
    const progression = evaluateDoubleProgression({
      previousSets: prevSets,
      currentSets: currCompletedSets,
      rule,
    });

    metaByKey[key] = {
      exerciseKey: key,
      rule: {
        minReps: rule.minReps,
        maxReps: rule.maxReps,
        incrementKg: rule.incrementKg,
        targetRirMin: rule.targetRirMin,
        isCustom: ruleMap.has(key),
      },
      pendingIntention: intentionMap.get(key) || null,
      progression,
    };
  }

  return metaByKey;
};

module.exports = {
  calculateEstimated1RM,
  calculateEstimatedCalories,
  syncWorkoutPointsAndNotify,
  finalizeCompletedWorkoutSession,
  hydrateSessionProgressionMeta,
};
