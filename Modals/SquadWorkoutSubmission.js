const mongoose = require("mongoose");

const squadSubmissionSetSchema = new mongoose.Schema(
  {
    setNumber: { type: Number, required: true },
    reps: { type: Number, default: 0, min: 0 },
    weight: { type: Number, default: 0, min: 0 },
    completed: { type: Boolean, default: true },
    rpe: { type: Number, min: 1, max: 10, default: null },
    rir: { type: Number, min: 0, max: 5, default: null },
    assistedReps: { type: Number, min: 0, default: null },
    setType: { type: String, enum: ["working", "warmup"], default: "working" },
    notes: { type: String, default: "" },
    previousWeight: { type: Number, default: 0 },
    previousReps: { type: Number, default: 0 },
  },
  { _id: false }
);

const squadSubmissionExerciseSchema = new mongoose.Schema(
  {
    exerciseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Exercise",
      default: null,
      set: (v) => (v === "" || !v ? null : v),
    },
    name: { type: String, required: true, trim: true },
    primaryMuscle: { type: String, default: "" },
    equipment: { type: String, default: "" },
    notes: { type: String, default: "" },
    sets: { type: [squadSubmissionSetSchema], default: [] },
  },
  { _id: false }
);

const plannedWeightChangeSchema = new mongoose.Schema(
  {
    exerciseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Exercise",
      default: null,
      set: (v) => (v === "" || !v ? null : v),
    },
    exerciseKey: { type: String, default: "", lowercase: true, trim: true },
    exerciseName: { type: String, required: true, trim: true },
    currentWeight: { type: Number, default: 0, min: 0 },
    proposedWeight: { type: Number, default: null, min: 0 },
    applyNextSession: { type: Boolean, default: true },
    note: { type: String, default: "", maxlength: 250 },
  },
  { _id: false }
);

const squadWorkoutSubmissionSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
    },
    submitterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    date: {
      type: String,
      required: true,
    },
    workoutPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkoutPlan",
      default: null,
    },
    workoutName: {
      type: String,
      default: "Squad Workout",
      trim: true,
    },
    targetMuscles: {
      type: [String],
      default: [],
    },
    durationMinutes: {
      type: Number,
      default: 45,
      min: 1,
    },
    durationSeconds: {
      type: Number,
      default: 2700,
      min: 0,
    },
    exercises: {
      type: [squadSubmissionExerciseSchema],
      default: [],
    },
    plannedWeightChanges: {
      type: [plannedWeightChangeSchema],
      default: [],
    },
    notes: {
      type: String,
      default: "",
      maxlength: 1000,
    },
    // Preserves the exact submitter payload before any recipient review edits
    originalSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    status: {
      type: String,
      enum: ["draft", "pending", "accepted", "rejected", "cancelled"],
      default: "pending",
    },
    rejectionReason: {
      type: String,
      default: "",
      maxlength: 300,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    officialSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkoutSession",
      default: null,
    },
    clientRequestId: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

squadWorkoutSubmissionSchema.index({ recipientId: 1, status: 1, createdAt: -1 });
squadWorkoutSubmissionSchema.index({ submitterId: 1, status: 1, createdAt: -1 });
squadWorkoutSubmissionSchema.index({ groupId: 1, status: 1, date: -1 });
squadWorkoutSubmissionSchema.index(
  { submitterId: 1, recipientId: 1, clientRequestId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientRequestId: { $type: "string" } },
  }
);

const SquadWorkoutSubmission = mongoose.model(
  "SquadWorkoutSubmission",
  squadWorkoutSubmissionSchema
);

module.exports = SquadWorkoutSubmission;
