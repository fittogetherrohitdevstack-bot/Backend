const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const mongoose = require("mongoose");
const connectToDb = require("../Config/db");
const app = require("../App");
const User = require("../Modals/User");
const ClothingItem = require("../Modals/ClothingItem");
const WearLog = require("../Modals/WearLog");
const LaundryLog = require("../Modals/LaundryLog");
const Outfit = require("../Modals/Outfit");

const createdUserIds = [];
let tokenA;
let tokenB;
let userA;

const registerUser = async (name, suffix) => {
  const res = await request(app).post("/api/auth/register").send({
    name,
    email: `qa_wardrobe_${suffix}_${Date.now()}@example.com`,
    password: "TestPassword123!",
    age: 26,
    height: 175,
    currentWeight: 70,
    fitnessGoal: "maintenance",
  });
  assert.strictEqual(res.status, 201);
  createdUserIds.push(res.body.data.user._id);
  return { user: res.body.data.user, token: res.body.data.accessToken };
};

before(async () => {
  await connectToDb();
  const a = await registerUser("Wardrobe Tester A", "a");
  const b = await registerUser("Wardrobe Tester B", "b");
  userA = a.user;
  tokenA = a.token;
  tokenB = b.token;
});

after(async () => {
  if (createdUserIds.length > 0) {
    await Promise.all([
      ClothingItem.deleteMany({ userId: { $in: createdUserIds } }),
      WearLog.deleteMany({ userId: { $in: createdUserIds } }),
      LaundryLog.deleteMany({ userId: { $in: createdUserIds } }),
      Outfit.deleteMany({ userId: { $in: createdUserIds } }),
      User.deleteMany({ _id: { $in: createdUserIds } }),
    ]);
  }
  await mongoose.connection.close();
});

test("Auth & Empty state: unauthorized rejected, empty dashboard and analytics clean", async () => {
  const unauth = await request(app).get("/api/wardrobe/items");
  assert.strictEqual(unauth.status, 401);

  const dash = await request(app)
    .get("/api/wardrobe/dashboard")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(dash.status, 200);
  assert.strictEqual(dash.body.data.summary.total, 0);
  assert.deepStrictEqual(dash.body.data.recentlyWorn, []);

  const analytics = await request(app)
    .get("/api/wardrobe/analytics")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(analytics.status, 200);
  assert.strictEqual(analytics.body.data.totalItems, 0);
  assert.strictEqual(analytics.body.data.financial.hasFinancialData, false);
});

test("Clothing CRUD, validation, image MIME guard, search/filter/pagination & IDOR isolation", async () => {
  // Missing required fields
  const badCreate = await request(app)
    .post("/api/wardrobe/items")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ name: "" });
  assert.strictEqual(badCreate.status, 400);

  // Invalid ObjectId handling
  const badId = await request(app)
    .get("/api/wardrobe/items/not-a-valid-id")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(badId.status, 400);

  // Reject invalid image MIME type
  const badImg = await request(app)
    .post("/api/wardrobe/items")
    .set("Authorization", `Bearer ${tokenA}`)
    .field("name", "Invalid Upload Tee")
    .field("category", "T-shirts")
    .field("color", "Black")
    .attach("image", Buffer.from("not an image"), {
      filename: "malware.txt",
      contentType: "text/plain",
    });
  assert.strictEqual(badImg.status, 400);

  // Create item 1 (predefined, priced)
  const item1Res = await request(app)
    .post("/api/wardrobe/items")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Black Dry-Fit Tee",
      category: "T-shirts",
      color: "Black",
      brand: "Nike",
      size: "M",
      usageType: "Gym",
      season: "All season",
      purchasePrice: 1200,
    });
  assert.strictEqual(item1Res.status, 201);
  const item1 = item1Res.body.data.item;
  assert.strictEqual(item1.laundryStatus, "Clean");
  assert.strictEqual(item1.costPerWear, null); // 0 wears safe!

  // Create item 2 (custom category & custom color, unpriced)
  const item2Res = await request(app)
    .post("/api/wardrobe/items")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Olive Track Pants",
      category: "Athleisure Bottoms",
      color: "Olive Green",
      colorHex: "#556B2F",
      usageType: "Gym",
      season: "Winter",
    });
  assert.strictEqual(item2Res.status, 201);
  const item2 = item2Res.body.data.item;
  assert.strictEqual(item2.colorHex, "#556B2F");

  // Search, filter & pagination
  const listRes = await request(app)
    .get("/api/wardrobe/items?search=Dry-Fit&category=T-shirts&page=1&limit=10")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(listRes.status, 200);
  assert.strictEqual(listRes.body.data.items.length, 1);
  assert.strictEqual(listRes.body.data.pagination.total, 1);

  // Update item (reject negative price)
  const negPrice = await request(app)
    .patch(`/api/wardrobe/items/${item1._id}`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ purchasePrice: -50 });
  assert.strictEqual(negPrice.status, 400);

  const updRes = await request(app)
    .patch(`/api/wardrobe/items/${item1._id}`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ brand: "Under Armour", notes: "Breathable fit" });
  assert.strictEqual(updRes.status, 200);
  assert.strictEqual(updRes.body.data.item.brand, "Under Armour");

  // Cross-user IDOR isolation (User B cannot access/edit/delete User A's item)
  const idorGet = await request(app)
    .get(`/api/wardrobe/items/${item1._id}`)
    .set("Authorization", `Bearer ${tokenB}`);
  assert.strictEqual(idorGet.status, 404);

  const idorPatch = await request(app)
    .patch(`/api/wardrobe/items/${item1._id}`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ name: "Hacked" });
  assert.strictEqual(idorPatch.status, 404);

  const idorDelete = await request(app)
    .delete(`/api/wardrobe/items/${item1._id}`)
    .set("Authorization", `Bearer ${tokenB}`);
  assert.strictEqual(idorDelete.status, 404);

  // Store IDs for subsequent tests via module scope
  global.__WARDROBE_QA_ITEM1 = item1._id;
  global.__WARDROBE_QA_ITEM2 = item2._id;
});

test("Daily wear tracking, duplicates, edit/delete recalculation & laundry cycle", async () => {
  const item1Id = global.__WARDROBE_QA_ITEM1;
  const item2Id = global.__WARDROBE_QA_ITEM2;
  const d1 = "2026-12-20";
  const d2 = "2026-12-22";

  // Log worn on d1
  const wear1 = await request(app)
    .post("/api/wardrobe/wear")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ date: d1, clothingItemIds: [item1Id, item2Id], notes: "Push session" });
  assert.strictEqual(wear1.status, 201);
  assert.strictEqual(wear1.body.data.createdCount, 2);

  // Duplicate wear on same date must NOT increment again
  const dupWear = await request(app)
    .post("/api/wardrobe/wear")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ date: d1, clothingItemIds: [item1Id] });
  assert.strictEqual(dupWear.status, 200);
  assert.strictEqual(dupWear.body.data.createdCount, 0);
  assert.strictEqual(dupWear.body.data.skippedDuplicates.length, 1);

  // Verify item1 auto-marked Dirty and totalWears = 1
  const detailAfterWear = await request(app)
    .get(`/api/wardrobe/items/${item1Id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(detailAfterWear.body.data.item.totalWears, 1);
  assert.strictEqual(detailAfterWear.body.data.item.laundryStatus, "Dirty");
  assert.strictEqual(detailAfterWear.body.data.item.costPerWear, 1200);

  // Log item1 again on d2 -> totalWears = 2, costPerWear = 600
  const wear2 = await request(app)
    .post("/api/wardrobe/wear")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ date: d2, clothingItemIds: [item1Id] });
  assert.strictEqual(wear2.status, 201);
  const wear2Id = wear2.body.data.createdLogs[0]._id;

  const detail2 = await request(app)
    .get(`/api/wardrobe/items/${item1Id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(detail2.body.data.item.totalWears, 2);
  assert.strictEqual(detail2.body.data.item.costPerWear, 600);

  // Conflict when editing wear2 date to d1 where item1 already exists
  const conflictEdit = await request(app)
    .patch(`/api/wardrobe/wear/${wear2Id}`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ date: d1 });
  assert.strictEqual(conflictEdit.status, 409);

  // Update note safely
  const noteEdit = await request(app)
    .patch(`/api/wardrobe/wear/${wear2Id}`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ notes: "Cardio session" });
  assert.strictEqual(noteEdit.status, 200);
  assert.strictEqual(noteEdit.body.data.log.notes, "Cardio session");

  // Delete wear2 -> recalculates totalWears back to 1
  const delWear = await request(app)
    .delete(`/api/wardrobe/wear/${wear2Id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(delWear.status, 200);

  const detailAfterDel = await request(app)
    .get(`/api/wardrobe/items/${item1Id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(detailAfterDel.body.data.item.totalWears, 1);

  // Cross-user laundry attempt blocked
  const idorLaundry = await request(app)
    .patch(`/api/wardrobe/laundry/${item1Id}/status`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ status: "Clean" });
  assert.strictEqual(idorLaundry.status, 404);

  // Bulk laundry Dirty -> Washing -> Drying -> Clean
  const bulkWash = await request(app)
    .post("/api/wardrobe/laundry/bulk")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ itemIds: [item1Id, item2Id], status: "Washing", notes: "Sunday wash" });
  assert.strictEqual(bulkWash.status, 200);
  assert.strictEqual(bulkWash.body.data.updatedCount, 2);

  // Idempotent same-status no-op
  const noopWash = await request(app)
    .post("/api/wardrobe/laundry/bulk")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ itemIds: [item1Id], status: "Washing" });
  assert.strictEqual(noopWash.status, 200);
  assert.strictEqual(noopWash.body.data.updatedCount, 0);
  assert.strictEqual(noopWash.body.data.skippedCount, 1);

  const drying = await request(app)
    .patch(`/api/wardrobe/laundry/${item1Id}/status`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ status: "Drying" });
  assert.strictEqual(drying.status, 200);

  const cleanAll = await request(app)
    .post("/api/wardrobe/laundry/bulk")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ itemIds: [item1Id, item2Id], status: "Clean" });
  assert.strictEqual(cleanAll.status, 200);
  assert.strictEqual(cleanAll.body.data.updatedCount, 2);

  const historyRes = await request(app)
    .get("/api/wardrobe/laundry/history")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(historyRes.status, 200);
  assert.ok(historyRes.body.data.logs.length >= 6);
});

test("Outfits, unclean override warning, deleted ref safety, analytics & AI grounding", async () => {
  const item1Id = global.__WARDROBE_QA_ITEM1;
  const item2Id = global.__WARDROBE_QA_ITEM2;

  // Empty outfit rejected
  const emptyOutfit = await request(app)
    .post("/api/wardrobe/outfits")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ name: "Empty", items: [] });
  assert.strictEqual(emptyOutfit.status, 400);

  // Create clean outfit
  const outfitRes = await request(app)
    .post("/api/wardrobe/outfits")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      name: "Gym Power Combo",
      occasion: "Gym",
      season: "All season",
      items: [item1Id, item2Id],
      plannedDates: ["2026-12-27"],
    });
  assert.strictEqual(outfitRes.status, 201);
  assert.strictEqual(outfitRes.body.data.outfit.allClean, true);
  const outfitId = outfitRes.body.data.outfit._id;

  // Mark item2 Dirty and ensure new outfit without override is blocked
  await request(app)
    .patch(`/api/wardrobe/laundry/${item2Id}/status`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ status: "Dirty" });

  const blockedDirty = await request(app)
    .post("/api/wardrobe/outfits")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ name: "Dirty Combo", items: [item2Id] });
  assert.strictEqual(blockedDirty.status, 400);

  // Manual override allowed with warning
  const overrideDirty = await request(app)
    .post("/api/wardrobe/outfits")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ name: "Dirty Override", items: [item2Id], allowUnclean: true });
  assert.strictEqual(overrideDirty.status, 201);
  assert.ok(overrideDirty.body.data.warnings.length > 0);

  // AI suggestion returns strictly grounded IDs owned by userA
  const aiRes = await request(app)
    .post("/api/wardrobe/ai/suggest")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ prompt: "Suggest a clean gym outfit", occasion: "Gym" });
  assert.strictEqual(aiRes.status, 200);
  const validIds = new Set([String(item1Id), String(item2Id)]);
  for (const sug of aiRes.body.data.suggestions || []) {
    for (const id of sug.itemIds || []) {
      assert.ok(validIds.has(String(id)), "AI must never invent item IDs");
    }
  }

  // Delete item2 -> pulled from outfit cleanly while WearLog/LaundryLog snapshots remain intact!
  const delItem2 = await request(app)
    .delete(`/api/wardrobe/items/${item2Id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(delItem2.status, 200);

  const outfitAfter = await request(app)
    .get(`/api/wardrobe/outfits/${outfitId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(outfitAfter.status, 200);
  assert.strictEqual(outfitAfter.body.data.outfit.items.length, 1);

  const wearHistAfter = await request(app)
    .get("/api/wardrobe/wear")
    .set("Authorization", `Bearer ${tokenA}`);
  const deletedItemWear = wearHistAfter.body.data.logs.find((l) => l.itemDeleted);
  assert.ok(deletedItemWear);
  assert.strictEqual(deletedItemWear.displayItem.name, "Olive Track Pants");

  // Analytics check
  const analytics = await request(app)
    .get("/api/wardrobe/analytics")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.strictEqual(analytics.status, 200);
  assert.strictEqual(analytics.body.data.totalItems, 1);
  assert.strictEqual(analytics.body.data.financial.hasFinancialData, true);
  assert.strictEqual(analytics.body.data.financial.avgCostPerWear, 1200);

  // Clean up remaining items check
  assert.ok(userA._id);
});
