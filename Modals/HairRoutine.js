const mongoose = require("mongoose");
const crypto = require("crypto");

const hairStepSchema = new mongoose.Schema(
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
        "oil_massage",
        "pre_wash",
        "shampoo",
        "conditioner",
        "hair_mask",
        "serum_tonic",
        "leave_in",
        "scalp_treatment",
        "heat_protectant",
        "supplement_habit",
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
    // 0 = Sun, 1 = Mon ... 6 = Sat
    weekdays: {
      type: [Number],
      default: [0, 1, 2, 3, 4, 5, 6],
    },
    estimatedMinutes: {
      type: Number,
      default: 3,
      min: 1,
      max: 90,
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

const hairRoutineSchema = new mongoose.Schema(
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
      enum: ["am", "pm", "wash_day", "weekly", "custom"],
      default: "am",
    },
    timeOfDay: {
      type: String,
      default: "08:00",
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
      type: [hairStepSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

hairRoutineSchema.index({ userId: 1, isActive: 1, routineType: 1 });
hairRoutineSchema.index({ userId: 1, order: 1, createdAt: 1 });

const HairRoutine = mongoose.model("HairRoutine", hairRoutineSchema);

module.exports = HairRoutine;
