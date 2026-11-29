const express = require("express");
const router = express.Router();
const voiceController = require("../Controllers/voiceController");
const protect = require("../Middleware/auth");

router.use(protect);

router.post(["/assistant/message", "/message", "/"], voiceController.processVoiceMessage);
router.post(["/assistant/confirm", "/confirm"], voiceController.confirmVoiceAction);
router.get(["/assistant/history", "/history"], voiceController.getVoiceHistory);
router.delete(["/assistant/history", "/history"], voiceController.clearVoiceHistory);
router.get(["/assistant/settings", "/settings"], voiceController.getVoiceSettings);
router.patch(["/assistant/settings", "/settings"], voiceController.updateVoiceSettings);

module.exports = router;
