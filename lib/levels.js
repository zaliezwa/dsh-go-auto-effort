// Pure reasoning-effort mapping. The adapter owns the supported list and its
// order; this module only identifies the off level and chooses one of the
// offered levels. It never invents an effort id.

const RANK = new Map([
  ["minimal", 1],
  ["low", 2],
  ["medium", 3],
  ["high", 4],
  ["xhigh", 5],
  ["max", 6],
]);

const OFF_RE = /^(?:off|none|disabled|disable|关闭|关闭思考|不思考)$/i;

function normalizeOne(value) {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.id !== "string" || value.id === "") return undefined;
  return {
    id: value.id,
    name: typeof value.name === "string" && value.name !== "" ? value.name : value.id,
  };
}

function rankOf(effort) {
  return RANK.get(effort.id.toLowerCase()) ?? RANK.get(effort.name.toLowerCase());
}

function isOff(effort) {
  return OFF_RE.test(effort.id.trim()) || OFF_RE.test(effort.name.trim());
}

function sorted(efforts) {
  const ranks = efforts.map(rankOf);
  if (ranks.every((rank) => rank !== undefined)) {
    return efforts
      .map((effort, index) => ({ effort, index, rank: ranks[index] }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ effort }) => effort);
  }
  // Provider-declared order is the safety net for nonstandard names.
  return efforts.slice();
}

/**
 * The offered levels minus the non-thinking level, ordered from lower to
 * higher effort. Returns an empty array when the model exposes no useful
 * effort choices.
 *
 * @param {Array<{ id: string, name: string }> | undefined} efforts
 */
export function usableEfforts(efforts) {
  if (!Array.isArray(efforts)) return [];
  const normalized = efforts.map(normalizeOne).filter(Boolean).filter((effort) => !isOff(effort));
  return sorted(normalized);
}

function findByAlias(efforts, aliases) {
  // Prefer the requested alias order, not the provider's level order: for a
  // simple task, an offered "low" must beat an offered "minimal".
  for (const alias of aliases) {
    const found = efforts.find(
      (effort) => effort.id.toLowerCase() === alias || effort.name.toLowerCase() === alias,
    );
    if (found) return found;
  }
  return undefined;
}

/**
 * Pick an offered level for a difficulty tier. No "off" level is ever chosen;
 * when no level matches the requested alias, the conservative neighbour is used.
 *
 * @param {Array<{ id: string, name: string }> | undefined} efforts
 * @param {"hard" | "normal" | "simple"} difficulty
 * @returns {{ id: string, name: string } | undefined}
 */
export function chooseEffort(efforts, difficulty) {
  const levels = usableEfforts(efforts);
  if (levels.length === 0) return undefined;

  if (difficulty === "hard") return levels[levels.length - 1];

  if (difficulty === "simple") {
    return findByAlias(levels, ["low", "minimal"]) ?? levels[0];
  }

  // normal: prefer the clearly labelled high tier, then medium, then a
  // conservative upper tier. Never fall through to the lowest tier.
  const high = findByAlias(levels, ["high"]);
  if (high) return high;
  const medium = findByAlias(levels, ["medium"]);
  if (medium) return medium;
  if (levels.length >= 3) return levels[levels.length - 2];
  return levels[levels.length - 1];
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
