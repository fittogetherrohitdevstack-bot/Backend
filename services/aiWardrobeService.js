const https = require("https");

const geminiHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 5 });

const GEMINI_CANDIDATE_MODELS = [
  "gemini-3.1-flash-lite-preview",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3-flash-preview",
  "gemini-flash-latest",
];

const parseGeminiJson = (rawText = "") => {
  let clean = String(rawText || "").trim();
  if (clean.startsWith("```")) {
    clean = clean.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  }
  return JSON.parse(clean);
};

const requestGemini = (modelName, payload, apiKey) =>
  new Promise((resolve, reject) => {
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
              return resolve(parseGeminiJson(rawText));
            }
          }
          reject(new Error(`Gemini ${modelName} status ${res.statusCode}: ${data.slice(0, 120)}`));
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Gemini ${modelName} timeout`));
    });
    req.write(payload);
    req.end();
  });

const TOP_CATS = new Set(["T-shirts", "Shirts", "Hoodies", "Jackets", "Sweaters"]);
const BOTTOM_CATS = new Set(["Jeans", "Trousers", "Shorts", "Joggers"]);
const FOOTWEAR_CATS = new Set(["Shoes"]);

/**
 * Rule-based grounded fallback — uses ONLY actual owned items in user's wardrobe.
 */
const buildRuleBasedWardrobeResponse = ({ items, prompt = "", occasion = "", season = "" }) => {
  const cleanItems = items.filter((i) => i.laundryStatus === "Clean");
  const dirtyItems = items.filter((i) => i.laundryStatus !== "Clean");
  const lowerPrompt = String(prompt || "").toLowerCase();
  const targetOccasion =
    occasion ||
    (lowerPrompt.includes("gym") || lowerPrompt.includes("workout")
      ? "Gym"
      : lowerPrompt.includes("formal") || lowerPrompt.includes("office")
      ? "Formal"
      : lowerPrompt.includes("sport")
      ? "Sports"
      : "Casual");

  const pool = cleanItems.filter((i) => {
    const seasonMatch = !season || season === "All season" || i.season === "All season" || i.season === season;
    return seasonMatch;
  });

  const preferredPool = pool.filter((i) => i.usageType === targetOccasion);
  const workingPool = preferredPool.length >= 2 ? preferredPool : pool;

  const suggestions = [];
  const tops = workingPool.filter((i) => TOP_CATS.has(i.category));
  const bottoms = workingPool.filter((i) => BOTTOM_CATS.has(i.category));
  const shoes = workingPool.filter((i) => FOOTWEAR_CATS.has(i.category));

  if (tops.length > 0 || bottoms.length > 0) {
    const selected = [tops[0], bottoms[0], shoes[0]].filter(Boolean);
    if (selected.length > 0) {
      suggestions.push({
        title: `${targetOccasion} Clean Combo`,
        occasion: targetOccasion,
        reason:
          preferredPool.length >= 2
            ? `Built strictly from your Clean ${targetOccasion.toLowerCase()} pieces.`
            : "Built from your currently Clean wardrobe items.",
        itemIds: selected.map((i) => String(i._id)),
        items: selected.map((i) => ({
          _id: i._id,
          name: i.name,
          category: i.category,
          color: i.color,
          colorHex: i.colorHex,
          laundryStatus: i.laundryStatus,
          imageUrl: i.image?.url || "",
        })),
      });
    }
  }

  const underused = [...items]
    .sort((a, b) => (a.totalWears || 0) - (b.totalWears || 0))
    .slice(0, 4);

  const summary =
    cleanItems.length === 0
      ? "No clean items are currently available. Mark washed clothes Clean to unlock outfit suggestions."
      : `Found ${cleanItems.length} clean item${cleanItems.length === 1 ? "" : "s"} available (${dirtyItems.length} currently in laundry).`;

  const tips = [];
  if (dirtyItems.length > 0) {
    tips.push(`${dirtyItems.length} item${dirtyItems.length === 1 ? " is" : "s are"} currently Dirty, Washing, or Drying and excluded from clean outfit picks.`);
  }
  if (underused.length > 0 && (underused[0].totalWears || 0) === 0) {
    tips.push(`"${underused[0].name}" has 0 recorded wears yet — try rotating it in soon.`);
  }

  return {
    source: "rule_based",
    summary,
    suggestions,
    underusedItems: underused.map((i) => ({
      _id: i._id,
      name: i.name,
      category: i.category,
      color: i.color,
      laundryStatus: i.laundryStatus,
      totalWears: i.totalWears || 0,
    })),
    tips,
  };
};

/**
 * Generates strictly grounded wardrobe suggestions via Gemini AI using ONLY real owned item IDs.
 * Automatically rejects any hallucinated item IDs and falls back cleanly on error.
 */
const suggestWardrobeOutfits = async ({ items = [], prompt = "", occasion = "", season = "" }) => {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      source: "rule_based",
      summary: "Your wardrobe is empty. Add clothing items first to get personalized outfit suggestions.",
      suggestions: [],
      underusedItems: [],
      tips: ["Add at least a top, bottom, and footwear item to generate outfits."],
    };
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return buildRuleBasedWardrobeResponse({ items, prompt, occasion, season });
  }

  const itemMap = new Map(items.map((i) => [String(i._id), i]));
  const compactCatalog = items.slice(0, 80).map((i) => ({
    id: String(i._id),
    name: i.name,
    category: i.category,
    color: i.color,
    usageType: i.usageType,
    season: i.season,
    laundryStatus: i.laundryStatus,
    totalWears: i.totalWears || 0,
  }));

  const aiPrompt = `You are FitTogether's practical Wardrobe Assistant.
You MUST ONLY reference clothing items from the JSON inventory below using their exact "id". NEVER invent items or brands.
Prefer items whose "laundryStatus" is "Clean". If you ever mention a non-clean item, explicitly state its laundryStatus in the reason.

Inventory:
${JSON.stringify(compactCatalog)}

User request: ${prompt || "Suggest clean outfit combinations and identify underused clothes."}
Preferred occasion: ${occasion || "Any"}
Preferred season: ${season || "Any"}

Return STRICT JSON matching:
{
  "summary": "Brief helpful summary (1-2 sentences)",
  "suggestions": [
    {
      "title": "Short outfit name",
      "occasion": "Gym|Casual|Office|Party|Travel|Home|Sports|Other",
      "reason": "Why these colors/items work together (note if any item is not Clean)",
      "itemIds": ["exact_id_from_inventory"]
    }
  ],
  "underusedIds": ["exact_id_from_inventory"],
  "tips": ["Short organization/color-pairing tip"]
}`;

  const payload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: aiPrompt }] }],
    generationConfig: {
      temperature: 0.4,
      responseMimeType: "application/json",
      maxOutputTokens: 900,
    },
  });

  for (const model of GEMINI_CANDIDATE_MODELS) {
    try {
      const parsed = await requestGemini(model, payload, apiKey);
      if (!parsed || typeof parsed !== "object") continue;

      const validatedSuggestions = [];
      for (const s of Array.isArray(parsed.suggestions) ? parsed.suggestions.slice(0, 4) : []) {
        const realIds = Array.from(
          new Set((Array.isArray(s.itemIds) ? s.itemIds : []).map(String).filter((id) => itemMap.has(id)))
        );
        if (realIds.length === 0) continue;
        const resolvedItems = realIds.map((id) => {
          const it = itemMap.get(id);
          return {
            _id: it._id,
            name: it.name,
            category: it.category,
            color: it.color,
            colorHex: it.colorHex,
            laundryStatus: it.laundryStatus,
            imageUrl: it.image?.url || "",
          };
        });
        const hasUnclean = resolvedItems.some((it) => it.laundryStatus !== "Clean");
        validatedSuggestions.push({
          title: String(s.title || "Suggested Outfit").slice(0, 80),
          occasion: String(s.occasion || occasion || "Casual"),
          reason: String(s.reason || "Matched from your wardrobe.").slice(0, 260),
          hasUncleanItems: hasUnclean,
          itemIds: realIds,
          items: resolvedItems,
        });
      }

      const underusedItems = (Array.isArray(parsed.underusedIds) ? parsed.underusedIds : [])
        .map(String)
        .filter((id) => itemMap.has(id))
        .slice(0, 5)
        .map((id) => {
          const it = itemMap.get(id);
          return {
            _id: it._id,
            name: it.name,
            category: it.category,
            color: it.color,
            laundryStatus: it.laundryStatus,
            totalWears: it.totalWears || 0,
          };
        });

      return {
        source: "gemini",
        model,
        summary: String(parsed.summary || "Here are outfits built strictly from your wardrobe.").slice(0, 320),
        suggestions: validatedSuggestions,
        underusedItems,
        tips: (Array.isArray(parsed.tips) ? parsed.tips : []).map((t) => String(t).slice(0, 220)).slice(0, 4),
      };
    } catch (_) {
      // Try next candidate model, then fallback cleanly
    }
  }

  return buildRuleBasedWardrobeResponse({ items, prompt, occasion, season });
};

module.exports = {
  suggestWardrobeOutfits,
};
