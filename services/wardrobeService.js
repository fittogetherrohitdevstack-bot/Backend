const mongoose = require("mongoose");
const ClothingItem = require("../Modals/ClothingItem");
const WearLog = require("../Modals/WearLog");
const LaundryLog = require("../Modals/LaundryLog");
const Outfit = require("../Modals/Outfit");
const { getLocalDateString, addDaysToDateString } = require("../Utils/date");

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));

const resolveColorHex = (color = "", providedHex = "") => {
  const hex = String(providedHex || "").trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(hex)) {
    return hex;
  }
  const normalized = String(color || "").trim().toLowerCase();
  const entry = Object.entries(ClothingItem.PREDEFINED_COLOR_HEX).find(
    ([name]) => name.toLowerCase() === normalized
  );
  return entry ? entry[1] : "#94A3B8";
};

const buildItemSnapshot = (item) => ({
  name: item?.name || "Deleted item",
  category: item?.category || "Other",
  color: item?.color || "",
  colorHex: item?.colorHex || resolveColorHex(item?.color),
  imageUrl: item?.image?.url || "",
  usageType: item?.usageType || "Casual",
});

/**
 * Computes authoritative totalWears and lastWornAt directly from WearLog records
 * so edits/deletions/retries can never cause drift or negative counts.
 */
const recalculateItemWearStats = async (userId, clothingItemId) => {
  if (!isValidObjectId(clothingItemId)) return null;

  const uid = new mongoose.Types.ObjectId(String(userId));
  const iid = new mongoose.Types.ObjectId(String(clothingItemId));

  const agg = await WearLog.aggregate([
    { $match: { userId: uid, clothingItemId: iid } },
    {
      $group: {
        _id: "$clothingItemId",
        count: { $sum: 1 },
        latestDate: { $max: "$date" },
        latestWornAt: { $max: "$wornAt" },
      },
    },
  ]);

  const totalWears = agg[0]?.count || 0;
  let lastWornAt = null;
  if (totalWears > 0) {
    if (agg[0].latestDate) {
      lastWornAt = new Date(`${agg[0].latestDate}T12:00:00.000Z`);
    } else if (agg[0].latestWornAt) {
      lastWornAt = agg[0].latestWornAt;
    }
  }

  const updated = await ClothingItem.findOneAndUpdate(
    { _id: iid, userId: uid },
    { $set: { totalWears, lastWornAt } },
    { returnDocument: "after" }
  );

  return updated;
};

/**
 * Safely transitions a clothing item's laundry status and appends an immutable LaundryLog.
 * Returns { changed: false, item } if item is already in target status (idempotent).
 */
const transitionItemLaundryStatus = async ({
  userId,
  item,
  newStatus,
  dateStr,
  source = "manual",
  notes = "",
}) => {
  if (!ClothingItem.LAUNDRY_STATUSES.includes(newStatus)) {
    const err = new Error(`Invalid laundry status "${newStatus}".`);
    err.statusCode = 400;
    throw err;
  }

  const previousStatus = item.laundryStatus || "Clean";
  if (previousStatus === newStatus) {
    return { changed: false, item, log: null };
  }

  const now = new Date();
  const updateSet = { laundryStatus: newStatus };
  if (newStatus === "Clean") {
    updateSet.lastWashedAt = now;
  }

  const updatedItem = await ClothingItem.findOneAndUpdate(
    { _id: item._id, userId },
    { $set: updateSet },
    { returnDocument: "after" }
  );

  if (!updatedItem) {
    const err = new Error("Clothing item not found.");
    err.statusCode = 404;
    throw err;
  }

  const log = await LaundryLog.create({
    userId,
    clothingItemId: updatedItem._id,
    itemSnapshot: {
      name: updatedItem.name,
      category: updatedItem.category,
      color: updatedItem.color,
      colorHex: updatedItem.colorHex || resolveColorHex(updatedItem.color),
      imageUrl: updatedItem.image?.url || "",
    },
    previousStatus,
    newStatus,
    actionDate: now,
    date: dateStr,
    source,
    notes: String(notes || "").trim().slice(0, 300),
  });

  return { changed: true, item: updatedItem, log };
};

const computeCostPerWear = (item) => {
  if (item?.purchasePrice === null || item?.purchasePrice === undefined || !Number.isFinite(Number(item.purchasePrice))) {
    return null;
  }
  const price = Number(item.purchasePrice);
  const wears = Number(item.totalWears) || 0;
  if (wears <= 0) return null;
  return Number((price / wears).toFixed(2));
};

const buildWardrobeDashboardData = async (userId, timezone = "Asia/Kolkata") => {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const todayStr = getLocalDateString(new Date(), timezone);

  const [items, recentWearLogs, todayWearLogs, outfitsCount, recentLaundryCount] = await Promise.all([
    ClothingItem.find({ userId: uid, isArchived: false }).lean(),
    WearLog.find({ userId: uid }).sort({ date: -1, wornAt: -1 }).limit(12).lean(),
    WearLog.find({ userId: uid, date: todayStr }).lean(),
    Outfit.countDocuments({ userId: uid }),
    LaundryLog.countDocuments({
      userId: uid,
      newStatus: "Clean",
      date: { $gte: addDaysToDateString(todayStr, -30) },
    }),
  ]);

  const counts = {
    total: items.length,
    clean: 0,
    dirty: 0,
    washing: 0,
    drying: 0,
    wornToday: todayWearLogs.length,
    outfits: outfitsCount,
    washedLast30Days: recentLaundryCount,
  };

  const categoryCounts = new Map();
  const colorCounts = new Map();
  const itemMap = new Map();

  for (const item of items) {
    itemMap.set(String(item._id), item);
    if (item.laundryStatus === "Clean") counts.clean += 1;
    else if (item.laundryStatus === "Dirty") counts.dirty += 1;
    else if (item.laundryStatus === "Washing") counts.washing += 1;
    else if (item.laundryStatus === "Drying") counts.drying += 1;

    categoryCounts.set(item.category, (categoryCounts.get(item.category) || 0) + (item.totalWears || 0));
    const colorKey = item.color || "Other";
    const curColor = colorCounts.get(colorKey) || { count: 0, hex: item.colorHex || resolveColorHex(colorKey) };
    curColor.count += item.totalWears || 0;
    colorCounts.set(colorKey, curColor);
  }

  // Deduplicate recently worn items by clothingItemId preserving most recent date
  const seenRecent = new Set();
  const recentlyWorn = [];
  for (const log of recentWearLogs) {
    const key = String(log.clothingItemId);
    if (seenRecent.has(key)) continue;
    seenRecent.add(key);
    const live = itemMap.get(key);
    if (!live) continue;
    recentlyWorn.push({
      _id: live._id,
      name: live.name,
      category: live.category,
      color: live.color,
      colorHex: live.colorHex || resolveColorHex(live.color),
      image: live.image,
      totalWears: live.totalWears || 0,
      lastWornAt: live.lastWornAt,
      lastWornDate: log.date,
      laundryStatus: live.laundryStatus,
      usageType: live.usageType,
    });
    if (recentlyWorn.length >= 6) break;
  }

  const laundryReminders = items
    .filter((i) => i.laundryStatus === "Dirty" || i.laundryStatus === "Washing" || i.laundryStatus === "Drying")
    .sort((a, b) => {
      const rank = { Dirty: 0, Drying: 1, Washing: 2 };
      const rDiff = (rank[a.laundryStatus] ?? 3) - (rank[b.laundryStatus] ?? 3);
      if (rDiff !== 0) return rDiff;
      return new Date(b.lastWornAt || b.updatedAt) - new Date(a.lastWornAt || a.updatedAt);
    })
    .slice(0, 8)
    .map((i) => ({
      _id: i._id,
      name: i.name,
      category: i.category,
      color: i.color,
      colorHex: i.colorHex || resolveColorHex(i.color),
      image: i.image,
      laundryStatus: i.laundryStatus,
      lastWornAt: i.lastWornAt,
      lastWashedAt: i.lastWashedAt,
    }));

  const wornItems = items.filter((i) => (i.totalWears || 0) > 0);
  const mostWorn = wornItems.length
    ? [...wornItems].sort((a, b) => b.totalWears - a.totalWears)[0]
    : null;

  // Least recently worn prioritizes never-worn items, then oldest lastWornAt
  const leastRecentlyWorn = items.length
    ? [...items].sort((a, b) => {
        if (!a.lastWornAt && !b.lastWornAt) return new Date(a.createdAt) - new Date(b.createdAt);
        if (!a.lastWornAt) return -1;
        if (!b.lastWornAt) return 1;
        return new Date(a.lastWornAt) - new Date(b.lastWornAt);
      })[0]
    : null;

  const topCategoryEntry = Array.from(categoryCounts.entries())
    .filter(([, wears]) => wears > 0)
    .sort((a, b) => b[1] - a[1])[0];

  const topColorEntry = Array.from(colorCounts.entries())
    .filter(([, info]) => info.count > 0)
    .sort((a, b) => b[1].count - a[1].count)[0];

  const serializeMini = (item) =>
    item
      ? {
          _id: item._id,
          name: item.name,
          category: item.category,
          color: item.color,
          colorHex: item.colorHex || resolveColorHex(item.color),
          image: item.image,
          totalWears: item.totalWears || 0,
          lastWornAt: item.lastWornAt,
          laundryStatus: item.laundryStatus,
        }
      : null;

  return {
    todayStr,
    summary: counts,
    recentlyWorn,
    laundryReminders,
    insights: {
      mostWornItem: serializeMini(mostWorn),
      leastRecentlyWornItem: serializeMini(leastRecentlyWorn),
      mostUsedCategory: topCategoryEntry
        ? { name: topCategoryEntry[0], totalWears: topCategoryEntry[1] }
        : null,
      mostUsedColor: topColorEntry
        ? { name: topColorEntry[0], hex: topColorEntry[1].hex, totalWears: topColorEntry[1].count }
        : null,
    },
  };
};

const buildWardrobeAnalyticsData = async (userId, timezone = "Asia/Kolkata") => {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const todayStr = getLocalDateString(new Date(), timezone);
  const currentMonthPrefix = todayStr.slice(0, 7);
  const currentYearPrefix = todayStr.slice(0, 4);
  const thirtyDaysAgoStr = addDaysToDateString(todayStr, -30);
  const thirtyDaysAgoDate = new Date(`${thirtyDaysAgoStr}T00:00:00.000Z`);

  const [items, wearLogsYear, laundryLogsClean] = await Promise.all([
    ClothingItem.find({ userId: uid, isArchived: false }).lean(),
    WearLog.find({
      userId: uid,
      date: { $gte: `${currentYearPrefix}-01-01` },
    }).lean(),
    LaundryLog.find({
      userId: uid,
      newStatus: "Clean",
    })
      .sort({ actionDate: -1 })
      .limit(500)
      .lean(),
  ]);

  let wearsThisMonth = 0;
  const wearsThisYear = wearLogsYear.length;
  for (const w of wearLogsYear) {
    if (String(w.date || "").startsWith(currentMonthPrefix)) {
      wearsThisMonth += 1;
    }
  }

  const categoryMap = new Map();
  const colorMap = new Map();
  const usageMap = new Map();
  const pricedItems = [];

  for (const item of items) {
    const wears = Number(item.totalWears) || 0;
    const cat = categoryMap.get(item.category) || { name: item.category, itemsCount: 0, totalWears: 0 };
    cat.itemsCount += 1;
    cat.totalWears += wears;
    categoryMap.set(item.category, cat);

    const colName = item.color || "Other";
    const col = colorMap.get(colName) || {
      name: colName,
      hex: item.colorHex || resolveColorHex(colName),
      itemsCount: 0,
      totalWears: 0,
    };
    col.itemsCount += 1;
    col.totalWears += wears;
    colorMap.set(colName, col);

    const u = usageMap.get(item.usageType) || { name: item.usageType, itemsCount: 0, totalWears: 0 };
    u.itemsCount += 1;
    u.totalWears += wears;
    usageMap.set(item.usageType, u);

    if (item.purchasePrice !== null && item.purchasePrice !== undefined && Number.isFinite(Number(item.purchasePrice))) {
      const price = Number(item.purchasePrice);
      pricedItems.push({
        _id: item._id,
        name: item.name,
        category: item.category,
        image: item.image,
        purchasePrice: price,
        totalWears: wears,
        costPerWear: wears > 0 ? Number((price / wears).toFixed(2)) : null,
      });
    }
  }

  const mostWorn = [...items]
    .filter((i) => (i.totalWears || 0) > 0)
    .sort((a, b) => b.totalWears - a.totalWears)
    .slice(0, 6)
    .map((i) => ({
      _id: i._id,
      name: i.name,
      category: i.category,
      color: i.color,
      colorHex: i.colorHex || resolveColorHex(i.color),
      image: i.image,
      totalWears: i.totalWears || 0,
      lastWornAt: i.lastWornAt,
    }));

  const leastWorn = [...items]
    .sort((a, b) => (a.totalWears || 0) - (b.totalWears || 0) || new Date(a.createdAt) - new Date(b.createdAt))
    .slice(0, 6)
    .map((i) => ({
      _id: i._id,
      name: i.name,
      category: i.category,
      color: i.color,
      colorHex: i.colorHex || resolveColorHex(i.color),
      image: i.image,
      totalWears: i.totalWears || 0,
      lastWornAt: i.lastWornAt,
    }));

  const notWornRecently = items
    .filter((i) => !i.lastWornAt || new Date(i.lastWornAt) < thirtyDaysAgoDate)
    .sort((a, b) => {
      if (!a.lastWornAt && !b.lastWornAt) return 0;
      if (!a.lastWornAt) return -1;
      if (!b.lastWornAt) return 1;
      return new Date(a.lastWornAt) - new Date(b.lastWornAt);
    })
    .slice(0, 8)
    .map((i) => ({
      _id: i._id,
      name: i.name,
      category: i.category,
      color: i.color,
      colorHex: i.colorHex || resolveColorHex(i.color),
      image: i.image,
      totalWears: i.totalWears || 0,
      lastWornAt: i.lastWornAt,
      laundryStatus: i.laundryStatus,
    }));

  // Monthly laundry cycles (last 6 calendar months)
  const monthLabels = [];
  const [curY, curM] = todayStr.split("-").map(Number);
  for (let offset = 5; offset >= 0; offset--) {
    const dt = new Date(Date.UTC(curY, curM - 1 - offset, 1));
    const ym = dt.toISOString().slice(0, 7);
    const label = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    monthLabels.push({ month: ym, label, washes: 0 });
  }
  const monthIndexMap = new Map(monthLabels.map((m, idx) => [m.month, idx]));
  for (const log of laundryLogsClean) {
    const ym = String(log.date || "").slice(0, 7);
    if (monthIndexMap.has(ym)) {
      monthLabels[monthIndexMap.get(ym)].washes += 1;
    }
  }

  const waitingForWashCount = items.filter((i) => i.laundryStatus === "Dirty").length;
  const washesLast30Days = laundryLogsClean.filter((l) => l.date >= thirtyDaysAgoStr).length;

  const hasFinancialData = pricedItems.length > 0;
  const totalWardrobeValue = hasFinancialData
    ? Number(pricedItems.reduce((acc, i) => acc + i.purchasePrice, 0).toFixed(2))
    : 0;
  const pricedWithWears = pricedItems.filter((i) => i.costPerWear !== null);
  const avgCostPerWear =
    pricedWithWears.length > 0
      ? Number(
          (
            pricedWithWears.reduce((acc, i) => acc + i.costPerWear, 0) /
            pricedWithWears.length
          ).toFixed(2)
        )
      : null;

  return {
    totalItems: items.length,
    wearsThisMonth,
    wearsThisYear,
    mostWorn,
    leastWorn,
    notWornRecently,
    categoryUsage: Array.from(categoryMap.values()).sort(
      (a, b) => b.totalWears - a.totalWears || b.itemsCount - a.itemsCount
    ),
    colorUsage: Array.from(colorMap.values()).sort(
      (a, b) => b.totalWears - a.totalWears || b.itemsCount - a.itemsCount
    ),
    usageTypeBreakdown: Array.from(usageMap.values()).sort(
      (a, b) => b.totalWears - a.totalWears || b.itemsCount - a.itemsCount
    ),
    laundry: {
      totalCleanLogs: laundryLogsClean.length,
      washesLast30Days,
      waitingForWashCount,
      monthlyActivity: monthLabels,
      recentlyWashed: laundryLogsClean.slice(0, 6).map((l) => ({
        _id: l._id,
        clothingItemId: l.clothingItemId,
        name: l.itemSnapshot?.name || "Item",
        category: l.itemSnapshot?.category || "",
        colorHex: l.itemSnapshot?.colorHex || "#94A3B8",
        imageUrl: l.itemSnapshot?.imageUrl || "",
        date: l.date,
        actionDate: l.actionDate,
      })),
    },
    financial: {
      hasFinancialData,
      pricedItemsCount: pricedItems.length,
      totalWardrobeValue,
      avgCostPerWear,
      bestValueItems: [...pricedWithWears].sort((a, b) => a.costPerWear - b.costPerWear).slice(0, 5),
      allPricedItems: [...pricedItems].sort(
        (a, b) => (b.costPerWear ?? Number.POSITIVE_INFINITY) - (a.costPerWear ?? Number.POSITIVE_INFINITY)
      ),
    },
  };
};

module.exports = {
  isValidObjectId,
  resolveColorHex,
  buildItemSnapshot,
  recalculateItemWearStats,
  transitionItemLaundryStatus,
  computeCostPerWear,
  buildWardrobeDashboardData,
  buildWardrobeAnalyticsData,
};
