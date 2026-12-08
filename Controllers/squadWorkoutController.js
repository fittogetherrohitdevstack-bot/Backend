const mongoose = require("mongoose");
const SquadWorkoutSubmission = require("../Modals/SquadWorkoutSubmission");
const WorkoutSession = require("../Modals/WorkoutSession");
const Group = require("../Modals/Group");
const Membership = require("../Modals/Membership");
const User = require("../Modals/User");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const { getLocalDateString, getDayOfWeek } = require("../Utils/date");
const {
  validateAndSanitizeExercisesPayload,
  normalizeExerciseKey,
} = require("../Utils/progressionEngine");
const {
  finalizeCompletedWorkoutSession,
  calculateEstimatedCalories,
} = require("../services/workoutCommitService");
const { createAndDispatchNotification } = require("../services/notificationService");
const { emitUserEvent } = require("../Utils/socket");

/**
 * Resolves shared active squad between submitter and recipient.
 */
const verifySharedActiveSquad = async (submitterId, recipientId, requestedGroupId = null) => {
  if (String(submitterId) === String(recipientId)) {
    return { valid: false, reason: "Cannot create a squad submission for yourself." };
  }

  if (requestedGroupId) {
    if (!mongoose.Types.ObjectId.isValid(requestedGroupId)) {
      return { valid: false, reason: "Invalid squad ID format." };
    }
    const group = await Group.findById(requestedGroupId).lean();
    if (!group || group.isActive === false) {
      return { valid: false, reason: "Squad not found or inactive." };
    }

    const [subMem, recMem] = await Promise.all([
      Membership.findOne({ groupId: group._id, userId: submitterId, status: "active" }).lean(),
      Membership.findOne({ groupId: group._id, userId: recipientId, status: "active" }).lean(),
    ]);

    if (!subMem || !recMem) {
      return { valid: false, reason: "Both users must be active members of the squad." };
    }
    return { valid: true, group };
  }

  // Find first shared active squad
  const myMemberships = await Membership.find({
    userId: submitterId,
    status: "active",
  })
    .populate("groupId", "name isActive")
    .lean();

  const myActiveGroupIds = myMemberships
    .filter((m) => m.groupId && m.groupId.isActive !== false)
    .map((m) => m.groupId._id);

  if (myActiveGroupIds.length === 0) {
    return { valid: false, reason: "You are not an active member of any squad." };
  }

  const sharedRecMem = await Membership.findOne({
    groupId: { $in: myActiveGroupIds },
    userId: recipientId,
    status: "active",
  })
    .populate("groupId", "name isActive")
    .lean();

  if (!sharedRecMem || !sharedRecMem.groupId) {
    return { valid: false, reason: "Recipient is not in any of your active squads." };
  }

  return { valid: true, group: sharedRecMem.groupId };
};

const sanitizePlannedChanges = (rawList = []) => {
  if (!Array.isArray(rawList)) return { valid: true, items: [] };
  const items = [];
  for (const item of rawList) {
    if (!item || !item.applyNextSession) continue;
    const name = String(item.exerciseName || "").trim();
    if (!name) continue;
    const proposed =
      item.proposedWeight !== null &&
      item.proposedWeight !== undefined &&
      item.proposedWeight !== ""
        ? Number(item.proposedWeight)
        : null;
    if (proposed !== null && (!Number.isFinite(proposed) || proposed < 0)) {
      return {
        valid: false,
        error: `Proposed next weight for ${name} cannot be negative.`,
      };
    }
    items.push({
      exerciseId:
        item.exerciseId && mongoose.Types.ObjectId.isValid(item.exerciseId)
          ? item.exerciseId
          : null,
      exerciseKey: normalizeExerciseKey(name, item.exerciseId),
      exerciseName: name,
      currentWeight: Math.max(0, Number(item.currentWeight) || 0),
      proposedWeight: proposed,
      applyNextSession: true,
      note: typeof item.note === "string" ? item.note.slice(0, 250) : "",
    });
  }
  return { valid: true, items };
};

// @desc Get active squad teammates eligible for collaborative workout logging
// @route GET /api/squad-workouts/eligible-members
const getEligibleSquadMembers = asyncHandler(async (req, res) => {
  const { groupId } = req.query;
  const myFilter = { userId: req.user._id, status: "active" };
  if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
    myFilter.groupId = new mongoose.Types.ObjectId(groupId);
  }

  const myMemberships = await Membership.find(myFilter)
    .populate("groupId", "name isActive")
    .lean();

  const activeGroups = [];
  const groupNameById = new Map();
  myMemberships.forEach((m) => {
    if (m.groupId && m.groupId.isActive !== false) {
      const idStr = m.groupId._id.toString();
      if (!groupNameById.has(idStr)) {
        groupNameById.set(idStr, m.groupId.name || "Squad");
        activeGroups.push({ _id: m.groupId._id, name: m.groupId.name || "Squad" });
      }
    }
  });

  if (activeGroups.length === 0) {
    return sendSuccess(res, {
      hasSquad: false,
      groups: [],
      members: [],
    });
  }

  const groupIds = activeGroups.map((g) => g._id);
  const mateMemberships = await Membership.find({
    groupId: { $in: groupIds },
    status: "active",
    userId: { $ne: req.user._id },
  })
    .populate("userId", "name profileImage timezone")
    .lean();

  const memberMap = new Map();
  mateMemberships.forEach((m) => {
    const u = m.userId;
    if (!u?._id) return;
    const uid = u._id.toString();
    const gIdStr = m.groupId.toString();
    if (!memberMap.has(uid)) {
      memberMap.set(uid, {
        userId: u._id,
        name: u.name || "Squad Mate",
        profileImage: u.profileImage || "",
        groupId: m.groupId,
        groupName: groupNameById.get(gIdStr) || "Squad",
        groupIds: [gIdStr],
      });
    } else {
      const existing = memberMap.get(uid);
      if (!existing.groupIds.includes(gIdStr)) {
        existing.groupIds.push(gIdStr);
      }
    }
  });

  return sendSuccess(res, {
    hasSquad: true,
    groups: activeGroups,
    members: Array.from(memberMap.values()),
  });
});

// @desc Submit pending workout log(s) for one or more squad mates
// @route POST /api/squad-workouts/submit
const submitSquadWorkouts = asyncHandler(async (req, res) => {
  const {
    groupId: defaultGroupId,
    workoutName: defaultWorkoutName,
    date: defaultDate,
    durationMinutes: defaultDurationMinutes,
    durationSeconds: defaultDurationSeconds,
    notes: defaultNotes,
    clientRequestId,
    submissions: rawSubmissions,
    // Allow single-recipient shorthand
    recipientId,
    exercises,
    plannedWeightChanges,
    targetMuscles,
    workoutPlanId,
  } = req.body || {};

  const items = Array.isArray(rawSubmissions)
    ? rawSubmissions
    : recipientId
    ? [
        {
          recipientId,
          groupId: defaultGroupId,
          workoutName: defaultWorkoutName,
          date: defaultDate,
          durationMinutes: defaultDurationMinutes,
          durationSeconds: defaultDurationSeconds,
          notes: defaultNotes,
          exercises,
          plannedWeightChanges,
          targetMuscles,
          workoutPlanId,
          clientRequestId,
        },
      ]
    : [];

  if (items.length === 0) {
    return sendError(res, "At least one squad recipient workout submission is required.", 400);
  }

  const todayFallback = getLocalDateString(new Date(), req.user.timezone || "Asia/Kolkata");
  const createdOrExisting = [];
  const errors = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const targetRecipientId = item.recipientId;
    if (!targetRecipientId || !mongoose.Types.ObjectId.isValid(targetRecipientId)) {
      errors.push({ index: i, message: "Invalid recipientId." });
      continue;
    }

    const membershipCheck = await verifySharedActiveSquad(
      req.user._id,
      targetRecipientId,
      item.groupId || defaultGroupId || null
    );
    if (!membershipCheck.valid) {
      errors.push({ index: i, recipientId: targetRecipientId, message: membershipCheck.reason });
      continue;
    }

    const reqId = item.clientRequestId || (clientRequestId ? `${clientRequestId}_${targetRecipientId}` : null);
    if (reqId) {
      const existing = await SquadWorkoutSubmission.findOne({
        submitterId: req.user._id,
        recipientId: targetRecipientId,
        clientRequestId: String(reqId),
      });
      if (existing) {
        createdOrExisting.push(existing);
        continue;
      }
    }

    const exValidation = validateAndSanitizeExercisesPayload(item.exercises || []);
    if (!exValidation.valid) {
      errors.push({
        index: i,
        recipientId: targetRecipientId,
        message: exValidation.errors[0] || "Invalid set values.",
      });
      continue;
    }

    const sanitizedExercises = exValidation.exercises.filter(
      (ex) => Array.isArray(ex.sets) && ex.sets.length > 0
    );
    if (sanitizedExercises.length === 0) {
      errors.push({
        index: i,
        recipientId: targetRecipientId,
        message: "Workout submission must contain at least one exercise with sets.",
      });
      continue;
    }

    const plannedValidation = sanitizePlannedChanges(item.plannedWeightChanges || []);
    if (!plannedValidation.valid) {
      errors.push({
        index: i,
        recipientId: targetRecipientId,
        message: plannedValidation.error,
      });
      continue;
    }

    const musclesSet = new Set(Array.isArray(item.targetMuscles) ? item.targetMuscles : []);
    sanitizedExercises.forEach((ex) => {
      if (ex.primaryMuscle) musclesSet.add(ex.primaryMuscle);
    });

    const durSec = Math.max(
      0,
      Number(item.durationSeconds ?? defaultDurationSeconds ?? 0) || 0
    );
    const durMin = Math.max(
      1,
      Number(item.durationMinutes ?? defaultDurationMinutes ?? (durSec ? Math.round(durSec / 60) : 45)) || 45
    );
    const cleanWorkoutName =
      String(item.workoutName || defaultWorkoutName || "Squad Workout").trim() || "Squad Workout";
    const subDate = String(item.date || defaultDate || todayFallback).trim();
    const cleanNotes = String(item.notes ?? defaultNotes ?? "").slice(0, 1000);

    const snapshotPayload = {
      workoutName: cleanWorkoutName,
      date: subDate,
      durationMinutes: durMin,
      exercises: sanitizedExercises,
      plannedWeightChanges: plannedValidation.items,
      notes: cleanNotes,
    };

    const created = await SquadWorkoutSubmission.create({
      groupId: membershipCheck.group._id,
      submitterId: req.user._id,
      recipientId: targetRecipientId,
      date: subDate,
      workoutPlanId:
        item.workoutPlanId && mongoose.Types.ObjectId.isValid(item.workoutPlanId)
          ? item.workoutPlanId
          : null,
      workoutName: cleanWorkoutName,
      targetMuscles: Array.from(musclesSet),
      durationMinutes: durMin,
      durationSeconds: durSec || durMin * 60,
      exercises: sanitizedExercises,
      plannedWeightChanges: plannedValidation.items,
      notes: cleanNotes,
      originalSnapshot: snapshotPayload,
      status: "pending",
      clientRequestId: reqId ? String(reqId) : null,
    });

    createdOrExisting.push(created);

    // Notify recipient for review & approval
    createAndDispatchNotification({
      recipientUserId: targetRecipientId,
      senderId: req.user._id,
      senderName: req.user.name,
      senderImage: req.user.profileImage || "",
      type: "workout_submission",
      category: "workout",
      title: `🏋️ ${req.user.name} logged a workout for you`,
      body: `Review "${cleanWorkoutName}" (${sanitizedExercises.length} exercise${
        sanitizedExercises.length === 1 ? "" : "s"
      }) and accept or reject it.`,
      url: `/group?tab=workouts&subtab=pending&submissionId=${created._id}`,
      activityId: created._id.toString(),
      data: {
        submissionId: created._id.toString(),
        groupId: membershipCheck.group._id.toString(),
        submitterId: req.user._id.toString(),
        workoutName: cleanWorkoutName,
      },
    }).catch(() => {});

    emitUserEvent(targetRecipientId, "squad-workout-submission", {
      submissionId: created._id,
      groupId: membershipCheck.group._id,
      submitterId: req.user._id,
      submitterName: req.user.name,
      workoutName: cleanWorkoutName,
    });
  }

  if (createdOrExisting.length === 0 && errors.length > 0) {
    return sendError(res, errors[0].message, 400, { errors });
  }

  return sendSuccess(
    res,
    {
      submissions: createdOrExisting,
      submittedCount: createdOrExisting.length,
      errors,
    },
    createdOrExisting.length === 1
      ? "Workout submitted to squad mate for approval"
      : `${createdOrExisting.length} workouts submitted for squad mate approval`,
    201
  );
});

// @desc Get pending submissions waiting for current user's approval
// @route GET /api/squad-workouts/pending
const getPendingSubmissions = asyncHandler(async (req, res) => {
  const { groupId } = req.query;
  const filter = {
    recipientId: req.user._id,
    status: "pending",
  };
  if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
    filter.groupId = new mongoose.Types.ObjectId(groupId);
  }

  const submissions = await SquadWorkoutSubmission.find(filter)
    .populate("submitterId", "name profileImage")
    .populate("groupId", "name")
    .sort({ createdAt: -1 })
    .lean();

  return sendSuccess(res, {
    submissions,
    pendingCount: submissions.length,
  });
});

// @desc Get submissions sent by current user to squad mates
// @route GET /api/squad-workouts/sent
const getSentSubmissions = asyncHandler(async (req, res) => {
  const { groupId } = req.query;
  const filter = {
    submitterId: req.user._id,
  };
  if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
    filter.groupId = new mongoose.Types.ObjectId(groupId);
  }

  const submissions = await SquadWorkoutSubmission.find(filter)
    .populate("recipientId", "name profileImage")
    .populate("groupId", "name")
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  return sendSuccess(res, { submissions });
});

// @desc Get collaborative squad workout activity within caller's squad(s)
// @route GET /api/squad-workouts/activity
const getSquadWorkoutActivity = asyncHandler(async (req, res) => {
  const { groupId } = req.query;
  const myMemberships = await Membership.find({
    userId: req.user._id,
    status: "active",
  })
    .populate("groupId", "isActive")
    .lean();

  const allowedGroupIds = myMemberships
    .filter((m) => m.groupId && m.groupId.isActive !== false)
    .map((m) => m.groupId._id.toString());

  if (allowedGroupIds.length === 0) {
    return sendSuccess(res, { activities: [] });
  }

  let targetGroupIds = allowedGroupIds;
  if (groupId) {
    if (!mongoose.Types.ObjectId.isValid(groupId) || !allowedGroupIds.includes(groupId)) {
      return sendError(res, "Access denied to this squad's workout activity.", 403);
    }
    targetGroupIds = [groupId];
  }

  const activities = await SquadWorkoutSubmission.find({
    groupId: { $in: targetGroupIds },
    status: { $in: ["pending", "accepted", "rejected"] },
  })
    .populate("submitterId", "name profileImage")
    .populate("recipientId", "name profileImage")
    .populate("groupId", "name")
    .sort({ createdAt: -1 })
    .limit(40)
    .lean();

  return sendSuccess(res, { activities });
});

// @desc Get full detail for one submission (strictly submitter or recipient only)
// @route GET /api/squad-workouts/submissions/:id
const getSubmissionById = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid submission ID format", 400);
  }

  const submission = await SquadWorkoutSubmission.findById(req.params.id)
    .populate("submitterId", "name profileImage")
    .populate("recipientId", "name profileImage")
    .populate("groupId", "name")
    .lean();

  if (!submission) {
    return sendError(res, "Workout submission not found", 404);
  }

  const callerId = req.user._id.toString();
  const isRecipient = String(submission.recipientId?._id || submission.recipientId) === callerId;
  const isSubmitter = String(submission.submitterId?._id || submission.submitterId) === callerId;

  if (!isRecipient && !isSubmitter) {
    return sendError(res, "Not authorized to view this workout submission", 403);
  }

  return sendSuccess(res, { submission });
});

// @desc Accept (with optional recipient review edits) and commit to official WorkoutSession
// @route POST /api/squad-workouts/submissions/:id/accept
const acceptSubmission = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid submission ID format", 400);
  }

  const existing = await SquadWorkoutSubmission.findById(req.params.id);
  if (!existing) {
    return sendError(res, "Workout submission not found", 404);
  }

  if (existing.recipientId.toString() !== req.user._id.toString()) {
    return sendError(res, "Only the intended recipient can accept this workout.", 403);
  }

  // Verify active squad membership (cross-squad isolation)
  const recipientMem = await Membership.findOne({
    groupId: existing.groupId,
    userId: req.user._id,
    status: "active",
  }).lean();
  if (!recipientMem) {
    return sendError(res, "You must be an active member of the squad to accept this workout.", 403);
  }

  if (existing.status !== "pending") {
    return sendError(res, `Submission is already ${existing.status}.`, 409);
  }

  const { workoutName, date, durationMinutes, notes, exercises, plannedWeightChanges } =
    req.body || {};

  const finalExercisesRaw = exercises !== undefined ? exercises : existing.exercises;
  const exValidation = validateAndSanitizeExercisesPayload(finalExercisesRaw);
  if (!exValidation.valid) {
    return sendError(res, exValidation.errors[0] || "Invalid set values.", 400);
  }

  const sanitizedExercises = exValidation.exercises.filter(
    (ex) => Array.isArray(ex.sets) && ex.sets.length > 0
  );
  if (sanitizedExercises.length === 0) {
    return sendError(res, "Cannot accept an empty workout with no sets.", 400);
  }

  const finalPlannedRaw =
    plannedWeightChanges !== undefined
      ? plannedWeightChanges
      : existing.plannedWeightChanges || [];
  const plannedValidation = sanitizePlannedChanges(finalPlannedRaw);
  if (!plannedValidation.valid) {
    return sendError(res, plannedValidation.error, 400);
  }

  const finalWorkoutName =
    String(workoutName ?? existing.workoutName ?? "Squad Workout").trim() || "Squad Workout";
  const finalDate = String(date ?? existing.date).trim();
  const finalDurationMin = Math.max(
    1,
    Number(durationMinutes ?? existing.durationMinutes ?? 45) || 45
  );
  const finalNotes = String(notes ?? existing.notes ?? "").slice(0, 1000);

  const musclesSet = new Set(existing.targetMuscles || []);
  sanitizedExercises.forEach((ex) => {
    if (ex.primaryMuscle) musclesSet.add(ex.primaryMuscle);
  });

  // Atomic lock: only one concurrent accept can transition pending -> accepted
  const approvedAt = new Date();
  const locked = await SquadWorkoutSubmission.findOneAndUpdate(
    {
      _id: existing._id,
      recipientId: req.user._id,
      status: "pending",
    },
    {
      $set: {
        status: "accepted",
        approvedAt,
        approvedBy: req.user._id,
        workoutName: finalWorkoutName,
        date: finalDate,
        durationMinutes: finalDurationMin,
        durationSeconds: finalDurationMin * 60,
        notes: finalNotes,
        exercises: sanitizedExercises,
        plannedWeightChanges: plannedValidation.items,
        targetMuscles: Array.from(musclesSet),
      },
    },
    { new: true }
  );

  if (!locked) {
    return sendError(res, "Submission has already been processed.", 409);
  }

  try {
    // Create the official completed WorkoutSession for recipient
    const officialSession = await WorkoutSession.create({
      userId: req.user._id,
      workoutPlanId: locked.workoutPlanId || null,
      date: finalDate,
      dayOfWeek: getDayOfWeek(finalDate),
      workoutName: finalWorkoutName,
      status: "completed",
      startTime: approvedAt,
      endTime: approvedAt,
      exercises: sanitizedExercises,
      durationMinutes: finalDurationMin,
      durationSeconds: finalDurationMin * 60,
      targetMuscles: Array.from(musclesSet),
      notes: finalNotes,
      submittedByUserId: locked.submitterId,
      submissionId: locked._id,
      squadGroupId: locked.groupId,
      approvedAt,
      caloriesBurned: calculateEstimatedCalories(finalDurationMin, 0),
    });

    const commitResult = await finalizeCompletedWorkoutSession({
      user: req.user,
      session: officialSession,
      plannedWeightChanges: plannedValidation.items,
      sourceSubmissionId: locked._id,
    });

    locked.officialSessionId = officialSession._id;
    await locked.save();

    // Notify original submitter
    createAndDispatchNotification({
      recipientUserId: locked.submitterId,
      senderId: req.user._id,
      senderName: req.user.name,
      senderImage: req.user.profileImage || "",
      type: "workout_submission_accepted",
      category: "workout",
      title: `✅ ${req.user.name} accepted your logged workout`,
      body: `"${finalWorkoutName}" was approved and added to ${req.user.name}'s workout history.`,
      url: "/group?tab=workouts&subtab=sent",
      activityId: locked._id.toString(),
      data: {
        submissionId: locked._id.toString(),
        officialSessionId: officialSession._id.toString(),
      },
    }).catch(() => {});

    emitUserEvent(locked.submitterId, "squad-workout-updated", {
      submissionId: locked._id,
      status: "accepted",
      recipientName: req.user.name,
    });

    return sendSuccess(
      res,
      {
        submission: locked,
        session: commitResult.session,
        newPersonalRecords: commitResult.newPersonalRecords,
        createdIntentions: commitResult.createdIntentions,
      },
      "Workout approved and saved to your history"
    );
  } catch (err) {
    // Roll back status to pending if committing official session fails
    await SquadWorkoutSubmission.updateOne(
      { _id: locked._id, status: "accepted", officialSessionId: null },
      { $set: { status: "pending", approvedAt: null, approvedBy: null } }
    ).catch(() => {});
    throw err;
  }
});

// @desc Reject a pending squad workout submission
// @route POST /api/squad-workouts/submissions/:id/reject
const rejectSubmission = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid submission ID format", 400);
  }

  const existing = await SquadWorkoutSubmission.findById(req.params.id);
  if (!existing) {
    return sendError(res, "Workout submission not found", 404);
  }

  if (existing.recipientId.toString() !== req.user._id.toString()) {
    return sendError(res, "Only the intended recipient can reject this workout.", 403);
  }

  if (existing.status !== "pending") {
    return sendError(res, `Submission is already ${existing.status}.`, 409);
  }

  const reason = String(req.body?.reason || req.body?.rejectionReason || "").trim().slice(0, 300);

  const rejected = await SquadWorkoutSubmission.findOneAndUpdate(
    {
      _id: existing._id,
      recipientId: req.user._id,
      status: "pending",
    },
    {
      $set: {
        status: "rejected",
        rejectedAt: new Date(),
        rejectionReason: reason,
      },
    },
    { new: true }
  );

  if (!rejected) {
    return sendError(res, "Submission has already been processed.", 409);
  }

  createAndDispatchNotification({
    recipientUserId: rejected.submitterId,
    senderId: req.user._id,
    senderName: req.user.name,
    senderImage: req.user.profileImage || "",
    type: "workout_submission_rejected",
    category: "workout",
    title: `Workout log declined by ${req.user.name}`,
    body: reason
      ? `"${rejected.workoutName}" was declined: "${reason}"`
      : `"${rejected.workoutName}" was declined and not added to their history.`,
    url: "/group?tab=workouts&subtab=sent",
    activityId: rejected._id.toString(),
    data: {
      submissionId: rejected._id.toString(),
      status: "rejected",
    },
  }).catch(() => {});

  emitUserEvent(rejected.submitterId, "squad-workout-updated", {
    submissionId: rejected._id,
    status: "rejected",
    recipientName: req.user.name,
  });

  return sendSuccess(res, { submission: rejected }, "Workout submission declined");
});

// @desc Allow submitter to cancel a still-pending submission
// @route POST /api/squad-workouts/submissions/:id/cancel
const cancelSubmission = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return sendError(res, "Invalid submission ID format", 400);
  }

  const existing = await SquadWorkoutSubmission.findById(req.params.id);
  if (!existing) {
    return sendError(res, "Workout submission not found", 404);
  }

  if (existing.submitterId.toString() !== req.user._id.toString()) {
    return sendError(res, "Only the submitter can cancel this submission.", 403);
  }

  if (existing.status !== "pending") {
    return sendError(res, `Submission is already ${existing.status}.`, 409);
  }

  const cancelled = await SquadWorkoutSubmission.findOneAndUpdate(
    {
      _id: existing._id,
      submitterId: req.user._id,
      status: "pending",
    },
    { $set: { status: "cancelled" } },
    { new: true }
  );

  if (!cancelled) {
    return sendError(res, "Submission has already been processed.", 409);
  }

  emitUserEvent(cancelled.recipientId, "squad-workout-updated", {
    submissionId: cancelled._id,
    status: "cancelled",
  });

  return sendSuccess(res, { submission: cancelled }, "Workout submission cancelled");
});

module.exports = {
  getEligibleSquadMembers,
  submitSquadWorkouts,
  getPendingSubmissions,
  getSentSubmissions,
  getSquadWorkoutActivity,
  getSubmissionById,
  acceptSubmission,
  rejectSubmission,
  cancelSubmission,
};
