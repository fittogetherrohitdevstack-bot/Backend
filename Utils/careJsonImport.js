const DAY_NAME_MAP = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const normalizeWeekdays = (rawWeekdays) => {
  if (!Array.isArray(rawWeekdays)) return rawWeekdays;
  return rawWeekdays
    .map((item) => {
      if (typeof item === "number" && Number.isInteger(item)) return item;
      const trimmed = String(item || "").trim().toLowerCase();
      if (/^[0-6]$/.test(trimmed)) return Number(trimmed);
      return DAY_NAME_MAP[trimmed];
    })
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
};

const extractJsonFromText = (rawText) => {
  let cleaned = String(rawText || "").trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  } else {
    const firstObj = cleaned.indexOf("{");
    const firstArr = cleaned.indexOf("[");
    let start = -1;
    let end = -1;
    if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
      start = firstObj;
      end = cleaned.lastIndexOf("}");
    } else if (firstArr !== -1) {
      start = firstArr;
      end = cleaned.lastIndexOf("]");
    }
    if (start !== -1 && end > start) {
      cleaned = cleaned.slice(start, end + 1);
    }
  }
  cleaned = cleaned.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(cleaned);
};

/**
 * Normalizes flexible routine JSON inputs:
 * - { routines: [...] }
 * - [ { name, routineType, steps }, ... ]
 * - { name, routineType, steps }
 * - { jsonText: "..." }
 */
const normalizeImportedRoutinesPayload = (body) => {
  let source = body;
  let replaceExistingOfSameType = Boolean(body?.replaceExistingOfSameType);

  if (typeof body === "string" || (body && typeof body.jsonText === "string")) {
    const rawStr = typeof body === "string" ? body : body.jsonText;
    if (!rawStr.trim()) {
      return { valid: false, error: "JSON input is empty." };
    }
    try {
      source = extractJsonFromText(rawStr);
    } catch (_) {
      return {
        valid: false,
        error: "Invalid JSON syntax. Please verify brackets, quotes, and commas.",
      };
    }
  }

  let rawRoutines = [];
  if (Array.isArray(source)) {
    rawRoutines = source;
  } else if (source && typeof source === "object") {
    if (typeof source.replaceExistingOfSameType === "boolean") {
      replaceExistingOfSameType = source.replaceExistingOfSameType;
    }
    if (Array.isArray(source.routines)) {
      rawRoutines = source.routines;
    } else if (source.routine && typeof source.routine === "object") {
      rawRoutines = [source.routine];
    } else if (source.name || Array.isArray(source.steps)) {
      rawRoutines = [source];
    }
  }

  if (!Array.isArray(rawRoutines) || rawRoutines.length === 0) {
    return {
      valid: false,
      error: "JSON must provide a routine object or a non-empty `routines` array.",
    };
  }

  if (rawRoutines.length > 15) {
    return { valid: false, error: "You can import at most 15 routines at once." };
  }

  const normalized = [];
  for (let i = 0; i < rawRoutines.length; i++) {
    const r = rawRoutines[i];
    if (!r || typeof r !== "object") {
      return { valid: false, error: `Routine #${i + 1} must be an object.` };
    }
    const name = String(r.name || r.title || "").trim();
    if (!name) {
      return { valid: false, error: `Routine #${i + 1} is missing a "name".` };
    }
    if (!Array.isArray(r.steps) || r.steps.length === 0) {
      return { valid: false, error: `Routine "${name}" must include at least one step.` };
    }

    const steps = r.steps.map((s) => {
      if (typeof s === "string") {
        return { name: s };
      }
      if (!s || typeof s !== "object") return s;
      return {
        ...s,
        name: s.name || s.title || s.stepName || "",
        category: s.category ? String(s.category).trim().toLowerCase() : undefined,
        frequency: s.frequency ? String(s.frequency).trim().toLowerCase() : undefined,
        weekdays: normalizeWeekdays(s.weekdays),
      };
    });

    normalized.push({
      name: name.slice(0, 100),
      routineType: String(r.routineType || r.type || "custom").trim().toLowerCase(),
      timeOfDay: r.timeOfDay ? String(r.timeOfDay).trim() : "",
      description: String(r.description || "").trim().slice(0, 400),
      steps,
    });
  }

  return {
    valid: true,
    routines: normalized,
    replaceExistingOfSameType,
  };
};

const createImportedRoutinesBatch = async ({
  userId,
  timezone,
  body,
  RoutineModel,
  allowedRoutineTypes,
  sanitizeStepsInput,
  ensureTodayLog,
  getLocalDateString,
  defaultTimes = { am: "08:00", pm: "21:30", wash_day: "19:00", weekly: "19:30", custom: "08:00" },
}) => {
  const parsed = normalizeImportedRoutinesPayload(body);
  if (!parsed.valid) {
    return { ok: false, status: 400, error: parsed.error };
  }

  const prepared = [];
  for (const raw of parsed.routines) {
    const type = allowedRoutineTypes.has(raw.routineType) ? raw.routineType : "custom";
    const stepCheck = sanitizeStepsInput(raw.steps);
    if (!stepCheck.valid) {
      return { ok: false, status: 400, error: `${raw.name}: ${stepCheck.error}` };
    }
    if (stepCheck.steps.length === 0) {
      return { ok: false, status: 400, error: `${raw.name}: Must contain at least one valid step.` };
    }
    prepared.push({ raw, type, steps: stepCheck.steps });
  }

  const created = [];
  const baseOrder = await RoutineModel.countDocuments({ userId });

  for (let i = 0; i < prepared.length; i++) {
    const { raw, type, steps } = prepared[i];
    if (parsed.replaceExistingOfSameType) {
      await RoutineModel.updateMany(
        { userId, routineType: type, isActive: true },
        { $set: { isActive: false } }
      );
    }

    const doc = await RoutineModel.create({
      userId,
      name: raw.name,
      routineType: type,
      timeOfDay: raw.timeOfDay || defaultTimes[type] || "08:00",
      description: raw.description,
      isActive: true,
      source: "template",
      order: baseOrder + i,
      steps,
    });
    created.push(doc);
  }

  const todayStr = getLocalDateString(new Date(), timezone || "Asia/Kolkata");
  await ensureTodayLog(userId, todayStr, timezone || "Asia/Kolkata");

  return { ok: true, routines: created };
};

module.exports = {
  normalizeImportedRoutinesPayload,
  createImportedRoutinesBatch,
};
