const SleepLog = require("../Modals/SleepLog");
const FitnessProfile = require("../Modals/FitnessProfile");
const WorkoutSession = require("../Modals/WorkoutSession");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");

/**
 * Calculate Sleep Duration in minutes between two timestamps
 */
const calculateDuration = (startTime, endTime) => {
  const start = new Date(startTime);
  const end = new Date(endTime);
  const diffMs = end - start;
  return Math.round(diffMs / 60000);
};

/**
 * Calculate transparent Readiness Indicator (0-100)
 * Documented formula: Duration (50%) + Quality (30%) + Feeling (20%)
 */
const calculateReadiness = (durationMinutes, targetMinutes = 480, quality = 3, feeling = "normal") => {
  // Duration Score: up to 50 pts
  const durationRatio = Math.min(1.0, durationMinutes / targetMinutes);
  const durationScore = Math.round(durationRatio * 50);

  // Quality Score: up to 30 pts (rating 1-5)
  const qualityScore = Math.round((Math.max(1, Math.min(5, quality)) / 5) * 30);

  // Feeling Score: up to 20 pts
  const feelingMap = {
    exhausted: 4,
    tired: 8,
    normal: 14,
    refreshed: 18,
    energized: 20,
  };
  const feelingScore = feelingMap[feeling] || 14;

  const totalScore = Math.min(100, durationScore + qualityScore + feelingScore);

  let status = "Moderate Recovery";
  let color = "text-amber-600";
  let advice = "Moderate recovery. Focus on proper hydration and form during training today.";

  if (totalScore >= 85) {
    status = "Prime Readiness";
    color = "text-emerald-600";
    advice = "Your body is primed for high performance and progressive overload today!";
  } else if (totalScore >= 70) {
    status = "Well Recovered";
    color = "text-lime-600";
    advice = "Great recovery foundation. Ready for planned intensity and steady volume.";
  } else if (totalScore < 55) {
    status = "Rest & Rebuild";
    color = "text-rose-600";
    advice = "Recovery is suboptimal. Prioritize light movement, mobility, or an extra recovery nap.";
  }

  return {
    score: totalScore,
    status,
    color,
    advice,
    breakdown: {
      durationPoints: durationScore,
      qualityPoints: qualityScore,
      feelingPoints: feelingScore,
      targetMinutes,
      actualMinutes: durationMinutes,
      formula: "Duration (50%) + Quality (30%) + Morning Feeling (20%)",
    },
  };
};

/**
 * @desc    Log a new sleep session (Night or Nap)
 * @route   POST /api/sleep
 * @access  Private
 */
exports.logSleep = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const {
    date,
    bedtime,
    wakeTime,
    sessionType = "night",
    quality = 3,
    morningFeeling = "normal",
    notes = "",
    source = "manual",
  } = req.body;

  if (!date || !bedtime || !wakeTime) {
    return sendError(res, "Date, bedtime, and wake-up time are required", 400);
  }

  const start = new Date(bedtime);
  const end = new Date(wakeTime);

  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return sendError(res, "Invalid bedtime or wake-up time timestamps", 400);
  }

  if (end <= start) {
    return sendError(res, "Wake-up time must be after bedtime", 400);
  }

  const durationMinutes = calculateDuration(start, end);
  if (durationMinutes < 10) {
    return sendError(res, "Sleep duration must be at least 10 minutes", 400);
  }
  if (durationMinutes > 1440) {
    return sendError(res, "Single sleep session cannot exceed 24 hours", 400);
  }

  // Prevent exact duplicate overlap for same user
  const duplicate = await SleepLog.findOne({
    userId,
    bedtime: start,
    wakeTime: end,
  });
  if (duplicate) {
    return sendError(res, "A sleep record with these exact times already exists", 409);
  }

  const newLog = await SleepLog.create({
    userId,
    date,
    sessionType,
    bedtime: start,
    wakeTime: end,
    durationMinutes,
    quality: Number(quality) || 3,
    morningFeeling,
    notes: String(notes || "").trim(),
    source,
  });

  return sendSuccess(res, newLog, "Sleep session recorded successfully", 201);
});

/**
 * @desc    Update an existing sleep record
 * @route   PUT /api/sleep/:id
 * @access  Private
 */
exports.updateSleep = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { id } = req.params;
  const {
    date,
    bedtime,
    wakeTime,
    sessionType,
    quality,
    morningFeeling,
    notes,
  } = req.body;

  const log = await SleepLog.findOne({ _id: id, userId });
  if (!log) {
    return sendError(res, "Sleep record not found or unauthorized", 404);
  }

  if (bedtime) log.bedtime = new Date(bedtime);
  if (wakeTime) log.wakeTime = new Date(wakeTime);
  if (date) log.date = date;
  if (sessionType) log.sessionType = sessionType;
  if (quality !== undefined) log.quality = Number(quality);
  if (morningFeeling) log.morningFeeling = morningFeeling;
  if (notes !== undefined) log.notes = String(notes).trim();

  if (log.wakeTime <= log.bedtime) {
    return sendError(res, "Wake-up time must be after bedtime", 400);
  }

  log.durationMinutes = calculateDuration(log.bedtime, log.wakeTime);
  if (log.durationMinutes < 10 || log.durationMinutes > 1440) {
    return sendError(res, "Invalid duration (must be between 10m and 24h)", 400);
  }

  await log.save();
  return sendSuccess(res, log, "Sleep record updated successfully");
});

/**
 * @desc    Delete a sleep record
 * @route   DELETE /api/sleep/:id
 * @access  Private
 */
exports.deleteSleep = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { id } = req.params;

  const log = await SleepLog.findOneAndDelete({ _id: id, userId });
  if (!log) {
    return sendError(res, "Sleep record not found or unauthorized", 404);
  }

  return sendSuccess(res, { id }, "Sleep record deleted successfully");
});

/**
 * @desc    Get sleep dashboard summary (Last night, Naps, Weekly stats & Readiness)
 * @route   GET /api/sleep/dashboard
 * @access  Private
 */
exports.getSleepDashboard = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { date } = req.query; // YYYY-MM-DD
  const targetDate = date || new Date().toISOString().slice(0, 10);

  // Fetch target sleep hours from user's FitnessProfile (default: 8 hours = 480 mins)
  const profile = await FitnessProfile.findOne({ userId });
  const targetHours = profile?.targets?.sleepHours || 8;
  const targetMinutes = Math.round(targetHours * 60);

  // 1. Fetch night sleep for target date (or latest prior)
  let lastNight = await SleepLog.findOne({
    userId,
    sessionType: "night",
    date: targetDate,
  }).sort({ bedtime: -1 });

  // If not logged on target date, look for the most recent night sleep within past 48 hours
  if (!lastNight) {
    lastNight = await SleepLog.findOne({
      userId,
      sessionType: "night",
    }).sort({ bedtime: -1 });
  }

  // 2. Fetch daytime naps for targetDate
  const todayNaps = await SleepLog.find({
    userId,
    sessionType: "nap",
    date: targetDate,
  }).sort({ bedtime: -1 });

  // 3. Fetch past 7 days logs for weekly metrics & timeline
  const sevenDaysAgoDate = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const recentLogs = await SleepLog.find({
    userId,
    date: { $gte: sevenDaysAgoDate },
  }).sort({ bedtime: -1 });

  // Group by date to compute daily totals
  const dailyMap = {};
  recentLogs.forEach((l) => {
    if (!dailyMap[l.date]) {
      dailyMap[l.date] = { date: l.date, totalMinutes: 0, nightMinutes: 0, napMinutes: 0, count: 0, qualitySum: 0 };
    }
    dailyMap[l.date].totalMinutes += l.durationMinutes;
    dailyMap[l.date].count += 1;
    dailyMap[l.date].qualitySum += l.quality || 3;
    if (l.sessionType === "night") dailyMap[l.date].nightMinutes += l.durationMinutes;
    else dailyMap[l.date].napMinutes += l.durationMinutes;
  });

  const dailyValues = Object.values(dailyMap);
  const totalWeeklyMinutes = dailyValues.reduce((acc, d) => acc + d.totalMinutes, 0);
  const avgMinutes = dailyValues.length > 0 ? Math.round(totalWeeklyMinutes / dailyValues.length) : 0;
  const avgHours = Number((avgMinutes / 60).toFixed(1));

  // Compute bedtime consistency (variance in minutes from midnight for night sleeps)
  const nightLogs = recentLogs.filter((l) => l.sessionType === "night");
  let bedtimeConsistency = "Consistent";
  if (nightLogs.length >= 3) {
    const bedtimeMinutes = nightLogs.map((l) => {
      const dt = new Date(l.bedtime);
      return dt.getHours() * 60 + dt.getMinutes();
    });
    const mean = bedtimeMinutes.reduce((a, b) => a + b, 0) / bedtimeMinutes.length;
    const variance = bedtimeMinutes.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / bedtimeMinutes.length;
    const stdDev = Math.sqrt(variance);
    if (stdDev > 90) bedtimeConsistency = "Variable";
    else if (stdDev > 45) bedtimeConsistency = "Moderate";
    else bedtimeConsistency = "Optimal";
  }

  // Calculate Readiness score based on last night's sleep (or 0 if no record)
  const lastNightDuration = (lastNight?.durationMinutes || 0) + todayNaps.reduce((acc, n) => acc + n.durationMinutes, 0);
  const readiness = calculateReadiness(
    lastNightDuration,
    targetMinutes,
    lastNight?.quality || 3,
    lastNight?.morningFeeling || "normal"
  );

  return sendSuccess(res, {
    targetDate,
    targetHours,
    targetMinutes,
    lastNight,
    todayNaps,
    hasLoggedToday: Boolean(lastNight && lastNight.date === targetDate),
    weeklyStats: {
      averageMinutes: avgMinutes,
      averageHours: avgHours,
      totalWeeklyMinutes,
      daysLogged: dailyValues.length,
      bedtimeConsistency,
      weeklyGoalHitDays: dailyValues.filter((d) => d.totalMinutes >= targetMinutes).length,
    },
    readiness,
    recentLogs: recentLogs.slice(0, 14),
  }, "Sleep dashboard retrieved successfully");
});

/**
 * @desc    Get paginated sleep history
 * @route   GET /api/sleep/history
 * @access  Private
 */
exports.getSleepHistory = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 15));
  const { sessionType, from, to } = req.query;

  const query = { userId };
  if (sessionType && ["night", "nap"].includes(sessionType)) {
    query.sessionType = sessionType;
  }
  if (from || to) {
    query.date = {};
    if (from) query.date.$gte = from;
    if (to) query.date.$lte = to;
  }

  const total = await SleepLog.countDocuments(query);
  const logs = await SleepLog.find(query)
    .sort({ bedtime: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  return sendSuccess(res, {
    logs,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
      hasMore: page * limit < total,
    },
  }, "Sleep history retrieved successfully");
});

/**
 * @desc    Get Sleep Analytics & Workout Recovery Correlations
 * @route   GET /api/sleep/analytics
 * @access  Private
 */
exports.getSleepAnalytics = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const range = req.query.range || "30d"; // 7d, 14d, 30d, 90d
  const days = range === "7d" ? 7 : range === "14d" ? 14 : range === "90d" ? 90 : 30;

  const startDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

  // 1. Fetch sleep records over the period
  const sleepLogs = await SleepLog.find({
    userId,
    date: { $gte: startDate },
  }).sort({ date: 1, bedtime: 1 });

  // 2. Fetch workout sessions over the period
  const workoutSessions = await WorkoutSession.find({
    userId,
    date: { $gte: startDate },
    status: "completed",
  }).sort({ date: 1 });

  // Map workouts by date
  const workoutMap = {};
  workoutSessions.forEach((w) => {
    workoutMap[w.date] = {
      workoutName: w.workoutName,
      totalVolumeKg: w.totalVolumeKg || 0,
      durationMinutes: w.durationMinutes || 0,
    };
  });

  // Daily aggregate map
  const dailyTrends = [];
  const sleepByDate = {};

  sleepLogs.forEach((l) => {
    if (!sleepByDate[l.date]) {
      sleepByDate[l.date] = {
        date: l.date,
        totalMinutes: 0,
        nightMinutes: 0,
        napMinutes: 0,
        quality: l.quality || 3,
        morningFeeling: l.morningFeeling,
        bedtimeStr: l.bedtime ? new Date(l.bedtime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "",
        wakeTimeStr: l.wakeTime ? new Date(l.wakeTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "",
      };
    }
    sleepByDate[l.date].totalMinutes += l.durationMinutes;
    if (l.sessionType === "night") sleepByDate[l.date].nightMinutes += l.durationMinutes;
    else sleepByDate[l.date].napMinutes += l.durationMinutes;
  });

  // Build daily timeline array with workout correlation
  Object.keys(sleepByDate).sort().forEach((d) => {
    const s = sleepByDate[d];
    const w = workoutMap[d];
    dailyTrends.push({
      date: d,
      hours: Number((s.totalMinutes / 60).toFixed(1)),
      minutes: s.totalMinutes,
      nightHours: Number((s.nightMinutes / 60).toFixed(1)),
      napHours: Number((s.napMinutes / 60).toFixed(1)),
      quality: s.quality,
      morningFeeling: s.morningFeeling,
      bedtime: s.bedtimeStr,
      wakeTime: s.wakeTimeStr,
      hadWorkout: Boolean(w),
      workoutVolumeKg: w ? w.totalVolumeKg : 0,
      workoutDuration: w ? w.durationMinutes : 0,
    });
  });

  // Workout and Recovery Connection Patterns
  const sleepOnWorkoutDays = [];
  const sleepOnRestDays = [];
  const highSleepVolumes = []; // sleep >= 7.5h (450m)
  const lowSleepVolumes = [];  // sleep < 7h (420m)

  dailyTrends.forEach((t) => {
    if (t.hadWorkout) {
      sleepOnWorkoutDays.push(t.minutes);
      if (t.minutes >= 450 && t.workoutVolumeKg > 0) {
        highSleepVolumes.push(t.workoutVolumeKg);
      } else if (t.minutes < 420 && t.workoutVolumeKg > 0) {
        lowSleepVolumes.push(t.workoutVolumeKg);
      }
    } else {
      sleepOnRestDays.push(t.minutes);
    }
  });

  const avgSleepWorkoutDays = sleepOnWorkoutDays.length > 0
    ? Number((sleepOnWorkoutDays.reduce((a, b) => a + b, 0) / sleepOnWorkoutDays.length / 60).toFixed(1))
    : 0;

  const avgSleepRestDays = sleepOnRestDays.length > 0
    ? Number((sleepOnRestDays.reduce((a, b) => a + b, 0) / sleepOnRestDays.length / 60).toFixed(1))
    : 0;

  const avgHighSleepVol = highSleepVolumes.length > 0
    ? Math.round(highSleepVolumes.reduce((a, b) => a + b, 0) / highSleepVolumes.length)
    : 0;

  const avgLowSleepVol = lowSleepVolumes.length > 0
    ? Math.round(lowSleepVolumes.reduce((a, b) => a + b, 0) / lowSleepVolumes.length)
    : 0;

  const volumeDifferencePercent = avgLowSleepVol > 0 && avgHighSleepVol > 0
    ? Math.round(((avgHighSleepVol - avgLowSleepVol) / avgLowSleepVol) * 100)
    : 0;

  return sendSuccess(res, {
    range,
    dailyTrends,
    correlation: {
      avgSleepWorkoutDaysHours: avgSleepWorkoutDays,
      avgSleepRestDaysHours: avgSleepRestDays,
      avgVolumeOnGoodSleepKg: avgHighSleepVol,
      avgVolumeOnLowSleepKg: avgLowSleepVol,
      volumeDifferencePercent,
      observationSummary:
        avgHighSleepVol > 0 && avgLowSleepVol > 0 && volumeDifferencePercent > 0
          ? `Observed pattern: On days with 7.5h+ sleep, training volume averaged ${volumeDifferencePercent}% higher.`
          : "Log more sleep and completed workouts to discover your personal recovery-to-volume correlation.",
    },
  }, "Sleep analytics and correlations retrieved successfully");
});
