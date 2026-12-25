const https = require("https");

const geminiHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 5 });

const GEMINI_CANDIDATE_MODELS = [
  "gemini-3.1-flash-lite-preview",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3-flash-preview",
  "gemini-flash-latest",
];

const HAIR_MEDICAL_DISCLAIMER =
  "Informational hair and scalp care guidance only — not medical advice. Avoid harsh chemical stacking or excessive heat, patch-test new products, and consult a dermatologist or trichologist for sudden hair shedding, scalp pain, or persistent flaking.";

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

const ALLOWED_HAIR_CATEGORIES = new Set([
  "oil_massage",
  "pre_wash",
  "shampoo",
  "conditioner",
  "hair_mask",
  "serum_tonic",
  "leave_in",
  "scalp_treatment",
  "heat_protectant",
  "supplement_habit",
  "other",
]);

const sanitizeHairRoutineDraft = (routine, fallbackType = "am") => {
  if (!routine || !Array.isArray(routine.steps) || routine.steps.length === 0) {
    return null;
  }
  const type = ["am", "pm", "wash_day", "weekly", "custom"].includes(routine.routineType)
    ? routine.routineType
    : fallbackType;

  return {
    name:
      String(
        routine.name ||
          (type === "am"
            ? "Daily Scalp & Hair Care"
            : type === "pm"
            ? "Night Protection Routine"
            : type === "wash_day"
            ? "Wash Day Routine"
            : "Weekly Hair Care")
      )
        .trim()
        .slice(0, 90),
    routineType: type,
    timeOfDay: String(
      routine.timeOfDay || (type === "am" ? "08:00" : type === "pm" ? "21:30" : "19:00")
    ).trim(),
    description: String(routine.description || "").trim().slice(0, 350),
    steps: routine.steps.slice(0, 7).map((st, idx) => ({
      order: idx,
      name: String(st.name || `Step ${idx + 1}`).trim().slice(0, 90),
      description: String(st.description || "").trim().slice(0, 350),
      productName: String(st.productName || "").trim().slice(0, 120),
      category: ALLOWED_HAIR_CATEGORIES.has(st.category) ? st.category : "other",
      scheduledTime: String(st.scheduledTime || routine.timeOfDay || "").trim(),
      frequency: ["daily", "weekdays", "custom"].includes(st.frequency)
        ? st.frequency
        : type === "wash_day" || type === "weekly"
        ? "custom"
        : "daily",
      weekdays:
        Array.isArray(st.weekdays) && st.weekdays.length > 0
          ? st.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
          : type === "wash_day"
          ? [2, 5]
          : type === "weekly"
          ? [0]
          : [0, 1, 2, 3, 4, 5, 6],
      estimatedMinutes: Math.min(45, Math.max(1, Number(st.estimatedMinutes) || 3)),
      whyIncluded: String(st.whyIncluded || "").trim().slice(0, 320),
      usageGuidance: String(st.usageGuidance || "").trim().slice(0, 320),
      notes: String(st.notes || "").trim().slice(0, 250),
      isOptional: Boolean(st.isOptional),
      isActive: true,
    })),
  };
};

const buildDeterministicFallbackHairRoutine = (profile = {}) => {
  const scalpType = profile.scalpType || "unsure";
  const hairType = profile.hairType || "unsure";
  const concerns = (profile.concerns || []).map((c) => String(c).toLowerCase());
  const allergies = (profile.allergiesOrSensitivities || []).map((a) => String(a).toLowerCase());
  const avoidSulfates = allergies.some((a) => a.includes("sulfate"));
  const avoidFragrance = allergies.some((a) => a.includes("fragrance"));
  const avoidEssentialOils = allergies.some((a) => a.includes("oil"));
  const maxSteps = Math.min(6, Math.max(2, Number(profile.preferredStepCount) || 4));

  const dailyAmSteps = [
    {
      name: "Gentle Finger Scalp Massage",
      category: "scalp_treatment",
      description: "2-minute fingertip stimulation to relax scalp tension.",
      whyIncluded: "Builds a simple daily habit supporting scalp comfort without product buildup.",
      usageGuidance: "Use clean fingertips in gentle circular motions without scratching.",
      estimatedMinutes: 2,
      frequency: "daily",
      isOptional: false,
    },
    {
      name:
        hairType === "curly" || hairType === "coily" || concerns.some((c) => c.includes("frizz"))
          ? "Lightweight Leave-In / Anti-Frizz Detangler"
          : "Lightweight Leave-In Mist or Serum",
      category: "leave_in",
      description: avoidFragrance
        ? "Fragrance-free mid-lengths & ends hydration."
        : "Smooths lengths and reduces mechanical breakage while brushing.",
      whyIncluded: "Protects hair strands from daily friction and dryness.",
      usageGuidance: "Apply a small pea-sized amount from mid-lengths to ends only.",
      estimatedMinutes: 2,
      frequency: "daily",
      isOptional: true,
    },
  ];

  const pmSteps = [
    {
      name: "Gentle Wide-Tooth Detangle & Protective Tie",
      category: "other",
      description: "Loosely detangle ends and secure hair softly before sleep.",
      whyIncluded: "Prevents overnight tangling and friction breakage on pillows.",
      usageGuidance: "Start detangling from the ends upward and use a loose silk/cotton scrunchie.",
      estimatedMinutes: 2,
      frequency: "daily",
      isOptional: false,
    },
    {
      name: "Scalp Hydration Tonic or Light Ends Drop",
      category: "serum_tonic",
      description: "Optional evening tonic focused only where needed.",
      whyIncluded: "Keeps dry ends or scalp comfortable overnight without heaviness.",
      usageGuidance: "Apply 2–3 drops sparingly; avoid heavy oil buildup if scalp is oily.",
      estimatedMinutes: 2,
      frequency: "daily",
      isOptional: true,
    },
  ];

  const washDays =
    scalpType === "oily"
      ? [1, 3, 5]
      : profile.washFrequency === "weekly"
      ? [0]
      : [2, 6];

  const washDaySteps = [
    {
      name: avoidSulfates ? "Sulfate-Free Gentle Cleanser Shampoo" : "Balancing Scalp Shampoo",
      category: "shampoo",
      description: "Cleanses scalp oil, sweat, and environmental residue gently.",
      whyIncluded:
        scalpType === "flaky_dandruff"
          ? "Focuses cleansing at the scalp to keep follicles clean and comfortable."
          : "Keeps scalp clean without stripping natural length oils.",
      usageGuidance: "Focus lather on scalp with lukewarm water; rinse thoroughly.",
      estimatedMinutes: 4,
      frequency: "custom",
      weekdays: washDays,
      isOptional: false,
    },
    {
      name: "Mid-Lengths & Ends Conditioner",
      category: "conditioner",
      description: "Replenishes slip, softness, and moisture along hair shafts.",
      whyIncluded: "Smooths the cuticle after shampooing to reduce knots and breakage.",
      usageGuidance: "Apply from ears down for 2–3 minutes, then rinse cool or lukewarm.",
      estimatedMinutes: 3,
      frequency: "custom",
      weekdays: washDays,
      isOptional: false,
    },
  ];

  const weeklyRoutine = {
    name: "Weekly Nourishment Ritual",
    routineType: "weekly",
    timeOfDay: "19:00",
    description: "Once-a-week pre-wash oiling or conditioning mask.",
    steps: [
      {
        name: avoidEssentialOils ? "Deep Conditioning Hair Mask" : "Pre-Wash Oil Massage / Hair Mask",
        category: avoidEssentialOils ? "hair_mask" : "oil_massage",
        description: "Weekend moisture boost tailored to your hair porosity.",
        whyIncluded: "Spaced weekly so scalp stays balanced without congestion.",
        usageGuidance:
          avoidEssentialOils
            ? "Apply mask to lengths for 10 minutes then rinse clean."
            : "Apply light carrier oil gently to scalp/ends 30–45 mins before wash.",
        estimatedMinutes: 15,
        frequency: "custom",
        weekdays: [0],
        isOptional: true,
      },
    ],
  };

  return {
    source: "rule-engine",
    amRoutine: sanitizeHairRoutineDraft(
      {
        name: "Daily Scalp & Hair Care",
        routineType: "am",
        timeOfDay: "08:00",
        description: "Quick daytime scalp stimulation and strand protection.",
        steps: dailyAmSteps.slice(0, maxSteps),
      },
      "am"
    ),
    pmRoutine: sanitizeHairRoutineDraft(
      {
        name: "Night Hair Protection",
        routineType: "pm",
        timeOfDay: "21:30",
        description: "Low-friction evening prep to prevent breakage overnight.",
        steps: pmSteps.slice(0, maxSteps),
      },
      "pm"
    ),
    washDayRoutine: sanitizeHairRoutineDraft(
      {
        name: "Wash Day Routine",
        routineType: "wash_day",
        timeOfDay: "08:30",
        description: "Scheduled shampoo and conditioner days matching your wash cadence.",
        steps: washDaySteps,
      },
      "wash_day"
    ),
    weeklyRoutine: sanitizeHairRoutineDraft(weeklyRoutine, "weekly"),
    rationale:
      "Structured a practical daily care, night protection, and wash-day schedule that keeps your scalp balanced without over-washing or heavy buildup.",
    safetyNotes: [
      allergies.length > 0
        ? `Avoided reported sensitivities: ${profile.allergiesOrSensitivities.join(", ")}.`
        : "Patch-test new hair oils or tonics first and avoid very hot water or high heat styling.",
      HAIR_MEDICAL_DISCLAIMER,
    ],
  };
};

const generatePersonalizedHairRoutine = async (profile = {}, customNote = "") => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return buildDeterministicFallbackHairRoutine(profile);
  }

  const prompt = `You are a cautious, practical hair & scalp care educator for FitTogether.
Design a simple, realistic, non-medical hair care routine plan for this user:
- Scalp type: ${profile.scalpType || "unsure"}
- Hair texture/type: ${profile.hairType || "unsure"}
- Hair porosity: ${profile.porosity || "unsure"}
- Concerns: ${(profile.concerns || []).join(", ") || "general strength and shine"}
- Wash frequency preference: ${profile.washFrequency || "unspecified"}
- Sensitivities / ingredients to avoid (MUST AVOID): ${(profile.allergiesOrSensitivities || []).join(", ") || "none reported"}
- Current products: ${profile.currentProducts || "not specified"}
- Preferred duration: ${profile.preferredDurationMinutes || 5} mins
- Max steps per routine: ${profile.preferredStepCount || 4}
- Budget preference: ${profile.budgetPreference || "unspecified"}
${customNote ? `- User note: ${customNote}` : ""}

STRICT SAFETY RULES:
1. NEVER diagnose alopecia/medical scalp diseases, prescribe medications, or claim to regrow lost hair clinically.
2. NEVER recommend ingredients matching user's reported sensitivities/allergies.
3. Keep routines realistic and non-damaging; avoid daily shampooing unless oily scalp requested daily wash.
4. Advise consulting a dermatologist/trichologist for sudden hair fall, scalp sores, or persistent flaking.

Return STRICT JSON ONLY with this structure:
{
  "rationale": "short 1-2 sentence explanation",
  "safetyNotes": ["note 1", "note 2"],
  "amRoutine": {
    "name": "Morning Hair Routine",
    "routineType": "am",
    "timeOfDay": "08:00",
    "description": "...",
    "steps": [
      {
        "name": "...",
        "category": "oil_massage|pre_wash|shampoo|conditioner|hair_mask|serum_tonic|leave_in|scalp_treatment|heat_protectant|supplement_habit|other",
        "description": "...",
        "whyIncluded": "...",
        "usageGuidance": "...",
        "estimatedMinutes": 2,
        "frequency": "daily",
        "weekdays": [0,1,2,3,4,5,6],
        "isOptional": false
      }
    ]
  },
  "pmRoutine": { "name": "Night Hair Protection", "routineType": "pm", "timeOfDay": "21:30", "description": "...", "steps": [...] },
  "washDayRoutine": { "name": "Wash Day Routine", "routineType": "wash_day", "timeOfDay": "08:30", "description": "...", "steps": [...] },
  "weeklyRoutine": { "name": "Weekly Deep Care", "routineType": "weekly", "timeOfDay": "19:00", "description": "...", "steps": [...] }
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
      const amRoutine = sanitizeHairRoutineDraft(raw?.amRoutine, "am");
      const pmRoutine = sanitizeHairRoutineDraft(raw?.pmRoutine, "pm");
      const washDayRoutine = sanitizeHairRoutineDraft(raw?.washDayRoutine, "wash_day");
      const weeklyRoutine = sanitizeHairRoutineDraft(raw?.weeklyRoutine, "weekly");

      if (amRoutine && (pmRoutine || washDayRoutine)) {
        return {
          source: "gemini-ai",
          amRoutine,
          pmRoutine,
          washDayRoutine,
          weeklyRoutine,
          rationale:
            String(raw.rationale || "").trim() ||
            "Personalized hair and wash-day schedule designed for consistent scalp & strand health.",
          safetyNotes: [
            ...(Array.isArray(raw.safetyNotes) ? raw.safetyNotes.slice(0, 3) : []),
            HAIR_MEDICAL_DISCLAIMER,
          ],
        };
      }
    } catch (err) {}
  }

  return buildDeterministicFallbackHairRoutine(profile);
};

const askHairAssistant = async ({ question, hairProfile = null, routines = [] }) => {
  const cleanQ = String(question || "").trim();
  const profileText = hairProfile
    ? `Scalp: ${hairProfile.scalpType}, Hair Type: ${hairProfile.hairType}, Porosity: ${hairProfile.porosity}, Concerns: ${(hairProfile.concerns || []).join(", ") || "none"}, Avoid: ${(hairProfile.allergiesOrSensitivities || []).join(", ") || "none"}, Wash Frequency: ${hairProfile.washFrequency}`
    : "No hair profile saved yet.";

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
    const prompt = `You are FitTogether's helpful, conservative hair care educator.
USER HAIR PROFILE:
${profileText}

USER SAVED ROUTINES:
${routinesText}

USER QUESTION:
"${cleanQ}"

STRICT SAFETY RULES:
- Never diagnose scalp disease or prescribe medical treatments.
- Respect user's reported sensitivities.
- Emphasize gentle handling, heat protection, and consulting a dermatologist/trichologist for severe shedding or scalp symptoms.
- Keep answer concise, mobile-friendly (under 180 words).`;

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
            disclaimer: HAIR_MEDICAL_DISCLAIMER,
          };
        }
      } catch (err) {}
    }
  }

  const qLower = cleanQ.toLowerCase();
  let answer = "";

  if (qLower.includes("oil") || qLower.includes("oiling")) {
    answer =
      "Light pre-wash oiling 30–45 minutes before shampooing can soften dry hair shafts and add slip during detangling. If you have an oily or flaky scalp, focus oil mainly on mid-lengths and ends rather than leaving heavy oil overnight.";
  } else if (qLower.includes("wash") || qLower.includes("shampoo")) {
    answer =
      "Most people do best shampooing according to scalp oiliness—usually 2 to 3 times a week—focusing cleanser at the roots and conditioner only on mid-lengths and ends.";
  } else if (qLower.includes("simplify") || qLower.includes("too many")) {
    answer =
      "Keep a strong minimalist base: (1) Gentle Shampoo suited to your scalp on wash days, (2) Rinse-out Conditioner for mid-lengths/ends, and (3) Soft nighttime detangling to prevent breakage.";
  } else {
    answer = `For your ${
      hairProfile?.hairType && hairProfile.hairType !== "unsure"
        ? `${hairProfile.hairType} `
        : ""
    }hair routine, prioritize gentle scalp cleansing, mid-length hydration, and low-friction detangling. Check your My Routines tab for each step's explanation, and see a dermatologist if hair fall is sudden or persistent.`;
  }

  return {
    source: "offline-assistant",
    answer,
    disclaimer: HAIR_MEDICAL_DISCLAIMER,
  };
};

module.exports = {
  generatePersonalizedHairRoutine,
  askHairAssistant,
  HAIR_MEDICAL_DISCLAIMER,
};
