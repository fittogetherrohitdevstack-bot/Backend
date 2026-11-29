const mongoose = require("mongoose");

const voiceActionSchema = new mongoose.Schema(
  {
    intent: { type: String, required: true },
    entities: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ["proposed", "confirmed", "executed", "cancelled", "failed"],
      default: "proposed",
    },
    resultSummary: { type: String, default: "" },
    executedAt: { type: Date },
  },
  { _id: false }
);

const voiceConversationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    userMessage: {
      type: String,
      required: true,
      trim: true,
    },
    normalizedMessage: {
      type: String,
      default: "",
    },
    languageDetected: {
      type: String,
      enum: ["hinglish", "hindi", "english", "mixed"],
      default: "hinglish",
    },
    intent: {
      type: String,
      default: "ASK_FITNESS_QUESTION",
    },
    entities: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    assistantReply: {
      type: String,
      required: true,
    },
    spokenReply: {
      type: String,
      default: "",
    },
    action: {
      type: voiceActionSchema,
      default: null,
    },
    requiresConfirmation: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

voiceConversationSchema.index({ userId: 1, createdAt: -1 });

const VoiceConversation = mongoose.model("VoiceConversation", voiceConversationSchema);

module.exports = VoiceConversation;
