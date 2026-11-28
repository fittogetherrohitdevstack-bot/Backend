const mongoose = require("mongoose");
const connectToDb = require("../Config/db");

const User = require("../Modals/User");
const WorkoutSession = require("../Modals/WorkoutSession");
const WorkoutPlan = require("../Modals/WorkoutPlan");
const Exercise = require("../Modals/Exercise");

const workoutController = require("../Controllers/workoutController");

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
  console.log("=== RUNNING AUTOMATIC PREVIOUS EXERCISE REUSE QA SUITE ===");

  await connectToDb();
  console.log("✓ Connected to MongoDB");

  const athleteEmail = `recurring_athlete_${Date.now()}@fittogether.test`;
  const athlete = await User.create({
    name: "Recurring Athlete",
    email: athleteEmail,
    password: "Password123!",
    timezone: "UTC",
  });
  console.log("✓ Created test athlete:", athlete.email);

  const intruderEmail = `intruder_athlete_${Date.now()}@fittogether.test`;
  const athleteB = await User.create({
    name: "Intruder Athlete",
    email: intruderEmail,
    password: "Password123!",
    timezone: "UTC",
  });

  try {
    // 0. Seed a Workout Plan with a 7-day schedule
    const plan = await WorkoutPlan.create({
      userId: athlete._id,
      name: "7-Day Split Plan",
      description: "Complete recurring split",
      daysPerWeek: 7,
      schedule: [
        { dayOfWeek: 1, dayName: "Leg Day", targetMuscles: ["Quads", "Hamstrings", "Calves"], exercises: [] },
        { dayOfWeek: 2, dayName: "Chest Day", targetMuscles: ["Chest"], exercises: [] },
        { dayOfWeek: 3, dayName: "Back Day", targetMuscles: ["Back"], exercises: [] },
        { dayOfWeek: 4, dayName: "Shoulder Day", targetMuscles: ["Shoulders"], exercises: [] },
        { dayOfWeek: 5, dayName: "Arms Day", targetMuscles: ["Biceps", "Triceps"], exercises: [] },
        { dayOfWeek: 6, dayName: "Cardio", targetMuscles: ["Cardio"], exercises: [] },
        { dayOfWeek: 0, dayName: "Rest", isRestDay: true, exercises: [] },
      ],
      isCustom: true,
      isActive: true,
    });
    console.log("✓ Created 7-day Workout Plan:", plan.name);

    // TEST 1: First-time workout (No history)
    console.log("\n--- TEST 1: First-time workout (No history) ---");
    let res = mockRes();
    await workoutController.getPreviousDayExercises(
      {
        user: athlete,
        query: {
          planId: plan._id.toString(),
          dayOfWeek: "1",
          workoutName: "Leg Day",
          dayName: "Leg Day",
        },
      },
      res
    );

    if (res.body?.data?.hasPreviousWorkout !== false) {
      throw new Error(`Expected hasPreviousWorkout: false for first-time session, got ${res.body?.data?.hasPreviousWorkout}`);
    }
    if (res.body?.data?.exercises?.length !== 0) {
      throw new Error(`Expected 0 exercises for first-time session, got ${res.body?.data?.exercises?.length}`);
    }
    console.log("✓ Test 1 Passed: System correctly indicates hasPreviousWorkout: false for first cycle");

    // TEST 2: Complete Cycle 1 - Leg Day with 5 Exercises
    console.log("\n--- TEST 2: Complete Cycle 1 Leg Day with 5 exercises ---");
    const cycle1Date = "2026-11-16"; // A Monday (dayOfWeek: 1)
    const cycle1Session = await WorkoutSession.create({
      userId: athlete._id,
      workoutPlanId: plan._id,
      dayOfWeek: 1,
      planDayName: "Leg Day",
      workoutName: "Leg Day",
      date: cycle1Date,
      status: "completed",
      durationMinutes: 55,
      durationSeconds: 3300,
      totalVolumeKg: 4920,
      totalReps: 189,
      caloriesBurned: 362,
      targetMuscles: ["Quads", "Hamstrings", "Calves"],
      exercises: [
        {
          name: "Squats",
          primaryMuscle: "Quads",
          sets: [
            { setNumber: 1, weight: 40, reps: 12, completed: true },
            { setNumber: 2, weight: 40, reps: 12, completed: true },
            { setNumber: 3, weight: 40, reps: 12, completed: true },
          ],
        },
        {
          name: "Leg Press",
          primaryMuscle: "Quads",
          sets: [
            { setNumber: 1, weight: 80, reps: 12, completed: true },
            { setNumber: 2, weight: 80, reps: 12, completed: true },
            { setNumber: 3, weight: 80, reps: 12, completed: true },
          ],
        },
        {
          name: "Leg Extension",
          primaryMuscle: "Quads",
          sets: [
            { setNumber: 1, weight: 30, reps: 15, completed: true },
            { setNumber: 2, weight: 30, reps: 15, completed: true },
            { setNumber: 3, weight: 30, reps: 15, completed: true },
          ],
        },
        {
          name: "Leg Curl",
          primaryMuscle: "Hamstrings",
          sets: [
            { setNumber: 1, weight: 25, reps: 12, completed: true },
            { setNumber: 2, weight: 25, reps: 12, completed: true },
            { setNumber: 3, weight: 25, reps: 12, completed: true },
          ],
        },
        {
          name: "Calf Raises",
          primaryMuscle: "Calves",
          sets: [
            { setNumber: 1, weight: 20, reps: 15, completed: true },
            { setNumber: 2, weight: 20, reps: 15, completed: true },
            { setNumber: 3, weight: 20, reps: 15, completed: true },
          ],
        },
      ],
    });
    console.log("✓ Test 2 Passed: Cycle 1 Leg Day saved and completed with ID:", cycle1Session._id);

    // TEST 3: Retrieve Previous Exercises for Cycle 2 Leg Day
    console.log("\n--- TEST 3: Retrieve Previous Exercises for Cycle 2 Leg Day ---");
    res = mockRes();
    await workoutController.getPreviousDayExercises(
      {
        user: athlete,
        query: {
          planId: plan._id.toString(),
          dayOfWeek: "1",
          workoutName: "Leg Day",
          dayName: "Leg Day",
        },
      },
      res
    );

    const prevData = res.body?.data;
    if (!prevData?.hasPreviousWorkout) {
      throw new Error("Expected hasPreviousWorkout: true for Cycle 2");
    }
    if (prevData?.previousSession?.exercisesCount !== 5) {
      throw new Error(`Expected 5 exercises, got ${prevData?.previousSession?.exercisesCount}`);
    }

    const squats = prevData.previousSession.exercises.find((e) => e.name === "Squats");
    const legPress = prevData.previousSession.exercises.find((e) => e.name === "Leg Press");
    if (!squats || !legPress) {
      throw new Error("Missing expected exercises in returned previous session");
    }

    console.log("✓ Squats last performed summary:", squats.lastPerformedText);
    if (!squats.lastPerformedText.includes("40 kg")) {
      throw new Error(`Expected Squats lastPerformedText to contain '40 kg', got '${squats.lastPerformedText}'`);
    }

    // Verify starting sets are populated with last performed weight/reps with completed: false
    if (squats.sets.length !== 3) {
      throw new Error(`Expected 3 sets for Squats, got ${squats.sets.length}`);
    }
    if (squats.sets[0].weight !== 40 || squats.sets[0].reps !== 12 || squats.sets[0].completed !== false) {
      throw new Error(`Squats set 1 starting values mismatch: weight=${squats.sets[0].weight}, reps=${squats.sets[0].reps}, completed=${squats.sets[0].completed}`);
    }
    console.log("✓ Test 3 Passed: Cycle 2 successfully retrieved all 5 exercises with pre-populated starting weights");

    // TEST 4: Option A - Start Cycle 2 with All Reused Exercises
    console.log("\n--- TEST 4: Start Cycle 2 with All Reused Exercises ---");
    res = mockRes();
    await workoutController.startWorkoutSession(
      {
        user: athlete,
        body: {
          workoutPlanId: plan._id.toString(),
          dayOfWeek: 1,
          planDayName: "Leg Day",
          workoutName: "Leg Day",
          exercises: prevData.previousSession.exercises,
        },
      },
      res
    );

    const activeCycle2Session = res.body?.data?.session;
    if (!activeCycle2Session) {
      throw new Error("Failed to start Cycle 2 workout session");
    }
    if (activeCycle2Session.exercises.length !== 5) {
      throw new Error(`Expected 5 exercises in live session, got ${activeCycle2Session.exercises.length}`);
    }
    if (activeCycle2Session.exercises[0].sets[0].weight !== 40) {
      throw new Error(`Starting weight not preserved in active session: got ${activeCycle2Session.exercises[0].sets[0].weight}`);
    }
    if (activeCycle2Session.exercises[0].sets[0].completed !== false) {
      throw new Error("Expected active starting sets to be completed: false");
    }
    console.log("✓ Test 4 Passed: Live tracker started with all 5 reused exercises");

    // TEST 5: Complete Cycle 2 with Progressive Overload (45 kg Squats)
    console.log("\n--- TEST 5: Complete Cycle 2 with Progressive Overload ---");
    res = mockRes();
    const updatedCycle2Exercises = activeCycle2Session.exercises.map((ex) => ({
      ...ex,
      sets: ex.sets.map((s) => ({
        ...s,
        weight: ex.name === "Squats" ? 45 : ex.name === "Leg Press" ? 85 : s.weight,
        reps: s.reps,
        completed: true,
      })),
    }));

    await workoutController.finishWorkoutSession(
      {
        user: athlete,
        params: { id: activeCycle2Session._id.toString() },
        body: {
          exercises: updatedCycle2Exercises,
          durationSeconds: 3400,
          notes: "Felt great, increased squat weight to 45kg!",
        },
      },
      res
    );

    if (res.body?.data?.session?.status !== "completed") {
      throw new Error("Expected finished session status to be 'completed'");
    }
    console.log("✓ Test 5 Passed: Cycle 2 session finished successfully with upgraded weights");

    // TEST 6: Strict Verification of Historical Data Preservation
    console.log("\n--- TEST 6: Historical Preservation Verification ---");
    const verifiedCycle1 = await WorkoutSession.findById(cycle1Session._id);
    if (!verifiedCycle1) {
      throw new Error("Cycle 1 session was lost!");
    }
    const cycle1Squats = verifiedCycle1.exercises.find((e) => e.name === "Squats");
    if (cycle1Squats.sets[0].weight !== 40) {
      throw new Error(`CRITICAL: Cycle 1 historical weight was overwritten to ${cycle1Squats.sets[0].weight}! Must be 40.`);
    }

    const verifiedCycle2 = await WorkoutSession.findById(activeCycle2Session._id);
    const cycle2Squats = verifiedCycle2.exercises.find((e) => e.name === "Squats");
    if (cycle2Squats.sets[0].weight !== 45) {
      throw new Error(`Cycle 2 weight expected 45, got ${cycle2Squats.sets[0].weight}`);
    }

    if (verifiedCycle1._id.toString() === verifiedCycle2._id.toString()) {
      throw new Error("CRITICAL: Cycle 1 and Cycle 2 are the same session! Must be independent.");
    }
    console.log("✓ Test 6 Passed: Cycle 1 history preserved completely (40kg) while Cycle 2 is independent (45kg)");

    // TEST 7: Query Cycle 3 Previous Exercises -> Now returns Cycle 2 (45 kg)
    console.log("\n--- TEST 7: Query Cycle 3 -> Progression to Cycle 2's weights ---");
    res = mockRes();
    await workoutController.getPreviousDayExercises(
      {
        user: athlete,
        query: {
          planId: plan._id.toString(),
          dayOfWeek: "1",
          workoutName: "Leg Day",
          dayName: "Leg Day",
        },
      },
      res
    );

    const cycle3Prev = res.body?.data?.previousSession;
    const cycle3Squats = cycle3Prev.exercises.find((e) => e.name === "Squats");
    if (cycle3Squats.bestWeight !== 45) {
      throw new Error(`Expected Cycle 3 to recommend 45 kg, got ${cycle3Squats.bestWeight}`);
    }
    console.log("✓ Test 7 Passed: Cycle 3 correctly suggests latest overload (45 kg)");

    // TEST 8: Workout Day / Slot Isolation (Leg Day vs Chest Day)
    console.log("\n--- TEST 8: Workout Day / Slot Isolation ---");
    await WorkoutSession.create({
      userId: athlete._id,
      workoutPlanId: plan._id,
      dayOfWeek: 2,
      planDayName: "Chest Day",
      workoutName: "Chest Day",
      date: "2026-11-17",
      status: "completed",
      durationMinutes: 45,
      totalVolumeKg: 3000,
      totalReps: 100,
      targetMuscles: ["Chest"],
      exercises: [
        {
          name: "Barbell Bench Press",
          primaryMuscle: "Chest",
          sets: [{ setNumber: 1, weight: 60, reps: 10, completed: true }],
        },
      ],
    });

    res = mockRes();
    await workoutController.getPreviousDayExercises(
      {
        user: athlete,
        query: {
          planId: plan._id.toString(),
          dayOfWeek: "1",
          workoutName: "Leg Day",
          dayName: "Leg Day",
        },
      },
      res
    );
    const legDayCheck = res.body?.data?.previousSession;
    if (legDayCheck.workoutName !== "Leg Day" && legDayCheck.planDayName !== "Leg Day") {
      throw new Error(`Slot collision: Expected Leg Day, got ${legDayCheck.workoutName}`);
    }
    if (legDayCheck.exercises.some((e) => e.name === "Barbell Bench Press")) {
      throw new Error("Slot collision: Chest Day exercise leaked into Leg Day!");
    }
    console.log("✓ Test 8 Passed: Days/slots are completely isolated");

    // TEST 9: User Data Isolation & Security (IDOR Protection)
    console.log("\n--- TEST 9: User Data Isolation & Security ---");
    res = mockRes();
    await workoutController.getPreviousDayExercises(
      {
        user: athleteB,
        query: {
          planId: plan._id.toString(),
          dayOfWeek: "1",
          workoutName: "Leg Day",
        },
      },
      res
    );

    if (res.body?.data?.hasPreviousWorkout !== false) {
      throw new Error("IDOR Vulnerability: Athlete B was able to view Athlete A's previous workout!");
    }
    console.log("✓ Test 9 Passed: Cross-user data isolation strictly enforced");

    // TEST 10: Option B (Individual Selective Reuse)
    console.log("\n--- TEST 10: Option B (Individual Selective Reuse) ---");
    const chosenTwo = legDayCheck.exercises.slice(0, 2); // Select only 2 out of 5
    res = mockRes();
    await workoutController.startWorkoutSession(
      {
        user: athlete,
        body: {
          workoutPlanId: plan._id.toString(),
          dayOfWeek: 1,
          workoutName: "Leg Day (Express)",
          exercises: chosenTwo,
        },
      },
      res
    );
    const selectiveSession = res.body?.data?.session;
    if (selectiveSession.exercises.length !== 2) {
      throw new Error(`Expected 2 exercises for selective reuse, got ${selectiveSession.exercises.length}`);
    }
    console.log("✓ Test 10 Passed: Selective exercise reuse functions properly");

    // Clean up selective in-progress session
    await WorkoutSession.deleteOne({ _id: selectiveSession._id });

    console.log("\n=======================================================");
    console.log("🎉 ALL 10 TESTS PASSED SUCCESSFULLY! ZERO DEFECTS.");
    console.log("=======================================================\n");
  } finally {
    // Cleanup test users and plans
    await WorkoutSession.deleteMany({ userId: { $in: [athlete._id, athleteB._id] } });
    await WorkoutPlan.deleteMany({ userId: { $in: [athlete._id, athleteB._id] } });
    await User.deleteMany({ _id: { $in: [athlete._id, athleteB._id] } });
    await mongoose.disconnect();
    console.log("✓ Cleanup finished & DB disconnected");
  }
};

runTests().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
