const mongoose = require("mongoose");

const sleepLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    // The logical tracking date (YYYY-MM-DD), e.g. wake-up date
    date: {
      type: String,
      required: [true, "Date is required"],
      match: [/^\d{4}-\d{2}-\d{2}$/, "Date must be formatted as YYYY-MM-DD"],
    },
    sessionType: {
      type: String,
      enum: ["night", "nap"],
      default: "night",
    },
    // Exact bedtime timestamp
    bedtime: {
      type: Date,
      required: [true, "Bedtime is required"],
    },
    // Exact wake-up timestamp
    wakeTime: {
      type: Date,
      required: [true, "Wake-up time is required"],
    },
    // Duration in minutes calculated server-side
    durationMinutes: {
      type: Number,
      required: true,
      min: [10, "Sleep duration must be at least 10 minutes"],
      max: [1440, "Single sleep session cannot exceed 24 hours"],
    },
    // Subjective quality rating (1-5)
    quality: {
      type: Number,
      min: 1,
      max: 5,
      default: 3,
    },
    // Subjective morning feeling
    morningFeeling: {
      type: String,
      enum: ["exhausted", "tired", "normal", "refreshed", "energized"],
      default: "normal",
    },
    notes: {
      type: String,
      default: "",
      maxlength: [500, "Notes cannot exceed 500 characters"],
    },
    source: {
      type: String,
      enum: ["manual", "health_connect", "healthkit"],
      default: "manual",
    },
    externalId: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Indexes for fast user queries, date ordering, and analytics
sleepLogSchema.index({ userId: 1, date: -1 });
sleepLogSchema.index({ userId: 1, bedtime: -1 });
sleepLogSchema.index({ userId: 1, sessionType: 1, date: -1 });

const SleepLog = mongoose.model("SleepLog", sleepLogSchema);

module.exports = SleepLog;
