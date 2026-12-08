const mongoose = require("mongoose");

const setLogSchema = new mongoose.Schema(
  {
    setNumber: { type: Number, required: true },
    reps: { type: Number, default: 0 },
    weight: { type: Number, default: 0 }, // kg
    completed: { type: Boolean, default: false },
    rpe: { type: Number, min: 1, max: 10 },
    // Per-set Reps in Reserve (0..4, 5 = 5+, null = Not recorded for backward compat)
    rir: { type: Number, min: 0, max: 5, default: null },
    // Optional assisted reps completed with partner/spotter (null = Not recorded)
    assistedReps: { type: Number, min: 0, default: null },
    // Differentiates warm-up sets from working sets for progressive overload
    setType: { type: String, enum: ["working", "warmup"], default: "working" },
    notes: { type: String, default: "" },
    previousWeight: { type: Number, default: 0 },
    previousReps: { type: Number, default: 0 },
    isPR: { type: Boolean, default: false },
  },
  { _id: false }
);

const previousPerformanceSchema = new mongoose.Schema(
  {
    lastDate: { type: String, default: "" },
    workoutName: { type: String, default: "" },
    sessionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    sets: [
      {
        setNumber: Number,
        weight: Number,
        reps: Number,
        rir: { type: Number, default: null },
        assistedReps: { type: Number, default: null },
        setType: { type: String, default: "working" },
        _id: false,
      },
    ],
    bestWeight: { type: Number, default: 0 },
    bestReps: { type: Number, default: 0 },
    totalVolumeKg: { type: Number, default: 0 },
  },
  { _id: false }
);

const exerciseLogSchema = new mongoose.Schema(
  {
    exerciseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Exercise",
      default: null,
      set: (v) => (v === "" || !v ? null : v),
    },
    name: { type: String, required: true },
    primaryMuscle: { type: String, default: "" },
    videoUrl: { type: String, default: "" },
    videoUrlFemale: { type: String, default: "" },
    gifUrl: { type: String, default: "" },
    thumbnailUrl: { type: String, default: "" },
    images: { type: [String], default: [] },
    mediaType: { type: String, default: "text_only" },
    instructions: { type: [String], default: [] },
    equipment: { type: String, default: "" },
    difficulty: { type: String, default: "" },
    category: { type: String, default: "" },
    notes: { type: String, default: "" },
    sets: { type: [setLogSchema], default: [] },
    previousPerformance: {
      type: previousPerformanceSchema,
      default: null,
    },
  },
  { _id: false }
);

const workoutSessionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    workoutPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkoutPlan",
      default: null,
      set: (v) => (v === "" || !v ? null : v),
    },
    date: {
      type: String, // YYYY-MM-DD
      required: true,
    },
    dayOfWeek: {
      type: Number,
      min: 0,
      max: 6,
      default: null,
    },
    planDayName: {
      type: String,
      default: "",
    },
    workoutName: {
      type: String,
      default: "Workout Session",
    },
    status: {
      type: String,
      enum: ["planned", "in_progress", "completed", "skipped", "rest"],
      default: "planned",
    },
    startTime: {
      type: Date,
    },
    endTime: {
      type: Date,
    },
    exercises: {
      type: [exerciseLogSchema],
      default: [],
    },
    durationMinutes: {
      type: Number,
      default: 0,
    },
    durationSeconds: {
      type: Number,
      default: 0,
    },
    totalVolumeKg: {
      type: Number,
      default: 0,
    },
    totalReps: {
      type: Number,
      default: 0,
    },
    caloriesBurned: {
      type: Number,
      default: 0,
    },
    targetMuscles: {
      type: [String],
      default: [],
    },
    rpe: {
      type: Number,
      min: 1,
      max: 10,
    },
    notes: {
      type: String,
      default: "",
    },
    sharedToFeed: {
      type: Boolean,
      default: false,
    },
    visibility: {
      type: String,
      enum: ["public", "squad", "private"],
      default: "squad",
    },
    // Squad collaborative logging audit metadata (null/omitted on personal sessions)
    submittedByUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    submissionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SquadWorkoutSubmission",
      default: null,
    },
    squadGroupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

workoutSessionSchema.index({ userId: 1, date: 1 });
workoutSessionSchema.index({ userId: 1, workoutPlanId: 1, dayOfWeek: 1, status: 1, date: -1 });
workoutSessionSchema.index({ userId: 1, status: 1, workoutName: 1, date: -1 });

const WorkoutSession = mongoose.model("WorkoutSession", workoutSessionSchema);

module.exports = WorkoutSession;
