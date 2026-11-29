const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const mongoose = require("mongoose");
const connectToDb = require("../Config/db");
const app = require("../App");
const User = require("../Modals/User");
const WorkoutSession = require("../Modals/WorkoutSession");
const VoiceConversation = require("../Modals/VoiceConversation");
const SleepLog = require("../Modals/SleepLog");

let testToken = "";
let testUserId = "";

before(async () => {
  await connectToDb();

  // Create a test user or register
  const testEmail = `voice_test_${Date.now()}@example.com`;
  const regRes = await request(app)
    .post("/api/auth/register")
    .send({
      name: "Voice Athlete",
      email: testEmail,
      password: "VoiceSecurePass123!",
      fitnessGoals: ["muscle_gain"],
    });

  if (regRes.status === 201) {
    testToken = regRes.body.data.accessToken;
    testUserId = regRes.body.data.user.id || regRes.body.data.user._id;
  }
});

after(async () => {
  if (testUserId) {
    await Promise.all([
      User.deleteOne({ _id: testUserId }),
      WorkoutSession.deleteMany({ userId: testUserId }),
      VoiceConversation.deleteMany({ userId: testUserId }),
      SleepLog.deleteMany({ userId: testUserId }),
    ]);
  }
  await mongoose.connection.close();
});

test("Voice API: Fast rule intent extraction for Rest Timer", async () => {
  const res = await request(app)
    .post("/api/voice/assistant/message")
    .set("Authorization", `Bearer ${testToken}`)
    .send({ message: "Mera rest timer 90 seconds ka laga de" });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.data.intent, "START_REST_TIMER");
  assert.strictEqual(res.body.data.entities.seconds, 90);
  assert.strictEqual(res.body.data.requiresConfirmation, false);
});

test("Voice API: Fast rule intent extraction for Set Logging with Confirmation", async () => {
  const res = await request(app)
    .post("/api/voice/assistant/message")
    .set("Authorization", `Bearer ${testToken}`)
    .send({ message: "Bench press mein 40 kilo ke 10 reps kiye" });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.data.intent, "LOG_EXERCISE_SET");
  assert.strictEqual(res.body.data.entities.weight, 40);
  assert.strictEqual(res.body.data.entities.reps, 10);
  assert.strictEqual(res.body.data.requiresConfirmation, true);
});

test("Voice API: Fast rule intent extraction for Workout Controls", async () => {
  const res = await request(app)
    .post("/api/voice/assistant/message")
    .set("Authorization", `Bearer ${testToken}`)
    .send({ message: "Aaj chest workout start kar" });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.data.intent, "START_WORKOUT");
  assert.strictEqual(res.body.data.entities.workoutName, "Chest & Triceps");
});

test("Voice API: Conversational AI reply in Hinglish", async () => {
  const res = await request(app)
    .post("/api/voice/assistant/message")
    .set("Authorization", `Bearer ${testToken}`)
    .send({ message: "Bench press karte waqt grip aur form kaisa hona chahiye?" });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(res.body.data.reply);
  assert.ok(res.body.data.reply.length > 10);
  assert.ok(res.body.data.spokenReply);
});

test("Voice API: History retrieval and clearing", async () => {
  const historyRes = await request(app)
    .get("/api/voice/assistant/history")
    .set("Authorization", `Bearer ${testToken}`);

  assert.strictEqual(historyRes.status, 200);
  assert.strictEqual(historyRes.body.success, true);
  assert.ok(Array.isArray(historyRes.body.data.history));
  assert.ok(historyRes.body.data.history.length >= 3);

  const clearRes = await request(app)
    .delete("/api/voice/assistant/history")
    .set("Authorization", `Bearer ${testToken}`);

  assert.strictEqual(clearRes.status, 200);
  assert.strictEqual(clearRes.body.success, true);

  const historyAfter = await request(app)
    .get("/api/voice/assistant/history")
    .set("Authorization", `Bearer ${testToken}`);

  assert.strictEqual(historyAfter.body.data.history.length, 0);
});

test("Voice API: Sleep logging intent and safe execution", async () => {
  const msgRes = await request(app)
    .post("/api/voice/assistant/message")
    .set("Authorization", `Bearer ${testToken}`)
    .send({ message: "Kal raat 8 ghante soya tha aur sleep quality achhi thi" });

  assert.strictEqual(msgRes.status, 200);
  assert.strictEqual(msgRes.body.success, true);
  assert.strictEqual(msgRes.body.data.intent, "LOG_SLEEP");
  assert.strictEqual(msgRes.body.data.entities.durationHours, 8);
  assert.strictEqual(msgRes.body.data.requiresConfirmation, true);

  const confirmRes = await request(app)
    .post("/api/voice/assistant/confirm")
    .set("Authorization", `Bearer ${testToken}`)
    .send({
      action: {
        intent: "LOG_SLEEP",
        entities: msgRes.body.data.entities,
      },
    });

  assert.strictEqual(confirmRes.status, 200);
  assert.strictEqual(confirmRes.body.success, true);
  assert.ok(confirmRes.body.data.sleepId);
  assert.strictEqual(confirmRes.body.data.durationHours, 8);
});

test("Voice API: Voice Settings get and patch", async () => {
  const getRes = await request(app)
    .get("/api/voice/assistant/settings")
    .set("Authorization", `Bearer ${testToken}`);

  assert.strictEqual(getRes.status, 200);
  assert.strictEqual(getRes.body.success, true);
  assert.ok(getRes.body.data.settings);

  const patchRes = await request(app)
    .patch("/api/voice/assistant/settings")
    .set("Authorization", `Bearer ${testToken}`)
    .send({
      autoSpeak: false,
      voiceName: "hi-IN",
      hapticsEnabled: true,
    });

  assert.strictEqual(patchRes.status, 200);
  assert.strictEqual(patchRes.body.success, true);
  assert.strictEqual(patchRes.body.data.settings.autoSpeak, false);
  assert.strictEqual(patchRes.body.data.settings.voiceName, "hi-IN");
});
