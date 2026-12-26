const mongoose = require("mongoose");

const wearLogSchema = new mongoose.Schema(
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
    // Preserves item details even if the clothing item is later deleted
    itemSnapshot: {
      name: { type: String, default: "Deleted item" },
      category: { type: String, default: "Other" },
      color: { type: String, default: "" },
      colorHex: { type: String, default: "" },
      imageUrl: { type: String, default: "" },
      usageType: { type: String, default: "Casual" },
    },
    date: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    wornAt: {
      type: Date,
      default: Date.now,
    },
    outfitId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Outfit",
      default: null,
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

// Prevent duplicate wear log for the same item on the same calendar date
wearLogSchema.index({ userId: 1, date: 1, clothingItemId: 1 }, { unique: true });
wearLogSchema.index({ userId: 1, date: -1 });
wearLogSchema.index({ userId: 1, clothingItemId: 1, date: -1 });

const WearLog = mongoose.model("WearLog", wearLogSchema);

module.exports = WearLog;
