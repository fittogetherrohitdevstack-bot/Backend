const mongoose = require("mongoose");
const ClothingItem = require("../Modals/ClothingItem");
const WearLog = require("../Modals/WearLog");
const LaundryLog = require("../Modals/LaundryLog");
const Outfit = require("../Modals/Outfit");
const asyncHandler = require("../Utils/asyncHandler");
const { sendSuccess, sendError } = require("../Utils/apiResponse");
const { getLocalDateString, isValidDateString } = require("../Utils/date");
const {
  validateImageFile,
  uploadWardrobePhoto,
  deleteWardrobePhoto,
} = require("../Utils/cloudinary");
const {
  isValidObjectId,
  resolveColorHex,
  buildItemSnapshot,
  recalculateItemWearStats,
  transitionItemLaundryStatus,
  computeCostPerWear,
  buildWardrobeDashboardData,
  buildWardrobeAnalyticsData,
} = require("../services/wardrobeService");
const { suggestWardrobeOutfits } = require("../services/aiWardrobeService");

const escapeRegex = (str) => String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const parseOptionalPrice = (val) => {
  if (val === undefined || val === null || val === "") return { valid: true, value: null };
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 10000000) {
    return { valid: false, error: "Purchase price must be a non-negative number." };
  }
  return { valid: true, value: Number(num.toFixed(2)) };
};

const parseOptionalDate = (val) => {
  if (val === undefined || val === null || val === "") return { valid: true, value: null };
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) {
    return { valid: false, error: "Invalid purchase date." };
  }
  return { valid: true, value: dt };
};

// ==========================================
// 1. DASHBOARD & ANALYTICS
// ==========================================

// @route GET /api/wardrobe/dashboard
const getDashboard = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const data = await buildWardrobeDashboardData(req.user._id, timezone);
  return sendSuccess(res, data);
});

// @route GET /api/wardrobe/analytics
const getAnalytics = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const data = await buildWardrobeAnalyticsData(req.user._id, timezone);
  return sendSuccess(res, data);
});

// ==========================================
// 2. CLOTHING INVENTORY CRUD
// ==========================================

// @route GET /api/wardrobe/items
const listItems = asyncHandler(async (req, res) => {
  const {
    search = "",
    category = "",
    color = "",
    usageType = "",
    season = "",
    laundryStatus = "",
    archived = "false",
    sort = "newest",
    page = "1",
    limit = "24",
  } = req.query;

  const filter = { userId: req.user._id };

  if (archived === "true") filter.isArchived = true;
  else if (archived === "false") filter.isArchived = false;

  if (search && String(search).trim()) {
    const rx = new RegExp(escapeRegex(String(search).trim()), "i");
    filter.$or = [
      { name: rx },
      { brand: rx },
      { category: rx },
      { subCategory: rx },
      { color: rx },
      { notes: rx },
    ];
  }

  if (category && category !== "All") {
    filter.category = new RegExp(`^${escapeRegex(String(category).trim())}$`, "i");
  }
  if (color && color !== "All") {
    filter.color = new RegExp(`^${escapeRegex(String(color).trim())}$`, "i");
  }
  if (usageType && usageType !== "All") {
    filter.usageType = String(usageType).trim();
  }
  if (season && season !== "All") {
    filter.season = String(season).trim();
  }
  if (laundryStatus && laundryStatus !== "All") {
    filter.laundryStatus = String(laundryStatus).trim();
  }

  let sortSpec = { createdAt: -1 };
  switch (sort) {
    case "oldest":
      sortSpec = { createdAt: 1 };
      break;
    case "most_worn":
      sortSpec = { totalWears: -1, createdAt: -1 };
      break;
    case "least_worn":
      sortSpec = { totalWears: 1, createdAt: -1 };
      break;
    case "name":
      sortSpec = { name: 1 };
      break;
    case "last_worn":
      sortSpec = { lastWornAt: -1, createdAt: -1 };
      break;
    case "price_desc":
      sortSpec = { purchasePrice: -1, createdAt: -1 };
      break;
    default:
      sortSpec = { createdAt: -1 };
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 24));
  const skip = (pageNum - 1) * limitNum;

  const [items, total, distinctCategories, distinctColors] = await Promise.all([
    ClothingItem.find(filter).sort(sortSpec).skip(skip).limit(limitNum).lean(),
    ClothingItem.countDocuments(filter),
    ClothingItem.distinct("category", { userId: req.user._id, isArchived: false }),
    ClothingItem.distinct("color", { userId: req.user._id, isArchived: false }),
  ]);

  const enriched = items.map((i) => ({
    ...i,
    costPerWear: computeCostPerWear(i),
  }));

  return sendSuccess(res, {
    items: enriched,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum) || 1,
    },
    facets: {
      categories: distinctCategories.sort(),
      colors: distinctColors.sort(),
    },
    meta: {
      predefinedCategories: ClothingItem.PREDEFINED_CATEGORIES,
      usageTypes: ClothingItem.USAGE_TYPES,
      seasons: ClothingItem.SEASONS,
      laundryStatuses: ClothingItem.LAUNDRY_STATUSES,
      predefinedColorHex: ClothingItem.PREDEFINED_COLOR_HEX,
    },
  });
});

// @route POST /api/wardrobe/items
const createItem = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || "").trim();
  const category = String(body.category || "").trim();
  const color = String(body.color || "").trim();

  if (!name) return sendError(res, "Clothing item name is required.", 400);
  if (!category) return sendError(res, "Category is required.", 400);
  if (!color) return sendError(res, "Color is required.", 400);

  const usageType = ClothingItem.USAGE_TYPES.includes(body.usageType) ? body.usageType : "Casual";
  const season = ClothingItem.SEASONS.includes(body.season) ? body.season : "All season";
  const laundryStatus = ClothingItem.LAUNDRY_STATUSES.includes(body.laundryStatus)
    ? body.laundryStatus
    : "Clean";

  const priceCheck = parseOptionalPrice(body.purchasePrice);
  if (!priceCheck.valid) return sendError(res, priceCheck.error, 400);

  const dateCheck = parseOptionalDate(body.purchaseDate);
  if (!dateCheck.valid) return sendError(res, dateCheck.error, 400);

  let image = { url: "", publicId: "" };
  if (req.file) {
    const fileCheck = validateImageFile(req.file);
    if (!fileCheck.valid) return sendError(res, fileCheck.message, 400);
    try {
      const uploaded = await uploadWardrobePhoto(req.file.buffer, { userId: req.user._id });
      image = { url: uploaded.url, publicId: uploaded.publicId };
    } catch (uploadErr) {
      const code = uploadErr.statusCode || 502;
      return sendError(res, uploadErr.message || "Failed to upload clothing image.", code);
    }
  }

  const item = await ClothingItem.create({
    userId: req.user._id,
    name: name.slice(0, 100),
    category: category.slice(0, 50),
    subCategory: String(body.subCategory || "").trim().slice(0, 60),
    color: color.slice(0, 40),
    colorHex: resolveColorHex(color, body.colorHex),
    secondaryColor: String(body.secondaryColor || "").trim().slice(0, 40),
    secondaryColorHex: body.secondaryColor
      ? resolveColorHex(body.secondaryColor, body.secondaryColorHex)
      : "",
    brand: String(body.brand || "").trim().slice(0, 80),
    size: String(body.size || "").trim().slice(0, 30),
    usageType,
    season,
    image,
    purchaseDate: dateCheck.value,
    purchasePrice: priceCheck.value,
    notes: String(body.notes || "").trim().slice(0, 500),
    laundryStatus,
    lastWashedAt: null,
  });

  return sendSuccess(
    res,
    { item: { ...item.toObject(), costPerWear: computeCostPerWear(item) } },
    "Clothing item added to wardrobe!",
    201
  );
});

// @route GET /api/wardrobe/items/:id
const getItemDetails = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid clothing item ID.", 400);

  const item = await ClothingItem.findOne({ _id: id, userId: req.user._id }).lean();
  if (!item) return sendError(res, "Clothing item not found.", 404);

  const [wearHistory, laundryHistory, outfits] = await Promise.all([
    WearLog.find({ userId: req.user._id, clothingItemId: id })
      .sort({ date: -1, wornAt: -1 })
      .limit(30)
      .lean(),
    LaundryLog.find({ userId: req.user._id, clothingItemId: id })
      .sort({ actionDate: -1 })
      .limit(30)
      .lean(),
    Outfit.find({ userId: req.user._id, items: id })
      .select("name occasion season plannedDates timesWorn")
      .lean(),
  ]);

  return sendSuccess(res, {
    item: {
      ...item,
      costPerWear: computeCostPerWear(item),
    },
    wearHistory,
    laundryHistory,
    outfits,
  });
});

// @route PATCH /api/wardrobe/items/:id
const updateItem = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid clothing item ID.", 400);

  const existing = await ClothingItem.findOne({ _id: id, userId: req.user._id });
  if (!existing) return sendError(res, "Clothing item not found.", 404);

  const body = req.body || {};
  const updates = {};

  if (body.name !== undefined) {
    const trimmed = String(body.name || "").trim();
    if (!trimmed) return sendError(res, "Clothing item name cannot be empty.", 400);
    updates.name = trimmed.slice(0, 100);
  }
  if (body.category !== undefined) {
    const trimmed = String(body.category || "").trim();
    if (!trimmed) return sendError(res, "Category cannot be empty.", 400);
    updates.category = trimmed.slice(0, 50);
  }
  if (body.subCategory !== undefined) updates.subCategory = String(body.subCategory || "").trim().slice(0, 60);
  if (body.color !== undefined) {
    const trimmed = String(body.color || "").trim();
    if (!trimmed) return sendError(res, "Color cannot be empty.", 400);
    updates.color = trimmed.slice(0, 40);
    updates.colorHex = resolveColorHex(trimmed, body.colorHex);
  } else if (body.colorHex !== undefined) {
    updates.colorHex = resolveColorHex(existing.color, body.colorHex);
  }
  if (body.secondaryColor !== undefined) {
    const sec = String(body.secondaryColor || "").trim().slice(0, 40);
    updates.secondaryColor = sec;
    updates.secondaryColorHex = sec ? resolveColorHex(sec, body.secondaryColorHex) : "";
  }
  if (body.brand !== undefined) updates.brand = String(body.brand || "").trim().slice(0, 80);
  if (body.size !== undefined) updates.size = String(body.size || "").trim().slice(0, 30);
  if (body.usageType !== undefined) {
    if (!ClothingItem.USAGE_TYPES.includes(body.usageType)) {
      return sendError(res, "Invalid usage type.", 400);
    }
    updates.usageType = body.usageType;
  }
  if (body.season !== undefined) {
    if (!ClothingItem.SEASONS.includes(body.season)) {
      return sendError(res, "Invalid season.", 400);
    }
    updates.season = body.season;
  }
  if (body.notes !== undefined) updates.notes = String(body.notes || "").trim().slice(0, 500);
  if (body.isArchived !== undefined) {
    updates.isArchived = body.isArchived === true || body.isArchived === "true";
  }

  if (body.purchasePrice !== undefined) {
    const priceCheck = parseOptionalPrice(body.purchasePrice);
    if (!priceCheck.valid) return sendError(res, priceCheck.error, 400);
    updates.purchasePrice = priceCheck.value;
  }
  if (body.purchaseDate !== undefined) {
    const dateCheck = parseOptionalDate(body.purchaseDate);
    if (!dateCheck.valid) return sendError(res, dateCheck.error, 400);
    updates.purchaseDate = dateCheck.value;
  }

  // Optional image replacement or removal
  const oldPublicId = existing.image?.publicId || "";
  if (req.file) {
    const fileCheck = validateImageFile(req.file);
    if (!fileCheck.valid) return sendError(res, fileCheck.message, 400);
    try {
      const uploaded = await uploadWardrobePhoto(req.file.buffer, { userId: req.user._id });
      updates.image = { url: uploaded.url, publicId: uploaded.publicId };
      if (oldPublicId) {
        deleteWardrobePhoto(oldPublicId).catch(() => {});
      }
    } catch (uploadErr) {
      return sendError(
        res,
        uploadErr.message || "Failed to upload replacement image.",
        uploadErr.statusCode || 502
      );
    }
  } else if (body.removeImage === true || body.removeImage === "true") {
    updates.image = { url: "", publicId: "" };
    if (oldPublicId) {
      deleteWardrobePhoto(oldPublicId).catch(() => {});
    }
  }

  Object.assign(existing, updates);
  await existing.save();

  // If laundryStatus was explicitly included, route through transitionItemLaundryStatus so history is preserved
  if (body.laundryStatus !== undefined && ClothingItem.LAUNDRY_STATUSES.includes(body.laundryStatus)) {
    const timezone = req.user.timezone || "Asia/Kolkata";
    const todayStr = getLocalDateString(new Date(), timezone);
    await transitionItemLaundryStatus({
      userId: req.user._id,
      item: existing,
      newStatus: body.laundryStatus,
      dateStr: todayStr,
      source: "manual",
      notes: "Updated via item edit",
    });
  }

  const refreshed = await ClothingItem.findById(existing._id).lean();
  return sendSuccess(
    res,
    { item: { ...refreshed, costPerWear: computeCostPerWear(refreshed) } },
    "Clothing item updated."
  );
});

// @route DELETE /api/wardrobe/items/:id
const deleteItem = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid clothing item ID.", 400);

  const deleted = await ClothingItem.findOneAndDelete({ _id: id, userId: req.user._id });
  if (!deleted) return sendError(res, "Clothing item not found.", 404);

  // Pull deleted reference cleanly from user's saved outfits while keeping WearLog/LaundryLog snapshots intact
  await Outfit.updateMany({ userId: req.user._id }, { $pull: { items: deleted._id } });

  if (deleted.image?.publicId) {
    deleteWardrobePhoto(deleted.image.publicId).catch(() => {});
  }

  return sendSuccess(res, { deletedId: deleted._id }, "Clothing item removed. Wear & laundry history preserved.");
});

// ==========================================
// 3. DAILY WEAR TRACKER
// ==========================================

// @route GET /api/wardrobe/wear
const getWearLogs = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const { date, from, to, itemId, page = "1", limit = "30" } = req.query;

  const filter = { userId: req.user._id };

  if (date) {
    if (!isValidDateString(String(date))) {
      return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
    }
    filter.date = String(date);
  } else {
    if (from && isValidDateString(String(from))) {
      filter.date = { ...(filter.date || {}), $gte: String(from) };
    }
    if (to && isValidDateString(String(to))) {
      filter.date = { ...(filter.date || {}), $lte: String(to) };
    }
  }

  if (itemId) {
    if (!isValidObjectId(itemId)) return sendError(res, "Invalid itemId.", 400);
    filter.clothingItemId = itemId;
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
  const skip = (pageNum - 1) * limitNum;

  const [logs, total] = await Promise.all([
    WearLog.find(filter)
      .sort({ date: -1, wornAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .populate("clothingItemId", "name category color colorHex image laundryStatus totalWears usageType")
      .lean(),
    WearLog.countDocuments(filter),
  ]);

  const enrichedLogs = logs.map((l) => ({
    ...l,
    itemDeleted: !l.clothingItemId,
    displayItem: l.clothingItemId || {
      _id: null,
      name: l.itemSnapshot?.name || "Deleted item",
      category: l.itemSnapshot?.category || "Other",
      color: l.itemSnapshot?.color || "",
      colorHex: l.itemSnapshot?.colorHex || "#94A3B8",
      image: { url: l.itemSnapshot?.imageUrl || "" },
      laundryStatus: null,
      usageType: l.itemSnapshot?.usageType || "Casual",
    },
  }));

  return sendSuccess(res, {
    todayStr: getLocalDateString(new Date(), timezone),
    logs: enrichedLogs,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum) || 1,
    },
  });
});

// @route POST /api/wardrobe/wear
const logDailyWear = asyncHandler(async (req, res) => {
  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);
  const { date, clothingItemIds, clothingItemId, outfitId, notes = "" } = req.body || {};

  const targetDate = date ? String(date).trim() : todayStr;
  if (!isValidDateString(targetDate)) {
    return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
  }

  let rawIds = [];
  if (Array.isArray(clothingItemIds)) rawIds = clothingItemIds;
  else if (clothingItemId) rawIds = [clothingItemId];

  const uniqueIds = Array.from(new Set(rawIds.map(String).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return sendError(res, "Select at least one clothing item to log.", 400);
  }
  if (uniqueIds.some((id) => !isValidObjectId(id))) {
    return sendError(res, "One or more clothing item IDs are invalid.", 400);
  }

  const validItems = await ClothingItem.find({
    _id: { $in: uniqueIds },
    userId: req.user._id,
  });

  if (validItems.length !== uniqueIds.length) {
    return sendError(res, "One or more selected clothing items were not found.", 404);
  }

  let validOutfitId = null;
  if (outfitId) {
    if (!isValidObjectId(outfitId)) return sendError(res, "Invalid outfit ID.", 400);
    const outfitDoc = await Outfit.findOne({ _id: outfitId, userId: req.user._id });
    if (!outfitDoc) return sendError(res, "Outfit not found.", 404);
    validOutfitId = outfitDoc._id;
    outfitDoc.lastWornDate =
      !outfitDoc.lastWornDate || targetDate > outfitDoc.lastWornDate
        ? targetDate
        : outfitDoc.lastWornDate;
    outfitDoc.timesWorn = (outfitDoc.timesWorn || 0) + 1;
    await outfitDoc.save();
  }

  const createdLogs = [];
  const skippedDuplicates = [];
  const wornAtDate = new Date(`${targetDate}T12:00:00.000Z`);

  for (const item of validItems) {
    const existing = await WearLog.findOne({
      userId: req.user._id,
      date: targetDate,
      clothingItemId: item._id,
    });

    if (existing) {
      skippedDuplicates.push(String(item._id));
      continue;
    }

    try {
      const log = await WearLog.create({
        userId: req.user._id,
        clothingItemId: item._id,
        itemSnapshot: buildItemSnapshot(item),
        date: targetDate,
        wornAt: wornAtDate,
        outfitId: validOutfitId,
        notes: String(notes || "").trim().slice(0, 300),
      });
      createdLogs.push(log);

      await recalculateItemWearStats(req.user._id, item._id);
      await transitionItemLaundryStatus({
        userId: req.user._id,
        item,
        newStatus: "Dirty",
        dateStr: targetDate,
        source: "wear_auto",
        notes: `Worn on ${targetDate}`,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        skippedDuplicates.push(String(item._id));
        continue;
      }
      throw err;
    }
  }

  const message =
    createdLogs.length === 0 && skippedDuplicates.length > 0
      ? "Selected items were already logged for this date."
      : `Logged ${createdLogs.length} worn item${createdLogs.length === 1 ? "" : "s"} for ${targetDate}${
          skippedDuplicates.length > 0 ? ` (${skippedDuplicates.length} duplicate skipped)` : ""
        }.`;

  return sendSuccess(
    res,
    {
      date: targetDate,
      createdLogs,
      createdCount: createdLogs.length,
      skippedDuplicates,
    },
    message,
    createdLogs.length > 0 ? 201 : 200
  );
});

// @route PATCH /api/wardrobe/wear/:id
const updateWearLog = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid wear log ID.", 400);

  const existing = await WearLog.findOne({ _id: id, userId: req.user._id });
  if (!existing) return sendError(res, "Wear log entry not found.", 404);

  const { date, notes, clothingItemId } = req.body || {};
  const oldItemId = existing.clothingItemId;
  let targetItemId = oldItemId;
  let targetDate = existing.date;

  if (date !== undefined) {
    if (!isValidDateString(String(date))) {
      return sendError(res, "Invalid date format. Expected YYYY-MM-DD.", 400);
    }
    targetDate = String(date);
  }

  if (clothingItemId !== undefined && String(clothingItemId) !== String(oldItemId)) {
    if (!isValidObjectId(clothingItemId)) {
      return sendError(res, "Invalid replacement clothing item ID.", 400);
    }
    const newItem = await ClothingItem.findOne({ _id: clothingItemId, userId: req.user._id });
    if (!newItem) return sendError(res, "Replacement clothing item not found.", 404);
    targetItemId = newItem._id;
    existing.itemSnapshot = buildItemSnapshot(newItem);
  }

  // Prevent collision with existing unique entry on (userId, targetDate, targetItemId)
  const conflict = await WearLog.findOne({
    userId: req.user._id,
    date: targetDate,
    clothingItemId: targetItemId,
    _id: { $ne: existing._id },
  });
  if (conflict) {
    return sendError(res, "That item is already logged on the target date.", 409);
  }

  existing.date = targetDate;
  existing.wornAt = new Date(`${targetDate}T12:00:00.000Z`);
  existing.clothingItemId = targetItemId;
  if (notes !== undefined) existing.notes = String(notes || "").trim().slice(0, 300);

  await existing.save();

  await recalculateItemWearStats(req.user._id, oldItemId);
  if (String(targetItemId) !== String(oldItemId)) {
    await recalculateItemWearStats(req.user._id, targetItemId);
  }

  return sendSuccess(res, { log: existing }, "Wear record updated.");
});

// @route DELETE /api/wardrobe/wear/:id
const deleteWearLog = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid wear log ID.", 400);

  const deleted = await WearLog.findOneAndDelete({ _id: id, userId: req.user._id });
  if (!deleted) return sendError(res, "Wear log entry not found.", 404);

  await recalculateItemWearStats(req.user._id, deleted.clothingItemId);

  return sendSuccess(res, { deletedId: deleted._id }, "Wear record removed and stats recalculated.");
});

// ==========================================
// 4. LAUNDRY MANAGEMENT
// ==========================================

// @route GET /api/wardrobe/laundry
const getLaundryDashboard = asyncHandler(async (req, res) => {
  const items = await ClothingItem.find({ userId: req.user._id, isArchived: false })
    .sort({ updatedAt: -1 })
    .lean();

  const dirty = [];
  const washing = [];
  const drying = [];
  const clean = [];

  for (const item of items) {
    if (item.laundryStatus === "Dirty") dirty.push(item);
    else if (item.laundryStatus === "Washing") washing.push(item);
    else if (item.laundryStatus === "Drying") drying.push(item);
    else clean.push(item);
  }

  const recentlyWashed = [...clean]
    .filter((i) => i.lastWashedAt)
    .sort((a, b) => new Date(b.lastWashedAt) - new Date(a.lastWashedAt))
    .slice(0, 12);

  return sendSuccess(res, {
    counts: {
      dirty: dirty.length,
      washing: washing.length,
      drying: drying.length,
      clean: clean.length,
    },
    dirty,
    washing,
    drying,
    clean,
    recentlyWashed,
  });
});

// @route PATCH /api/wardrobe/laundry/:itemId/status
const updateLaundryStatus = asyncHandler(async (req, res) => {
  const { itemId } = req.params;
  if (!isValidObjectId(itemId)) return sendError(res, "Invalid clothing item ID.", 400);

  const { status, notes = "" } = req.body || {};
  if (!ClothingItem.LAUNDRY_STATUSES.includes(status)) {
    return sendError(res, "Status must be Clean, Dirty, Washing, or Drying.", 400);
  }

  const item = await ClothingItem.findOne({ _id: itemId, userId: req.user._id });
  if (!item) return sendError(res, "Clothing item not found.", 404);

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);

  const result = await transitionItemLaundryStatus({
    userId: req.user._id,
    item,
    newStatus: status,
    dateStr: todayStr,
    source: "manual",
    notes,
  });

  return sendSuccess(
    res,
    { item: result.item, changed: result.changed, log: result.log },
    result.changed ? `${item.name} marked as ${status}.` : `${item.name} is already ${status}.`
  );
});

// @route POST /api/wardrobe/laundry/bulk
const bulkUpdateLaundry = asyncHandler(async (req, res) => {
  const { itemIds, status, notes = "" } = req.body || {};
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    return sendError(res, "Provide at least one item ID for bulk update.", 400);
  }
  if (!ClothingItem.LAUNDRY_STATUSES.includes(status)) {
    return sendError(res, "Status must be Clean, Dirty, Washing, or Drying.", 400);
  }

  const uniqueIds = Array.from(new Set(itemIds.map(String).filter(Boolean)));
  if (uniqueIds.length > 200) {
    return sendError(res, "Bulk laundry updates support up to 200 items at once.", 400);
  }
  if (uniqueIds.some((id) => !isValidObjectId(id))) {
    return sendError(res, "One or more clothing item IDs are invalid.", 400);
  }

  const items = await ClothingItem.find({ _id: { $in: uniqueIds }, userId: req.user._id });
  if (items.length !== uniqueIds.length) {
    return sendError(res, "One or more clothing items were not found.", 404);
  }

  const timezone = req.user.timezone || "Asia/Kolkata";
  const todayStr = getLocalDateString(new Date(), timezone);

  let updatedCount = 0;
  let skippedCount = 0;
  const updatedItems = [];

  for (const item of items) {
    const resItem = await transitionItemLaundryStatus({
      userId: req.user._id,
      item,
      newStatus: status,
      dateStr: todayStr,
      source: "bulk",
      notes,
    });
    if (resItem.changed) updatedCount += 1;
    else skippedCount += 1;
    updatedItems.push(resItem.item);
  }

  return sendSuccess(
    res,
    { updatedCount, skippedCount, items: updatedItems },
    `Marked ${updatedCount} item${updatedCount === 1 ? "" : "s"} as ${status}${
      skippedCount > 0 ? ` (${skippedCount} already ${status})` : ""
    }.`
  );
});

// @route GET /api/wardrobe/laundry/history
const getLaundryHistory = asyncHandler(async (req, res) => {
  const { itemId, status, page = "1", limit = "30" } = req.query;
  const filter = { userId: req.user._id };

  if (itemId) {
    if (!isValidObjectId(itemId)) return sendError(res, "Invalid itemId.", 400);
    filter.clothingItemId = itemId;
  }
  if (status && ClothingItem.LAUNDRY_STATUSES.includes(status)) {
    filter.newStatus = status;
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
  const skip = (pageNum - 1) * limitNum;

  const [logs, total] = await Promise.all([
    LaundryLog.find(filter).sort({ actionDate: -1 }).skip(skip).limit(limitNum).lean(),
    LaundryLog.countDocuments(filter),
  ]);

  return sendSuccess(res, {
    logs,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum) || 1,
    },
  });
});

// ==========================================
// 5. OUTFIT PLANNER
// ==========================================

const decorateOutfit = (outfitDoc) => {
  const plain = outfitDoc.toObject ? outfitDoc.toObject() : { ...outfitDoc };
  const liveItems = (plain.items || []).filter((it) => it && typeof it === "object" && it._id);
  const uncleanItems = liveItems.filter((it) => it.laundryStatus !== "Clean");
  return {
    ...plain,
    items: liveItems,
    allClean: liveItems.length > 0 && uncleanItems.length === 0,
    uncleanCount: uncleanItems.length,
    uncleanNames: uncleanItems.map((it) => `${it.name} (${it.laundryStatus})`),
  };
};

// @route GET /api/wardrobe/outfits
const listOutfits = asyncHandler(async (req, res) => {
  const { occasion, season, date } = req.query;
  const filter = { userId: req.user._id };

  if (occasion && occasion !== "All") filter.occasion = occasion;
  if (season && season !== "All") filter.season = season;
  if (date && isValidDateString(String(date))) {
    filter.plannedDates = String(date);
  }

  const outfits = await Outfit.find(filter)
    .sort({ createdAt: -1 })
    .populate("items", "name category color colorHex image laundryStatus usageType season")
    .lean();

  return sendSuccess(res, {
    outfits: outfits.map(decorateOutfit),
    meta: {
      occasions: Outfit.OCCASIONS,
      seasons: Outfit.SEASONS,
    },
  });
});

// @route POST /api/wardrobe/outfits
const createOutfit = asyncHandler(async (req, res) => {
  const {
    name,
    items = [],
    occasion = "Casual",
    activityType = "",
    season = "All season",
    notes = "",
    plannedDates = [],
    allowUnclean = false,
  } = req.body || {};

  const trimmedName = String(name || "").trim();
  if (!trimmedName) return sendError(res, "Outfit name is required.", 400);

  if (!Array.isArray(items) || items.length === 0) {
    return sendError(res, "Select at least one clothing item for the outfit.", 400);
  }

  const uniqueItemIds = Array.from(new Set(items.map(String).filter(Boolean)));
  if (uniqueItemIds.some((id) => !isValidObjectId(id))) {
    return sendError(res, "One or more clothing item IDs are invalid.", 400);
  }

  const ownedItems = await ClothingItem.find({
    _id: { $in: uniqueItemIds },
    userId: req.user._id,
  });
  if (ownedItems.length !== uniqueItemIds.length) {
    return sendError(res, "One or more selected clothing items were not found.", 404);
  }

  const unclean = ownedItems.filter((it) => it.laundryStatus !== "Clean");
  if (unclean.length > 0 && !allowUnclean) {
    return sendError(
      res,
      `Some items aren't Clean: ${unclean.map((i) => `${i.name} (${i.laundryStatus})`).join(", ")}. Confirm manual override to include them.`,
      400,
      { uncleanItems: unclean.map((i) => ({ _id: i._id, name: i.name, laundryStatus: i.laundryStatus })) }
    );
  }

  const validDates = Array.from(
    new Set((Array.isArray(plannedDates) ? plannedDates : []).filter((d) => isValidDateString(String(d))))
  ).sort();

  const created = await Outfit.create({
    userId: req.user._id,
    name: trimmedName.slice(0, 100),
    items: uniqueItemIds,
    occasion: Outfit.OCCASIONS.includes(occasion) ? occasion : "Casual",
    activityType: String(activityType || "").trim().slice(0, 60),
    season: Outfit.SEASONS.includes(season) ? season : "All season",
    notes: String(notes || "").trim().slice(0, 400),
    plannedDates: validDates,
  });

  const populated = await Outfit.findById(created._id)
    .populate("items", "name category color colorHex image laundryStatus usageType season")
    .lean();

  return sendSuccess(
    res,
    {
      outfit: decorateOutfit(populated),
      warnings:
        unclean.length > 0
          ? [`Includes non-clean items: ${unclean.map((i) => `${i.name} (${i.laundryStatus})`).join(", ")}.`]
          : [],
    },
    "Outfit saved!",
    201
  );
});

// @route GET /api/wardrobe/outfits/:id
const getOutfitById = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid outfit ID.", 400);

  const outfit = await Outfit.findOne({ _id: id, userId: req.user._id })
    .populate("items", "name category color colorHex image laundryStatus usageType season")
    .lean();
  if (!outfit) return sendError(res, "Outfit not found.", 404);

  return sendSuccess(res, { outfit: decorateOutfit(outfit) });
});

// @route PATCH /api/wardrobe/outfits/:id
const updateOutfit = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid outfit ID.", 400);

  const outfit = await Outfit.findOne({ _id: id, userId: req.user._id });
  if (!outfit) return sendError(res, "Outfit not found.", 404);

  const {
    name,
    items,
    occasion,
    activityType,
    season,
    notes,
    plannedDates,
    addPlannedDate,
    removePlannedDate,
    allowUnclean = false,
  } = req.body || {};

  if (name !== undefined) {
    const trimmed = String(name || "").trim();
    if (!trimmed) return sendError(res, "Outfit name cannot be empty.", 400);
    outfit.name = trimmed.slice(0, 100);
  }

  let warnings = [];
  if (items !== undefined) {
    if (!Array.isArray(items) || items.length === 0) {
      return sendError(res, "Outfit must contain at least one clothing item.", 400);
    }
    const uniqueItemIds = Array.from(new Set(items.map(String).filter(Boolean)));
    if (uniqueItemIds.some((iid) => !isValidObjectId(iid))) {
      return sendError(res, "One or more clothing item IDs are invalid.", 400);
    }
    const ownedItems = await ClothingItem.find({
      _id: { $in: uniqueItemIds },
      userId: req.user._id,
    });
    if (ownedItems.length !== uniqueItemIds.length) {
      return sendError(res, "One or more selected clothing items were not found.", 404);
    }
    const unclean = ownedItems.filter((it) => it.laundryStatus !== "Clean");
    if (unclean.length > 0 && !allowUnclean) {
      return sendError(
        res,
        `Some items aren't Clean: ${unclean.map((i) => `${i.name} (${i.laundryStatus})`).join(", ")}. Confirm manual override to include them.`,
        400
      );
    }
    if (unclean.length > 0) {
      warnings.push(`Includes non-clean items: ${unclean.map((i) => `${i.name} (${i.laundryStatus})`).join(", ")}.`);
    }
    outfit.items = uniqueItemIds;
  }

  if (occasion !== undefined && Outfit.OCCASIONS.includes(occasion)) outfit.occasion = occasion;
  if (activityType !== undefined) outfit.activityType = String(activityType || "").trim().slice(0, 60);
  if (season !== undefined && Outfit.SEASONS.includes(season)) outfit.season = season;
  if (notes !== undefined) outfit.notes = String(notes || "").trim().slice(0, 400);

  if (Array.isArray(plannedDates)) {
    outfit.plannedDates = Array.from(
      new Set(plannedDates.filter((d) => isValidDateString(String(d))))
    ).sort();
  }
  if (addPlannedDate && isValidDateString(String(addPlannedDate))) {
    outfit.plannedDates = Array.from(new Set([...outfit.plannedDates, String(addPlannedDate)])).sort();
  }
  if (removePlannedDate) {
    outfit.plannedDates = outfit.plannedDates.filter((d) => d !== String(removePlannedDate));
  }

  await outfit.save();

  const populated = await Outfit.findById(outfit._id)
    .populate("items", "name category color colorHex image laundryStatus usageType season")
    .lean();

  return sendSuccess(res, { outfit: decorateOutfit(populated), warnings }, "Outfit updated.");
});

// @route DELETE /api/wardrobe/outfits/:id
const deleteOutfit = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, "Invalid outfit ID.", 400);

  const deleted = await Outfit.findOneAndDelete({ _id: id, userId: req.user._id });
  if (!deleted) return sendError(res, "Outfit not found.", 404);

  return sendSuccess(res, { deletedId: deleted._id }, "Outfit deleted.");
});

// ==========================================
// 6. OPTIONAL AI WARDROBE ASSISTANT
// ==========================================

// @route POST /api/wardrobe/ai/suggest
const getAiSuggestions = asyncHandler(async (req, res) => {
  const { prompt = "", occasion = "", season = "" } = req.body || {};
  const items = await ClothingItem.find({ userId: req.user._id, isArchived: false })
    .sort({ totalWears: 1, createdAt: -1 })
    .lean();

  const result = await suggestWardrobeOutfits({
    items,
    prompt: String(prompt || "").trim().slice(0, 300),
    occasion: String(occasion || "").trim(),
    season: String(season || "").trim(),
  });

  return sendSuccess(res, result);
});

module.exports = {
  getDashboard,
  getAnalytics,
  listItems,
  createItem,
  getItemDetails,
  updateItem,
  deleteItem,
  getWearLogs,
  logDailyWear,
  updateWearLog,
  deleteWearLog,
  getLaundryDashboard,
  updateLaundryStatus,
  bulkUpdateLaundry,
  getLaundryHistory,
  listOutfits,
  createOutfit,
  getOutfitById,
  updateOutfit,
  deleteOutfit,
  getAiSuggestions,
};
