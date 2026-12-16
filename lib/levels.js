// Pure reasoning-effort mapping. The adapter owns the supported list and its
// order; this module only chooses among the four levels the automatic mode is
// allowed to use: off, low, medium and max. It never invents an effort id and
// never selects minimal, high or xhigh.

const TIER = new Map([
  ["off", 0],
  ["low", 1],
  ["medium", 2],
  ["max", 3],
]);

const OFF_RE = /^(?:off|none|disabled|disable|关闭|关闭思考|不思考)$/i;

// The app's localized display names, in case an adapter exposes only names.
const NAME_TIER = new Map([
  ["不思考", 0],
  ["低", 1],
  ["中", 2],
  ["最高", 3],
]);

function normalizeOne(value) {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.id !== "string" || value.id === "") return undefined;
  return {
    id: value.id,
    name: typeof value.name === "string" && value.name !== "" ? value.name : value.id,
  };
}

/** Map one offered effort to the four-level policy, or undefined to ignore it. */
function tierOf(effort) {
  const id = effort.id.trim().toLowerCase();
  const name = effort.name.trim();
  if (OFF_RE.test(id) || OFF_RE.test(name)) return 0;
  if (TIER.has(id)) return TIER.get(id);
  if (NAME_TIER.has(name)) return NAME_TIER.get(name);
  return undefined;
}

function ranked(efforts) {
  if (!Array.isArray(efforts)) return [];
  const found = [];
  for (const raw of efforts) {
    const effort = normalizeOne(raw);
    if (!effort) continue;
    const tier = tierOf(effort);
    if (tier === undefined) continue;
    // One offered entry per tier is enough; the adapter owns the ordering.
    if (found.some((entry) => entry.tier === tier)) continue;
    found.push({ effort, tier });
  }
  // A model that only offers "off" (after ignoring other levels) cannot be
  // usefully auto-switched: it would only ever disable thinking.
  if (!found.some((entry) => entry.tier > 0)) return [];
  return found.sort((a, b) => a.tier - b.tier);
}

/**
 * The offered levels that the automatic policy may choose, ordered from
 * lowest to highest. Only off, low, medium and max participate; a model with
 * none of the three thinking levels is treated as unsupported.
 *
 * @param {Array<{ id: string, name: string }> | undefined} efforts
 */
export function usableEfforts(efforts) {
  return ranked(efforts).map((entry) => entry.effort);
}

function targetTier(difficulty) {
  if (difficulty === "trivial") return 0;
  if (difficulty === "simple") return 1;
  if (difficulty === "hard") return 3;
  return 2;
}

/**
 * Pick an offered level for a difficulty tier. Prefer the exact tier; when it
 * is missing, fall forward to the next available level (conservative), and
 * only fall back below the target if nothing at or above it exists.
 *
 * @param {Array<{ id: string, name: string }> | undefined} efforts
 * @param {"trivial" | "simple" | "normal" | "hard"} difficulty
 * @returns {{ id: string, name: string } | undefined}
 */
export function chooseEffort(efforts, difficulty) {
  const levels = ranked(efforts);
  if (levels.length === 0) return undefined;
  const target = targetTier(difficulty);
  const chosen = levels.find((entry) => entry.tier >= target) ?? levels[levels.length - 1];
  return chosen.effort;
}

/**
 * Resolve an effort id to its provider display name.
 *
 * @param {Array<{ id: string, name: string }> | undefined} efforts
 * @param {string | undefined} id
 */
export function effortName(efforts, id) {
  if (!Array.isArray(efforts) || typeof id !== "string") return undefined;
  const found = efforts.find((effort) => effort && effort.id === id);
  return found && typeof found.name === "string" ? found.name : id;
}
