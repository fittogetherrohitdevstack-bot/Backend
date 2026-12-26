const mongoose = require("mongoose");

const PREDEFINED_CATEGORIES = [
  "T-shirts",
  "Shirts",
  "Jeans",
  "Trousers",
  "Shorts",
  "Joggers",
  "Hoodies",
  "Jackets",
  "Sweaters",
  "Innerwear",
  "Socks",
  "Shoes",
  "Accessories",
  "Other",
];

const USAGE_TYPES = ["Gym", "Casual", "Formal", "Sports", "Home", "Travel", "Other"];
const SEASONS = ["Summer", "Winter", "Monsoon", "All season"];
const LAUNDRY_STATUSES = ["Clean", "Dirty", "Washing", "Drying"];

const PREDEFINED_COLOR_HEX = {
  Black: "#111827",
  White: "#F8FAFC",
  Grey: "#64748B",
  Red: "#EF4444",
  Blue: "#3B82F6",
  Navy: "#1E3A8A",
  Green: "#10B981",
  Yellow: "#FACC15",
  Orange: "#F97316",
  Pink: "#EC4899",
  Purple: "#8B5CF6",
  Brown: "#78350F",
  Beige: "#D6C6A5",
  Multicolor: "#94A3B8",
  Other: "#CBD5E1",
};

const clothingItemSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    name: {
      type: String,
      required: [true, "Clothing item name is required"],
      trim: true,
      maxlength: 100,
    },
    category: {
      type: String,
      required: [true, "Category is required"],
      trim: true,
      maxlength: 50,
      default: "Other",
    },
    subCategory: {
      type: String,
      trim: true,
      default: "",
      maxlength: 60,
    },
    color: {
      type: String,
      required: [true, "Color is required"],
      trim: true,
      maxlength: 40,
      default: "Black",
    },
    colorHex: {
      type: String,
      trim: true,
      default: "",
      maxlength: 20,
    },
    secondaryColor: {
      type: String,
      trim: true,
      default: "",
      maxlength: 40,
    },
    secondaryColorHex: {
      type: String,
      trim: true,
      default: "",
      maxlength: 20,
    },
    brand: {
      type: String,
      trim: true,
      default: "",
      maxlength: 80,
    },
    size: {
      type: String,
      trim: true,
      default: "",
      maxlength: 30,
    },
    usageType: {
      type: String,
      enum: USAGE_TYPES,
      default: "Casual",
    },
    season: {
      type: String,
      enum: SEASONS,
      default: "All season",
    },
    image: {
      url: { type: String, default: "" },
      publicId: { type: String, default: "" },
    },
    purchaseDate: {
      type: Date,
      default: null,
    },
    purchasePrice: {
      type: Number,
      default: null,
      min: [0, "Purchase price cannot be negative"],
    },
    notes: {
      type: String,
      trim: true,
      default: "",
      maxlength: 500,
    },
    totalWears: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastWornAt: {
      type: Date,
      default: null,
    },
    lastWashedAt: {
      type: Date,
      default: null,
    },
    laundryStatus: {
      type: String,
      enum: LAUNDRY_STATUSES,
      default: "Clean",
    },
    isArchived: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

clothingItemSchema.index({ userId: 1, isArchived: 1, createdAt: -1 });
clothingItemSchema.index({ userId: 1, category: 1 });
clothingItemSchema.index({ userId: 1, laundryStatus: 1 });
clothingItemSchema.index({ userId: 1, color: 1 });
clothingItemSchema.index({ userId: 1, usageType: 1 });
clothingItemSchema.index({ userId: 1, totalWears: -1 });

clothingItemSchema.statics.PREDEFINED_CATEGORIES = PREDEFINED_CATEGORIES;
clothingItemSchema.statics.USAGE_TYPES = USAGE_TYPES;
clothingItemSchema.statics.SEASONS = SEASONS;
clothingItemSchema.statics.LAUNDRY_STATUSES = LAUNDRY_STATUSES;
clothingItemSchema.statics.PREDEFINED_COLOR_HEX = PREDEFINED_COLOR_HEX;

const ClothingItem = mongoose.model("ClothingItem", clothingItemSchema);

module.exports = ClothingItem;
