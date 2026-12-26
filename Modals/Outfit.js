const mongoose = require("mongoose");

const OCCASIONS = ["Gym", "Casual", "Office", "Party", "Travel", "Home", "Sports", "Other"];
const SEASONS = ["Summer", "Winter", "Monsoon", "All season"];

const outfitSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    name: {
      type: String,
      required: [true, "Outfit name is required"],
      trim: true,
      maxlength: 100,
    },
    items: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ClothingItem",
      },
    ],
    previewImage: {
      type: String,
      trim: true,
      default: "",
    },
    occasion: {
      type: String,
      enum: OCCASIONS,
      default: "Casual",
    },
    activityType: {
      type: String,
      trim: true,
      default: "",
      maxlength: 60,
    },
    season: {
      type: String,
      enum: SEASONS,
      default: "All season",
    },
    notes: {
      type: String,
      trim: true,
      default: "",
      maxlength: 400,
    },
    plannedDates: {
      type: [String],
      default: [],
    },
    lastWornDate: {
      type: String,
      default: "",
    },
    timesWorn: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  }
);

outfitSchema.index({ userId: 1, createdAt: -1 });
outfitSchema.index({ userId: 1, occasion: 1 });
outfitSchema.index({ userId: 1, plannedDates: 1 });

outfitSchema.statics.OCCASIONS = OCCASIONS;
outfitSchema.statics.SEASONS = SEASONS;

const Outfit = mongoose.model("Outfit", outfitSchema);

module.exports = Outfit;
