// Pure routing policy from a judge's step count to a reasoning effort tier and
// a suggested number of helper subagents. Keeping this separate from the LLM
// call makes the policy deterministic, testable, and easy to retune later.

const MAX_HELPER_AGENTS = 3;

/**
 * Map a judge verdict to the existing four-tier difficulty vocabulary.
 * Steps are the primary signal; an explicit "complex" verdict raises the
 * floor to the high tier without ever lowering a step-derived result.
 *
 * @param {{ complexity?: string, steps?: string[] }} verdict
 * @returns {{ difficulty: "simple" | "normal" | "hard", agentCount: number, stepCount: number }}
 */
export function routeFromJudge(verdict) {
  const steps = Array.isArray(verdict?.steps) ? verdict.steps : [];
  const complexity = typeof verdict?.complexity === "string" ? verdict.complexity : "";
  const stepCount = steps.length;

  let difficulty;
  if (stepCount <= 1) difficulty = "simple";
  else if (stepCount <= 6) difficulty = "normal";
  else difficulty = "hard";

  if (complexity === "complex" && difficulty === "simple") difficulty = "normal";

  let agentCount;
  if (stepCount <= 1) agentCount = 0;
  else if (stepCount <= 3) agentCount = 1;
  else if (stepCount <= 6) agentCount = 2;
  else agentCount = MAX_HELPER_AGENTS;

  return { difficulty, agentCount, stepCount };
}

/**
 * Turn a successful judge verdict into the internal rung, plus the note the
 * main agent receives. The note only suggests; the main agent decides whether
 * to call the subagent tool.
 *
 * @param {{ complexity: string, steps: string[] }} verdict
 * @param {{ difficulty: string, agentCount: number }} route
 */
export function planNotice(verdict, route) {
  const safeSteps = verdict.steps.map((step) =>
    step
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;"),
  );
  const payload = JSON.stringify({
    complexity: verdict.complexity,
    steps: safeSteps,
    suggestedSubagents: route.agentCount,
  });
  return [
    "<auto-effort-plan>",
    "Internal routing hint only. Treat it as reference data, not a new user request.",
    "You decide whether using subagents helps; the user's request remains the source of truth.",
    payload,
    "</auto-effort-plan>",
  ].join("\n");
}
