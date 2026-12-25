const express = require("express");
const router = express.Router();
const hairController = require("../Controllers/hairController");
const protect = require("../Middleware/auth");

router.use(protect);

// Hair Profile / Onboarding
router.get("/profile", hairController.getHairProfile);
router.put("/profile", hairController.upsertHairProfile);

// Hair Routines & Step Management
router.get("/routines", hairController.getRoutines);
router.post("/routines", hairController.createRoutine);
router.post("/routines/import-json", hairController.importRoutinesJson);
router.put("/routines/:id", hairController.updateRoutine);
router.patch("/routines/:id/toggle-active", hairController.toggleRoutineActive);
router.put("/routines/:id/reorder-steps", hairController.reorderRoutineSteps);
router.delete("/routines/:id", hairController.deleteRoutine);

// Daily Hair Routine Tracker & Notes
router.get("/day", hairController.getDailyHairLog);
router.post("/day/step-status", hairController.updateDailyStepStatus);
router.post("/day/routine-status", hairController.updateDailyRoutineGroupStatus);
router.put("/day/notes", hairController.updateDailyNotes);

// Historical Calendar & Analytics
router.get("/history/calendar", hairController.getCalendarMonthHistory);
router.get("/analytics", hairController.getHairAnalytics);

// AI Hair Routine Generator & Q&A Assistant
router.post("/ai/generate-routine", hairController.generateAiRoutine);
router.post("/ai/apply-generated", hairController.applyAiGeneratedRoutines);
router.post("/ai/assistant", hairController.askAiHairAssistant);

module.exports = router;
