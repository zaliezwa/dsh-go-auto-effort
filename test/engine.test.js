import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutoEffortEngine } from "../lib/engine.js";
import { StateStore } from "../lib/store.js";

const EFFORTS = [
  { id: "off", name: "Off" },
  { id: "low", name: "Low" },
  { id: "high", name: "High" },
  { id: "max", name: "Max" },
];

function harness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "auto-effort-engine-"));
  const store = new StateStore(join(dir, "state.json"));
  if (options.auto !== false) store.setAuto(true);
  const listeners = new Map();
  let planActive = options.planActive === true;
  let messageSeq = 0;

  const emit = (name, ...args) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
  };

  let selection = {
    provider: "mock",
    model: "mock-model",
    reasoningEffort: options.initialEffort ?? "high",
  };

  const session = {
    id: "session-1",
    header: options.subagent
      ? { origin: "subagent" }
      : options.delegationDepth
        ? { delegationDepth: 1 }
        : {},
    requestHeader: () => ({ config: { ...selection } }),
  };

  const planMode = { get: () => ({ active: planActive }) };
  const agent = {
    id: "session-1",
    status: options.status ?? "idle",
    session,
    inbox: { nextTurn: [], nextStep: [] },
    ctx: { get: (name) => (name === "planMode" ? planMode : undefined) },
    model: {
      current: () => ({ ...selection }),
      select(next) {
        if (options.failSelect === true) throw new Error("select failed");
        if (
          next.provider === selection.provider &&
          next.model === selection.model &&
          (next.reasoningEffort ?? undefined) === (selection.reasoningEffort ?? undefined)
        ) {
          return;
        }
        selection = {
          provider: next.provider,
          model: next.model,
          ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
        };
        if (options.suppressSelectionEvents !== true) {
          emit("session/event", session, { type: "model/selection", data: { ...selection } });
        }
      },
    },
  };

  const agentsService = options.legacyRoots
    ? {
        roots: () => [agent],
        get: (id) => (id === agent.id ? agent : undefined),
      }
    : {
        list: () => [agent],
        get: (id) => (id === agent.id ? agent : undefined),
      };

  const heldModelInfo = [];
  const modelInfoFor = (model) => {
    if (options.unsupported) return { id: model, name: "Mock" };
    return {
      id: model,
      name: "Mock",
      reasoning: {
        efforts: options.efforts ?? EFFORTS,
        defaultEffort: "high",
      },
    };
  };
  let resolveCount = 0;
  const llm = {
    resolveModelInfo(_provider, model) {
      resolveCount += 1;
      const info = modelInfoFor(model);
      if (options.deferModelInfo === true) {
        return new Promise((resolve, reject) => {
          heldModelInfo.push({ resolve: () => resolve(info), reject });
        });
      }
      return Promise.resolve(info);
    },
  };
  if (options.breakLlm === true) delete llm.resolveModelInfo;

  const ctx = {
    agents: agentsService,
    llm,
    get: () => undefined,
    on(name, listener) {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
    logger: { warn: () => {}, debug: () => {} },
  };

  let changes = 0;
  const engine = new AutoEffortEngine(ctx, store, () => {
    changes += 1;
  });
  engine.start();

  const setPlanMode = (value) => {
    planActive = value;
  };
  const setCurrent = (value) => {
    selection = { ...value };
  };
  const current = () => ({ ...selection });
  const send = (text, extra = {}) => {
    const message = {
      id: `message-${++messageSeq}`,
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text }, ...(extra.content ?? [])],
    };
    agent.inbox.nextTurn = [message];
    emit("agent/inbox/inserted", { agent, message });
    return message;
  };
  const queue = (texts) => {
    const messages = texts.map((text) => ({
      id: `message-${++messageSeq}`,
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text }],
    }));
    agent.inbox.nextTurn = messages;
    if (messages[0]) emit("agent/inbox/inserted", { agent, message: messages[0] });
    return messages;
  };
  const manual = (next) => agent.model.select(next);
  const setStatus = (value) => {
    agent.status = value;
  };
  const setEfforts = (value) => {
    options.efforts = value;
  };
  const emitEvent = (name, ...args) => emit(name, ...args);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const releaseModelInfo = async () => {
    await settle();
    for (const entry of heldModelInfo.splice(0)) entry.resolve();
    await settle();
  };
  const rejectModelInfo = async (message = "lookup failed") => {
    await settle();
    for (const entry of heldModelInfo.splice(0)) entry.reject(new Error(message));
    await settle();
  };

  return {
    agent,
    engine,
    store,
    send,
    queue,
    current,
    changes: () => changes,
    setPlanMode,
    setCurrent,
    setStatus,
    setEfforts,
    emitEvent,
    settle,
    heldModelInfo,
    resolveCount: () => resolveCount,
    manual,
    releaseModelInfo,
    rejectModelInfo,
    async warm() {
      await engine.ensureCapabilitiesForSession(agent.id);
    },
    dispose() {
      engine.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("plan mode selects max, a simple message low, and small talk off", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    h.setPlanMode(true);
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.store.isPaused("session-1"), false);

    h.setPlanMode(false);
    h.setCurrent({ provider: "mock", model: "mock-model", reasoningEffort: "high" });
    h.send("帮我翻译：hello");
    assert.equal(h.current().reasoningEffort, "low");
    assert.equal(h.store.isPaused("session-1"), false);

    h.send("谢谢！");
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.store.isPaused("session-1"), false);
  } finally {
    h.dispose();
  }
});

test("normal work uses high and never changes the model route", async () => {
  const h = harness({ initialEffort: "low" });
  try {
    await h.warm();
    h.send("帮我修复这个 bug");
    assert.deepEqual(h.current(), { provider: "mock", model: "mock-model", reasoningEffort: "high" });
  } finally {
    h.dispose();
  }
});

test("auto off or an unsupported model leaves the selection untouched", async () => {
  const off = harness({ auto: false, initialEffort: "max", planActive: true });
  try {
    await off.warm();
    off.send("你好");
    assert.equal(off.current().reasoningEffort, "max");
  } finally {
    off.dispose();
  }

  const unsupported = harness({ unsupported: true, initialEffort: "max", planActive: true });
  try {
    await unsupported.warm();
    unsupported.send("你好");
    assert.equal(unsupported.current().reasoningEffort, "max");
  } finally {
    unsupported.dispose();
  }
});

test("a manual model/effort change pauses only that session and resume works", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    h.manual({ provider: "mock", model: "mock-model", reasoningEffort: "max" });
    assert.equal(h.store.isPaused("session-1"), true);

    h.send("你好");
    assert.equal(h.current().reasoningEffort, "max");

    assert.equal(h.engine.resumeSession("session-1"), true);
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.store.isPaused("session-1"), false);
  } finally {
    h.dispose();
  }
});

test("the plugin's own selection is not mistaken for a manual takeover", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    h.send("请帮我规划一个系统迁移方案");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.store.isPaused("session-1"), false);
    assert.equal(h.engine.viewFor("session-1").lastDecision.reason, "complex-task");
  } finally {
    h.dispose();
  }
});

test("busy sessions, queued batches, and subagents are left alone", async () => {
  const busy = harness({ status: "running" });
  try {
    await busy.warm();
    busy.send("你好");
    assert.equal(busy.current().reasoningEffort, "high");
  } finally {
    busy.dispose();
  }

  const queued = harness();
  try {
    await queued.warm();
    queued.queue(["你好", "谢谢"]);
    assert.equal(queued.current().reasoningEffort, "high");
  } finally {
    queued.dispose();
  }

  const child = harness({ subagent: true });
  try {
    await child.warm();
    child.send("你好");
    assert.equal(child.current().reasoningEffort, "high");
  } finally {
    child.dispose();
  }

  const delegated = harness({ delegationDepth: true });
  try {
    await delegated.warm();
    delegated.send("你好");
    assert.equal(delegated.current().reasoningEffort, "high");
  } finally {
    delegated.dispose();
  }
});

test("the legacy 0.2 agents.roots registry still works", async () => {
  const h = harness({ legacyRoots: true, initialEffort: "high" });
  try {
    await h.warm();
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "off");
  } finally {
    h.dispose();
  }
});

test("turning auto on clears the current chat's pause and notifies the UI", async () => {
  const h = harness({ auto: false });
  try {
    await h.warm();
    h.store.pause("session-1");
    assert.equal(h.store.isPaused("session-1"), true);
    const before = h.changes();
    assert.equal(h.engine.toggleAuto("session-1"), true);
    assert.equal(h.store.auto, true);
    assert.equal(h.store.isPaused("session-1"), false);
    assert.ok(h.changes() > before);
  } finally {
    h.dispose();
  }
});

test("a missing engine method disables auto switching instead of failing silently", () => {
  const h = harness({ breakLlm: true, initialEffort: "high" });
  try {
    assert.deepEqual(h.engine.viewFor("session-1").contract, {
      state: "incompatible",
      missing: ["ctx.llm.resolveModelInfo"],
    });
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "high");
  } finally {
    h.dispose();
  }
});

test("a changed agent shape disables auto switching without throwing", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    delete h.agent.model.select;
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "high");
    const contract = h.engine.viewFor("session-1").contract;
    assert.equal(contract.state, "incompatible");
    assert.ok(contract.missing.includes("agent.model.select"));
  } finally {
    h.dispose();
  }
});

test("a message waiting for capability lookup is applied once it is ready", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "high");
    await h.releaseModelInfo();
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.engine.viewFor("session-1").lastDecision.reason, "small-talk");
    assert.equal(h.store.isPaused("session-1"), false);
  } finally {
    h.dispose();
  }
});

test("a late capability result never changes a turn that already started", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    h.send("你好");
    h.setStatus("running");
    await h.releaseModelInfo();
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.skipped, "loading");
    assert.equal(h.store.isPaused("session-1"), false);
  } finally {
    h.dispose();
  }
});

test("a failed capability lookup is visible and a later message can retry", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    h.send("你好");
    await h.rejectModelInfo();
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.skipped, "error");

    // Let the cached failure's retry throttle expire.
    for (const info of h.engine.routeInfo.values()) info.at = 0;
    h.send("什么是 React？");
    await h.releaseModelInfo();
    assert.equal(h.current().reasoningEffort, "low");
    assert.equal(h.engine.viewFor("session-1").lastDecision.reason, "simple-task");
  } finally {
    h.dispose();
  }
});

test("auto off, a manual takeover, or a route change drops pending work", async () => {
  const off = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    off.send("你好");
    off.engine.toggleAuto("session-1");
    await off.releaseModelInfo();
    assert.equal(off.current().reasoningEffort, "high");
  } finally {
    off.dispose();
  }

  const manual = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    manual.send("你好");
    manual.manual({ provider: "other", model: "other-model", reasoningEffort: "high" });
    await manual.releaseModelInfo();
    assert.deepEqual(manual.current(), { provider: "other", model: "other-model", reasoningEffort: "high" });
    assert.equal(manual.store.isPaused("session-1"), true);
  } finally {
    manual.dispose();
  }
});

test("stopping the engine drops pending work without applying it later", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    h.send("你好");
    h.engine.stop();
    assert.equal(h.engine.pendingDecisions.size, 0);
    await h.releaseModelInfo();
    assert.equal(h.current().reasoningEffort, "high");
  } finally {
    h.dispose();
  }
});

test("adapter updates refresh cached model capabilities", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    assert.deepEqual(
      h.engine.viewFor("session-1").routeInfo.efforts.map((effort) => effort.id),
      ["off", "low", "high", "max"],
    );
    h.setEfforts([
      { id: "off", name: "Off" },
      { id: "low", name: "Low" },
    ]);
    h.emitEvent("llm/adapters-updated");
    await h.settle();
    assert.deepEqual(
      h.engine.viewFor("session-1").routeInfo.efforts.map((effort) => effort.id),
      ["off", "low"],
    );
    assert.equal(h.resolveCount(), 2);
  } finally {
    h.dispose();
  }
});

test("a stale capability result cannot overwrite a refreshed route", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    h.send("你好");
    await h.settle();
    assert.equal(h.heldModelInfo.length, 1);
    h.setEfforts([
      { id: "off", name: "Off" },
      { id: "low", name: "Low" },
    ]);
    h.emitEvent("llm/adapters-updated");
    await h.settle();
    assert.equal(h.heldModelInfo.length, 2);
    h.heldModelInfo[1].resolve();
    await h.settle();
    h.heldModelInfo[0].resolve();
    await h.settle();
    assert.deepEqual(
      h.engine.viewFor("session-1").routeInfo.efforts.map((effort) => effort.id),
      ["off", "low"],
    );
  } finally {
    h.dispose();
  }
});

test("a failed effort selection is recorded separately from a no-op", async () => {
  const failed = harness({ initialEffort: "low", failSelect: true });
  try {
    await failed.warm();
    failed.send("帮我修复这个 bug");
    assert.equal(failed.current().reasoningEffort, "low");
    const decision = failed.engine.viewFor("session-1").lastDecision;
    assert.equal(decision.applied, false);
    assert.equal(decision.failed, true);
    assert.equal(failed.store.isPaused("session-1"), false);
  } finally {
    failed.dispose();
  }

  const noop = harness({ initialEffort: "high" });
  try {
    await noop.warm();
    noop.send("帮我修复这个 bug");
    const decision = noop.engine.viewFor("session-1").lastDecision;
    assert.equal(decision.applied, false);
    assert.equal(decision.failed, false);
  } finally {
    noop.dispose();
  }
});

test("a manual change still pauses auto when selection events stop arriving", async () => {
  const h = harness({ suppressSelectionEvents: true, initialEffort: "high" });
  try {
    await h.warm();
    h.send("你好");
    assert.equal(h.current().reasoningEffort, "off");
    h.manual({ provider: "mock", model: "mock-model", reasoningEffort: "max" });
    assert.equal(h.store.isPaused("session-1"), false);

    h.send("谢谢");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.store.isPaused("session-1"), true);
  } finally {
    h.dispose();
  }
});
