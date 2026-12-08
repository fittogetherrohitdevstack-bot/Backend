const express = require("express");
const router = express.Router();

router.use("/auth", require("./auth"));
router.use("/users", require("./users"));
router.use("/groups", require("./groups"));
router.use("/diet", require("./diet"));
router.use("/meals", require("./meals"));
router.use("/workouts", require("./workouts"));
router.use("/squad-workouts", require("./squadWorkouts"));
router.use("/water", require("./water"));
router.use("/progress", require("./progress"));
router.use("/targets", require("./targets"));
router.use("/reminders", require("./reminders"));
router.use("/jobs", require("./jobs"));
router.use("/dashboard", require("./dashboard"));
router.use("/challenges", require("./challenges"));
router.use("/notifications", require("./notifications"));
router.use("/feed", require("./feed"));
router.use("/push", require("./push"));
router.use("/devices", require("./devices"));
router.use("/recap", require("./recap"));
router.use("/moments", require("./moments"));
router.use("/chat", require("./chat"));
router.use("/squads", require("./chat"));
router.use("/sleep", require("./sleep"));
router.use("/voice", require("./voice"));

module.exports = router;
