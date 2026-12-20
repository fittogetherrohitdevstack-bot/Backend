const mongoose = require("mongoose");
const crypto = require("crypto");

const skinStepSchema = new mongoose.Schema(
  {
    stepId: {
      type: String,
      required: true,
      default: () => crypto.randomUUID(),
    },
    order: {
      type: Number,
      default: 0,
    },
    name: {
      type: String,
      required: [true, "Step name is required"],
      trim: true,
      maxlength: 100,
    },
    description: {
      type: String,
      default: "",
      maxlength: 400,
    },
    productName: {
      type: String,
      default: "",
      maxlength: 140,
    },
    category: {
      type: String,
      enum: [
        "cleanser",
        "toner",
        "serum",
        "treatment",
        "moisturizer",
        "sunscreen",
        "exfoliant",
        "mask",
        "eye_care",
        "lip_care",
        "other",
      ],
      default: "other",
    },
    scheduledTime: {
      type: String,
      default: "",
    },
    frequency: {
      type: String,
      enum: ["daily", "weekdays", "custom"],
      default: "daily",
    },
    // 0 = Sun, 1 = Mon ... 6 = Sat (used when frequency is weekdays/custom)
    weekdays: {
      type: [Number],
      default: [0, 1, 2, 3, 4, 5, 6],
    },
    estimatedMinutes: {
      type: Number,
      default: 2,
      min: 1,
      max: 60,
    },
    notes: {
      type: String,
      default: "",
      maxlength: 300,
    },
    whyIncluded: {
      type: String,
      default: "",
      maxlength: 350,
    },
    usageGuidance: {
      type: String,
      default: "",
      maxlength: 350,
    },
    isOptional: {
      type: Boolean,
      default: false,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { _id: false }
);

const skinRoutineSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    name: {
      type: String,
      required: [true, "Routine name is required"],
      trim: true,
      maxlength: 100,
    },
    routineType: {
      type: String,
      enum: ["am", "pm", "weekly", "custom"],
      default: "am",
    },
    timeOfDay: {
      type: String,
      default: "07:30",
    },
    description: {
      type: String,
      default: "",
      maxlength: 400,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    source: {
      type: String,
      enum: ["manual", "ai", "template"],
      default: "manual",
    },
    aiSummary: {
      type: String,
      default: "",
      maxlength: 600,
    },
    order: {
      type: Number,
      default: 0,
    },
    steps: {
      type: [skinStepSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

skinRoutineSchema.index({ userId: 1, isActive: 1, routineType: 1 });
skinRoutineSchema.index({ userId: 1, order: 1, createdAt: 1 });

const SkinRoutine = mongoose.model("SkinRoutine", skinRoutineSchema);

module.exports = SkinRoutine;
