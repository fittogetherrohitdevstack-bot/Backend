const mongoose = require("mongoose");

const hairProfileSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },
    scalpType: {
      type: String,
      enum: ["oily", "dry", "balanced", "sensitive", "flaky_dandruff", "unsure"],
      default: "unsure",
    },
    hairType: {
      type: String,
      enum: ["straight", "wavy", "curly", "coily", "fine", "thick", "unsure"],
      default: "unsure",
    },
    porosity: {
      type: String,
      enum: ["low", "medium", "high", "unsure"],
      default: "unsure",
    },
    concerns: {
      type: [String],
      default: [],
    },
    washFrequency: {
      type: String,
      enum: ["daily", "alternate_days", "twice_weekly", "weekly", "custom", "unspecified"],
      default: "unspecified",
    },
    currentProducts: {
      type: String,
      default: "",
      maxlength: 600,
    },
    allergiesOrSensitivities: {
      type: [String],
      default: [],
    },
    existingRoutineSummary: {
      type: String,
      default: "",
      maxlength: 600,
    },
    preferredDurationMinutes: {
      type: Number,
      default: 5,
      min: 1,
      max: 60,
    },
    preferredStepCount: {
      type: Number,
      default: 4,
      min: 1,
      max: 12,
    },
    budgetPreference: {
      type: String,
      enum: ["budget", "mid_range", "flexible", "unspecified"],
      default: "unspecified",
    },
    onboardingCompleted: {
      type: Boolean,
      default: false,
    },
    lastAiGeneratedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

const HairProfile = mongoose.model("HairProfile", hairProfileSchema);

module.exports = HairProfile;
