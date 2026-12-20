const https = require("https");

const geminiHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 5 });

const GEMINI_CANDIDATE_MODELS = [
  "gemini-3.1-flash-lite-preview",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3-flash-preview",
  "gemini-flash-latest",
];

const MEDICAL_SAFETY_DISCLAIMER =
  "Informational skincare guidance only — not medical advice. Avoid introducing multiple strong actives on the same night, patch-test new products, and consult a licensed dermatologist for persistent, painful, or severe skin concerns.";

const parseGeminiJsonText = (rawText = "") => {
  let clean = String(rawText || "").trim();
  if (clean.startsWith("```")) {
    clean = clean.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  }
  return JSON.parse(clean);
};

const requestGemini = (modelName, payload, apiKey, expectJson = true) => {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "generativelanguage.googleapis.com",
      path: `/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
      method: "POST",
      agent: geminiHttpsAgent,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      timeout: 14000,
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
              return resolve(expectJson ? parseGeminiJsonText(rawText) : rawText.trim());
            }
          }
          reject(
            new Error(
              `Gemini ${modelName} status ${res.statusCode}: ${data.slice(0, 140)}`
            )
          );
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Gemini ${modelName} timed out after 14s`));
    });

    req.write(payload);
    req.end();
  });
};

const ALLOWED_CATEGORIES = new Set([
  "cleanser",
  "toner",
  "serum",
  "treatment",
  "moisturizer",
  "sunscreen",
  "exfoliant",
  "mask",
  "eye_care",
  "lip_care",
  "other",
]);

const sanitizeRoutineDraft = (routine, fallbackType = "am") => {
  if (!routine || !Array.isArray(routine.steps) || routine.steps.length === 0) {
    return null;
  }
  const type = ["am", "pm", "weekly", "custom"].includes(routine.routineType)
    ? routine.routineType
    : fallbackType;

  return {
    name:
      String(routine.name || (type === "am" ? "Morning Routine" : type === "pm" ? "Night Routine" : "Weekly Care")).trim().slice(0, 90),
    routineType: type,
    timeOfDay: String(routine.timeOfDay || (type === "am" ? "07:30" : type === "pm" ? "21:30" : "20:00")).trim(),
    description: String(routine.description || "").trim().slice(0, 350),
    steps: routine.steps.slice(0, 7).map((st, idx) => ({
      order: idx,
      name: String(st.name || `Step ${idx + 1}`).trim().slice(0, 90),
      description: String(st.description || "").trim().slice(0, 350),
      productName: String(st.productName || "").trim().slice(0, 120),
      category: ALLOWED_CATEGORIES.has(st.category) ? st.category : "other",
      scheduledTime: String(st.scheduledTime || routine.timeOfDay || "").trim(),
      frequency: ["daily", "weekdays", "custom"].includes(st.frequency)
        ? st.frequency
        : type === "weekly"
        ? "custom"
        : "daily",
      weekdays:
        Array.isArray(st.weekdays) && st.weekdays.length > 0
          ? st.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
          : type === "weekly"
          ? [0]
          : [0, 1, 2, 3, 4, 5, 6],
      estimatedMinutes: Math.min(20, Math.max(1, Number(st.estimatedMinutes) || 2)),
      whyIncluded: String(st.whyIncluded || "").trim().slice(0, 320),
      usageGuidance: String(st.usageGuidance || "").trim().slice(0, 320),
      notes: String(st.notes || "").trim().slice(0, 250),
      isOptional: Boolean(st.isOptional),
      isActive: true,
    })),
  };
};

/**
 * Rule-based safe fallback when Gemini API key is absent or unreachable.
 * Strictly respects skin type, step count cap, and reported allergies/sensitivities.
 */
const buildDeterministicFallbackRoutine = (profile = {}) => {
  const skinType = profile.skinType || "unsure";
  const concerns = (profile.concerns || []).map((c) => String(c).toLowerCase());
  const allergies = (profile.allergiesOrSensitivities || []).map((a) => String(a).toLowerCase());
  const maxSteps = Math.min(6, Math.max(2, Number(profile.preferredStepCount) || 4));
  const isSensitive = skinType === "sensitive" || allergies.length > 0;
  const avoidNiacinamide = allergies.some((a) => a.includes("niacinamide"));
  const avoidSalicylic = allergies.some((a) => a.includes("salicylic") || a.includes("bha"));
  const avoidVitC = allergies.some((a) => a.includes("vitamin c") || a.includes("ascorbic"));

  const amSteps = [
    {
      name: skinType === "oily" ? "Gentle Foaming Cleanser" : "Gentle Hydrating Cleanser",
      category: "cleanser",
      productName: "",
      description: "Removes overnight oil and sweat without stripping your barrier.",
      whyIncluded: "Starts your morning with a clean, balanced surface for better absorption.",
      usageGuidance: "Massage lukewarm water and cleanser gently for 30–45 seconds, then rinse.",
      estimatedMinutes: 1,
      frequency: "daily",
      isOptional: false,
    },
  ];

  if (maxSteps >= 4 && !avoidVitC && !isSensitive) {
    amSteps.push({
      name: "Antioxidant Serum (Vitamin C)",
      category: "serum",
      productName: "",
      description: "Lightweight daytime brightening and environmental antioxidant support.",
      whyIncluded: concerns.some((c) => c.includes("dark") || c.includes("dull") || c.includes("uneven"))
        ? "Chosen to support brighter, more even-looking tone alongside sunscreen."
        : "Helps shield skin from daily UV-generated free radicals.",
      usageGuidance: "Apply 2–3 drops on dry skin before moisturizer.",
      estimatedMinutes: 1,
      frequency: "daily",
      isOptional: true,
    });
  } else if (maxSteps >= 4 && !avoidNiacinamide) {
    amSteps.push({
      name: "Soothing Barrier Serum",
      category: "serum",
      productName: "",
      description: "Calming hydrating serum suited for reactive or blemish-prone skin.",
      whyIncluded: "Supports skin barrier comfort without harsh acids.",
      usageGuidance: "Pat 2 drops gently onto slightly damp skin.",
      estimatedMinutes: 1,
      frequency: "daily",
      isOptional: true,
    });
  }

  if (maxSteps >= 3) {
    amSteps.push({
      name: skinType === "oily" ? "Lightweight Gel Moisturizer" : "Barrier Cream Moisturizer",
      category: "moisturizer",
      productName: "",
      description: "Locks in hydration matched to your skin type.",
      whyIncluded: "Even oily or acne-prone skin stays calmer when properly hydrated.",
      usageGuidance: "Apply a pea-to-nickel amount evenly across face and neck.",
      estimatedMinutes: 1,
      frequency: "daily",
      isOptional: false,
    });
  }

  amSteps.push({
    name: "Broad-Spectrum Sunscreen SPF 30+",
    category: "sunscreen",
    productName: "",
    description: "Essential daily UV protection against darkening spots and premature aging.",
    whyIncluded: "Most important daytime step to protect results and reduce UV damage.",
    usageGuidance: "Apply two finger-lengths 15 minutes before sun exposure; reapply if outdoors.",
    estimatedMinutes: 1,
    frequency: "daily",
    isOptional: false,
  });

  const pmSteps = [
    {
      name: "Evening Gentle Cleanser",
      category: "cleanser",
      productName: "",
      description: "Removes sunscreen, dust, and excess oil built up during the day.",
      whyIncluded: "Clears pores gently before overnight recovery.",
      usageGuidance: "Massage gently for 45–60 seconds and pat dry with a clean towel.",
      estimatedMinutes: 2,
      frequency: "daily",
      isOptional: false,
    },
  ];

  if (
    maxSteps >= 3 &&
    concerns.some((c) => c.includes("acne") || c.includes("oil")) &&
    !avoidSalicylic &&
    !isSensitive
  ) {
    pmSteps.push({
      name: "Gentle Clarifying Treatment (2–3x/week)",
      category: "treatment",
      productName: "",
      description: "Mild pore-clearing night step used intermittently to avoid over-drying.",
      whyIncluded: "Targets clogged pores gradually without irritating sensitive areas.",
      usageGuidance: "Use 2–3 evenings per week on dry skin; avoid layering with other strong actives.",
      estimatedMinutes: 1,
      frequency: "custom",
      weekdays: [1, 4],
      isOptional: true,
    });
  } else if (maxSteps >= 4) {
    pmSteps.push({
      name: "Hydrating Recovery Serum",
      category: "serum",
      productName: "",
      description: "Hyaluronic or panthenol-style humectant to replenish moisture overnight.",
      whyIncluded: "Supports supple overnight hydration with minimal irritation risk.",
      usageGuidance: "Apply onto slightly damp skin immediately after cleansing.",
      estimatedMinutes: 1,
      frequency: "daily",
      isOptional: true,
    });
  }

  pmSteps.push({
    name: "Night Moisturizer",
    category: "moisturizer",
    productName: "",
    description: "Nourishing evening lotion or cream to seal hydration while sleeping.",
    whyIncluded: "Prevents overnight water loss so skin wakes up comfortable.",
    usageGuidance: "Smooth gently over face and neck as your final night step.",
    estimatedMinutes: 1,
    frequency: "daily",
    isOptional: false,
  });

  const weeklyRoutine = {
    name: "Weekly Gentle Care",
    routineType: "weekly",
    timeOfDay: "20:00",
    description: "Low-frequency Sunday reset to support calm, smooth skin.",
    steps: [
      {
        name: isSensitive ? "Soothing Hydrating Mask" : "Gentle Clay or Hydrating Mask",
        category: "mask",
        productName: "",
        description: "Optional weekly self-care step.",
        whyIncluded: "Keeps extra treatments spaced safely once a week.",
        usageGuidance: "Apply an even layer for 10 minutes, rinse gently, and moisturize.",
        estimatedMinutes: 10,
        frequency: "custom",
        weekdays: [0],
        isOptional: true,
      },
    ],
  };

  return {
    source: "rule-engine",
    amRoutine: sanitizeRoutineDraft(
      {
        name: "Morning Protection Routine",
        routineType: "am",
        timeOfDay: "07:30",
        description: "Simple daytime cleanse, hydrate, and UV protection.",
        steps: amSteps.slice(0, maxSteps),
      },
      "am"
    ),
    pmRoutine: sanitizeRoutineDraft(
      {
        name: "Evening Recovery Routine",
        routineType: "pm",
        timeOfDay: "21:30",
        description: "Gentle night cleanse and barrier moisture.",
        steps: pmSteps.slice(0, maxSteps),
      },
      "pm"
    ),
    weeklyRoutine: sanitizeRoutineDraft(weeklyRoutine, "weekly"),
    rationale:
      "Built a simple, barrier-first morning and evening structure prioritized for consistency and low irritation risk.",
    safetyNotes: [
      allergies.length > 0
        ? `Avoided reported sensitivities/allergies: ${profile.allergiesOrSensitivities.join(", ")}.`
        : "Introduce one new skincare step at a time and patch-test first.",
      MEDICAL_SAFETY_DISCLAIMER,
    ],
  };
};

/**
 * Generates personalized AM/PM/Weekly skin routines via Gemini AI (with deterministic fallback).
 * Returns draft preview only — never auto-saves into user's active routines.
 */
const generatePersonalizedSkinRoutine = async (profile = {}, customNote = "") => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return buildDeterministicFallbackRoutine(profile);
  }

  const prompt = `You are a cautious, practical skincare educator for FitTogether.
Design a simple, realistic, non-medical daily skincare plan for this user profile:
- Skin type: ${profile.skinType || "unsure"}
- Main concerns: ${(profile.concerns || []).join(", ") || "general healthy maintenance"}
- Allergies / sensitivities (MUST NEVER RECOMMEND THESE): ${(profile.allergiesOrSensitivities || []).join(", ") || "none reported"}
- Current products: ${profile.currentProducts || "not specified"}
- Existing routine: ${profile.existingRoutineSummary || "none"}
- Daily sun exposure: ${profile.sunExposure || "unspecified"}
- Preferred routine duration: ${profile.preferredDurationMinutes || 5} minutes
- Preferred max steps per routine: ${profile.preferredStepCount || 4}
- Budget preference: ${profile.budgetPreference || "unspecified"}
${customNote ? `- User note: ${customNote}` : ""}

STRICT SAFETY RULES:
1. NEVER diagnose medical conditions, claim to treat/cure disease, or recommend prescription medications.
2. NEVER recommend ingredients matching user's reported allergies or sensitivities.
3. Keep routines simple (2 to ${Math.min(6, Number(profile.preferredStepCount) || 5)} steps max). Do NOT stack multiple irritating exfoliating acids and retinoids in the same routine.
4. Recommend dermatologist consultation if the user mentions severe/persistent symptoms.

Return STRICT JSON ONLY with this exact structure:
{
  "rationale": "short 1-2 sentence explanation",
  "safetyNotes": ["note 1", "note 2"],
  "amRoutine": {
    "name": "Morning Routine",
    "routineType": "am",
    "timeOfDay": "07:30",
    "description": "...",
    "steps": [
      {
        "name": "Gentle Cleanser",
        "category": "cleanser|toner|serum|treatment|moisturizer|sunscreen|exfoliant|mask|eye_care|lip_care|other",
        "description": "what this step does",
        "whyIncluded": "simple personalized reason",
        "usageGuidance": "brief safe usage instruction",
        "estimatedMinutes": 1,
        "frequency": "daily",
        "weekdays": [0,1,2,3,4,5,6],
        "isOptional": false
      }
    ]
  },
  "pmRoutine": {
    "name": "Night Routine",
    "routineType": "pm",
    "timeOfDay": "21:30",
    "description": "...",
    "steps": [ ... ]
  },
  "weeklyRoutine": {
    "name": "Weekly Care",
    "routineType": "weekly",
    "timeOfDay": "20:00",
    "description": "...",
    "steps": [ ... ]
  }
}`;

  const payload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.25,
      responseMimeType: "application/json",
    },
  });

  for (const model of GEMINI_CANDIDATE_MODELS) {
    try {
      const raw = await requestGemini(model, payload, apiKey, true);
      const amRoutine = sanitizeRoutineDraft(raw?.amRoutine, "am");
      const pmRoutine = sanitizeRoutineDraft(raw?.pmRoutine, "pm");
      const weeklyRoutine = sanitizeRoutineDraft(raw?.weeklyRoutine, "weekly");

      if (amRoutine && pmRoutine) {
        return {
          source: "gemini-ai",
          amRoutine,
          pmRoutine,
          weeklyRoutine,
          rationale:
            String(raw.rationale || "").trim() ||
            "Personalized morning and night routines tailored to your preferences.",
          safetyNotes: [
            ...(Array.isArray(raw.safetyNotes) ? raw.safetyNotes.slice(0, 3) : []),
            MEDICAL_SAFETY_DISCLAIMER,
          ],
        };
      }
    } catch (err) {
      // Try next candidate model
    }
  }

  return buildDeterministicFallbackRoutine(profile);
};

/**
 * Answers user's skincare questions using their saved SkinProfile and active SkinRoutines as context.
 */
const askSkinAssistant = async ({ question, skinProfile = null, routines = [] }) => {
  const cleanQ = String(question || "").trim();
  const profileText = skinProfile
    ? `Skin Type: ${skinProfile.skinType}, Concerns: ${(skinProfile.concerns || []).join(", ") || "none"}, Allergies/Sensitivities: ${(skinProfile.allergiesOrSensitivities || []).join(", ") || "none"}, Sun Exposure: ${skinProfile.sunExposure}`
    : "No skin profile saved yet.";

  const routinesText =
    routines && routines.length > 0
      ? routines
          .map(
            (r) =>
              `[${r.routineType.toUpperCase()}] ${r.name} (${r.isActive ? "Active" : "Paused"}): ${(
                r.steps || []
              )
                .map((s) => `${s.name}${s.productName ? ` (${s.productName})` : ""}`)
                .join(" -> ")}`
          )
          .join("\n")
      : "No saved routines yet.";

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (apiKey) {
    const prompt = `You are FitTogether's helpful, conservative skincare assistant.
USER SKIN PROFILE:
${profileText}

USER SAVED ROUTINES:
${routinesText}

USER QUESTION:
"${cleanQ}"

STRICT SAFETY RULES:
- Never diagnose conditions or claim to treat/cure diseases.
- Never recommend prescription medicines or ingredients matching user's reported allergies.
- Warn gently if a user asks about mixing potentially irritating actives (strong acids + retinoids).
- Recommend consulting a licensed dermatologist for persistent, painful, or worsening symptoms.
- Be concise, warm, mobile-readable (short paragraphs or bullet points, max 180 words).`;

    const payload = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3 },
    });

    for (const model of GEMINI_CANDIDATE_MODELS) {
      try {
        const answer = await requestGemini(model, payload, apiKey, false);
        if (answer) {
          return {
            source: "gemini-ai",
            answer,
            disclaimer: MEDICAL_SAFETY_DISCLAIMER,
          };
        }
      } catch (err) {}
    }
  }

  // Deterministic safe fallback assistant
  const qLower = cleanQ.toLowerCase();
  let answer = "";

  if (qLower.includes("sunscreen") || qLower.includes("spf")) {
    answer =
      "Sunscreen is the final daytime step that protects your skin from UV rays, helps prevent dark spots from worsening, and preserves the progress made by the rest of your routine. Apply generously each morning as the last step before makeup or stepping outside.";
  } else if (qLower.includes("simplify") || qLower.includes("too many")) {
    answer =
      "You can simplify to 3 core habits: (1) Gentle Cleanser, (2) Moisturizer matched to your skin type, and (3) Morning Sunscreen (SPF 30+). Consistent basics beat complicated multi-step routines.";
  } else if (qLower.includes("morning") || qLower.includes("am")) {
    const am = routines.find((r) => r.routineType === "am");
    answer = am
      ? `Your morning routine (${am.name}) has ${(am.steps || []).length} steps: ${(am.steps || [])
          .map((s) => s.name)
          .join(" → ")}. Typically you cleanse gently, apply any lightweight daytime serum/moisturizer, and finish with sunscreen.`
      : "A balanced morning routine focuses on cleansing lightly, moisturizing, and applying sunscreen as the final step.";
  } else if (qLower.includes("ingredient") || qLower.includes("active") || qLower.includes("mix")) {
    answer =
      "Common gentle ingredients like ceramides, glycerin, and hyaluronic acid hydrate safely every day. Stronger actives (like exfoliating acids or retinoids) are best introduced slowly one at a time on alternate nights rather than stacked together.";
  } else {
    answer =
      `Based on your ${skinProfile?.skinType && skinProfile.skinType !== "unsure" ? `${skinProfile.skinType} ` : ""}skin setup, focus on steady cleansing, moisturization, and daily sunscreen. Review individual step explanations in My Routines for why each step fits, and consult a dermatologist for persistent skin symptoms.`;
  }

  return {
    source: "offline-assistant",
    answer,
    disclaimer: MEDICAL_SAFETY_DISCLAIMER,
  };
};

module.exports = {
  generatePersonalizedSkinRoutine,
  askSkinAssistant,
  MEDICAL_SAFETY_DISCLAIMER,
};
