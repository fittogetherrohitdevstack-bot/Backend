const WorkoutSession = require("../Modals/WorkoutSession");
const PersonalRecord = require("../Modals/PersonalRecord");
const MealLog = require("../Modals/MealLog");
const SleepLog = require("../Modals/SleepLog");
const WaterLog = require("../Modals/WaterLog");
const FitnessProfile = require("../Modals/FitnessProfile");
const User = require("../Modals/User");
const { getLocalDateString } = require("../Utils/date");

/**
 * Controlled fitness context retriever.
 * Gathers ONLY verified user data relevant to answering fitness voice questions.
 */
class FitnessContextService {
  /**
   * Retrieves context based on detected intent and user query
   * @param {string} userId
   * @param {string} query
   * @param {string} timezone
   */
  async getContextForQuery(userId, query = "", timezone = "Asia/Kolkata") {
    const today = getLocalDateString(new Date(), timezone);
    const queryLower = query.toLowerCase();

    // 1. Core Profile
    const [user, profile] = await Promise.all([
      User.findById(userId).select("name streak longestStreak timezone").lean(),
      FitnessProfile.findOne({ userId })
        .select("currentWeight targetWeight height fitnessGoal experienceLevel targets workoutPreferences dietPreference bio")
        .lean(),
    ]);

    const context = {
      user: {
        name: user?.name || "Athlete",
        streak: user?.streak || 0,
        longestStreak: user?.longestStreak || 0,
        weight: profile?.currentWeight || null,
        targetWeight: profile?.targetWeight || null,
        goal: profile?.fitnessGoal || "overall_fitness",
        experience: profile?.experienceLevel || "intermediate",
        targets: profile?.targets || null,
        diet: profile?.dietPreference || "non_vegetarian",
      },
      todayDate: today,
    };

    // 2. Active Workout or Today's Workout
    try {
      const activeSession = await WorkoutSession.findOne({
        userId,
        status: { $in: ["in_progress", "planned"] },
        date: today,
      })
        .sort({ status: 1, createdAt: -1 })
        .lean();

      if (activeSession) {
        context.activeWorkout = {
          sessionId: activeSession._id,
          workoutName: activeSession.workoutName,
          status: activeSession.status,
          durationSeconds: activeSession.durationSeconds || 0,
          exercisesCount: activeSession.exercises?.length || 0,
          exercises: (activeSession.exercises || []).map((e) => ({
            name: e.name,
            setsCount: e.sets?.length || 0,
            completedSets: (e.sets || []).filter((s) => s.completed).length,
            bestWeight: e.previousPerformance?.bestWeight || 0,
            sets: (e.sets || []).map((s) => ({
              setNumber: s.setNumber,
              weight: s.weight,
              reps: s.reps,
              completed: s.completed,
            })),
          })),
        };
      }
    } catch (_) {}

    // 3. Relevant Exercise / Personal Records (if lift keywords mentioned)
    if (
      queryLower.includes("bench") ||
      queryLower.includes("squat") ||
      queryLower.includes("deadlift") ||
      queryLower.includes("press") ||
      queryLower.includes("weight") ||
      queryLower.includes("rep") ||
      queryLower.includes("last") ||
      queryLower.includes("record") ||
      queryLower.includes("pr")
    ) {
      try {
        const records = await PersonalRecord.find({ userId })
          .sort({ bestWeight: -1 })
          .limit(6)
          .lean();

        if (records.length > 0) {
          context.personalRecords = records.map((r) => ({
            exercise: r.exerciseName,
            bestWeight: r.bestWeight,
            bestReps: r.bestReps,
            estimatedOneRepMax: r.estimatedOneRepMax,
            dateAchieved: r.dateAchieved,
          }));
        }

        // Recent completed sessions for specific lift history
        const recentCompleted = await WorkoutSession.find({
          userId,
          status: "completed",
        })
          .sort({ date: -1 })
          .limit(3)
          .lean();

        if (recentCompleted.length > 0) {
          context.recentWorkouts = recentCompleted.map((w) => ({
            date: w.date,
            workoutName: w.workoutName,
            durationMinutes: w.durationMinutes,
            exercises: (w.exercises || []).map((e) => ({
              name: e.name,
              bestWeight: Math.max(...(e.sets || []).map((s) => s.weight || 0), 0),
              bestReps: Math.max(...(e.sets || []).map((s) => s.reps || 0), 0),
              completedSetsCount: (e.sets || []).filter((s) => s.completed).length,
            })),
          }));
        }
      } catch (_) {}
    }

    // 4. Nutrition Context (if food, calorie, protein, diet mentioned)
    if (
      queryLower.includes("calorie") ||
      queryLower.includes("protein") ||
      queryLower.includes("carb") ||
      queryLower.includes("fat") ||
      queryLower.includes("meal") ||
      queryLower.includes("khaya") ||
      queryLower.includes("khana") ||
      queryLower.includes("diet") ||
      queryLower.includes("nutrition")
    ) {
      try {
        const mealLog = await MealLog.findOne({ userId, date: today }).lean();
        if (mealLog) {
          let consumedCal = 0;
          let consumedProt = 0;
          let consumedCarbs = 0;
          let consumedFats = 0;

          (mealLog.meals || []).forEach((m) => {
            (m.plannedFoodItems || []).forEach((item) => {
              if (item.eaten) {
                consumedCal += item.calories || 0;
                consumedProt += item.protein || 0;
                consumedCarbs += item.carbs || 0;
                consumedFats += item.fats || 0;
              }
            });
          });

          context.todayNutrition = {
            caloriesConsumed: Math.round(consumedCal),
            caloriesTarget: profile?.targets?.calories || 2200,
            proteinConsumed: Math.round(consumedProt),
            proteinTarget: profile?.targets?.protein || 140,
            carbsConsumed: Math.round(consumedCarbs),
            carbsTarget: profile?.targets?.carbs || 250,
            fatsConsumed: Math.round(consumedFats),
            fatsTarget: profile?.targets?.fats || 65,
            mealsCount: (mealLog.meals || []).filter((m) => m.status === "eaten").length,
          };
        }
      } catch (_) {}
    }

    // 5. Sleep Context (if sleep, sona, neend, rested mentioned)
    if (
      queryLower.includes("sleep") ||
      queryLower.includes("neend") ||
      queryLower.includes("soya") ||
      queryLower.includes("rest") ||
      queryLower.includes("recovery") ||
      queryLower.includes("tired")
    ) {
      try {
        const recentSleep = await SleepLog.find({ userId })
          .sort({ date: -1 })
          .limit(2)
          .lean();

        if (recentSleep.length > 0) {
          context.recentSleep = recentSleep.map((s) => ({
            date: s.date,
            durationHours: s.durationMinutes ? (s.durationMinutes / 60).toFixed(1) : 0,
            durationMinutes: s.durationMinutes,
            quality: s.quality || 3,
            morningFeeling: s.morningFeeling || s.feeling || "normal",
            feeling: s.morningFeeling || s.feeling || "normal",
            bedtime: s.bedtime,
            wakeTime: s.wakeTime,
          }));
        }
      } catch (_) {}
    }

    // 6. Water Context (if water, pani, paani, hydration mentioned)
    if (
      queryLower.includes("water") ||
      queryLower.includes("pani") ||
      queryLower.includes("paani") ||
      queryLower.includes("hydration")
    ) {
      try {
        const waterLog = await WaterLog.findOne({ userId, date: today }).lean();
        const consumedMl = waterLog
          ? (waterLog.entries || []).reduce((sum, e) => sum + (e.amountMl || 0), 0)
          : 0;
        const targetMl = waterLog?.targetMl || profile?.targets?.waterMl || 3000;

        context.todayWater = {
          waterConsumed: consumedMl,
          waterTarget: targetMl,
          entriesCount: waterLog?.entries?.length || 0,
        };
      } catch (_) {}
    }

    return context;
  }
}

module.exports = new FitnessContextService();
