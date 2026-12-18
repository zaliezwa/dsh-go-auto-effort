// The native UI bridge is a versioned dsh-go plugin protocol. The engine below
// it is not: these services, events and agent fields are DSH internals that the
// plugin borrows. Keep every one of them in this file so a dsh-go update can be
// adapted here first instead of hunting through the engine.
//
// Verified against DSH 0.3.0-rc.2 with dsh-go bridge 0.4.0 (2026-12-17).
// DSH 0.2.x is kept working through its older agents.roots() registry method.

export const ENGINE_SERVICE_NAMES = Object.freeze(["agents", "llm"]);

export const ENGINE_EVENTS = Object.freeze({
  agentCreated: "agent/created",
  agentDisposed: "agent/disposed",
  inboxInserted: "agent/inbox/inserted",
  inboxDiscarded: "agent/inbox/discarded",
  preStep: "agent/pre-step",
  sessionEvent: "session/event",
  llmAdaptersUpdated: "llm/adapters-updated",
});

export const MODEL_SELECTION_EVENT = "model/selection";

export const PLAN_LOOKUPS = Object.freeze({
  service: "planMode",
  registry: "sessionProjections",
  projection: "plan",
});

export function isTopLevelAgent(agent) {
  const header = agent?.session?.header;
  if (header === null || typeof header !== "object") return false;
  // DSH 0.3 replaced agents.roots() with agents.list(); session lineage and
  // delegation depth are the public way to keep subagents out of this plugin.
  if (header.origin === "subagent") return false;
  if (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0) return false;
  return true;
}

/**
 * Return the agents this plugin is allowed to adjust.
 *
 * DSH 0.2 exposes agents.roots(); DSH 0.3 removed it and exposes agents.list()
 * for every live agent, so filter subagent sessions out by their Session header.
 */
export function listTopLevelAgents(agents) {
  if (typeof agents?.roots === "function") return agents.roots();
  if (typeof agents?.list === "function") return agents.list().filter(isTopLevelAgent);
  return [];
}

/**
 * Check the engine services the plugin cannot do without. This is deliberately
 * conservative: a missing shape disables auto switching instead of failing
 * quietly on every message.
 */
export function checkEngineContract(ctx) {
  const missing = [];
  if (typeof ctx?.on !== "function") missing.push("ctx.on");
  if (typeof ctx?.agents?.list !== "function" && typeof ctx?.agents?.roots !== "function") {
    missing.push("ctx.agents.list");
  }
  if (typeof ctx?.agents?.get !== "function") missing.push("ctx.agents.get");
  if (typeof ctx?.llm?.resolveModelInfo !== "function") missing.push("ctx.llm.resolveModelInfo");
  return { ok: missing.length === 0, missing };
}

/**
 * Check the per-agent fields used while handling a message. A dsh-go update can
 * keep the services and still change one of these fields; report the missing
 * names instead of treating the message as an ordinary "not idle".
 */
export function checkAgentContract(agent) {
  if (agent === null || typeof agent !== "object") return { ok: false, missing: ["agent"] };
  const missing = [];
  if (typeof agent.id !== "string" || agent.id === "") missing.push("agent.id");
  if (typeof agent.status !== "string") missing.push("agent.status");
  if (!agent.session || typeof agent.session.id !== "string") missing.push("agent.session.id");
  if (!agent.session?.header || typeof agent.session.header !== "object") {
    missing.push("agent.session.header");
  }
  if (typeof agent.model?.current !== "function") missing.push("agent.model.current");
  if (typeof agent.model?.select !== "function") missing.push("agent.model.select");
  if (!Array.isArray(agent.inbox?.nextTurn)) missing.push("agent.inbox.nextTurn");
  return { ok: missing.length === 0, missing };
}
