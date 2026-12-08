const express = require("express");
const router = express.Router();
const squadWorkoutController = require("../Controllers/squadWorkoutController");
const protect = require("../Middleware/auth");

router.use(protect);

router.get("/eligible-members", squadWorkoutController.getEligibleSquadMembers);
router.post("/submit", squadWorkoutController.submitSquadWorkouts);
router.get("/pending", squadWorkoutController.getPendingSubmissions);
router.get("/sent", squadWorkoutController.getSentSubmissions);
router.get("/activity", squadWorkoutController.getSquadWorkoutActivity);
router.get("/submissions/:id", squadWorkoutController.getSubmissionById);
router.post("/submissions/:id/accept", squadWorkoutController.acceptSubmission);
router.post("/submissions/:id/reject", squadWorkoutController.rejectSubmission);
router.post("/submissions/:id/cancel", squadWorkoutController.cancelSubmission);

module.exports = router;
