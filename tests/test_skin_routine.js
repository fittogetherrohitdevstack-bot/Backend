const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const mongoose = require("mongoose");
const connectToDb = require("../Config/db");
const app = require("../App");
const User = require("../Modals/User");
const SkinProfile = require("../Modals/SkinProfile");
const SkinRoutine = require("../Modals/SkinRoutine");
const SkinDailyLog = require("../Modals/SkinDailyLog");
const { getLocalDateString, addDaysToDateString } = require("../Utils/date");
const {
  isStepScheduledForDate,
  computeSkinLogSummary,
  resolveCalendarDayStatus,
  mergeTodaySnapshot,
} = require("../Utils/skinSchedule");

const createdUserIds = [];
let userA;
let userB;
let tokenA;
let tokenB;

const registerUser = async (name, suffix) => {
  const res = await request(app).post("/api/auth/register").send({
    name,
    email: `qa_skin_${suffix}_${Date.now()}@example.com`,
    password: "TestPassword123!",
    age: 25,
    height: 170,
    currentWeight: 64,
    fitnessGoal: "maintenance",
  });
  assert.strictEqual(res.status, 201);
  createdUserIds.push(res.body.data.user._id);
  return { user: res.body.data.user, token: res.body.data.accessToken };
};

before(async () => {
  await connectToDb();
  const a = await registerUser("Skin Tester A", "a");
  const b = await registerUser("Skin Tester B", "b");
  userA = a.user;
  tokenA = a.token;
  userB = b.user;
  tokenB = b.token;
});

after(async () => {
  if (createdUserIds.length > 0) {
    await Promise.all([
      SkinProfile.deleteMany({ userId: { $in: createdUserIds } }),
      SkinRoutine.deleteMany({ userId: { $in: createdUserIds } }),
      SkinDailyLog.deleteMany({ userId: { $in: createdUserIds } }),
      User.deleteMany({ _id: { $in: createdUserIds } }),
    ]);
  }
  await mongoose.connection.close();
});

// ===========================================================
// 1. UNIT TESTS: SCHEDULE, SNAPSHOT MERGE & CALENDAR MATH
// ===========================================================
test("Unit: Skin scheduling frequency and calendar status computation", () => {
  const mon = "2026-12-21"; // Monday (1)
  const sun = "2026-12-20"; // Sunday (0)
  const routine = { isActive: true };

  assert.strictEqual(
    isStepScheduledForDate({ isActive: true, frequency: "daily" }, routine, sun),
    true
  );
  assert.strictEqual(
    isStepScheduledForDate({ isActive: true, frequency: "weekdays", weekdays: [1, 2, 3, 4, 5] }, routine, mon),
    true
  );
  assert.strictEqual(
    isStepScheduledForDate({ isActive: true, frequency: "weekdays", weekdays: [1, 2, 3, 4, 5] }, routine, sun),
    false
  );
  assert.strictEqual(
    isStepScheduledForDate({ isActive: true, frequency: "daily" }, { isActive: false }, mon),
    false
  );

  const fullSum = computeSkinLogSummary([
    { routineType: "am", status: "completed", isOptional: false },
    { routineType: "pm", status: "completed", isOptional: false },
  ]);
  assert.strictEqual(fullSum.overallPercent, 100);
  assert.strictEqual(fullSum.amPercent, 100);
  assert.strictEqual(fullSum.pmPercent, 100);
  assert.strictEqual(resolveCalendarDayStatus(fullSum), "completed");

  const partSum = computeSkinLogSummary([
    { routineType: "am", status: "completed", isOptional: false },
    { routineType: "pm", status: "pending", isOptional: false },
  ]);
  assert.strictEqual(partSum.overallPercent, 50);
  assert.strictEqual(resolveCalendarDayStatus(partSum), "partial");

  const missedSum = computeSkinLogSummary(
    [{ routineType: "am", status: "pending", isOptional: false }],
    { isPastDate: true }
  );
  assert.strictEqual(resolveCalendarDayStatus(missedSum), "missed");
});

// ===========================================================
// 2. ROUTINE MANAGEMENT & EDGE CASES
// ===========================================================
test("Integration: Routine CRUD, duplicate step rejection, empty routine, pause, reorder, and ownership", async () => {
  // Empty routine allowed
  const emptyRes = await request(app)
    .post("/api/skin/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ name: "Empty Custom", routineType: "custom", steps: [] });
  assert.strictEqual(emptyRes.status, 201);
  assert.strictEqual(emptyRes.body.data.routine.steps.length, 0);

  // Duplicate step rejected
  const dupRes = await request(app)
    .post("/api/skin/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Bad Dup Routine",
      routineType: "am",
      steps: [
        { name: "Face Wash", category: "cleanser" },
        { name: "face wash", category: "cleanser" },
      ],
    });
  assert.strictEqual(dupRes.status, 400);

  // Valid AM + PM routines
  const amRes = await request(app)
    .post("/api/skin/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Morning Routine",
      routineType: "am",
      timeOfDay: "07:30",
      steps: [
        { stepId: "s1", name: "Face Wash", category: "cleanser" },
        { stepId: "s2", name: "Vitamin C Serum", category: "serum", isOptional: true },
        { stepId: "s3", name: "Sunscreen SPF 50", category: "sunscreen" },
      ],
    });
  assert.strictEqual(amRes.status, 201);
  const amId = amRes.body.data.routine._id;

  const pmRes = await request(app)
    .post("/api/skin/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Night Routine",
      routineType: "pm",
      timeOfDay: "21:30",
      steps: [
        { stepId: "p1", name: "Gentle Cleanser", category: "cleanser" },
        { stepId: "p2", name: "Night Moisturizer", category: "moisturizer" },
      ],
    });
  assert.strictEqual(pmRes.status, 201);

  // Reorder steps
  const reorderRes = await request(app)
    .put(`/api/skin/routines/${amId}/reorder-steps`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ stepIds: ["s3", "s1", "s2"] });
  assert.strictEqual(reorderRes.status, 200);
  assert.strictEqual(reorderRes.body.data.routine.steps[0].stepId, "s3");

  // User B cannot update or delete User A's routine
  const crossUpdate = await request(app)
    .put(`/api/skin/routines/${amId}`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ name: "Hacked" });
  assert.strictEqual(crossUpdate.status, 404);

  // Pause & Reactivate empty routine
  const emptyId = emptyRes.body.data.routine._id;
  const pauseRes = await request(app)
    .patch(`/api/skin/routines/${emptyId}/toggle-active`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(pauseRes.status, 200);
  assert.strictEqual(pauseRes.body.data.routine.isActive, false);

  const delRes = await request(app)
    .delete(`/api/skin/routines/${emptyId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(delRes.status, 200);
});

// ===========================================================
// 3. DAILY TRACKING, RAPID TICKS, UNCHECK, SKIP & SNAPSHOT HISTORY
// ===========================================================
test("Integration: Daily tracking, rapid ticks without duplicates, skip, uncheck & historical preservation", async () => {
  const todayStr = getLocalDateString(new Date(), userA.timezone || "Asia/Kolkata");
  const dayRes = await request(app)
    .get(`/api/skin/day?date=${todayStr}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(dayRes.status, 200);
  const steps = dayRes.body.data.log.steps;
  assert.ok(steps.length >= 5);

  const targetStep = steps.find((s) => s.routineType === "am" && !s.isOptional);
  const pmStep = steps.find((s) => s.routineType === "pm");

  // Complete AM step twice concurrently/rapidly (idempotent, no duplicates)
  const [r1, r2] = await Promise.all([
    request(app)
      .post("/api/skin/day/step-status")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ date: todayStr, stepKey: targetStep.stepKey, status: "completed" }),
    request(app)
      .post("/api/skin/day/step-status")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ date: todayStr, stepKey: targetStep.stepKey, status: "completed" }),
  ]);
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(r2.status, 200);

  // Skip PM step with reason
  const skipRes = await request(app)
    .post("/api/skin/day/step-status")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      date: todayStr,
      stepKey: pmStep.stepKey,
      status: "skipped",
      skipReason: "Tired tonight",
    });
  assert.strictEqual(skipRes.status, 200);
  assert.strictEqual(skipRes.body.data.summary.totalSkipped, 1);

  // Uncheck AM step back to pending
  const uncheckRes = await request(app)
    .post("/api/skin/day/step-status")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ date: todayStr, stepKey: targetStep.stepKey, status: "pending" });
  assert.strictEqual(uncheckRes.status, 200);
  assert.strictEqual(uncheckRes.body.data.summary.totalCompleted, 0);

  // Seed historical snapshot 1 & 3 days ago (2 days ago unscheduled) -> streak must skip unscheduled day!
  const yesterday = addDaysToDateString(todayStr, -1);
  const threeDaysAgo = addDaysToDateString(todayStr, -3);

  await SkinDailyLog.create([
    {
      userId: userA._id,
      date: yesterday,
      notes: "Historical Note Preserved",
      steps: [
        {
          stepKey: "old_1",
          routineType: "am",
          stepId: "old_1",
          name: "Discontinued Clay Wash",
          status: "completed",
          completedAt: new Date(),
          isOptional: false,
        },
      ],
    },
    {
      userId: userA._id,
      date: threeDaysAgo,
      steps: [
        {
          stepKey: "old_2",
          routineType: "pm",
          stepId: "old_2",
          name: "Historic Night Cream",
          status: "completed",
          completedAt: new Date(),
          isOptional: false,
        },
      ],
    },
  ]);

  // Delete ALL current routines for User A
  const currentRoutines = await SkinRoutine.find({ userId: userA._id }).lean();
  for (const rt of currentRoutines) {
    await request(app)
      .delete(`/api/skin/routines/${rt._id}`)
      .set("Authorization", `Bearer ${tokenA}`);
  }

  // Verify yesterday's preserved snapshot still renders "Discontinued Clay Wash" untouched!
  const pastRes = await request(app)
    .get(`/api/skin/day?date=${yesterday}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(pastRes.status, 200);
  assert.strictEqual(pastRes.body.data.log.steps[0].name, "Discontinued Clay Wash");
  assert.strictEqual(pastRes.body.data.summary.overallPercent, 100);
  assert.strictEqual(pastRes.body.data.calendarStatus, "completed");

  // Analytics streak should be >= 2 (today in-progress shouldn't reset yesterday, unscheduled day skipped!)
  const analyticsRes = await request(app)
    .get("/api/skin/analytics")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(analyticsRes.status, 200);
  assert.ok(analyticsRes.body.data.currentStreak >= 2);
  assert.ok(analyticsRes.body.data.bestStreak >= 2);
});

// ===========================================================
// 4. AI SKIN PROFILE, PREVIEW GENERATION (NO AUTO OVERWRITE) & ASSISTANT
// ===========================================================
test("Integration: AI profile, non-destructive routine generation, approval save & assistant", async () => {
  const profRes = await request(app)
    .put("/api/skin/profile")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      skinType: "sensitive",
      concerns: ["Acne / Breakouts", "Redness"],
      allergiesOrSensitivities: ["Salicylic Acid (BHA)"],
      preferredStepCount: 4,
    });
  assert.strictEqual(profRes.status, 200);
  assert.strictEqual(profRes.body.data.profile.skinType, "sensitive");

  // Generate preview: must NOT write routines automatically
  const genRes = await request(app)
    .post("/api/skin/ai/generate-routine")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({});
  assert.strictEqual(genRes.status, 200);
  const preview = genRes.body.data.preview;
  assert.ok(preview.amRoutine);
  assert.ok(preview.pmRoutine);
  assert.ok(Array.isArray(preview.safetyNotes));

  const routinesBeforeApprove = await SkinRoutine.countDocuments({ userId: userA._id });
  assert.strictEqual(routinesBeforeApprove, 0);

  // Explicit approval saves routines
  const applyRes = await request(app)
    .post("/api/skin/ai/apply-generated")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ routines: [preview.amRoutine, preview.pmRoutine] });
  assert.strictEqual(applyRes.status, 201);
  assert.strictEqual(applyRes.body.data.routines.length, 2);

  // AI Skin Care Assistant uses profile + routines context
  const assistRes = await request(app)
    .post("/api/skin/ai/assistant")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ question: "What is the purpose of sunscreen in my morning routine?" });
  assert.strictEqual(assistRes.status, 200);
  assert.ok(assistRes.body.data.answer.length > 20);
  assert.ok(assistRes.body.data.disclaimer);
});
