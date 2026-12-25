const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const mongoose = require("mongoose");
const connectToDb = require("../Config/db");
const app = require("../App");
const User = require("../Modals/User");
const HairProfile = require("../Modals/HairProfile");
const HairRoutine = require("../Modals/HairRoutine");
const HairDailyLog = require("../Modals/HairDailyLog");
const { getLocalDateString, addDaysToDateString } = require("../Utils/date");
const {
  isHairStepScheduledForDate,
  computeHairLogSummary,
  resolveHairCalendarDayStatus,
} = require("../Utils/hairSchedule");

const createdUserIds = [];
let userA;
let userB;
let tokenA;
let tokenB;

const registerUser = async (name, suffix) => {
  const res = await request(app).post("/api/auth/register").send({
    name,
    email: `qa_hair_${suffix}_${Date.now()}@example.com`,
    password: "TestPassword123!",
    age: 26,
    height: 175,
    currentWeight: 70,
    fitnessGoal: "maintenance",
  });
  assert.strictEqual(res.status, 201);
  createdUserIds.push(res.body.data.user._id);
  return { user: res.body.data.user, token: res.body.data.accessToken };
};

before(async () => {
  await connectToDb();
  const a = await registerUser("Hair Tester A", "a");
  const b = await registerUser("Hair Tester B", "b");
  userA = a.user;
  tokenA = a.token;
  userB = b.user;
  tokenB = b.token;
});

after(async () => {
  if (createdUserIds.length > 0) {
    await Promise.all([
      HairProfile.deleteMany({ userId: { $in: createdUserIds } }),
      HairRoutine.deleteMany({ userId: { $in: createdUserIds } }),
      HairDailyLog.deleteMany({ userId: { $in: createdUserIds } }),
      User.deleteMany({ _id: { $in: createdUserIds } }),
    ]);
  }
  await mongoose.connection.close();
});

test("Unit: Hair scheduling & Wash-Day summary math", () => {
  const tue = "2026-12-22"; // Tuesday (2)
  const wed = "2026-12-23"; // Wednesday (3)
  const routine = { isActive: true };

  assert.strictEqual(
    isHairStepScheduledForDate({ isActive: true, frequency: "custom", weekdays: [2, 5] }, routine, tue),
    true
  );
  assert.strictEqual(
    isHairStepScheduledForDate({ isActive: true, frequency: "custom", weekdays: [2, 5] }, routine, wed),
    false
  );

  const sum = computeHairLogSummary([
    { routineType: "am", status: "completed", isOptional: false },
    { routineType: "wash_day", status: "completed", isOptional: false },
    { routineType: "pm", status: "pending", isOptional: false },
  ]);
  assert.strictEqual(sum.amPercent, 100);
  assert.strictEqual(sum.washPercent, 100);
  assert.strictEqual(sum.pmPercent, 0);
  assert.strictEqual(resolveHairCalendarDayStatus(sum), "partial");
});

test("Integration: Hair CRUD, duplicate step guard, Tick All routine-status, history preservation & AI", async () => {
  // Duplicate step name rejected
  const dupRes = await request(app)
    .post("/api/hair/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Wash Day",
      routineType: "wash_day",
      steps: [
        { name: "Shampoo", category: "shampoo" },
        { name: "shampoo", category: "shampoo" },
      ],
    });
  assert.strictEqual(dupRes.status, 400);

  // Create valid Morning + Night hair routines
  const amRes = await request(app)
    .post("/api/hair/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Daily Scalp Care",
      routineType: "am",
      steps: [
        { stepId: "h1", name: "Scalp Massage", category: "scalp_treatment" },
        { stepId: "h2", name: "Leave-In Serum", category: "leave_in", isOptional: true },
      ],
    });
  assert.strictEqual(amRes.status, 201);
  const amId = amRes.body.data.routine._id;

  const pmRes = await request(app)
    .post("/api/hair/routines")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Night Hair Protection",
      routineType: "pm",
      steps: [
        { stepId: "p1", name: "Loose Silk Braid", category: "other" },
      ],
    });
  assert.strictEqual(pmRes.status, 201);

  // Cross-user isolation
  const crossEdit = await request(app)
    .put(`/api/hair/routines/${amId}`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ name: "Unauthorized" });
  assert.strictEqual(crossEdit.status, 404);

  // Tick All on AM routine
  const todayStr = getLocalDateString(new Date(), userA.timezone || "Asia/Kolkata");
  const bulkRes = await request(app)
    .post("/api/hair/day/routine-status")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ date: todayStr, routineType: "am", status: "completed" });
  assert.strictEqual(bulkRes.status, 200);
  assert.strictEqual(bulkRes.body.data.summary.amPercent, 100);

  // Seed historical snapshot yesterday & verify intact after deleting current routines
  const yesterday = addDaysToDateString(todayStr, -1);
  await HairDailyLog.create({
    userId: userA._id,
    date: yesterday,
    notes: "Rosemary oiling went great",
    steps: [
      {
        stepKey: "hist_oil",
        routineType: "weekly",
        stepId: "hist_oil",
        name: "Pre-Wash Rosemary Oil",
        status: "completed",
        completedAt: new Date(),
      },
    ],
  });

  await request(app)
    .delete(`/api/hair/routines/${amId}`)
    .set("Authorization", `Bearer ${tokenA}`);

  const pastRes = await request(app)
    .get(`/api/hair/day?date=${yesterday}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(pastRes.status, 200);
  assert.strictEqual(pastRes.body.data.log.steps[0].name, "Pre-Wash Rosemary Oil");

  // AI Profile, Generator preview (non-destructive), Apply, Assistant
  const profRes = await request(app)
    .put("/api/hair/profile")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      scalpType: "oily",
      hairType: "wavy",
      concerns: ["Hair Fall / Thinning", "Frizz / Dryness"],
      allergiesOrSensitivities: ["Sulfates"],
      washFrequency: "twice_weekly",
      preferredStepCount: 4,
    });
  assert.strictEqual(profRes.status, 200);

  const genRes = await request(app)
    .post("/api/hair/ai/generate-routine")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({});
  assert.strictEqual(genRes.status, 200);
  const preview = genRes.body.data.preview;
  assert.ok(preview.amRoutine);
  assert.ok(preview.washDayRoutine || preview.pmRoutine);

  const applyRes = await request(app)
    .post("/api/hair/ai/apply-generated")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      routines: [preview.amRoutine, preview.washDayRoutine || preview.pmRoutine].filter(Boolean),
    });
  assert.strictEqual(applyRes.status, 201);

  const assistRes = await request(app)
    .post("/api/hair/ai/assistant")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ question: "How often should I wash my wavy hair?" });
  assert.strictEqual(assistRes.status, 200);
  assert.ok(assistRes.body.data.answer.length > 15);
  assert.ok(assistRes.body.data.disclaimer);

  // Clean up test skin docs created below in same after hook if needed
  const SkinRoutine = require("../Modals/SkinRoutine");
  const SkinDailyLog = require("../Modals/SkinDailyLog");

  // JSON Routine Import for Hair (including weekday name normalization)
  const hairJsonRes = await request(app)
    .post("/api/hair/routines/import-json")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      routines: [
        {
          name: "JSON Scalp & Wash Plan",
          routineType: "wash_day",
          timeOfDay: "19:30",
          steps: [
            { name: "Rosemary Pre-Oil", category: "oil_massage", frequency: "custom", weekdays: ["Wed", "Sun"] },
            "Gentle Shampoo Step",
          ],
        },
      ],
    });
  assert.strictEqual(hairJsonRes.status, 201);
  assert.strictEqual(hairJsonRes.body.data.routines.length, 1);
  assert.deepStrictEqual(hairJsonRes.body.data.routines[0].steps[0].weekdays, [3, 0]);
  assert.strictEqual(hairJsonRes.body.data.routines[0].source, "template");

  // JSON Routine Import for Skin (via fenced jsonText string)
  const skinJsonRes = await request(app)
    .post("/api/skin/routines/import-json")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      jsonText: '```json\n{"name":"JSON Barrier Glow","routineType":"pm","steps":[{"name":"Ceramide Wash","category":"cleanser"}]}\n```',
    });
  assert.strictEqual(skinJsonRes.status, 201);
  assert.strictEqual(skinJsonRes.body.data.routines[0].name, "JSON Barrier Glow");

  // Reject duplicate steps inside imported JSON
  const badJsonRes = await request(app)
    .post("/api/skin/routines/import-json")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      routines: [{ name: "Bad Dupes", steps: ["Cleanser", "cleanser"] }],
    });
  assert.strictEqual(badJsonRes.status, 400);

  await Promise.all([
    SkinRoutine.deleteMany({ userId: { $in: createdUserIds } }),
    SkinDailyLog.deleteMany({ userId: { $in: createdUserIds } }),
  ]);
});
