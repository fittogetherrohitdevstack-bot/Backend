const express = require("express");
const router = express.Router();
const voiceController = require("../Controllers/voiceController");
const protect = require("../Middleware/auth");

router.use(protect);

router.post("/assistant/message", voiceController.processVoiceMessage);
router.post("/assistant/confirm", voiceController.confirmVoiceAction);
router.get("/assistant/history", voiceController.getVoiceHistory);
router.delete("/assistant/history", voiceController.clearVoiceHistory);
router.get("/assistant/settings", voiceController.getVoiceSettings);
router.patch("/assistant/settings", voiceController.updateVoiceSettings);

module.exports = router;
