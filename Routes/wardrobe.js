const express = require("express");
const multer = require("multer");
const router = express.Router();
const protect = require("../Middleware/auth");
const { sendError } = require("../Utils/apiResponse");
const { MAX_PHOTO_BYTES } = require("../Utils/cloudinary");
const wardrobeController = require("../Controllers/wardrobeController");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_BYTES },
});

const handleOptionalImageUpload = (req, res, next) => {
  const contentType = String(req.headers["content-type"] || "");
  if (!contentType.includes("multipart/form-data")) {
    return next();
  }
  upload.single("image")(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return sendError(res, "Clothing image exceeds the 8 MB maximum upload size.", 400);
      }
      return sendError(res, err.message, 400);
    }
    if (err) {
      return sendError(res, err.message || "Image upload failed.", 400);
    }
    return next();
  });
};

router.use(protect);

// Dashboard & Analytics
router.get("/dashboard", wardrobeController.getDashboard);
router.get("/analytics", wardrobeController.getAnalytics);

// Clothing Inventory CRUD
router.get("/items", wardrobeController.listItems);
router.post("/items", handleOptionalImageUpload, wardrobeController.createItem);
router.get("/items/:id", wardrobeController.getItemDetails);
router.patch("/items/:id", handleOptionalImageUpload, wardrobeController.updateItem);
router.delete("/items/:id", wardrobeController.deleteItem);

// Daily Wear Tracker
router.get("/wear", wardrobeController.getWearLogs);
router.post("/wear", wardrobeController.logDailyWear);
router.patch("/wear/:id", wardrobeController.updateWearLog);
router.delete("/wear/:id", wardrobeController.deleteWearLog);

// Laundry Management (static paths before parameterized paths)
router.get("/laundry", wardrobeController.getLaundryDashboard);
router.post("/laundry/bulk", wardrobeController.bulkUpdateLaundry);
router.get("/laundry/history", wardrobeController.getLaundryHistory);
router.patch("/laundry/:itemId/status", wardrobeController.updateLaundryStatus);

// Outfit Planner
router.get("/outfits", wardrobeController.listOutfits);
router.post("/outfits", wardrobeController.createOutfit);
router.get("/outfits/:id", wardrobeController.getOutfitById);
router.patch("/outfits/:id", wardrobeController.updateOutfit);
router.delete("/outfits/:id", wardrobeController.deleteOutfit);

// Optional AI Wardrobe Assistant
router.post("/ai/suggest", wardrobeController.getAiSuggestions);

module.exports = router;
