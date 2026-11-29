const VoiceConversation = require("../Modals/VoiceConversation");
const WorkoutSession = require("../Modals/WorkoutSession");
const PersonalRecord = require("../Modals/PersonalRecord");
const MealLog = require("../Modals/MealLog");
const SleepLog = require("../Modals/SleepLog");
const WaterLog = require("../Modals/WaterLog");
const FitnessProfile = require("../Modals/FitnessProfile");
const User = require("../Modals/User");
const fitnessContextService = require("../Services/fitnessContextService");
const { fastRuleMatch, callGeminiNLU } = require("../Services/voiceIntentService");
const { getLocalDateString } = require("../Utils/date");
const { parseMealWithAI } = require("../Utils/aiNutritionService");
const { clearHabitPenalty } = require("../Utils/penaltyService");
const { syncDailyHabitPoints } = require("../Utils/gamification");

/**
 * Helper to safely format responses
 */
const sendSuccess = (res, data, message = "Success", statusCode = 200) => {
  return res.status(statusCode).json({
    success: true,
    message,
    data,
  });
};

const sendError = (res, message = "Internal Server Error", statusCode = 500) => {
  return res.status(statusCode).json({
    success: false,
    message,
  });
};

/**
 * @desc Process Voice Speech / Message & Return Intent + Conversational Reply
 * @route POST /api/voice/assistant/message
 * @access Private
 */
const processVoiceMessage = async (req, res) => {
  try {
    const userId = req.user._id;
    const timezone = req.user.timezone || "Asia/Kolkata";
    const { message, language = "hinglish", workoutState = null } = req.body;

    if (!message || typeof message !== "string" || !message.trim()) {
      return sendError(res, "Message text is required", 400);
    }

    const cleanMessage = message.trim().slice(0, 500);

    // 1. Retrieve authenticated fitness context
    const context = await fitnessContextService.getContextForQuery(userId, cleanMessage, timezone);
    if (workoutState) {
      context.clientWorkoutState = workoutState;
    }

    let nluResult = null;

    // 2. Fast Tier 1 Rule Match (Sub-10ms)
    const ruleMatch = fastRuleMatch(cleanMessage);
    if (ruleMatch) {
      nluResult = ruleMatch;

      // Populate dynamic context for rule-based queries
      if (ruleMatch.intent === "GET_CALORIES") {
        const cal = context.todayNutrition?.caloriesConsumed ?? 0;
        const target = context.todayNutrition?.caloriesTarget ?? 2200;
        nluResult.reply = `Aaj aapne ${cal} kcal consume ki hain (Target: ${target} kcal). 🔥`;
        nluResult.spokenReply = `Aaj ${cal} calories consume hui hain.`;
      } else if (ruleMatch.intent === "GET_PROTEIN") {
        const prot = context.todayNutrition?.proteinConsumed ?? 0;
        const target = context.todayNutrition?.proteinTarget ?? 140;
        nluResult.reply = `Aaj ka protein intake ${prot}g hai (Target: ${target}g). 💪`;
        nluResult.spokenReply = `Aapne ${prot} grams protein liya hai.`;
      } else if (ruleMatch.intent === "GET_WATER") {
        const waterConsumed = context.todayWater?.waterConsumed ?? 0;
        const waterTarget = context.todayWater?.waterTarget ?? 3000;
        const displayConsumed = waterConsumed >= 1000 ? `${(waterConsumed / 1000).toFixed(1)}L` : `${waterConsumed}ml`;
        const displayTarget = waterTarget >= 1000 ? `${(waterTarget / 1000).toFixed(1)}L` : `${waterTarget}ml`;
        nluResult.reply = `Aaj aapne ${displayConsumed} paani piya hai (Target: ${displayTarget}). 💧`;
        nluResult.spokenReply = `Aaj ${displayConsumed} water intake hua hai.`;
      } else if (ruleMatch.intent === "GET_SLEEP_SUMMARY") {
        const lastSleep = Array.isArray(context.recentSleep) ? context.recentSleep[0] : context.recentSleep;
        if (lastSleep) {
          const hrs =
            lastSleep.durationHours ||
            (lastSleep.durationMinutes ? (lastSleep.durationMinutes / 60).toFixed(1) : "7.5");
          const qual = lastSleep.quality || 4;
          const feel = lastSleep.morningFeeling || lastSleep.feeling || "good";
          nluResult.reply = `Aapki last sleep ${hrs} hours thi (Quality: ${qual}/5, Feeling: ${feel}). ${
            Number(hrs) >= 7 ? "Badhiya recovery hui hai! 💪" : "Aaj proper hydration aur rest par focus karein."
          }`;
          nluResult.spokenReply = `Last sleep was ${hrs} hours. Recovery looks good.`;
        } else {
          nluResult.reply =
            "Abhi tak koi recent sleep record nahi mila. '7 ghante soya tha' bolkar record log kar sakte hain. 🌙";
          nluResult.spokenReply = "No recent sleep record found. You can log sleep anytime.";
        }
      }
    }

    // 3. Tier 2 Gemini NLU if no rule match or conversational
    if (!nluResult) {
      try {
        nluResult = await callGeminiNLU(cleanMessage, context);
      } catch (geminiErr) {
        // Fallback response if AI service temporarily unreachable
        nluResult = {
          intent: "ASK_FITNESS_QUESTION",
          entities: {},
          requiresConfirmation: false,
          reply: "Main sun raha hoon! Aap exercise sets log karne, timer lagane ya workout control karne ke liye bol sakte hain.",
          spokenReply: "Main sun raha hoon. Aap workout ya diet command de sakte hain.",
        };
      }
    }

    // 4. Determine proposed action
    let proposedAction = null;
    if (nluResult.intent === "LOG_EXERCISE_SET" && nluResult.entities?.weight) {
      proposedAction = {
        intent: "LOG_EXERCISE_SET",
        entities: nluResult.entities,
        requiresConfirmation: true,
      };
    } else if (nluResult.intent === "COMPLETE_WORKOUT") {
      proposedAction = {
        intent: "COMPLETE_WORKOUT",
        entities: {},
        requiresConfirmation: true,
      };
    } else if (nluResult.intent === "LOG_MEAL") {
      proposedAction = {
        intent: "LOG_MEAL",
        entities: nluResult.entities,
        requiresConfirmation: true,
      };
    } else if (nluResult.intent === "LOG_SLEEP") {
      proposedAction = {
        intent: "LOG_SLEEP",
        entities: nluResult.entities,
        requiresConfirmation: true,
      };
    } else if (nluResult.intent === "START_REST_TIMER") {
      proposedAction = {
        intent: "START_REST_TIMER",
        entities: nluResult.entities,
        requiresConfirmation: false,
      };
    } else if (nluResult.intent === "LOG_WATER") {
      const amountMl = Number(nluResult.entities?.amountMl) || 250;
      const today = getLocalDateString(new Date(), timezone);

      try {
        const profile = await FitnessProfile.findOne({ userId }).lean();
        const resolvedTarget = profile?.targets?.waterMl || 3000;

        let waterLog = await WaterLog.findOne({ userId, date: today });
        if (!waterLog) {
          waterLog = new WaterLog({
            userId,
            date: today,
            targetMl: resolvedTarget,
            entries: [],
          });
        }

        waterLog.entries.push({
          amountMl,
          consumedAt: new Date(),
        });

        await waterLog.save();

        const totalConsumed = waterLog.entries.reduce((sum, e) => sum + e.amountMl, 0);
        const displayAmount =
          amountMl >= 1000
            ? `${(amountMl / 1000).toFixed(amountMl % 1000 === 0 ? 0 : 1)}L`
            : `${amountMl}ml`;
        const displayTotal =
          totalConsumed >= 1000
            ? `${(totalConsumed / 1000).toFixed(totalConsumed % 1000 === 0 ? 0 : 1)}L`
            : `${totalConsumed}ml`;
        const displayTarget =
          waterLog.targetMl >= 1000
            ? `${(waterLog.targetMl / 1000).toFixed(waterLog.targetMl % 1000 === 0 ? 0 : 1)}L`
            : `${waterLog.targetMl}ml`;

        try {
          await syncDailyHabitPoints({
            userId,
            dateStr: today,
            habitType: "water",
            points: 10,
            reason: "Logged water via Voice Assistant",
          });
          await clearHabitPenalty(userId, today, "water");
        } catch (_) {}

        nluResult.reply = `${displayAmount} (${amountMl}ml) paani add kar diya hai! Aaj ka total ${displayTotal} / ${displayTarget} ho gaya. Stay hydrated! 💧`;
        nluResult.spokenReply = `${displayAmount} water logged. Total ${displayTotal} today.`;

        proposedAction = {
          intent: "LOG_WATER",
          entities: { amountMl, totalConsumed, targetMl: waterLog.targetMl },
          requiresConfirmation: false,
        };
      } catch (waterErr) {
        console.error("[VoiceController] Error logging water:", waterErr);
      }
    }

    // 5. Save conversation history
    const conversation = await VoiceConversation.create({
      userId,
      userMessage: cleanMessage,
      languageDetected: language,
      intent: nluResult.intent || "ASK_FITNESS_QUESTION",
      entities: nluResult.entities || {},
      assistantReply: nluResult.reply || "Done!",
      spokenReply: nluResult.spokenReply || nluResult.reply?.slice(0, 80) || "Done!",
      requiresConfirmation: Boolean(nluResult.requiresConfirmation),
      action: proposedAction
        ? {
            intent: proposedAction.intent,
            entities: proposedAction.entities,
            status: proposedAction.requiresConfirmation ? "proposed" : "executed",
            resultSummary: proposedAction.requiresConfirmation ? "Awaiting confirmation" : "Direct execution",
          }
        : null,
    });

    return sendSuccess(res, {
      conversationId: conversation._id,
      intent: nluResult.intent,
      entities: nluResult.entities || {},
      reply: nluResult.reply,
      spokenReply: nluResult.spokenReply,
      requiresConfirmation: Boolean(nluResult.requiresConfirmation),
      proposedAction,
    });
  } catch (error) {
    return sendError(res, error.message || "Failed to process voice request", 500);
  }
};

/**
 * @desc Confirm & Safely Execute Proposed Voice Action
 * @route POST /api/voice/assistant/confirm
 * @access Private
 */
const confirmVoiceAction = async (req, res) => {
  try {
    const userId = req.user._id;
    const timezone = req.user.timezone || "Asia/Kolkata";
    const today = getLocalDateString(new Date(), timezone);
    const { action } = req.body;

    if (!action || !action.intent) {
      return sendError(res, "Valid action with intent is required", 400);
    }

    const { intent, entities = {} } = action;
    let executionResult = null;

    // 1. LOG_EXERCISE_SET
    if (intent === "LOG_EXERCISE_SET") {
      const { weight, reps = 10, exercise: exName } = entities;
      if (!weight && weight !== 0) {
        return sendError(res, "Weight is required to log a set", 400);
      }

      // Find active or planned session today
      let session = await WorkoutSession.findOne({
        userId,
        status: "in_progress",
        date: today,
      });

      if (!session) {
        session = await WorkoutSession.findOne({
          userId,
          status: "planned",
          date: today,
        });
      }

      if (session) {
        // Find matching exercise in session or add to first exercise
        let targetEx = null;
        if (exName) {
          const exLower = exName.toLowerCase();
          targetEx = session.exercises.find((e) => e.name.toLowerCase().includes(exLower));
        }

        if (!targetEx && session.exercises.length > 0) {
          // Default to current active exercise (first exercise with incomplete sets)
          targetEx = session.exercises.find((e) => e.sets.some((s) => !s.completed)) || session.exercises[0];
        }

        if (targetEx) {
          const setNumber = (targetEx.sets?.length || 0) + 1;
          const newSet = {
            setNumber,
            weight: Number(weight),
            reps: Number(reps),
            completed: true,
          };
          targetEx.sets.push(newSet);
          session.totalReps = (session.totalReps || 0) + Number(reps);
          session.totalVolumeKg = (session.totalVolumeKg || 0) + Number(weight) * Number(reps);

          if (session.status === "planned") {
            session.status = "in_progress";
            session.startTime = new Date();
          }

          await session.save();

          // Check Personal Record
          try {
            const existingPr = await PersonalRecord.findOne({
              userId,
              exerciseName: targetEx.name,
            });

            if (!existingPr || Number(weight) > (existingPr.bestWeight || 0)) {
              await PersonalRecord.findOneAndUpdate(
                { userId, exerciseName: targetEx.name },
                {
                  $set: {
                    bestWeight: Number(weight),
                    bestReps: Number(reps),
                    estimatedOneRepMax: Math.round(Number(weight) * (1 + Number(reps) / 30)),
                    dateAchieved: today,
                    workoutSessionId: session._id,
                  },
                },
                { upsert: true, new: true }
              );
            }
          } catch (_) {}

          executionResult = {
            exerciseName: targetEx.name,
            setNumber,
            weight: Number(weight),
            reps: Number(reps),
            sessionId: session._id,
            message: `${targetEx.name}: Set ${setNumber} (${weight} kg × ${reps} reps) logged successfully! 🎯`,
          };
        } else {
          return sendError(res, "No active exercise found in today's workout to attach set to", 400);
        }
      } else {
        return sendError(res, "No active workout session found for today. Please start a workout first.", 400);
      }
    }

    // 2. COMPLETE_WORKOUT
    else if (intent === "COMPLETE_WORKOUT") {
      const session = await WorkoutSession.findOne({
        userId,
        status: { $in: ["in_progress", "planned"] },
        date: today,
      });

      if (!session) {
        return sendError(res, "No active workout session found to complete", 404);
      }

      session.status = "completed";
      session.endTime = new Date();
      if (!session.durationMinutes && session.startTime) {
        session.durationMinutes = Math.max(1, Math.round((session.endTime - session.startTime) / 60000));
      }

      // Mark all sets completed
      (session.exercises || []).forEach((ex) => {
        (ex.sets || []).forEach((s) => {
          s.completed = true;
        });
      });

      await session.save();

      // Clear workout habit penalty if any
      await clearHabitPenalty(userId, today, "workouts");

      executionResult = {
        sessionId: session._id,
        workoutName: session.workoutName,
        durationMinutes: session.durationMinutes,
        message: `Workout "${session.workoutName}" successfully completed! Great session! 🏆`,
      };
    }

    // 3. LOG_MEAL
    else if (intent === "LOG_MEAL") {
      const foodDesc = entities.foodDescription || req.body.transcript || "Meal";
      const mealSlot = entities.mealSlot || "Snack";

      // Calculate nutrition estimation using aiNutritionService
      let parsedMeal = null;
      try {
        parsedMeal = await parseMealWithAI(foodDesc, mealSlot);
      } catch (_) {
        parsedMeal = {
          mealSlot,
          items: [{ name: foodDesc, quantity: 1, unit: "serving", calories: 250, protein: 10, carbs: 30, fats: 8 }],
          totals: { calories: 250, protein: 10, carbs: 30, fats: 8 },
        };
      }

      // Commit to user's MealLog
      let mealLog = await MealLog.findOne({ userId, date: today });
      if (!mealLog) {
        mealLog = new MealLog({
          userId,
          date: today,
          meals: [
            { mealId: "m_breakfast", mealName: "Breakfast", scheduledTime: "08:30", plannedFoodItems: [], status: "pending" },
            { mealId: "m_lunch", mealName: "Lunch", scheduledTime: "13:00", plannedFoodItems: [], status: "pending" },
            { mealId: "m_snack", mealName: "Evening Snack", scheduledTime: "17:00", plannedFoodItems: [], status: "pending" },
            { mealId: "m_dinner", mealName: "Dinner", scheduledTime: "20:30", plannedFoodItems: [], status: "pending" },
          ],
        });
      }

      const targetMeal =
        mealLog.meals.find((m) => m.mealName.toLowerCase().includes(mealSlot.toLowerCase())) ||
        mealLog.meals[0];

      (parsedMeal.items || []).forEach((it) => {
        targetMeal.plannedFoodItems.push({
          itemId: `v_${Date.now()}_${Math.random().toString(36).substring(7)}`,
          name: it.name,
          quantity: it.quantity,
          unit: it.unit,
          calories: it.calories,
          protein: it.protein,
          carbs: it.carbs,
          fats: it.fats,
          eaten: true,
          eatenAt: new Date(),
          isUnplanned: true,
        });
      });

      targetMeal.status = "eaten";
      targetMeal.completedAt = new Date();
      await mealLog.save();

      // Sync gamification points
      try {
        await syncDailyHabitPoints({
          userId,
          dateStr: today,
          habitType: "meals",
          points: 15,
          reason: "Logged meal via Voice Assistant",
        });
      } catch (_) {}

      await clearHabitPenalty(userId, today, "meals");

      executionResult = {
        mealName: targetMeal.mealName,
        itemsCount: parsedMeal.items?.length || 0,
        totals: parsedMeal.totals,
        message: `Logged ${parsedMeal.items?.length || 0} item(s) to ${targetMeal.mealName}! (${parsedMeal.totals?.calories} kcal, ${parsedMeal.totals?.protein}g protein) 🥗`,
      };
    }

    // 4. LOG_SLEEP
    else if (intent === "LOG_SLEEP") {
      const durationHours = Number(entities.durationHours) || 7.5;
      const durationMinutes = Math.round(durationHours * 60);
      const quality = Math.min(5, Math.max(1, Number(entities.quality) || 4));

      // Map feeling to valid schema enum: ["exhausted", "tired", "normal", "refreshed", "energized"]
      const feelingMap = {
        rested: "refreshed",
        achhi: "refreshed",
        acchi: "refreshed",
        good: "refreshed",
        great: "energized",
        energized: "energized",
        tired: "tired",
        thaka: "tired",
        exhausted: "exhausted",
        normal: "normal",
      };
      const rawFeeling = (entities.morningFeeling || entities.feeling || "normal").toLowerCase();
      const morningFeeling = feelingMap[rawFeeling] || "normal";

      // Calculate valid bedtime and wakeTime
      const wakeTime = entities.wakeTime ? new Date(entities.wakeTime) : new Date();
      const bedtime = entities.bedtime
        ? new Date(entities.bedtime)
        : new Date(wakeTime.getTime() - durationMinutes * 60000);

      const sleepRecord = await SleepLog.findOneAndUpdate(
        { userId, date: today },
        {
          $set: {
            durationMinutes,
            quality,
            morningFeeling,
            bedtime,
            wakeTime,
            sessionType: "night",
            source: "manual",
            notes: entities.notes || "Logged via voice assistant",
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      // Clear sleep habit penalty if any
      try {
        await clearHabitPenalty(userId, today, "sleep");
      } catch (_) {}

      executionResult = {
        sleepId: sleepRecord._id,
        durationHours,
        quality,
        morningFeeling,
        message: `Sleep record saved: ${durationHours} hours (Quality: ${quality}/5, Feeling: ${morningFeeling}) 🌙`,
      };
    }

    // 5. LOG_WATER
    else if (intent === "LOG_WATER") {
      const amountMl = Number(entities.amountMl) || 250;
      const profile = await FitnessProfile.findOne({ userId }).lean();
      const resolvedTarget = profile?.targets?.waterMl || 3000;

      let waterLog = await WaterLog.findOne({ userId, date: today });
      if (!waterLog) {
        waterLog = new WaterLog({
          userId,
          date: today,
          targetMl: resolvedTarget,
          entries: [],
        });
      }

      waterLog.entries.push({
        amountMl,
        consumedAt: new Date(),
      });

      await waterLog.save();

      const totalConsumed = waterLog.entries.reduce((sum, e) => sum + e.amountMl, 0);

      try {
        await syncDailyHabitPoints({
          userId,
          dateStr: today,
          habitType: "water",
          points: 10,
          reason: "Logged water via Voice Assistant",
        });
        await clearHabitPenalty(userId, today, "water");
      } catch (_) {}

      const displayAmount =
        amountMl >= 1000
          ? `${(amountMl / 1000).toFixed(amountMl % 1000 === 0 ? 0 : 1)}L`
          : `${amountMl}ml`;

      executionResult = {
        amountMl,
        totalConsumed,
        targetMl: waterLog.targetMl,
        message: `${displayAmount} (${amountMl}ml) water added successfully! Total today: ${totalConsumed}ml. 💧`,
      };
    } else {
      return sendError(res, `Unknown or unsupported intent: ${intent}`, 400);
    }

    return sendSuccess(res, executionResult, "Action executed successfully!");
  } catch (error) {
    return sendError(res, error.message || "Failed to execute voice action", 500);
  }
};

/**
 * @desc Get User's Voice Conversation History
 * @route GET /api/voice/assistant/history
 * @access Private
 */
const getVoiceHistory = async (req, res) => {
  try {
    const userId = req.user._id;
    const history = await VoiceConversation.find({ userId })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();

    return sendSuccess(res, { history });
  } catch (error) {
    return sendError(res, "Failed to load voice history", 500);
  }
};

/**
 * @desc Clear User's Voice Conversation History
 * @route DELETE /api/voice/assistant/history
 * @access Private
 */
const clearVoiceHistory = async (req, res) => {
  try {
    const userId = req.user._id;
    await VoiceConversation.deleteMany({ userId });
    return sendSuccess(res, null, "Voice history cleared successfully.");
  } catch (error) {
    return sendError(res, "Failed to clear voice history", 500);
  }
};

/**
 * @desc Get / Update Voice Settings
 */
const getVoiceSettings = async (req, res) => {
  const settings = req.user.voiceSettings || {
    language: "hinglish",
    autoSpeak: true,
    voiceName: "en-IN",
    hapticsEnabled: true,
  };
  return sendSuccess(res, { settings });
};

const updateVoiceSettings = async (req, res) => {
  try {
    const userId = req.user._id;
    const { language, autoSpeak, voiceName, hapticsEnabled } = req.body;

    const user = await User.findById(userId);
    if (!user) return sendError(res, "User not found", 404);

    user.voiceSettings = {
      ...(user.voiceSettings || {}),
      ...(language !== undefined ? { language } : {}),
      ...(autoSpeak !== undefined ? { autoSpeak: Boolean(autoSpeak) } : {}),
      ...(voiceName !== undefined ? { voiceName } : {}),
      ...(hapticsEnabled !== undefined ? { hapticsEnabled: Boolean(hapticsEnabled) } : {}),
    };

    await user.save();
    return sendSuccess(res, { settings: user.voiceSettings }, "Voice settings updated");
  } catch (error) {
    return sendError(res, "Failed to update voice settings", 500);
  }
};

module.exports = {
  processVoiceMessage,
  confirmVoiceAction,
  getVoiceHistory,
  clearVoiceHistory,
  getVoiceSettings,
  updateVoiceSettings,
};
