const mongoose = require("mongoose");

const exerciseProgressionRuleSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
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
      default: "",
      trim: true,
    },
    minReps: {
      type: Number,
      default: 8,
      min: 1,
      max: 50,
    },
    maxReps: {
      type: Number,
      default: 12,
      min: 1,
      max: 100,
    },
    incrementKg: {
      type: Number,
      default: 2.5,
      min: 0.25,
      max: 50,
    },
    targetRirMin: {
      type: Number,
      default: 1,
      min: 0,
      max: 5,
    },
  },
  {
    timestamps: true,
  }
);

exerciseProgressionRuleSchema.index(
  { userId: 1, exerciseKey: 1 },
  { unique: true }
);

const ExerciseProgressionRule = mongoose.model(
  "ExerciseProgressionRule",
  exerciseProgressionRuleSchema
);

module.exports = ExerciseProgressionRule;
