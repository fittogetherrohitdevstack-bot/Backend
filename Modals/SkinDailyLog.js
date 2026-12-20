const mongoose = require("mongoose");

const dailyStepCompletionSchema = new mongoose.Schema(
  {
    stepKey: {
      type: String,
      required: true,
    },
    routineId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SkinRoutine",
      default: null,
    },
    routineName: {
      type: String,
      default: "",
    },
    routineType: {
      type: String,
      enum: ["am", "pm", "weekly", "custom"],
      default: "am",
    },
    stepId: {
      type: String,
      required: true,
    },
    order: {
      type: Number,
      default: 0,
    },
    name: {
      type: String,
      required: true,
    },
    description: {
      type: String,
      default: "",
    },
    productName: {
      type: String,
      default: "",
    },
    category: {
      type: String,
      default: "other",
    },
    scheduledTime: {
      type: String,
      default: "",
    },
    estimatedMinutes: {
      type: Number,
      default: 2,
    },
    notes: {
      type: String,
      default: "",
    },
    whyIncluded: {
      type: String,
      default: "",
    },
    usageGuidance: {
      type: String,
      default: "",
    },
    isOptional: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["pending", "completed", "skipped", "missed"],
      default: "pending",
    },
    completedAt: {
      type: Date,
      default: null,
    },
    skippedAt: {
      type: Date,
      default: null,
    },
    skipReason: {
      type: String,
      default: "",
      maxlength: 250,
    },
  },
  { _id: false }
);

const routineSnapshotMetaSchema = new mongoose.Schema(
  {
    routineId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SkinRoutine",
      default: null,
    },
    routineName: { type: String, default: "" },
    routineType: {
      type: String,
      enum: ["am", "pm", "weekly", "custom"],
      default: "am",
    },
    timeOfDay: { type: String, default: "" },
  },
  { _id: false }
);

const skinDailyLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    date: {
      type: String, // YYYY-MM-DD in user's timezone
      required: true,
    },
    timezoneUsed: {
      type: String,
      default: "Asia/Kolkata",
    },
    routinesSnapshot: {
      type: [routineSnapshotMetaSchema],
      default: [],
    },
    steps: {
      type: [dailyStepCompletionSchema],
      default: [],
    },
    notes: {
      type: String,
      default: "",
      maxlength: 1000,
    },
    // Preserved summary metrics so historical queries remain accurate & fast
    summary: {
      totalScheduled: { type: Number, default: 0 },
      requiredScheduled: { type: Number, default: 0 },
      totalCompleted: { type: Number, default: 0 },
      requiredCompleted: { type: Number, default: 0 },
      totalSkipped: { type: Number, default: 0 },
      totalMissed: { type: Number, default: 0 },
      amTotal: { type: Number, default: 0 },
      amCompleted: { type: Number, default: 0 },
      amPercent: { type: Number, default: 0 },
      pmTotal: { type: Number, default: 0 },
      pmCompleted: { type: Number, default: 0 },
      pmPercent: { type: Number, default: 0 },
      overallPercent: { type: Number, default: 0 },
      hadScheduledRoutine: { type: Boolean, default: false },
    },
  },
  {
    timestamps: true,
  }
);

// Strictly prevent duplicate daily tracking records per user + date
skinDailyLogSchema.index({ userId: 1, date: 1 }, { unique: true });
skinDailyLogSchema.index({ userId: 1, date: -1 });

const SkinDailyLog = mongoose.model("SkinDailyLog", skinDailyLogSchema);

module.exports = SkinDailyLog;
