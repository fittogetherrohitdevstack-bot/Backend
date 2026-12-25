const express = require("express");
const router = express.Router();
const skinController = require("../Controllers/skinController");
const protect = require("../Middleware/auth");

router.use(protect);

// Skin Profile / Onboarding
router.get("/profile", skinController.getSkinProfile);
router.put("/profile", skinController.upsertSkinProfile);

// Skin Routines & Step Management
router.get("/routines", skinController.getRoutines);
router.post("/routines", skinController.createRoutine);
router.post("/routines/import-json", skinController.importRoutinesJson);
router.put("/routines/:id", skinController.updateRoutine);
router.patch("/routines/:id/toggle-active", skinController.toggleRoutineActive);
router.put("/routines/:id/reorder-steps", skinController.reorderRoutineSteps);
router.delete("/routines/:id", skinController.deleteRoutine);

// Daily Skin Routine Tracker & Notes
router.get("/day", skinController.getDailySkinLog);
router.post("/day/step-status", skinController.updateDailyStepStatus);
router.post("/day/routine-status", skinController.updateDailyRoutineGroupStatus);
router.put("/day/notes", skinController.updateDailyNotes);

// Historical Calendar & Analytics
router.get("/history/calendar", skinController.getCalendarMonthHistory);
router.get("/analytics", skinController.getSkinAnalytics);

// AI Skin Routine Generator & Q&A Assistant
router.post("/ai/generate-routine", skinController.generateAiRoutine);
router.post("/ai/apply-generated", skinController.applyAiGeneratedRoutines);
router.post("/ai/assistant", skinController.askAiSkinAssistant);

module.exports = router;
