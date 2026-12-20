const mongoose = require("mongoose");

const skinProfileSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },
    skinType: {
      type: String,
      enum: ["oily", "dry", "combination", "normal", "sensitive", "unsure"],
      default: "unsure",
    },
    concerns: {
      type: [String],
      default: [],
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
    sunExposure: {
      type: String,
      enum: ["low", "moderate", "high", "unspecified"],
      default: "unspecified",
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

const SkinProfile = mongoose.model("SkinProfile", skinProfileSchema);

module.exports = SkinProfile;
