const express = require("express");
const router = express.Router();
const sleepController = require("../Controllers/sleepController");
const protect = require("../Middleware/auth");

// All sleep and recovery endpoints require user authentication
router.use(protect);

// Sleep logging & CRUD
router.post("/", sleepController.logSleep);
router.put("/:id", sleepController.updateSleep);
router.delete("/:id", sleepController.deleteSleep);

// Sleep Dashboard, Paginated History & Analytics
router.get("/dashboard", sleepController.getSleepDashboard);
router.get("/history", sleepController.getSleepHistory);
router.get("/analytics", sleepController.getSleepAnalytics);

module.exports = router;
