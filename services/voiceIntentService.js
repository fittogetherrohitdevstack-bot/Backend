const https = require("https");

const geminiAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 25,
  timeout: 12000,
});

/**
 * Normalizes Hinglish numbers and phonetic words into numbers/tokens
 */
const HINGLISH_NUMBER_WORDS = {
  ek: 1,
  do: 2,
  teen: 3,
  char: 4,
  chaar: 4,
  paanch: 5,
  panch: 5,
  chhe: 6,
  che: 6,
  saat: 7,
  aath: 8,
  nau: 9,
  das: 10,
  gyarah: 11,
  barah: 12,
  pandrah: 15,
  bees: 20,
  pachees: 25,
  tees: 30,
  chalis: 40,
  chaalis: 40,
  pachaas: 50,
  saath: 60,
  nabbe: 90,
  sau: 100,
};

/**
 * Fast Rule-Based Regex Intent Detector (Sub-10ms response for core gym controls)
 */
function fastRuleMatch(query = "") {
  const q = query.trim().toLowerCase();

  // 1. Timer Commands
  if (
    q.includes("rest timer") ||
    q.includes("timer") ||
    q.includes("rest lag") ||
    q.includes("timer laga")
  ) {
    if (q.includes("stop") || q.includes("band") || q.includes("rok") || q.includes("cancel")) {
      return {
        intent: "STOP_REST_TIMER",
        entities: {},
        confidence: 0.98,
        requiresConfirmation: false,
        reply: "Rest timer stop kar diya hai.",
        spokenReply: "Timer stopped.",
      };
    }

    // Extract seconds or minutes
    let seconds = 60;
    const secMatch = q.match(/(\d+)\s*(?:second|sec|s)/);
    const minMatch = q.match(/(\d+)\s*(?:minute|min|m)/);

    if (secMatch) {
      seconds = parseInt(secMatch[1], 10);
    } else if (minMatch) {
      seconds = parseInt(minMatch[1], 10) * 60;
    } else {
      // Check for Hinglish number words
      for (const [word, val] of Object.entries(HINGLISH_NUMBER_WORDS)) {
        if (q.includes(`${word} second`) || q.includes(`${word} sec`)) {
          seconds = val;
          break;
        } else if (q.includes(`${word} minute`) || q.includes(`${word} min`)) {
          seconds = val * 60;
          break;
        }
      }
    }

    return {
      intent: "START_REST_TIMER",
      entities: { seconds },
      confidence: 0.95,
      requiresConfirmation: false,
      reply: `${seconds} seconds ka rest timer start kar diya hai. Ready ho jao! ⏱️`,
      spokenReply: `${seconds} seconds rest timer started.`,
    };
  }

  // 2. Active Workout Controls
  if (
    (q.includes("workout") && (q.includes("start") || q.includes("shuru") || q.includes("chalu"))) ||
    q === "start workout" ||
    q === "workout shuru karo"
  ) {
    // Check target muscle/workout name
    let workoutName = "Daily Workout";
    if (q.includes("chest")) workoutName = "Chest & Triceps";
    else if (q.includes("back")) workoutName = "Back & Biceps";
    else if (q.includes("leg")) workoutName = "Leg Day";
    else if (q.includes("shoulder")) workoutName = "Shoulders";
    else if (q.includes("arms")) workoutName = "Arms Workout";

    return {
      intent: "START_WORKOUT",
      entities: { workoutName },
      confidence: 0.95,
      requiresConfirmation: false,
      reply: `${workoutName} shuru karte hain! Pehli exercise ke liye ready ho jao. 💥`,
      spokenReply: `Starting ${workoutName}. Let's crush it!`,
    };
  }

  if (q.includes("pause") || q === "workout pause kar" || q === "pause karo") {
    return {
      intent: "PAUSE_WORKOUT",
      entities: {},
      confidence: 0.98,
      requiresConfirmation: false,
      reply: "Workout pause kar diya hai. Ready hone par resume bolna.",
      spokenReply: "Workout paused.",
    };
  }

  if (q.includes("resume") || q === "workout chalu karo" || q === "continue") {
    return {
      intent: "RESUME_WORKOUT",
      entities: {},
      confidence: 0.98,
      requiresConfirmation: false,
      reply: "Workout resume kar diya. Let's go!",
      spokenReply: "Workout resumed.",
    };
  }

  if (
    q.includes("complete workout") ||
    q.includes("finish workout") ||
    q === "workout khatam" ||
    q.includes("workout complete kar")
  ) {
    return {
      intent: "COMPLETE_WORKOUT",
      entities: {},
      confidence: 0.95,
      requiresConfirmation: true,
      reply: "Kya aap aaj ka workout finish aur save karna chahte hain? Confirm karein.",
      spokenReply: "Ready to complete workout. Please confirm.",
    };
  }

  // 3. Set Operations (e.g. "40 kg ke 10 reps", "bench press 50 kilo 8 reps", "set complete")
  if (q.includes("set complete") || q === "set ho gaya" || q === "done" || q === "ek aur set") {
    return {
      intent: "COMPLETE_SET",
      entities: {},
      confidence: 0.95,
      requiresConfirmation: false,
      reply: "Current set marked complete! Rest timer shuru ho gaya. 🎯",
      spokenReply: "Set completed! Rest timer on.",
    };
  }

  if (q.includes("next exercise") || q.includes("agli exercise")) {
    return {
      intent: "NEXT_EXERCISE",
      entities: {},
      confidence: 0.95,
      requiresConfirmation: false,
      reply: "Next exercise par switch kar rahe hain.",
      spokenReply: "Moving to next exercise.",
    };
  }

  if (q.includes("previous exercise") || q.includes("pichli exercise")) {
    return {
      intent: "PREVIOUS_EXERCISE",
      entities: {},
      confidence: 0.95,
      requiresConfirmation: false,
      reply: "Previous exercise par wapas jaa rahe hain.",
      spokenReply: "Back to previous exercise.",
    };
  }

  // Set Logging: "40 kg ke 10 reps", "bench press mein 50 kilo 12 reps"
  const weightRepsPattern = /(\d+(?:\.\d+)?)\s*(?:kg|kilo|kilos|lbs)?.*?(?:ke|mein)?\s*(\d+)\s*(?:reps|rep|baar)/;
  const matchSet = q.match(weightRepsPattern);
  if (matchSet) {
    const weight = parseFloat(matchSet[1]);
    const reps = parseInt(matchSet[2], 10);
    let exercise = null;

    if (q.includes("bench")) exercise = "Bench Press";
    else if (q.includes("squat")) exercise = "Squat";
    else if (q.includes("deadlift")) exercise = "Deadlift";
    else if (q.includes("curl")) exercise = "Bicep Curl";
    else if (q.includes("press")) exercise = "Shoulder Press";

    return {
      intent: "LOG_EXERCISE_SET",
      entities: {
        weight,
        weightUnit: "kg",
        reps,
        exercise,
      },
      confidence: 0.9,
      requiresConfirmation: true,
      reply: `${exercise ? exercise + " mein " : ""}${weight} kg ke ${reps} reps log karne hain. Confirm karein?`,
      spokenReply: `${weight} kg, ${reps} reps. Confirm to save.`,
    };
  }

  // 4. Fast Nutrition Checks
  if (q.includes("calorie") && (q.includes("kitni") || q.includes("today") || q.includes("consumed"))) {
    return {
      intent: "GET_CALORIES",
      entities: {},
      confidence: 0.9,
      requiresConfirmation: false,
      reply: null, // Let context layer populate real values
    };
  }

  if (q.includes("protein") && (q.includes("kitna") || q.includes("today") || q.includes("intake"))) {
    return {
      intent: "GET_PROTEIN",
      entities: {},
      confidence: 0.9,
      requiresConfirmation: false,
      reply: null, // Let context layer populate real values
    };
  }

  // 5. Sleep Tracking & Queries
  if (
    q.includes("sleep") ||
    q.includes("soya") ||
    q.includes("soye") ||
    q.includes("neend") ||
    q.includes("sona")
  ) {
    if (
      q.includes("kaisi") ||
      q.includes("kitni") ||
      q.includes("bata") ||
      q.includes("summary") ||
      q.includes("kaisa tha")
    ) {
      return {
        intent: "GET_SLEEP_SUMMARY",
        entities: {},
        confidence: 0.95,
        requiresConfirmation: false,
        reply: null, // Populated from DB context
      };
    }

    // Extract duration (e.g. "7 hours", "8 ghante", "7.5 ghante")
    const hourMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:hour|hours|hr|hrs|ghante|ghanta)/);
    let durationHours = 7.5;
    if (hourMatch) {
      durationHours = parseFloat(hourMatch[1]);
    } else {
      for (const [w, val] of Object.entries(HINGLISH_NUMBER_WORDS)) {
        if (q.includes(`${w} ghante`) || q.includes(`${w} hour`)) {
          durationHours = val;
          break;
        }
      }
    }

    let quality = 4;
    let feeling = "refreshed";
    if (
      q.includes("achhi") ||
      q.includes("acchi") ||
      q.includes("mast") ||
      q.includes("badhiya") ||
      q.includes("great") ||
      q.includes("good")
    ) {
      quality = 5;
      feeling = "energized";
    } else if (
      q.includes("kharab") ||
      q.includes("bekar") ||
      q.includes("kam") ||
      q.includes("tired") ||
      q.includes("thaka")
    ) {
      quality = 2;
      feeling = "tired";
    }

    return {
      intent: "LOG_SLEEP",
      entities: {
        durationHours,
        quality,
        morningFeeling: feeling,
        feeling,
        notes: "Logged via FitTogether Voice Assistant",
      },
      confidence: 0.95,
      requiresConfirmation: true,
      reply: `Kal raat ki ${durationHours} ghante ki sleep (Quality: ${quality}/5, Feeling: ${feeling}) log karni hai. Confirm karein? 🌙`,
      spokenReply: `${durationHours} hours sleep record ready. Please confirm.`,
    };
  }

  // 6. Water / Hydration Tracking ("1 liter pani add kar", "500ml water", "ek glass paani", "pani add karo")
  if (
    q.includes("pani") ||
    q.includes("paani") ||
    q.includes("water") ||
    q.includes("hydration")
  ) {
    if (
      q.includes("kitna") ||
      q.includes("kitni") ||
      q.includes("bata") ||
      q.includes("summary") ||
      q.includes("intake") ||
      q.includes("total")
    ) {
      return {
        intent: "GET_WATER",
        entities: {},
        confidence: 0.95,
        requiresConfirmation: false,
        reply: null, // Populated from DB context in controller
      };
    }

    // Extract amount: e.g. "1 liter", "1.5 ltr", "2 litre", "500 ml", "250ml", "2 glass", "ek glass"
    let amountMl = 250; // default 1 glass (250ml)

    const literMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:liter|litre|ltr|l)\b/);
    const mlMatch = q.match(/(\d+)\s*(?:ml|milli|milliliter)\b/);
    const glassMatch = q.match(/(\d+)\s*(?:glass|gilaas|cup)\b/);

    if (literMatch) {
      amountMl = Math.round(parseFloat(literMatch[1]) * 1000);
    } else if (mlMatch) {
      amountMl = parseInt(mlMatch[1], 10);
    } else if (glassMatch) {
      amountMl = parseInt(glassMatch[1], 10) * 250;
    } else if (
      q.includes("adha liter") ||
      q.includes("aadha liter") ||
      q.includes("half liter") ||
      q.includes("aadha ltr")
    ) {
      amountMl = 500;
    } else {
      for (const [w, val] of Object.entries(HINGLISH_NUMBER_WORDS)) {
        if (q.includes(`${w} glass`) || q.includes(`${w} gilaas`)) {
          amountMl = val * 250;
          break;
        } else if (q.includes(`${w} liter`) || q.includes(`${w} litre`)) {
          amountMl = val * 1000;
          break;
        }
      }
    }

    const displayAmount =
      amountMl >= 1000
        ? `${(amountMl / 1000).toFixed(amountMl % 1000 === 0 ? 0 : 1)}L`
        : `${amountMl}ml`;

    return {
      intent: "LOG_WATER",
      entities: {
        amountMl,
        displayAmount,
      },
      confidence: 0.98,
      requiresConfirmation: false,
      reply: `${displayAmount} (${amountMl}ml) paani add kar diya hai! Stay hydrated! 💧`,
      spokenReply: `${displayAmount} water logged. Stay hydrated!`,
    };
  }

  return null;
}

/**
 * Call Gemini 2.0 Flash / 1.5 Flash for Hinglish AI comprehension
 */
async function callGeminiNLU(userMessage, fitnessContext = {}) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured");
  }

  const systemInstruction = `You are FitTogether's elite, supportive Hinglish AI Fitness Coach & Voice Controller.
You understand natural Hindi-English mixed speech ("Hinglish"), Indian gym slang ("desi diet", "doodh", "kela", "reps", "kilo", "pr", "bicep", "sets").

ATHLETE VERIFIED CONTEXT (REAL DATABASE DATA - NEVER FABRICATE OUTSIDE THIS):
${JSON.stringify(fitnessContext, null, 2)}

YOUR RULES:
1. Speak in warm, energetic, athletic Hinglish (e.g. "Aaj chest day hai!", "Last time tumne 40 kg ke 10 reps kiye the.", "Rest timer 90s ka start ho gaya.").
2. Keep spokenReply concise (1-2 sentences, max 15 words) so voice playback is crisp and fast.
3. In 'reply' provide the full text response (can include tips, encouraging emojis, concise breakdowns).
4. Strictly ground historical lift numbers, streak, calories, and sleep in the provided context. If no record exists, politely state that no previous record was found.
5. Identify the intent and structured entities from this list:
   - START_WORKOUT (entities: { workoutName })
   - PAUSE_WORKOUT
   - RESUME_WORKOUT
   - COMPLETE_WORKOUT (requiresConfirmation: true)
   - CANCEL_WORKOUT (requiresConfirmation: true)
   - LOG_EXERCISE_SET (entities: { exercise, weight, weightUnit: "kg", reps, sets }, requiresConfirmation: true)
   - COMPLETE_SET
   - NEXT_EXERCISE
   - PREVIOUS_EXERCISE
   - START_REST_TIMER (entities: { seconds })
   - STOP_REST_TIMER
   - GET_PREVIOUS_STATS (entities: { exercise })
   - LOG_MEAL (entities: { foodDescription, mealSlot }, requiresConfirmation: true)
   - GET_CALORIES
   - GET_PROTEIN
   - LOG_WATER (entities: { amountMl }, requiresConfirmation: false)
   - GET_WATER
   - LOG_SLEEP (entities: { durationHours, quality }, requiresConfirmation: true)
   - GET_SLEEP_SUMMARY
   - GET_WEEKLY_PROGRESS
   - ASK_FITNESS_QUESTION (advice, workout tips, motivation, exercise form explanation)

6. Return ONLY a single raw JSON object matching this schema:
{
  "intent": "INTENT_NAME",
  "entities": {},
  "requiresConfirmation": false,
  "reply": "Conversational Hinglish response here",
  "spokenReply": "Crisp 1-sentence spoken voice response"
}`;

  const fullPrompt = `${systemInstruction}

User speech transcript: "${userMessage}"
Respond ONLY with the JSON object:`;

  const payload = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [{ text: fullPrompt }],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 600,
      responseMimeType: "application/json",
    },
  });

  const models = [
    "gemini-3.1-flash-lite-preview",
    "gemini-3.1-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-3-flash-preview",
  ];

  for (const model of models) {
    try {
      const result = await new Promise((resolve, reject) => {
        const options = {
          hostname: "generativelanguage.googleapis.com",
          port: 443,
          path: `/v1beta/models/${model}:generateContent?key=${apiKey}`,
          method: "POST",
          agent: geminiAgent,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          },
          timeout: 10000,
        };

        const req = https.request(options, (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            try {
              if (res.statusCode >= 200 && res.statusCode < 300) {
                const parsed = JSON.parse(data);
                const rawText = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
                if (rawText) {
                  const cleaned = String(rawText)
                    .trim()
                    .replace(/^```(?:json)?\s*/i, "")
                    .replace(/```$/i, "")
                    .trim();
                  let jsonObj = JSON.parse(cleaned);
                  if (Array.isArray(jsonObj)) jsonObj = jsonObj[0] || {};
                  return resolve(jsonObj);
                }
              }
              reject(new Error(`Model ${model} status ${res.statusCode}: ${data.slice(0, 120)}`));
            } catch (e) {
              reject(e);
            }
          });
        });

        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy();
          reject(new Error(`Model ${model} timed out after 10s`));
        });

        req.write(payload);
        req.end();
      });

      return result;
    } catch (err) {
      console.warn(`[VoiceIntent] Model ${model} failed:`, err.message);
    }
  }

  throw new Error("All Gemini models failed or timed out");
}

module.exports = {
  fastRuleMatch,
  callGeminiNLU,
};
