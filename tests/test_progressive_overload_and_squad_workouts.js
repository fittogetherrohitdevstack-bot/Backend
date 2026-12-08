const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const mongoose = require("mongoose");
const connectToDb = require("../Config/db");
const app = require("../App");
const User = require("../Modals/User");
const Group = require("../Modals/Group");
const Membership = require("../Modals/Membership");
const WorkoutSession = require("../Modals/WorkoutSession");
const PersonalRecord = require("../Modals/PersonalRecord");
const ProgressionIntention = require("../Modals/ProgressionIntention");
const ExerciseProgressionRule = require("../Modals/ExerciseProgressionRule");
const SquadWorkoutSubmission = require("../Modals/SquadWorkoutSubmission");
const Notification = require("../Modals/Notification");
const {
  validateAndSanitizeSet,
  computeUnassistedReps,
  evaluateDoubleProgression,
} = require("../Utils/progressionEngine");

const createdUserIds = [];
const createdGroupIds = [];
let userA;
let userB;
let userC;
let tokenA;
let tokenB;
let tokenC;
let squad1;
let squad2;

const registerHelper = async (name, suffix) => {
  const email = `qa_overload_${suffix}_${Date.now()}@example.com`;
  const res = await request(app).post("/api/auth/register").send({
    name,
    email,
    password: "TestPassword123!",
    age: 26,
    height: 176,
    currentWeight: 72,
    fitnessGoal: "muscle_gain",
  });
  assert.strictEqual(res.status, 201, `Failed registering ${name}: ${JSON.stringify(res.body)}`);
  const user = res.body.data.user;
  createdUserIds.push(user._id);
  return { user, token: res.body.data.accessToken };
};

before(async () => {
  await connectToDb();
  const a = await registerHelper("Athlete Alpha", "a");
  const b = await registerHelper("Athlete Beta", "b");
  const c = await registerHelper("Outsider Gamma", "c");
  userA = a.user;
  tokenA = a.token;
  userB = b.user;
  tokenB = b.token;
  userC = c.user;
  tokenC = c.token;

  squad1 = await Group.create({
    name: "QA Iron Squad 1",
    createdBy: userA._id,
  });
  createdGroupIds.push(squad1._id);

  await Membership.create([
    { groupId: squad1._id, userId: userA._id, role: "admin", status: "active" },
    { groupId: squad1._id, userId: userB._id, role: "member", status: "active" },
  ]);

  squad2 = await Group.create({
    name: "QA Rival Squad 2",
    createdBy: userC._id,
  });
  createdGroupIds.push(squad2._id);

  await Membership.create({
    groupId: squad2._id,
    userId: userC._id,
    role: "admin",
    status: "active",
  });
});

after(async () => {
  if (createdUserIds.length > 0) {
    await Promise.all([
      WorkoutSession.deleteMany({ userId: { $in: createdUserIds } }),
      PersonalRecord.deleteMany({ userId: { $in: createdUserIds } }),
      ProgressionIntention.deleteMany({ userId: { $in: createdUserIds } }),
      ExerciseProgressionRule.deleteMany({ userId: { $in: createdUserIds } }),
      SquadWorkoutSubmission.deleteMany({
        $or: [
          { submitterId: { $in: createdUserIds } },
          { recipientId: { $in: createdUserIds } },
        ],
      }),
      Notification.deleteMany({ userId: { $in: createdUserIds } }),
      Membership.deleteMany({ userId: { $in: createdUserIds } }),
      Group.deleteMany({ _id: { $in: createdGroupIds } }),
      User.deleteMany({ _id: { $in: createdUserIds } }),
    ]);
  }
  await mongoose.connection.close();
});

// ===========================================================
// 1. UNIT TESTS: RIR, ASSISTED REPS, DOUBLE PROGRESSION MATH
// ===========================================================
test("Unit: Set validation enforces RIR (0..5|null) and assistedReps <= reps", () => {
  const validLegacy = validateAndSanitizeSet({ weight: 40, reps: 10 }, 0);
  assert.strictEqual(validLegacy.valid, true);
  assert.strictEqual(validLegacy.set.rir, null);
  assert.strictEqual(validLegacy.set.assistedReps, null);
  assert.strictEqual(validLegacy.set.setType, "working");

  const validFull = validateAndSanitizeSet(
    { weight: 50, reps: 10, rir: 2, assistedReps: 2, setType: "working" },
    0
  );
  assert.strictEqual(validFull.valid, true);
  assert.strictEqual(computeUnassistedReps(validFull.set), 8);

  const badAssistedHigh = validateAndSanitizeSet(
    { weight: 50, reps: 8, assistedReps: 10 },
    0
  );
  assert.strictEqual(badAssistedHigh.valid, false);
  assert.match(badAssistedHigh.errors[0], /cannot exceed total reps/i);

  const badNegative = validateAndSanitizeSet(
    { weight: 50, reps: 8, assistedReps: -1 },
    0
  );
  assert.strictEqual(badNegative.valid, false);

  const badRir = validateAndSanitizeSet({ weight: 50, reps: 8, rir: 7 }, 0);
  assert.strictEqual(badRir.valid, false);
});

test("Unit: Double progression excludes warmup sets and assisted reps before recommending bump", () => {
  const readyRes = evaluateDoubleProgression({
    currentSets: [
      { weight: 20, reps: 15, completed: true, setType: "warmup" },
      { weight: 40, reps: 12, rir: 2, assistedReps: 0, completed: true, setType: "working" },
      { weight: 40, reps: 12, rir: 1, assistedReps: 0, completed: true, setType: "working" },
      { weight: 40, reps: 12, rir: 1, assistedReps: 0, completed: true, setType: "working" },
    ],
    rule: { minReps: 8, maxReps: 12, incrementKg: 2.5, targetRirMin: 1 },
  });
  assert.strictEqual(readyRes.status, "ready_to_increase");
  assert.strictEqual(readyRes.suggestedNextWeight, 42.5);
  assert.match(readyRes.recommendation, /target has been achieved/i);

  // Assisted reps must NOT count as unassisted reps meeting target!
  const assistedRes = evaluateDoubleProgression({
    currentSets: [
      { weight: 40, reps: 12, rir: 0, assistedReps: 3, completed: true, setType: "working" },
      { weight: 40, reps: 12, rir: 0, assistedReps: 2, completed: true, setType: "working" },
    ],
    rule: { minReps: 8, maxReps: 12, incrementKg: 2.5, targetRirMin: 1 },
  });
  assert.notStrictEqual(assistedRes.status, "ready_to_increase");

  // Target reps hit at RIR 0 -> consolidate instead of weight bump
  const failureRes = evaluateDoubleProgression({
    currentSets: [
      { weight: 40, reps: 12, rir: 0, assistedReps: 0, completed: true, setType: "working" },
      { weight: 40, reps: 12, rir: 0, assistedReps: 0, completed: true, setType: "working" },
    ],
    rule: { minReps: 8, maxReps: 12, incrementKg: 2.5, targetRirMin: 1 },
  });
  assert.strictEqual(failureRes.status, "consolidate");

  // Reps decreased compared to previous session -> rebuild
  const decreasedRes = evaluateDoubleProgression({
    previousSets: [
      { weight: 40, reps: 10, rir: 2, completed: true, setType: "working" },
      { weight: 40, reps: 10, rir: 1, completed: true, setType: "working" },
    ],
    currentSets: [
      { weight: 40, reps: 8, rir: 1, completed: true, setType: "working" },
      { weight: 40, reps: 7, rir: 0, completed: true, setType: "working" },
    ],
    rule: { minReps: 8, maxReps: 12, incrementKg: 2.5, targetRirMin: 1 },
  });
  assert.strictEqual(decreasedRes.status, "rebuild");
  assert.match(decreasedRes.recommendation, /reps decreased/i);
});

// ===========================================================
// 2. BACKWARD COMPATIBILITY FOR LEGACY WORKOUT RECORDS
// ===========================================================
test("Integration: Legacy workout records render cleanly with null RIR and null assistedReps", async () => {
  const legacySession = await WorkoutSession.create({
    userId: userA._id,
    date: "2026-10-15",
    workoutName: "Legacy Chest Day",
    status: "completed",
    durationMinutes: 40,
    totalVolumeKg: 1200,
    totalReps: 30,
    exercises: [
      {
        name: "Barbell Bench Press",
        primaryMuscle: "Chest",
        sets: [
          { setNumber: 1, weight: 40, reps: 10, completed: true },
          { setNumber: 2, weight: 40, reps: 10, completed: true },
          { setNumber: 3, weight: 40, reps: 10, completed: true },
        ],
      },
    ],
  });

  const detailRes = await request(app)
    .get(`/api/workouts/sessions/${legacySession._id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(detailRes.status, 200);
  const loadedSets = detailRes.body.data.session.exercises[0].sets;
  assert.strictEqual(loadedSets.length, 3);
  assert.strictEqual(loadedSets[0].rir, null);
  assert.strictEqual(loadedSets[0].assistedReps, null);

  const prevRes = await request(app)
    .get(`/api/workouts/exercises/${encodeURIComponent("Barbell Bench Press")}/previous-performance`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(prevRes.status, 200);
  assert.strictEqual(prevRes.body.data.hasPreviousPerformance, true);
  assert.strictEqual(prevRes.body.data.previousSession.sets[0].rir, null);
  assert.strictEqual(prevRes.body.data.previousSession.sets[0].assistedReps, null);
});

// ===========================================================
// 3. PER-SET RIR, ASSISTED REPS, PROGRESSION RULES & INTENTIONS
// ===========================================================
test("Integration: RIR & assisted reps validation, progression rules, and weight intention lifecycle", async () => {
  // Custom progression rule CRUD
  const putRuleRes = await request(app)
    .put(`/api/workouts/progression-rule/${encodeURIComponent("Barbell Bench Press")}`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      minReps: 6,
      maxReps: 10,
      incrementKg: 2.5,
      targetRirMin: 1,
    });
  assert.strictEqual(putRuleRes.status, 200);
  assert.strictEqual(putRuleRes.body.data.rule.minReps, 6);
  assert.strictEqual(putRuleRes.body.data.rule.maxReps, 10);

  // Start workout session
  const startRes = await request(app)
    .post("/api/workouts/sessions/start")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      workoutName: "Upper Push QA",
      exercises: [
        {
          name: "Barbell Bench Press",
          primaryMuscle: "Chest",
          sets: [
            { setNumber: 1, weight: 40, reps: 10, completed: false },
            { setNumber: 2, weight: 40, reps: 10, completed: false },
          ],
        },
      ],
    });
  assert.strictEqual(startRes.status, 201);
  const sessionId = startRes.body.data.session._id;

  // Reject invalid assistedReps > reps on live-save
  const badLiveRes = await request(app)
    .put(`/api/workouts/sessions/${sessionId}/live-save`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      exercises: [
        {
          name: "Barbell Bench Press",
          primaryMuscle: "Chest",
          sets: [{ setNumber: 1, weight: 40, reps: 8, assistedReps: 10, rir: 1, completed: true }],
        },
      ],
    });
  assert.strictEqual(badLiveRes.status, 400);

  // Finish session with valid RIR + Assisted + plannedWeightChanges (42.5 kg)
  const finishRes = await request(app)
    .post(`/api/workouts/sessions/${sessionId}/finish`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      durationSeconds: 1800,
      exercises: [
        {
          name: "Barbell Bench Press",
          primaryMuscle: "Chest",
          sets: [
            { setNumber: 1, weight: 40, reps: 10, assistedReps: 0, rir: 2, completed: true },
            { setNumber: 2, weight: 40, reps: 10, assistedReps: 2, rir: 0, completed: true },
          ],
        },
      ],
      plannedWeightChanges: [
        {
          exerciseName: "Barbell Bench Press",
          currentWeight: 40,
          proposedWeight: 42.5,
          applyNextSession: true,
        },
      ],
    });
  assert.strictEqual(finishRes.status, 200);
  assert.strictEqual(finishRes.body.data.session.exercises[0].sets[0].rir, 2);
  assert.strictEqual(finishRes.body.data.session.exercises[0].sets[1].assistedReps, 2);
  // Current session weight stays 40 kg (NOT altered!)
  assert.strictEqual(finishRes.body.data.session.exercises[0].sets[0].weight, 40);
  assert.strictEqual(finishRes.body.data.createdIntentions.length, 1);

  const intentionId = finishRes.body.data.createdIntentions[0]._id;

  // Verify PR used unassisted reps (10 on set 1 vs 8 unassisted on set 2)
  const pr = await PersonalRecord.findOne({
    userId: userA._id,
    exerciseName: "Barbell Bench Press",
  }).lean();
  assert.ok(pr);
  assert.strictEqual(pr.bestWeight, 40);
  assert.strictEqual(pr.bestReps, 10);

  // Start NEXT workout -> pendingIntention is surfaced in exerciseMeta without changing starting weights
  const startNextRes = await request(app)
    .post("/api/workouts/sessions/start")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      workoutName: "Next Push QA",
      exercises: [
        {
          name: "Barbell Bench Press",
          primaryMuscle: "Chest",
          sets: [{ setNumber: 1, weight: 40, reps: 10, completed: false }],
        },
      ],
    });
  assert.strictEqual(startNextRes.status, 201);
  const metaEntry = startNextRes.body.data.exerciseMeta["barbell bench press"];
  assert.ok(metaEntry);
  assert.ok(metaEntry.pendingIntention);
  assert.strictEqual(metaEntry.pendingIntention.proposedWeight, 42.5);

  // Resolve intention cleanly -> becomes completed and doesn't reappear repeatedly
  const resolveRes = await request(app)
    .post(`/api/workouts/intentions/${intentionId}/resolve`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ action: "complete", appliedWeight: 42.5 });
  assert.strictEqual(resolveRes.status, 200);
  assert.strictEqual(resolveRes.body.data.intention.status, "completed");

  const listPendingRes = await request(app)
    .get("/api/workouts/intentions?status=pending")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(listPendingRes.status, 200);
  assert.strictEqual(listPendingRes.body.data.intentions.length, 0);

  // Cancel active session so clean state remains
  await request(app)
    .post(`/api/workouts/sessions/${startNextRes.body.data.session._id}/cancel`)
    .set("Authorization", `Bearer ${tokenA}`);
});

// ===========================================================
// 4. SQUAD COLLABORATIVE LOGGING, PERMISSIONS & APPROVAL FLOW
// ===========================================================
test("Integration: Squad collaborative logging membership isolation, edits, atomic accept & reject", async () => {
  // 1. Eligible members respects squad boundary
  const eligRes = await request(app)
    .get("/api/squad-workouts/eligible-members")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(eligRes.status, 200);
  const memberIds = eligRes.body.data.members.map((m) => String(m.userId));
  assert.ok(memberIds.includes(String(userB._id)), "User B should be eligible");
  assert.ok(!memberIds.includes(String(userC._id)), "Outsider C must NOT be eligible");

  // 2. Reject cross-squad submission (User A -> User C)
  const crossSquadRes = await request(app)
    .post("/api/squad-workouts/submit")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      recipientId: userC._id,
      workoutName: "Unauthorized Cross Squad",
      exercises: [
        { name: "Squat", sets: [{ setNumber: 1, weight: 60, reps: 8, completed: true }] },
      ],
    });
  assert.strictEqual(crossSquadRes.status, 400);

  // 3. Reject invalid assistedReps in submission
  const invalidSetSub = await request(app)
    .post("/api/squad-workouts/submit")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      recipientId: userB._id,
      groupId: squad1._id,
      workoutName: "Bad Assisted Squad Session",
      exercises: [
        {
          name: "Incline Press",
          sets: [{ setNumber: 1, weight: 20, reps: 6, assistedReps: 9, completed: true }],
        },
      ],
    });
  assert.strictEqual(invalidSetSub.status, 400);

  // 4. User A submits valid collaborative workout for User B
  const submitRes = await request(app)
    .post("/api/squad-workouts/submit")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      groupId: squad1._id,
      clientRequestId: `req_${Date.now()}`,
      submissions: [
        {
          recipientId: userB._id,
          workoutName: "Partner Pull Day",
          date: "2026-12-08",
          durationMinutes: 50,
          notes: "Great lat engagement",
          exercises: [
            {
              name: "Lat Pulldown",
              primaryMuscle: "Back",
              sets: [
                { setNumber: 1, weight: 45, reps: 10, rir: 2, assistedReps: 0, completed: true },
                { setNumber: 2, weight: 45, reps: 10, rir: 1, assistedReps: 1, completed: true },
              ],
            },
          ],
          plannedWeightChanges: [
            {
              exerciseName: "Lat Pulldown",
              currentWeight: 45,
              proposedWeight: 50,
              applyNextSession: true,
            },
          ],
        },
      ],
    });
  assert.strictEqual(submitRes.status, 201);
  const submissionId = submitRes.body.data.submissions[0]._id;

  // Verify User B's official WorkoutSession history does NOT yet contain this pending workout
  const beforeAcceptHist = await request(app)
    .get("/api/workouts/sessions/history")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.strictEqual(beforeAcceptHist.status, 200);
  assert.strictEqual(beforeAcceptHist.body.data.sessions.length, 0);

  // Verify Outsider C cannot inspect or accept User B's submission
  const outsiderView = await request(app)
    .get(`/api/squad-workouts/submissions/${submissionId}`)
    .set("Authorization", `Bearer ${tokenC}`);
  assert.strictEqual(outsiderView.status, 403);

  // Verify Submitter User A cannot self-approve for User B
  const selfApproveRes = await request(app)
    .post(`/api/squad-workouts/submissions/${submissionId}/accept`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({});
  assert.strictEqual(selfApproveRes.status, 403);

  // 5. User B edits one set weight (45 -> 47.5 kg) and accepts!
  const acceptRes = await request(app)
    .post(`/api/squad-workouts/submissions/${submissionId}/accept`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({
      workoutName: "Partner Pull Day (Verified)",
      exercises: [
        {
          name: "Lat Pulldown",
          primaryMuscle: "Back",
          sets: [
            { setNumber: 1, weight: 47.5, reps: 10, rir: 2, assistedReps: 0, completed: true },
            { setNumber: 2, weight: 47.5, reps: 10, rir: 1, assistedReps: 1, completed: true },
          ],
        },
      ],
    });
  assert.strictEqual(acceptRes.status, 200);
  assert.strictEqual(acceptRes.body.data.submission.status, "accepted");
  assert.ok(acceptRes.body.data.session._id);
  assert.strictEqual(String(acceptRes.body.data.session.submittedByUserId), String(userA._id));
  assert.strictEqual(acceptRes.body.data.session.exercises[0].sets[0].weight, 47.5);
  // Original snapshot kept intact for auditability
  assert.strictEqual(
    acceptRes.body.data.submission.originalSnapshot.exercises[0].sets[0].weight,
    45
  );

  // 6. Concurrent / Duplicate Accept Guard returns 409 and creates NO duplicate session
  const duplicateAcceptRes = await request(app)
    .post(`/api/squad-workouts/submissions/${submissionId}/accept`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({});
  assert.strictEqual(duplicateAcceptRes.status, 409);

  const afterAcceptHist = await request(app)
    .get("/api/workouts/sessions/history")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.strictEqual(afterAcceptHist.body.data.sessions.length, 1);

  // Verify User B received the planned weight intention
  const bIntentions = await request(app)
    .get("/api/workouts/intentions?status=pending")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.strictEqual(bIntentions.body.data.intentions.length, 1);
  assert.strictEqual(bIntentions.body.data.intentions[0].proposedWeight, 50);

  // 7. Reject workflow: User A sends another, User B rejects with reason
  const sub2Res = await request(app)
    .post("/api/squad-workouts/submit")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      groupId: squad1._id,
      recipientId: userB._id,
      workoutName: "Mistaken Extra Day",
      date: "2026-12-09",
      exercises: [
        { name: "Bicep Curl", sets: [{ setNumber: 1, weight: 10, reps: 12, completed: true }] },
      ],
    });
  assert.strictEqual(sub2Res.status, 201);
  const sub2Id = sub2Res.body.data.submissions[0]._id;

  const rejectRes = await request(app)
    .post(`/api/squad-workouts/submissions/${sub2Id}/reject`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ reason: "Did cardio instead today" });
  assert.strictEqual(rejectRes.status, 200);
  assert.strictEqual(rejectRes.body.data.submission.status, "rejected");
  assert.strictEqual(rejectRes.body.data.submission.rejectionReason, "Did cardio instead today");

  // Accepting after reject must fail with 409 and still leave only 1 session in User B's history
  const acceptAfterReject = await request(app)
    .post(`/api/squad-workouts/submissions/${sub2Id}/accept`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({});
  assert.strictEqual(acceptAfterReject.status, 409);

  const finalBHist = await request(app)
    .get("/api/workouts/sessions/history")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.strictEqual(finalBHist.body.data.sessions.length, 1);
});
