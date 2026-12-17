import {
  checkAgentContract,
  checkEngineContract,
  ENGINE_EVENTS,
  listTopLevelAgents,
  MODEL_SELECTION_EVENT,
  PLAN_LOOKUPS,
} from "./compat.js";
import { classifyTask } from "./classify.js";
import { chooseEffort, usableEfforts } from "./levels.js";

const ROUTE_SEP = "\u0000";
const RETRY_AFTER_MS = 15_000;
const MAX_TRACKED_MESSAGES = 200;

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

/**
 * Bridges the dsh-go native UI to the running DSH engine.
 *
 * The decision itself is synchronous: the engine wakes an agent immediately
 * after an inbox insertion, and the step's model selection is frozen at its
 * next pre-step. Capability lookup is therefore prefetched; a message that
 * arrives while the lookup is in flight is remembered and applied only if the
 * session is still idle when the lookup resolves.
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
    this.pendingDecisions = new Map();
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
    if (!this.listen(ENGINE_EVENTS.sessionEvent, (session, event) => this.handleSessionEvent(session, event))) return;
    if (!this.listen(ENGINE_EVENTS.llmAdaptersUpdated, () => this.handleAdaptersUpdated())) return;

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
    this.pendingDecisions.clear();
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

  markIncompatible(missing, error) {
    if (this.contract.state === "incompatible") return;
    const names = Array.isArray(missing) ? missing : [String(missing)];
    this.pendingDecisions.clear();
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

  isRoot(agent) {
    if (!agent) return false;
    return listTopLevelAgents(this.agents).includes(agent);
  }

  rememberRoot(agent) {
    if (!this.isRoot(agent)) return false;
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
    this.knownRoots.delete(agent.id);
    this.selfApplied.delete(agent.id);
    this.lastDecisions.delete(agent.id);
    this.pendingDecisions.delete(agent.id);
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

    const key = routeKey(current);
    const info = this.routeInfo.get(key);
    if (info?.status === "ready") {
      this.applyClassification(agent, message, current, info);
      return;
    }
    this.pendingDecisions.set(agent.id, { message, routeKey: key });
    const loading = this.ensureRouteInfo(current);
    if (loading === undefined) {
      // Cached lookup failure: no new lookup will run for this message.
      this.pendingDecisions.delete(agent.id);
      this.recordSkipped(agent.id, "error");
    }
  }

  /**
   * Record a message that arrived while the model capabilities were loading
   * but could no longer be changed safely when the lookup finished.
   */
  recordSkipped(sessionId, reason) {
    this.lastDecisions.set(sessionId, { skipped: reason, at: Date.now() });
    this.onChange(sessionId);
    this.ctx.logger?.debug?.(
      `auto-effort: ${sessionId} skipped (${reason === "error" ? "route lookup failed" : "route not ready"})`,
    );
  }

  /**
   * Apply remembered messages once their route's capabilities are ready. A
   * message is dropped if the turn has started, the user took over, or the
   * route changed; a late lookup must never change an in-flight turn.
   */
  applyPendingDecisions(key) {
    if (this.contract.state !== "ready") return;
    for (const [sessionId, pending] of [...this.pendingDecisions]) {
      if (pending.routeKey !== key) continue;
      this.pendingDecisions.delete(sessionId);
      const agent = this.agents.get(sessionId);
      if (!agent) continue;
      if (!this.store.auto || this.store.isPaused(sessionId)) continue;
      const current = agent.model?.current?.();
      if (!current || routeKey(current) !== key) continue;
      const nextTurn = agent.inbox?.nextTurn;
      if (
        agent.status !== "idle" ||
        !Array.isArray(nextTurn) ||
        nextTurn.length !== 1 ||
        nextTurn[0]?.id !== pending.message.id
      ) {
        this.recordSkipped(sessionId, "loading");
        continue;
      }
      const info = this.routeInfo.get(key);
      if (info?.status !== "ready") continue;
      this.applyClassification(agent, pending.message, current, info);
    }
  }

  /**
   * A failed lookup must not silently consume the pending message. Record a
   * visible skip when the session was still eligible to be adjusted.
   */
  failPendingDecisions(key) {
    if (this.contract.state !== "ready") return;
    for (const [sessionId, pending] of [...this.pendingDecisions]) {
      if (pending.routeKey !== key) continue;
      this.pendingDecisions.delete(sessionId);
      if (!this.store.auto || this.store.isPaused(sessionId)) continue;
      const agent = this.agents.get(sessionId);
      const current = agent?.model?.current?.();
      if (!agent || !current || routeKey(current) !== key) continue;
      this.recordSkipped(sessionId, "error");
    }
  }

  reconcileSelfApplied(agent, current) {
    const own = this.selfApplied.get(agent.id);
    if (!own) return true;
    this.selfApplied.delete(agent.id);
    if (sameSelection(own, current)) return true;
    if (this.store.auto && !this.store.isPaused(agent.id)) {
      this.pendingDecisions.delete(agent.id);
      this.store.pause(agent.id);
    }
    this.ctx.logger?.debug?.(`auto-effort: ${agent.id} selection changed without a model event; paused`);
    this.onChange(agent.id);
    return false;
  }

  applyClassification(agent, message, current, info) {
    const efforts = info.efforts;
    if (!Array.isArray(efforts) || usableEfforts(efforts).length === 0) {
      this.ctx.logger?.warn?.(`auto-effort: model ${current.provider}/${current.model} offers no usable reasoning level`);
      return;
    }

    const { text, hasAttachments } = contentOf(message);
    const decision = classifyTask({
      text,
      hasAttachments,
      planMode: this.readPlanModeActive(agent),
    });
    const target = chooseEffort(efforts, decision.difficulty);
    if (!target) return;

    const result = {
      difficulty: decision.difficulty,
      reason: decision.reason,
      effortId: target.id,
      effortName: target.name,
      applied: false,
      failed: false,
      at: Date.now(),
    };

    if (current.reasoningEffort !== target.id) {
      const selection = { provider: current.provider, model: current.model, reasoningEffort: target.id };
      this.selfApplied.set(agent.id, selection);
      try {
        agent.model.select(selection);
        result.applied = true;
      } catch (error) {
        this.selfApplied.delete(agent.id);
        result.failed = true;
        this.ctx.logger?.warn?.(
          `auto-effort: could not select ${target.id} for ${current.provider}/${current.model}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    this.lastDecisions.set(agent.id, result);
    this.onChange(agent.id);
    this.ctx.logger?.debug?.(
      `auto-effort: ${agent.id} ${decision.difficulty} (${decision.reason}) -> ${target.id}${
        result.failed ? " (select failed)" : result.applied ? "" : " (already selected)"
      }`,
    );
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

  handleSessionEvent(session, event) {
    if (event?.type !== MODEL_SELECTION_EVENT || !session?.id) return;
    const agent = this.agents.get(session.id);
    if (!agent) return;

    const selection = event.data;
    if (selection && typeof selection.provider === "string" && typeof selection.model === "string") {
      this.ensureRouteInfo(selection);
    }

    const pending = this.pendingDecisions.get(agent.id);
    if (pending) {
      const selectedKey =
        selection && typeof selection.provider === "string" && typeof selection.model === "string"
          ? routeKey(selection)
          : undefined;
      if (selectedKey !== pending.routeKey) this.pendingDecisions.delete(agent.id);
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
      this.pendingDecisions.delete(agent.id);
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
    const promise = Promise.resolve()
      .then(() => this.llm.resolveModelInfo(route.provider, route.model))
      .then((info) => {
        if (this.disposed || epoch !== this.routeEpoch) return;
        this.routeInfo.set(key, {
          status: "ready",
          efforts: Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [],
          defaultEffort: info?.reasoning?.defaultEffort,
        });
        this.routeLoads.delete(key);
        try {
          this.applyPendingDecisions(key);
        } catch (error) {
          this.markIncompatible(["pending decision"], error);
        }
        this.onChange();
      })
      .catch((error) => {
        if (this.disposed || epoch !== this.routeEpoch) return;
        this.routeInfo.set(key, { status: "error", at: Date.now() });
        this.routeLoads.delete(key);
        try {
          this.failPendingDecisions(key);
        } catch (pendingError) {
          this.markIncompatible(["pending decision"], pendingError);
        }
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
    if (!next) this.pendingDecisions.clear();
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
