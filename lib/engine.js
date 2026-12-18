import { randomUUID } from "node:crypto";
import {
  checkAgentContract,
  checkEngineContract,
  ENGINE_EVENTS,
  isTopLevelAgent,
  listTopLevelAgents,
  MODEL_SELECTION_EVENT,
  PLAN_LOOKUPS,
} from "./compat.js";
import { classifyTask } from "./classify.js";
import { judgeTask, JUDGE_TIMEOUT_MS } from "./judge.js";
import { chooseEffort, usableEfforts } from "./levels.js";
import { planNotice, routeFromJudge } from "./routing.js";

const ROUTE_SEP = "\u0000";
const RETRY_AFTER_MS = 15_000;
const MODEL_INFO_TIMEOUT_MS = 10_000;
const MAX_TRACKED_MESSAGES = 200;
const JUDGE_TEXT_CHARS = 6000;
const CONTEXT_MESSAGES = 6;
const CONTEXT_CHARS = 700;

function routeKey(route) {
  return `${route.provider}${ROUTE_SEP}${route.model}`;
}

function sameSelection(left, right) {
  return Boolean(
    left &&
      right &&
      left.provider === right.provider &&
      left.model === right.model &&
      (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined),
  );
}

function contentOf(message) {
  if (typeof message?.content === "string") return { text: message.content, hasAttachments: false };
  const blocks = Array.isArray(message?.content) ? message.content : [];
  let text = "";
  let hasAttachments = false;
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") {
      text += (text === "" ? "" : "\n") + block.text;
    } else if (block !== undefined && block !== null) {
      hasAttachments = true;
    }
  }
  return { text, hasAttachments };
}

function isUserMessage(message) {
  return message?.role === "user" && message?.source?.kind === "user";
}

function clipText(text, limit, marker) {
  const chars = [...String(text ?? "")];
  if (chars.length <= limit) return String(text ?? "");
  return `${chars.slice(0, limit).join("")}${marker}`;
}

/**
 * Resolve when a shared route lookup settles or when the caller's signal
 * aborts, whichever comes first. A shared lookup may outlive one cancelled
 * turn; it must not keep that turn's pre-step blocked.
 */
function waitWithAbort(promise, signal) {
  if (signal?.aborted) return Promise.resolve({ aborted: true });
  if (!signal) return Promise.resolve(promise).then(() => ({ aborted: false }), () => ({ aborted: false }));
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false });
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false });
      },
    );
  });
}

/**
 * Read a small window of recent, user-visible conversation from the session
 * surface. The judge uses it only to understand short follow-ups. Everything
 * is best-effort: missing or unfamiliar session shapes just yield no context.
 */
function recentContext(agent) {
  const session = agent?.session;
  if (!session) return [];
  const entries = [];
  const push = (message) => {
    if (entries.length >= CONTEXT_MESSAGES) return;
    if (message?.role === "user") {
      if (message.source?.kind !== "user") return;
    } else if (message?.role !== "assistant") {
      return;
    }
    const { text } = contentOf(message);
    const compact = text.replace(/\s+/g, " ").trim();
    if (compact === "") return;
    entries.push({ role: message.role, text: clipText(compact, CONTEXT_CHARS, "…") });
  };
  const takeEvent = (event) => {
    if (event?.type === "user/message") {
      push(event.data?.role === "user" ? event.data : event.data?.message);
    } else if (event?.type === "assistant/message") {
      push(event.data?.message);
    }
  };
  try {
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : undefined;
    if (nodes) {
      for (let index = nodes.length - 1; index >= 0 && entries.length < CONTEXT_MESSAGES; index -= 1) {
        const seq = nodes[index];
        const event = typeof session.eventAt === "function" ? session.eventAt(seq) : session.log?.[seq];
        takeEvent(event);
      }
    } else if (Array.isArray(session.log)) {
      for (let index = session.log.length - 1; index >= 0 && entries.length < CONTEXT_MESSAGES; index -= 1) {
        takeEvent(session.log[index]);
      }
    }
  } catch {
    // Context is optional; never break a turn because history was unreadable.
  }
  return entries.reverse();
}

/**
 * Bridges the dsh-go native UI to the running DSH engine.
 *
 * A message is classified before the step's model request is built. For a
 * non-trivial message that means awaiting one short request on the current
 * route at its lowest useful effort. The first step's selection was captured
 * before the pre-step waterfall, so the plugin updates that captured object
 * and persists the same effort for the rest of the turn.
 */
export class AutoEffortEngine {
  constructor(ctx, store, onChange) {
    this.ctx = ctx;
    this.store = store;
    this.onChange = typeof onChange === "function" ? onChange : () => {};
    this.agents = ctx.agents;
    this.llm = ctx.llm;
    this.routeInfo = new Map();
    this.routeLoads = new Map();
    this.routeEpoch = 0;
    this.lastDecisions = new Map();
    this.turnPreps = new Map();
    this.knownRoots = new Set();
    this.selfApplied = new Map();
    this.seenMessageIds = new Set();
    this.seenMessageOrder = [];
    this.disposers = [];
    this.disposed = false;
    this.started = false;
    this.contract = { state: "checking", missing: [] };
  }

  start() {
    if (this.started) return;
    this.started = true;

    const check = checkEngineContract(this.ctx);
    if (!check.ok) {
      this.markIncompatible(check.missing);
      return;
    }
    this.contract = { state: "ready", missing: [] };

    if (!this.listen(ENGINE_EVENTS.agentCreated, (event) => this.handleAgentCreated(event?.agent))) return;
    if (!this.listen(ENGINE_EVENTS.agentDisposed, (event) => this.handleAgentDisposed(event?.agent))) return;
    if (!this.listen(ENGINE_EVENTS.inboxInserted, (event) => this.handleInboxEvent(event?.agent, event?.message))) return;
    if (!this.listen(ENGINE_EVENTS.inboxDiscarded, (event) => this.handleInboxDiscarded(event?.agent, event?.message))) return;
    if (!this.listen(ENGINE_EVENTS.sessionEvent, (session, event) => this.handleSessionEvent(session, event))) return;
    if (!this.listen(ENGINE_EVENTS.llmAdaptersUpdated, () => this.handleAdaptersUpdated())) return;
    if (!this.listenWaterfall(ENGINE_EVENTS.preStep, (event, next) => this.handlePreStep(event, next))) return;

    try {
      for (const agent of listTopLevelAgents(this.agents)) {
        if (!this.ensureAgentContract(agent)) return;
        this.rememberRoot(agent);
      }
      if (this.store.auto) {
        for (const agent of listTopLevelAgents(this.agents)) this.ensureCapabilitiesForSession(agent.id);
      }
    } catch (error) {
      this.markIncompatible(["agent registry"], error);
      return;
    }

    this.ctx.logger?.info?.("auto-effort: engine interface check passed");
    this.onChange();
  }

  stop() {
    if (this.disposed) return;
    this.disposed = true;
    for (const sessionId of [...this.turnPreps.keys()]) this.cancelPrep(sessionId);
    for (const dispose of this.disposers.splice(0)) {
      if (typeof dispose === "function") {
        try {
          dispose();
        } catch {
          // The host may already have torn down the listener.
        }
      }
    }
    this.routeInfo.clear();
    this.routeLoads.clear();
  }

  listen(name, handler) {
    try {
      const dispose = this.ctx.on(name, (...args) => {
        if (this.contract.state !== "ready") return;
        try {
          handler(...args);
        } catch (error) {
          this.markIncompatible([`event:${name}`], error);
        }
      });
      if (typeof dispose === "function") this.disposers.push(dispose);
      return true;
    } catch (error) {
      this.markIncompatible([`event:${name}`], error);
      return false;
    }
  }

  /**
   * Register a waterfall listener (agent/pre-step) and keep a synchronous
   * engine failure contained. handlePreStep itself never throws; this guard is
   * only a last resort for an unexpected host error.
   */
  listenWaterfall(name, handler) {
    try {
      const dispose = this.ctx.on(name, (event, next) => {
        if (this.contract.state !== "ready") return next();
        let nextCalled = false;
        const guardedNext = (...args) => {
          nextCalled = true;
          return next(...args);
        };
        let result;
        try {
          result = handler(event, guardedNext);
        } catch (error) {
          if (nextCalled) throw error;
          this.markIncompatible([`event:${name}`], error);
          return next();
        }
        if (result && typeof result.then === "function") {
          return result.catch((error) => {
            if (nextCalled) throw error;
            this.markIncompatible([`event:${name}`], error);
            return next();
          });
        }
        return result;
      });
      if (typeof dispose === "function") this.disposers.push(dispose);
      return true;
    } catch (error) {
      this.markIncompatible([`event:${name}`], error);
      return false;
    }
  }

  markIncompatible(missing, error) {
    if (this.contract.state === "incompatible") return;
    const names = Array.isArray(missing) ? missing : [String(missing)];
    for (const sessionId of [...this.turnPreps.keys()]) this.cancelPrep(sessionId);
    this.contract = { state: "incompatible", missing: names };
    const detail = error instanceof Error && error.message !== "" ? ` (${error.message})` : "";
    this.ctx.logger?.warn?.(
      `auto-effort: engine interface check failed: ${names.join(", ")}${detail}; auto switching disabled`,
    );
    this.onChange();
  }

  ensureAgentContract(agent) {
    const check = checkAgentContract(agent);
    if (!check.ok) {
      this.markIncompatible(check.missing);
      return false;
    }
    return true;
  }

  rememberRoot(agent) {
    if (!isTopLevelAgent(agent)) return false;
    this.knownRoots.add(agent.id);
    return true;
  }

  handleAgentCreated(agent) {
    if (!agent) return;
    if (!this.rememberRoot(agent)) return;
    if (!this.ensureAgentContract(agent)) return;
    if (this.store.auto) this.ensureCapabilitiesForSession(agent.id);
    this.onChange(agent.id);
  }

  handleAgentDisposed(agent) {
    if (!agent?.id) return;
    this.cancelPrep(agent.id);
    this.knownRoots.delete(agent.id);
    this.selfApplied.delete(agent.id);
    this.lastDecisions.delete(agent.id);
    this.onChange(agent.id);
  }

  rememberMessage(message) {
    const id = message?.id;
    if (typeof id !== "string" || id === "") return true;
    if (this.seenMessageIds.has(id)) return false;
    this.seenMessageIds.add(id);
    this.seenMessageOrder.push(id);
    if (this.seenMessageOrder.length > MAX_TRACKED_MESSAGES) {
      const oldest = this.seenMessageOrder.shift();
      this.seenMessageIds.delete(oldest);
    }
    return true;
  }

  forgetMessage(message) {
    const id = message?.id;
    if (typeof id !== "string" || id === "") return;
    if (!this.seenMessageIds.delete(id)) return;
    const index = this.seenMessageOrder.indexOf(id);
    if (index >= 0) this.seenMessageOrder.splice(index, 1);
  }

  handleInboxEvent(agent, message) {
    if (!agent || !message || !isUserMessage(message)) return;
    if (!this.rememberRoot(agent)) return;
    if (!this.ensureAgentContract(agent)) return;
    // A root listener plus an optional agent-scoped bridge must not classify
    // the same insertion twice.
    if (!this.rememberMessage(message)) return;
    if (!this.store.auto || this.store.isPaused(agent.id)) return;
    if (agent.status !== "idle") return;

    const nextTurn = agent.inbox?.nextTurn;
    if (!Array.isArray(nextTurn) || nextTurn.length !== 1 || nextTurn[0]?.id !== message.id) return;

    const current = agent.model?.current?.();
    if (!current || typeof current.provider !== "string" || typeof current.model !== "string") return;

    // If the model-selection event ever stops arriving, the remembered
    // self-applied choice still lets us notice a later manual change.
    if (!this.reconcileSelfApplied(agent, current)) return;

    this.cancelPrep(agent.id);
    const { text, hasAttachments } = contentOf(message);
    const prep = this.startTurnPrep(agent, message, current, text, hasAttachments);
    this.turnPreps.set(agent.id, prep);
    this.onChange(agent.id);
  }

  handleInboxDiscarded(agent, message) {
    if (!agent?.id) return;
    this.forgetMessage(message);
    const prep = this.turnPreps.get(agent.id);
    if (!prep) return;
    if (prep.message === message || (prep.messageId !== undefined && prep.messageId === message?.id)) {
      this.dropPrep(agent.id);
    }
  }

  dropPrep(sessionId) {
    const prep = this.turnPreps.get(sessionId);
    if (!prep) return false;
    this.turnPreps.delete(sessionId);
    try {
      prep.controller.abort(new Error("auto-effort preparation dropped"));
    } catch {
      // An already-aborted signal is harmless.
    }
    this.onChange(sessionId);
    return true;
  }

  cancelPrep(sessionId) {
    const prep = this.turnPreps.get(sessionId);
    if (!prep) return;
    this.turnPreps.delete(sessionId);
    try {
      prep.controller.abort(new Error("auto-effort preparation cancelled"));
    } catch {
      // An already-aborted signal is harmless.
    }
  }

  /**
   * Start the async work as soon as the message is inserted, so capability
   * lookup and the judge request overlap with prompt assembly. The result is
   * consumed (or dropped) at the next first pre-step.
   */
  startTurnPrep(agent, message, route, text, hasAttachments) {
    const controller = new AbortController();
    const prep = {
      message,
      messageId: message?.id,
      routeKey: routeKey(route),
      controller,
      createdAt: Date.now(),
      promise: undefined,
    };
    prep.promise = this.prepareTurn(agent, route, text, hasAttachments, controller.signal).catch((error) => {
      this.ctx.logger?.warn?.(
        `auto-effort: preparation failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { kind: "error" };
    });
    return prep;
  }

  async prepareTurn(agent, route, text, hasAttachments, signal) {
    const key = routeKey(route);
    const lookup = await waitWithAbort(this.ensureRouteInfo(route), signal);
    if (lookup.aborted || signal.aborted) return { kind: "aborted" };
    const info = this.routeInfo.get(key);
    if (info?.status !== "ready") return { kind: "route-error" };
    if (!Array.isArray(info.efforts) || usableEfforts(info.efforts).length === 0) {
      return { kind: "unsupported" };
    }

    const planMode = this.readPlanModeActive(agent);
    const rule = classifyTask({ text, hasAttachments, planMode });
    if (planMode || rule.reason === "small-talk" || rule.reason === "empty" || String(text).trim() === "") {
      return { kind: "ready", decision: { router: "rule", difficulty: rule.difficulty, reason: rule.reason } };
    }

    if (typeof this.llm?.stream !== "function") {
      return {
        kind: "ready",
        decision: {
          router: "fallback",
          difficulty: rule.difficulty,
          reason: rule.reason,
          judgeError: "JUDGE_UNSUPPORTED",
        },
      };
    }

    try {
      const minimum = info.minimum;
      const judgeMaxTokens = minimum &&
        Number.isInteger(minimum.maxTokens) &&
        minimum.maxTokens > 0
        ? minimum.maxTokens
        : undefined;
      const verdict = await judgeTask({
        llm: this.llm,
        route: { provider: route.provider, model: route.model },
        efforts: info.efforts,
        sessionId: agent.session?.id ?? agent.id,
        text: clipText(text, JUDGE_TEXT_CHARS, "\n[truncated]"),
        context: recentContext(agent),
        hasAttachments,
        signal,
        timeoutMs: JUDGE_TIMEOUT_MS,
        maxTokens: judgeMaxTokens,
      });
      const policy = routeFromJudge(verdict);
      return {
        kind: "ready",
        decision: {
          router: "judge",
          difficulty: policy.difficulty,
          reason: "model-judge",
          complexity: verdict.complexity,
          steps: verdict.steps,
          stepCount: policy.stepCount,
          agentCount: policy.agentCount,
        },
      };
    } catch (error) {
      if (signal.aborted) return { kind: "aborted" };
      const judgeError = error && typeof error.code === "string" ? error.code : "JUDGE_FAILED";
      this.ctx.logger?.debug?.(
        `auto-effort: judge unavailable for ${agent.id} (${judgeError}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        kind: "ready",
        decision: {
          router: "fallback",
          difficulty: rule.difficulty,
          reason: rule.reason,
          judgeError,
        },
      };
    }
  }

  async handlePreStep(event, next) {
    const agent = event?.agent;
    if (!agent || !isTopLevelAgent(agent)) return next();
    if (event?.step !== 1) return next();
    const prep = this.turnPreps.get(agent.id);
    if (!prep) return next();

    const claimed = (Array.isArray(event.messages) ? event.messages : []).filter(
      (message) => message?.role === "user" && message?.source?.kind === "user",
    );
    const targetMessage = claimed.length === 1
      ? claimed[0]
      : undefined;
    const matches = targetMessage &&
      (targetMessage === prep.message || (prep.messageId !== undefined && targetMessage.id === prep.messageId));
    if (!matches) {
      this.dropPrep(agent.id);
      return next();
    }

    const signal = event.signal;
    const onAbort = () => prep.controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });

    let prepared;
    try {
      prepared = await prep.promise;
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }

    if (signal?.aborted) {
      this.dropPrep(agent.id);
      return next();
    }
    if (this.turnPreps.get(agent.id) !== prep) {
      return next();
    }
    if (this.disposed || this.contract.state !== "ready") {
      this.turnPreps.delete(agent.id);
      try {
        prep.controller.abort(new Error("auto-effort preparation dropped"));
      } catch {
        // An already-aborted signal is harmless.
      }
      if (!this.disposed) this.onChange(agent.id);
      return next();
    }
    if (!this.store.auto || this.store.isPaused(agent.id)) {
      this.dropPrep(agent.id);
      return next();
    }
    const current = agent.model?.current?.();
    if (!current || routeKey(current) !== prep.routeKey) {
      this.dropPrep(agent.id);
      return next();
    }
    if (prepared?.kind !== "ready") {
      if (prepared?.kind === "route-error") {
        this.turnPreps.delete(agent.id);
        this.recordSkipped(agent.id, "error");
      } else {
        if (prepared?.kind === "unsupported") {
          this.ctx.logger?.warn?.(
            `auto-effort: model ${current.provider}/${current.model} offers no usable reasoning level`,
          );
        }
        this.dropPrep(agent.id);
      }
      return next();
    }

    const info = this.routeInfo.get(prep.routeKey);
    if (info?.status !== "ready") {
      this.turnPreps.delete(agent.id);
      this.recordSkipped(agent.id, info?.status === "error" ? "error" : "loading");
      return next();
    }
    const efforts = info.efforts;
    if (!Array.isArray(efforts) || usableEfforts(efforts).length === 0) {
      this.ctx.logger?.warn?.(`auto-effort: model ${current.provider}/${current.model} offers no usable reasoning level`);
      this.dropPrep(agent.id);
      return next();
    }

    const decision = prepared.decision;
    const target = chooseEffort(efforts, decision.difficulty);
    if (!target) {
      this.dropPrep(agent.id);
      return next();
    }

    let applied = false;
    let failed = false;
    if (current.reasoningEffort !== target.id) {
      const selection = { provider: current.provider, model: current.model, reasoningEffort: target.id };
      this.selfApplied.set(agent.id, selection);
      try {
        agent.model.select(selection);
        applied = true;
        if (event.modelSelection && typeof event.modelSelection === "object") {
          // The loop captured this object before the pre-step waterfall. The
          // step's request reads it from the returned decision; mutating the
          // captured object makes the first request use the judged effort.
          event.modelSelection.reasoningEffort = target.id;
        } else {
          this.ctx.logger?.warn?.("auto-effort: pre-step carried no modelSelection; the new effort starts next step");
        }
      } catch (error) {
        this.selfApplied.delete(agent.id);
        failed = true;
        this.ctx.logger?.warn?.(
          `auto-effort: could not select ${target.id} for ${current.provider}/${current.model}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const last = {
      difficulty: decision.difficulty,
      reason: decision.reason,
      effortId: target.id,
      effortName: target.name,
      applied,
      failed,
      at: Date.now(),
    };
    if (decision.router === "judge") {
      last.router = "judge";
      last.complexity = decision.complexity;
      last.steps = decision.steps;
      last.stepCount = decision.stepCount;
      last.agentCount = decision.agentCount;
    } else if (decision.router === "fallback") {
      last.router = "fallback";
      last.judgeError = decision.judgeError;
    } else {
      last.router = "rule";
    }
    this.lastDecisions.set(agent.id, last);
    this.turnPreps.delete(agent.id);
    this.onChange(agent.id);

    this.ctx.logger?.debug?.(
      `auto-effort: ${agent.id} ${decision.difficulty} (${decision.reason}) -> ${target.id}${
        failed ? " (select failed)" : applied ? "" : " (already selected)"
      }`,
    );

    let finalDecision = await next();

    if (
      finalDecision &&
      finalDecision.kind !== "reject" &&
      Array.isArray(finalDecision.messages) &&
      finalDecision.messages.length > 0 &&
      decision.router === "judge" &&
      Array.isArray(decision.steps) &&
      decision.steps.length > 0
    ) {
      const notice = this.makePlanNotice(decision);
      finalDecision = {
        ...finalDecision,
        messages: [...finalDecision.messages, notice],
      };
    }
    return finalDecision;
  }

  makePlanNotice(decision) {
    const text = planNotice(
      { complexity: decision.complexity, steps: decision.steps },
      { difficulty: decision.difficulty, agentCount: decision.agentCount },
    );
    return {
      id: `auto-effort-plan-${randomUUID()}`,
      role: "user",
      content: [{ type: "text", text }],
      source: {
        kind: "auto-effort",
        form: "notice",
        summary: `自动思考：本轮 ${decision.stepCount} 步，建议子代理 ${decision.agentCount}`,
      },
    };
  }

  /**
   * Record a message that could not be classified because the route's model
   * capabilities were unavailable. The turn is left untouched.
   */
  recordSkipped(sessionId, reason) {
    this.lastDecisions.set(sessionId, { skipped: reason, at: Date.now() });
    this.onChange(sessionId);
    this.ctx.logger?.debug?.(
      `auto-effort: ${sessionId} skipped (${reason === "error" ? "route lookup failed" : "route not ready"})`,
    );
  }

  reconcileSelfApplied(agent, current) {
    const own = this.selfApplied.get(agent.id);
    if (!own) return true;
    this.selfApplied.delete(agent.id);
    if (sameSelection(own, current)) return true;
    if (this.store.auto && !this.store.isPaused(agent.id)) {
      this.cancelPrep(agent.id);
      this.store.pause(agent.id);
    }
    this.ctx.logger?.debug?.(`auto-effort: ${agent.id} selection changed without a model event; paused`);
    this.onChange(agent.id);
    return false;
  }

  handleAdaptersUpdated() {
    this.routeEpoch += 1;
    this.routeInfo.clear();
    this.routeLoads.clear();
    if (this.store.auto) {
      for (const agent of listTopLevelAgents(this.agents)) this.ensureCapabilitiesForSession(agent.id);
    }
    this.onChange();
  }

  handleTurnEnd(session, reason) {
    const prep = this.turnPreps.get(session.id);
    if (!prep) return;
    const agent = this.agents?.get?.(session.id);
    const nextTurn = agent?.inbox?.nextTurn;
    const stillPending = Array.isArray(nextTurn) &&
      nextTurn.some(
        (message) =>
          message === prep.message ||
          (prep.messageId !== undefined && message?.id === prep.messageId),
      );
    // A turn that ended without our pre-step consuming its prep leaves no
    // state to protect. A user Stop can land while prompt assembly is still
    // running, before our pre-step listener gets to attach; with keepInbox the
    // message stays queued, but the preparation belongs to the cancelled turn
    // and must not leak into a later wake.
    if (!stillPending || reason?.kind === "aborted") this.dropPrep(session.id);

    // A completed turn can leave a still-queued next-turn message for a later
    // wake, so only non-aborted reasons preserve its preparation.
  }

  handleSessionEvent(session, event) {
    if (!session?.id) return;
    if (event?.type === "turn/end") {
      this.handleTurnEnd(session, event.data?.reason);
      return;
    }
    if (event?.type !== MODEL_SELECTION_EVENT) return;
    const agent = this.agents.get(session.id);
    if (!agent) return;

    const selection = event.data;
    if (selection && typeof selection.provider === "string" && typeof selection.model === "string") {
      this.ensureRouteInfo(selection);
    }

    if (!this.knownRoots.has(agent.id)) {
      this.onChange(agent.id);
      return;
    }

    const own = this.selfApplied.get(agent.id);
    if (sameSelection(own, selection)) {
      this.selfApplied.delete(agent.id);
      this.onChange(agent.id);
      return;
    }
    this.selfApplied.delete(agent.id);

    if (this.store.auto && !this.store.isPaused(agent.id)) {
      // A model or effort change that this plugin did not make is the user's
      // choice. Preserve it for this session instead of fighting on next turn.
      this.cancelPrep(agent.id);
      this.store.pause(agent.id);
    }
    this.onChange(agent.id);
  }

  readPlanModeActive(agent) {
    for (const scope of [agent?.ctx, this.ctx]) {
      try {
        const service = scope?.get?.(PLAN_LOOKUPS.service);
        if (service && typeof service.get === "function") {
          const state = service.get(agent);
          if (state && typeof state.active === "boolean") {
            return state.pending === undefined ? state.active : state.pending === true;
          }
        }
      } catch {
        // Another preset may not mount a plan-mode service; keep looking.
      }
    }

    // The owning plan-mode service is not announced at the root context.
    // The registered `plan` projection is the ready-made fold of the same log.
    try {
      const registry = this.ctx.get?.(PLAN_LOOKUPS.registry) ?? this.ctx[PLAN_LOOKUPS.registry];
      const state = registry?.stateOf?.(agent.session, PLAN_LOOKUPS.projection);
      if (state && typeof state === "object") {
        const wanted = state.running?.wanted ?? state.wanted;
        if (wanted === true || wanted === false) return wanted;
        return state.active === true;
      }
    } catch {
      // Lower preference: treat unknown plan state as not planning.
    }
    return false;
  }

  ensureRouteInfo(route) {
    if (!route || typeof route.provider !== "string" || typeof route.model !== "string") return undefined;
    if (route.provider === "" || route.model === "") return undefined;
    const key = routeKey(route);
    const cached = this.routeInfo.get(key);
    if (cached?.status === "ready" || cached?.status === "loading") return this.routeLoads.get(key);
    if (cached?.status === "error" && Date.now() - cached.at < RETRY_AFTER_MS) return undefined;

    const epoch = this.routeEpoch;
    this.routeInfo.set(key, { status: "loading" });
    const controller = new AbortController();
    const lookup = new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const settle = (ok, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(value);
        else reject(value);
      };
      timer = setTimeout(() => {
        const error = new Error("model capability lookup timed out");
        settle(false, error);
        controller.abort(error);
      }, MODEL_INFO_TIMEOUT_MS);
      Promise.resolve()
        .then(() => this.llm.resolveModelInfo(route.provider, route.model, controller.signal))
        .then((info) => settle(true, info), (error) => settle(false, error));
    });
    const promise = lookup
      .then((info) => {
        if (this.disposed || epoch !== this.routeEpoch) return;
        this.routeInfo.set(key, {
          status: "ready",
          efforts: Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [],
          defaultEffort: info?.reasoning?.defaultEffort,
          minimum: info?.reasoning?.minimum,
        });
        this.routeLoads.delete(key);
        this.onChange();
      })
      .catch((error) => {
        if (this.disposed || epoch !== this.routeEpoch) return;
        this.routeInfo.set(key, { status: "error", at: Date.now() });
        this.routeLoads.delete(key);
        this.ctx.logger?.warn?.(
          `auto-effort: could not read reasoning levels for ${route.provider}/${route.model}: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.onChange();
      });
    this.routeLoads.set(key, promise);
    return promise;
  }

  ensureCapabilitiesForSession(sessionId) {
    if (this.contract.state !== "ready") return undefined;
    const agent = this.agents?.get?.(sessionId);
    const route = agent?.model?.current?.();
    if (!route) return undefined;
    return this.ensureRouteInfo(route);
  }

  viewFor(sessionId) {
    const agent = this.agents?.get?.(sessionId);
    const selection = agent?.model?.current?.();
    const info = selection ? this.routeInfo.get(routeKey(selection)) : undefined;
    return {
      auto: this.store.auto,
      paused: this.store.isPaused(sessionId),
      agentExists: Boolean(agent),
      managed: Boolean(agent) && this.knownRoots.has(sessionId),
      selection,
      routeInfo: info,
      lastDecision: this.lastDecisions.get(sessionId),
      judging: this.turnPreps.has(sessionId),
      storeError: this.store.lastError,
      contract: { state: this.contract.state, missing: [...this.contract.missing] },
    };
  }

  toggleAuto(sessionId) {
    const next = !this.store.auto;
    if (next && typeof sessionId === "string" && sessionId !== "") {
      // Turning auto on is an explicit request for the open chat too; clear a
      // previous manual takeover there, but leave other sessions untouched.
      this.store.resume(sessionId);
    }
    this.store.setAuto(next);
    if (!next) {
      for (const id of [...this.turnPreps.keys()]) this.cancelPrep(id);
    }
    if (next) {
      for (const agent of listTopLevelAgents(this.agents)) this.ensureCapabilitiesForSession(agent.id);
    }
    this.onChange();
    return next;
  }

  resumeSession(sessionId) {
    if (typeof sessionId !== "string" || sessionId === "" || !this.agents?.get?.(sessionId)) return false;
    if (!this.store.isPaused(sessionId)) return false;
    this.store.resume(sessionId);
    this.onChange(sessionId);
    return true;
  }
}
