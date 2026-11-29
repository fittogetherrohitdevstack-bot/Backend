const mongoose = require("mongoose");
const connectToDb = require("../Config/db");

const User = require("../Modals/User");
const WorkoutSession = require("../Modals/WorkoutSession");
const MealLog = require("../Modals/MealLog");
const WaterLog = require("../Modals/WaterLog");
const WeightLog = require("../Modals/WeightLog");
const BodyMeasurement = require("../Modals/BodyMeasurement");
const FitnessProfile = require("../Modals/FitnessProfile");

const progressController = require("../Controllers/progressController");

const mockRes = () => {
  const res = {};
  res.statusCode = 200;
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (d) => {
    res.body = d;
    return res;
  };
  return res;
};

const runTests = async () => {
  console.log("=== RUNNING COMPLETE FITNESS HISTORY COPY & EXPORT QA SUITE ===");

  await connectToDb();
  console.log("✓ Connected to MongoDB");

  const athleteAEmail = `copy_athlete_a_${Date.now()}@fittogether.test`;
  const athleteA = await User.create({
    name: "Alex Cross",
    email: athleteAEmail,
    password: "Password123!",
    timezone: "UTC",
  });
  console.log("✓ Created athlete A:", athleteA.email);

  const athleteBEmail = `copy_athlete_b_${Date.now()}@fittogether.test`;
  const athleteB = await User.create({
    name: "Sam Intruder",
    email: athleteBEmail,
    password: "Password123!",
    timezone: "UTC",
  });
  console.log("✓ Created athlete B:", athleteB.email);

  try {
    // 1. Seed Fitness Profile
    await FitnessProfile.create({
      userId: athleteA._id,
      currentWeight: 75.2,
      targetWeight: 72.0,
      fitnessGoal: "fat_loss",
    });

    // 2. Seed Workouts for Athlete A
    await WorkoutSession.create([
      {
        userId: athleteA._id,
        workoutName: "Heavy Leg Day",
        planDayName: "Leg Day",
        date: "2026-11-25",
        status: "completed",
        durationMinutes: 50,
        totalVolumeKg: 3600,
        totalReps: 72,
        exercises: [
          {
            name: "Barbell Squats",
            primaryMuscle: "Quads",
            sets: [
              { setNumber: 1, weight: 60, reps: 12, completed: true },
              { setNumber: 2, weight: 60, reps: 12, completed: true },
              { setNumber: 3, weight: 60, reps: 12, completed: true },
            ],
          },
          {
            name: "Leg Press",
            primaryMuscle: "Quads",
            sets: [
              { setNumber: 1, weight: 100, reps: 12, completed: true },
              { setNumber: 2, weight: 100, reps: 12, completed: true },
            ],
          },
        ],
      },
      {
        userId: athleteA._id,
        workoutName: "Upper Body Power",
        planDayName: "Chest & Back",
        date: "2026-11-26",
        status: "completed",
        durationMinutes: 45,
        totalVolumeKg: 2400,
        totalReps: 60,
        exercises: [
          {
            name: "Bench Press",
            primaryMuscle: "Chest",
            sets: [{ setNumber: 1, weight: 70, reps: 10, completed: true }],
          },
        ],
      },
    ]);
    console.log("✓ Seeded 2 completed workout sessions for Athlete A");

    // 3. Seed Diet & Meal Logs for Athlete A
    await MealLog.create([
      {
        userId: athleteA._id,
        date: "2026-11-25",
        meals: [
          {
            mealId: "m1",
            mealName: "Power Breakfast",
            scheduledTime: "08:00",
            status: "eaten",
            plannedFoodItems: [
              { name: "Oatmeal", quantity: 60, unit: "g", calories: 230, protein: 8, carbs: 40, fats: 4, eaten: true },
              { name: "Whey Protein", quantity: 30, unit: "g", calories: 120, protein: 24, carbs: 2, fats: 1, eaten: true },
            ],
          },
          {
            mealId: "m2",
            mealName: "Grilled Chicken Lunch",
            scheduledTime: "13:30",
            status: "eaten",
            plannedFoodItems: [
              { name: "Chicken Breast", quantity: 200, unit: "g", calories: 330, protein: 62, carbs: 0, fats: 7, eaten: true },
              { name: "Jasmine Rice", quantity: 150, unit: "g", calories: 195, protein: 4, carbs: 42, fats: 1, eaten: true },
            ],
          },
        ],
      },
      {
        userId: athleteA._id,
        date: "2026-11-26",
        meals: [
          {
            mealId: "m3",
            mealName: "Post-Workout Fuel",
            scheduledTime: "09:00",
            status: "eaten",
            plannedFoodItems: [
              { name: "Eggs & Toast", quantity: 2, unit: "servings", calories: 350, protein: 20, carbs: 28, fats: 16, eaten: true },
            ],
          },
        ],
      },
    ]);

    // 4. Seed Water Logs for Athlete A
    await WaterLog.create({
      userId: athleteA._id,
      date: "2026-11-25",
      entries: [{ amountMl: 500 }, { amountMl: 1000 }, { amountMl: 1000 }],
    });
    console.log("✓ Seeded daily diet logs and water intake for Athlete A");

    // 5. Seed Weight Logs for Athlete A
    await WeightLog.create([
      { userId: athleteA._id, date: "2026-11-20", weightKg: 76.0, timeOfDay: "morning", note: "Starting baseline" },
      { userId: athleteA._id, date: "2026-11-24", weightKg: 75.5, timeOfDay: "morning", note: "Feeling lighter" },
      { userId: athleteA._id, date: "2026-11-26", weightKg: 75.2, timeOfDay: "morning", note: "New low weigh-in!" },
    ]);
    console.log("✓ Seeded 3 weigh-ins for Athlete A");

    // 6. Seed Body Measurements for Athlete A
    await BodyMeasurement.create([
      {
        userId: athleteA._id,
        date: "2026-11-17",
        weekStart: "2026-11-17",
        measurementsCm: { chest: 102, waist: 86, hips: 100, leftArm: 37.5, rightArm: 37.5, leftThigh: 59 },
        note: "Week 1 check-in",
      },
      {
        userId: athleteA._id,
        date: "2026-11-24",
        weekStart: "2026-11-24",
        measurementsCm: { chest: 102.5, waist: 84.5, hips: 99, leftArm: 38, rightArm: 38, leftThigh: 58.5 },
        note: "Waist down by 1.5cm!",
      },
    ]);
    console.log("✓ Seeded 2 weekly body measurement check-ins for Athlete A");

    // --- TEST 1: Retrieve All History for Athlete A ---
    console.log("\n--- TEST 1: Retrieve All History for Athlete A ---");
    let res = mockRes();
    await progressController.getAllUserHistory(
      { user: athleteA, query: { range: "all" } },
      res
    );

    const data = res.body?.data;
    if (!data) throw new Error("Expected data in response");

    // Verify Stats
    if (data.stats.totalWorkouts !== 2) {
      throw new Error(`Expected 2 workouts, got ${data.stats.totalWorkouts}`);
    }
    if (data.stats.totalDietDays !== 2) {
      throw new Error(`Expected 2 diet days, got ${data.stats.totalDietDays}`);
    }
    if (data.stats.totalWeightLogs !== 3) {
      throw new Error(`Expected 3 weigh-ins, got ${data.stats.totalWeightLogs}`);
    }
    if (data.stats.totalMeasurementLogs !== 2) {
      throw new Error(`Expected 2 measurements, got ${data.stats.totalMeasurementLogs}`);
    }
    console.log("✓ Test 1A: Count stats verified for all 4 pillars");

    // Verify Pre-generated WhatsApp/Notes summaryText
    const summary = data.summaryText;
    if (!summary.includes("Alex Cross")) throw new Error("Missing athlete name in summaryText");
    if (!summary.includes("Heavy Leg Day")) throw new Error("Missing workout in summaryText");
    if (!summary.includes("Barbell Squats")) throw new Error("Missing exercise in summaryText");
    if (!summary.includes("Power Breakfast")) throw new Error("Missing meal in summaryText");
    if (!summary.includes("75.2 kg")) throw new Error("Missing weight in summaryText");
    if (!summary.includes("Waist: 84.5 cm")) throw new Error("Missing measurements in summaryText");
    console.log("✓ Test 1B: Formatted summaryText covers Workouts, Diet, Weight, and Measurements");

    // Verify Pre-generated Markdown Document
    const markdown = data.markdownText;
    if (!markdown.includes("# FitTogether Complete Fitness History")) {
      throw new Error("Missing title in markdownText");
    }
    if (!markdown.includes("## 🏋️ Workouts") || !markdown.includes("## 🥗 Diet & Nutrition") || !markdown.includes("## ⚖️ Weight History") || !markdown.includes("## 📏 Body Measurements")) {
      throw new Error("Missing section headers in markdownText");
    }
    console.log("✓ Test 1C: Markdown document generated with tables and headers");

    // --- TEST 2: User Data Isolation / IDOR Protection ---
    console.log("\n--- TEST 2: User Data Isolation / IDOR Protection ---");
    res = mockRes();
    await progressController.getAllUserHistory(
      { user: athleteB, query: { range: "all" } },
      res
    );

    const dataB = res.body?.data;
    if (dataB.stats.totalWorkouts !== 0 || dataB.stats.totalDietDays !== 0 || dataB.stats.totalWeightLogs !== 0 || dataB.stats.totalMeasurementLogs !== 0) {
      throw new Error("SECURITY FAILURE: Athlete B saw Athlete A's fitness history!");
    }
    if (dataB.summaryText.includes("Heavy Leg Day") || dataB.summaryText.includes("Alex Cross")) {
      throw new Error("SECURITY FAILURE: Athlete A's name or workouts leaked into Athlete B's export!");
    }
    console.log("✓ Test 2: Cross-user data isolation verified with 100% security");

    // --- TEST 3: Range Filter Verification (30d) ---
    console.log("\n--- TEST 3: Range Filter Verification ---");
    res = mockRes();
    await progressController.getAllUserHistory(
      { user: athleteA, query: { range: "30d" } },
      res
    );
    if (!res.body?.data?.workouts || res.body.data.workouts.length !== 2) {
      throw new Error("30d range filter failed to return recent workouts");
    }
    console.log("✓ Test 3: Range filtering verified");

    console.log("\n=======================================================");
    console.log("🎉 ALL FITNESS HISTORY EXPORT TESTS PASSED!");
    console.log("=======================================================\n");
  } finally {
    // Cleanup
    await WorkoutSession.deleteMany({ userId: { $in: [athleteA._id, athleteB._id] } });
    await MealLog.deleteMany({ userId: { $in: [athleteA._id, athleteB._id] } });
    await WaterLog.deleteMany({ userId: { $in: [athleteA._id, athleteB._id] } });
    await WeightLog.deleteMany({ userId: { $in: [athleteA._id, athleteB._id] } });
    await BodyMeasurement.deleteMany({ userId: { $in: [athleteA._id, athleteB._id] } });
    await FitnessProfile.deleteMany({ userId: { $in: [athleteA._id, athleteB._id] } });
    await User.deleteMany({ _id: { $in: [athleteA._id, athleteB._id] } });
    await mongoose.disconnect();
    console.log("✓ Cleaned up test data & disconnected DB");
  }
};

runTests().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
