const BodyMetric = require("../Modals/BodyMetric");
const FitnessProfile = require("../Modals/FitnessProfile");
const WorkoutSession = require("../Modals/WorkoutSession");
const MealLog = require("../Modals/MealLog");
const WaterLog = require("../Modals/WaterLog");
const WeightLog = require("../Modals/WeightLog");
const BodyMeasurement = require("../Modals/BodyMeasurement");
const User = require("../Modals/User");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const { getLocalDateString } = require("../Utils/date");

// @desc Save body measurements and weight
// @route POST /api/progress/metrics
const saveMetrics = asyncHandler(async (req, res) => {
  const { weight, measurements, notes, date } = req.body;
  const entryDate = date || getLocalDateString(new Date(), req.user.timezone);

  let metric = await BodyMetric.findOne({
    userId: req.user._id,
    date: entryDate,
  });

  if (metric) {
    if (weight !== undefined) metric.weight = weight;
    if (measurements) metric.measurements = { ...metric.measurements, ...measurements };
    if (notes !== undefined) metric.notes = notes;
    await metric.save();
  } else {
    metric = await BodyMetric.create({
      userId: req.user._id,
      date: entryDate,
      weight,
      measurements: measurements || {},
      notes: notes || "",
    });
  }

  // Update current weight in fitness profile
  if (weight) {
    await FitnessProfile.findOneAndUpdate(
      { userId: req.user._id },
      { $set: { currentWeight: weight } }
    );
  }

  return sendSuccess(res, { metric }, "Metrics saved successfully");
});

// @desc Save progress photo
// @route POST /api/progress/photo
const uploadProgressPhoto = asyncHandler(async (req, res) => {
  const { photoUrl, date, notes } = req.body;
  const entryDate = date || getLocalDateString(new Date(), req.user.timezone);

  if (!photoUrl) {
    return sendError(res, "Photo URL is required", 400);
  }

  let metric = await BodyMetric.findOne({
    userId: req.user._id,
    date: entryDate,
  });

  if (metric) {
    metric.progressImage = photoUrl;
    if (notes) metric.notes = notes;
    await metric.save();
  } else {
    metric = await BodyMetric.create({
      userId: req.user._id,
      date: entryDate,
      progressImage: photoUrl,
      notes: notes || "",
    });
  }

  return sendSuccess(res, { metric }, "Progress photo saved");
});

// @desc Get progress history for charts
// @route GET /api/progress/history
const getProgressHistory = asyncHandler(async (req, res) => {
  const { period = "month" } = req.query;
  const limit = period === "year" ? 365 : period === "all" ? 1000 : 30;

  const history = await BodyMetric.find({ userId: req.user._id })
    .sort({ date: 1 })
    .limit(limit);

  return sendSuccess(res, { history });
});

/**
 * @desc Get complete unified fitness history (workouts, diet, weight, body measurements) for 1-step copying/export
 * @route GET /api/progress/all-history
 * @access Private
 */
const getAllUserHistory = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { range = "all", from, to } = req.query;
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);

  // Date filtering logic
  let dateQuery = null;
  if (from || to) {
    dateQuery = {};
    if (from) dateQuery.$gte = from;
    if (to) dateQuery.$lte = to;
  } else if (range === "30d") {
    const d = new Date(Date.now() - 30 * 86400000);
    dateQuery = { $gte: getLocalDateString(d, timezone) };
  } else if (range === "90d") {
    const d = new Date(Date.now() - 90 * 86400000);
    dateQuery = { $gte: getLocalDateString(d, timezone) };
  } else if (range === "year") {
    const d = new Date(Date.now() - 365 * 86400000);
    dateQuery = { $gte: getLocalDateString(d, timezone) };
  }

  const sessionFilter = { userId, status: "completed" };
  const mealFilter = { userId };
  const waterFilter = { userId };
  const weightFilter = { userId };
  const measurementFilter = { userId };

  if (dateQuery) {
    sessionFilter.date = dateQuery;
    mealFilter.date = dateQuery;
    waterFilter.date = dateQuery;
    weightFilter.date = dateQuery;
    measurementFilter.date = dateQuery;
  }

  // Fetch all collections in parallel
  const [
    workoutSessions,
    mealLogs,
    waterLogs,
    weightLogs,
    bodyMeasurements,
    fitnessProfile,
    userDoc,
  ] = await Promise.all([
    WorkoutSession.find(sessionFilter).sort({ date: -1, createdAt: -1 }).lean(),
    MealLog.find(mealFilter).sort({ date: -1 }).lean(),
    WaterLog.find(waterFilter).sort({ date: -1 }).lean(),
    WeightLog.find(weightFilter).sort({ date: -1 }).lean(),
    BodyMeasurement.find(measurementFilter).sort({ date: -1 }).lean(),
    FitnessProfile.findOne({ userId }).lean(),
    User.findById(userId).select("name email createdAt").lean(),
  ]);

  // Index water intake by date
  const waterMap = new Map();
  for (const wl of waterLogs) {
    const totalMl = (wl.entries || []).reduce((acc, e) => acc + (e.amountMl || 0), 0);
    waterMap.set(wl.date, totalMl);
  }

  // 1. Format Workouts
  let totalVolumeKg = 0;
  let totalWorkoutReps = 0;
  const formattedWorkouts = workoutSessions.map((session) => {
    totalVolumeKg += session.totalVolumeKg || 0;
    totalWorkoutReps += session.totalReps || 0;

    const formattedExercises = (session.exercises || []).map((ex) => {
      const validSets = (ex.sets || []).filter((s) => s.completed !== false);
      const setsStr = validSets
        .map((s) => `${s.weight}kg × ${s.reps}`)
        .join(", ");
      return {
        name: ex.name,
        primaryMuscle: ex.primaryMuscle || "",
        setsCount: validSets.length,
        setsSummary: setsStr || `${(ex.sets || []).length} sets`,
        sets: validSets.map((s) => ({
          setNumber: s.setNumber,
          weight: s.weight,
          reps: s.reps,
        })),
      };
    });

    return {
      id: session._id,
      date: session.date,
      workoutName: session.workoutName || "Workout",
      planDayName: session.planDayName || "",
      durationMinutes: session.durationMinutes || Math.round((session.durationSeconds || 0) / 60),
      totalVolumeKg: session.totalVolumeKg || 0,
      totalReps: session.totalReps || 0,
      caloriesBurned: session.caloriesBurned || 0,
      notes: session.notes || "",
      exercises: formattedExercises,
    };
  });

  // 2. Format Diet Logs
  const formattedDiet = mealLogs.map((log) => {
    let dayCals = 0;
    let dayProtein = 0;
    let dayCarbs = 0;
    let dayFats = 0;

    const formattedMeals = (log.meals || []).map((meal) => {
      const items = (meal.actualFoodItems && meal.actualFoodItems.length > 0)
        ? meal.actualFoodItems
        : meal.plannedFoodItems || [];

      let mealCals = 0;
      let mealProtein = 0;

      const foods = items.map((it) => {
        mealCals += it.calories || 0;
        mealProtein += it.protein || 0;
        return {
          name: it.name,
          quantity: it.quantity,
          unit: it.unit || "g",
          calories: it.calories || 0,
          protein: it.protein || 0,
          carbs: it.carbs || 0,
          fats: it.fats || 0,
          eaten: it.eaten !== false,
        };
      });

      dayCals += mealCals;
      dayProtein += mealProtein;

      return {
        mealName: meal.mealName,
        scheduledTime: meal.scheduledTime || "08:00",
        status: meal.status || "pending",
        calories: Math.round(mealCals),
        protein: Math.round(mealProtein),
        foods,
      };
    });

    const dayWater = waterMap.get(log.date) || 0;

    return {
      id: log._id,
      date: log.date,
      totalCalories: Math.round(dayCals),
      totalProtein: Math.round(dayProtein),
      totalCarbs: Math.round(dayCarbs),
      totalFats: Math.round(dayFats),
      waterMl: dayWater,
      mealsCount: formattedMeals.length,
      meals: formattedMeals,
    };
  });

  // 3. Format Weight Logs
  const formattedWeight = weightLogs.map((w) => ({
    id: w._id,
    date: w.date,
    weightKg: w.weightKg,
    timeOfDay: w.timeOfDay || "morning",
    note: w.note || "",
  }));

  // 4. Format Body Measurements
  const MEASUREMENT_LABELS = {
    chest: "Chest",
    waist: "Waist",
    abdomen: "Abdomen",
    hips: "Hips",
    leftArm: "Left Arm",
    rightArm: "Right Arm",
    leftThigh: "Left Thigh",
    rightThigh: "Right Thigh",
    neck: "Neck",
    shoulders: "Shoulders",
    calves: "Calves",
  };

  const formattedMeasurements = bodyMeasurements.map((m) => {
    const raw = m.measurementsCm || {};
    const parts = {};
    const partsList = [];

    for (const [key, label] of Object.entries(MEASUREMENT_LABELS)) {
      if (raw[key] !== undefined && raw[key] !== null) {
        parts[key] = raw[key];
        partsList.push(`${label}: ${raw[key]} cm`);
      }
    }

    return {
      id: m._id,
      date: m.date,
      weekStart: m.weekStart,
      parts,
      summaryText: partsList.join(" | "),
      note: m.note || "",
    };
  });

  // --- Pre-Generate Formatted Text (WhatsApp / Notes Friendly) ---
  const athleteName = userDoc?.name || "Athlete";
  const lines = [
    `📋 FITTOGETHER COMPLETE FITNESS HISTORY`,
    `Athlete: ${athleteName}`,
    `Export Date: ${todayStr}`,
    `Range: ${range === "all" ? "All Time" : range}`,
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
    ``,
    `📊 OVERALL SUMMARY`,
    `• Completed Workouts: ${formattedWorkouts.length} sessions (${totalVolumeKg.toLocaleString()} kg total volume)`,
    `• Diet Logged: ${formattedDiet.length} days`,
    `• Weight Check-Ins: ${formattedWeight.length} weigh-ins`,
    `• Body Measurement Check-Ins: ${formattedMeasurements.length} records`,
    fitnessProfile?.targetWeight ? `• Target Weight: ${fitnessProfile.targetWeight} kg (Current: ${fitnessProfile.currentWeight || "N/A"} kg)` : "",
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
    ``,
  ].filter(Boolean);

  // Workouts Section
  lines.push(`🏋️ WORKOUT HISTORY (${formattedWorkouts.length} Sessions)`);
  if (formattedWorkouts.length === 0) {
    lines.push(`• No workout sessions recorded yet.`);
  } else {
    for (const w of formattedWorkouts) {
      lines.push(`• ${w.date} — ${w.workoutName} (${w.durationMinutes} min, ${w.totalVolumeKg.toLocaleString()} kg vol)`);
      for (const ex of w.exercises) {
        lines.push(`   - ${ex.name}: ${ex.setsSummary}`);
      }
      if (w.notes) lines.push(`   Note: ${w.notes}`);
    }
  }
  lines.push(``);

  // Diet Section
  lines.push(`🥗 DIET & NUTRITION HISTORY (${formattedDiet.length} Days)`);
  if (formattedDiet.length === 0) {
    lines.push(`• No daily meal logs recorded yet.`);
  } else {
    for (const d of formattedDiet) {
      const waterPart = d.waterMl ? ` | ${d.waterMl} ml water` : "";
      lines.push(`• ${d.date} — ${d.totalCalories} kcal (${d.totalProtein}g P${waterPart})`);
      for (const m of d.meals) {
        const foodSummary = (m.foods || []).map((f) => `${f.name} (${f.quantity}${f.unit})`).join(", ");
        lines.push(`   - ${m.mealName} [${m.scheduledTime}]: ${foodSummary || "No foods logged"}`);
      }
    }
  }
  lines.push(``);

  // Weight Section
  lines.push(`⚖️ WEIGHT HISTORY (${formattedWeight.length} Weigh-Ins)`);
  if (formattedWeight.length === 0) {
    lines.push(`• No weigh-in entries recorded yet.`);
  } else {
    for (const wt of formattedWeight) {
      const noteStr = wt.note ? ` — "${wt.note}"` : "";
      lines.push(`• ${wt.date}: ${wt.weightKg} kg (${wt.timeOfDay})${noteStr}`);
    }
  }
  lines.push(``);

  // Measurements Section
  lines.push(`📏 BODY MEASUREMENTS (${formattedMeasurements.length} Check-Ins)`);
  if (formattedMeasurements.length === 0) {
    lines.push(`• No body measurements recorded yet.`);
  } else {
    for (const bm of formattedMeasurements) {
      lines.push(`• ${bm.date} (Week of ${bm.weekStart}):`);
      lines.push(`   ${bm.summaryText}`);
      if (bm.note) lines.push(`   Note: ${bm.note}`);
    }
  }
  lines.push(``);
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  lines.push(`Exported seamlessly from FitTogether 💪`);

  const summaryText = lines.join("\n");

  // --- Pre-Generate Markdown Document ---
  const mdLines = [
    `# FitTogether Complete Fitness History`,
    ``,
    `**Athlete:** ${athleteName}  `,
    `**Export Date:** ${todayStr}  `,
    `**Scope:** All History (Workouts, Diet, Weight, Measurements)  `,
    ``,
    `---`,
    ``,
    `## 📊 Overview Stats`,
    `- **Workouts Completed:** ${formattedWorkouts.length} sessions`,
    `- **Total Volume Lifted:** ${totalVolumeKg.toLocaleString()} kg`,
    `- **Diet Days Tracked:** ${formattedDiet.length} days`,
    `- **Weigh-Ins Recorded:** ${formattedWeight.length}`,
    `- **Body Measurement Records:** ${formattedMeasurements.length}`,
    ``,
    `---`,
    ``,
    `## 🏋️ Workouts`,
    ``,
  ];

  if (formattedWorkouts.length === 0) {
    mdLines.push(`*No workouts recorded yet.*`);
  } else {
    for (const w of formattedWorkouts) {
      mdLines.push(`### ${w.date} — ${w.workoutName}`);
      mdLines.push(`- **Duration:** ${w.durationMinutes} min | **Volume:** ${w.totalVolumeKg} kg | **Reps:** ${w.totalReps}`);
      if (w.notes) mdLines.push(`- **Notes:** ${w.notes}`);
      mdLines.push(``);
      mdLines.push(`| Exercise | Sets & Performance |`);
      mdLines.push(`| :--- | :--- |`);
      for (const ex of w.exercises) {
        mdLines.push(`| **${ex.name}** | ${ex.setsSummary} |`);
      }
      mdLines.push(``);
    }
  }

  mdLines.push(`---`, ``, `## 🥗 Diet & Nutrition`, ``);
  if (formattedDiet.length === 0) {
    mdLines.push(`*No diet logs recorded yet.*`);
  } else {
    for (const d of formattedDiet) {
      mdLines.push(`### ${d.date} — Total: ${d.totalCalories} kcal | Protein: ${d.totalProtein}g | Water: ${d.waterMl}ml`);
      mdLines.push(``);
      for (const m of d.meals) {
        const items = (m.foods || []).map((f) => `${f.name} (${f.quantity}${f.unit}, ${f.calories} kcal, ${f.protein}g P)`).join("; ");
        mdLines.push(`- **${m.mealName}** (${m.scheduledTime}): ${items || "Empty"}`);
      }
      mdLines.push(``);
    }
  }

  mdLines.push(`---`, ``, `## ⚖️ Weight History`, ``);
  if (formattedWeight.length === 0) {
    mdLines.push(`*No weight logs recorded yet.*`);
  } else {
    mdLines.push(`| Date | Weight (kg) | Time of Day | Notes |`);
    mdLines.push(`| :--- | :--- | :--- | :--- |`);
    for (const wt of formattedWeight) {
      mdLines.push(`| ${wt.date} | ${wt.weightKg} kg | ${wt.timeOfDay} | ${wt.note || "-"} |`);
    }
    mdLines.push(``);
  }

  mdLines.push(`---`, ``, `## 📏 Body Measurements`, ``);
  if (formattedMeasurements.length === 0) {
    mdLines.push(`*No measurements recorded yet.*`);
  } else {
    for (const bm of formattedMeasurements) {
      mdLines.push(`### Check-In: ${bm.date} (Week: ${bm.weekStart})`);
      mdLines.push(`> ${bm.summaryText}`);
      if (bm.note) mdLines.push(`*Note: ${bm.note}*`);
      mdLines.push(``);
    }
  }

  const markdownText = mdLines.join("\n");

  return sendSuccess(res, {
    athlete: {
      name: athleteName,
      email: userDoc?.email || "",
      currentWeight: fitnessProfile?.currentWeight || null,
      targetWeight: fitnessProfile?.targetWeight || null,
    },
    stats: {
      totalWorkouts: formattedWorkouts.length,
      totalVolumeKg,
      totalDietDays: formattedDiet.length,
      totalWeightLogs: formattedWeight.length,
      totalMeasurementLogs: formattedMeasurements.length,
    },
    workouts: formattedWorkouts,
    diet: formattedDiet,
    weight: formattedWeight,
    measurements: formattedMeasurements,
    summaryText,
    markdownText,
  });
});

module.exports = {
  saveMetrics,
  uploadProgressPhoto,
  getProgressHistory,
  getAllUserHistory,
};
