const mongoose = require("mongoose");

const LAUNDRY_STATUSES = ["Clean", "Dirty", "Washing", "Drying"];

const laundryLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    clothingItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ClothingItem",
      required: true,
    },
    // Preserves history display even if the clothing item is later deleted
    itemSnapshot: {
      name: { type: String, default: "Deleted item" },
      category: { type: String, default: "Other" },
      color: { type: String, default: "" },
      colorHex: { type: String, default: "" },
      imageUrl: { type: String, default: "" },
    },
    previousStatus: {
      type: String,
      enum: LAUNDRY_STATUSES,
      required: true,
    },
    newStatus: {
      type: String,
      enum: LAUNDRY_STATUSES,
      required: true,
    },
    actionDate: {
      type: Date,
      default: Date.now,
    },
    date: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    source: {
      type: String,
      enum: ["manual", "wear_auto", "bulk", "wear_revert"],
      default: "manual",
    },
    notes: {
      type: String,
      trim: true,
      default: "",
      maxlength: 300,
    },
  },
  {
    timestamps: true,
  }
);

laundryLogSchema.index({ userId: 1, actionDate: -1 });
laundryLogSchema.index({ userId: 1, clothingItemId: 1, actionDate: -1 });
laundryLogSchema.index({ userId: 1, newStatus: 1, date: -1 });

const LaundryLog = mongoose.model("LaundryLog", laundryLogSchema);

module.exports = LaundryLog;
