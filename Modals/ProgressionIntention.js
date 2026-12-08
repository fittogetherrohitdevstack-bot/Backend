const mongoose = require("mongoose");

const progressionIntentionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    exerciseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Exercise",
      default: null,
      set: (v) => (v === "" || !v ? null : v),
    },
    exerciseKey: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    exerciseName: {
      type: String,
      required: true,
      trim: true,
    },
    sourceSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkoutSession",
      default: null,
    },
    sourceSubmissionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SquadWorkoutSubmission",
      default: null,
    },
    currentWeight: {
      type: Number,
      default: 0,
      min: 0,
    },
    proposedWeight: {
      type: Number,
      default: null,
      min: 0,
    },
    note: {
      type: String,
      default: "",
      maxlength: 250,
    },
    status: {
      type: String,
      enum: ["pending", "completed", "dismissed", "superseded"],
      default: "pending",
      index: true,
    },
    appliedWeight: {
      type: Number,
      default: null,
      min: 0,
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
    resolvedSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkoutSession",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

progressionIntentionSchema.index({ userId: 1, exerciseKey: 1, status: 1 });
progressionIntentionSchema.index({ userId: 1, status: 1, createdAt: -1 });

const ProgressionIntention = mongoose.model(
  "ProgressionIntention",
  progressionIntentionSchema
);

module.exports = ProgressionIntention;
