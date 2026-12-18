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
const DEFAULT_JUDGE = { complexity: "normal", steps: ["分析问题", "完成修改"] };

function harness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "auto-effort-engine-"));
  const store = new StateStore(join(dir, "state.json"));
  if (options.auto !== false) store.setAuto(true);
  const listeners = new Map();
  let planActive = options.planActive === true;
  let messageSeq = 0;
  const warnings = [];
  const judgeRequests = [];
  const heldJudge = [];
  const heldModelInfo = [];
  let judgeItems = Array.isArray(options.judge)
    ? [...options.judge]
    : options.judge === undefined
      ? []
      : [options.judge];

  const emit = (name, ...args) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
  };

  let selection = {
    provider: "mock",
    model: "mock-model",
    reasoningEffort: options.initialEffort ?? "high",
  };

  const sessionLog = Array.isArray(options.history) ? [...options.history] : [];
  const session = {
    id: "session-1",
    header: options.subagent
      ? { origin: "subagent" }
      : options.delegationDepth
        ? { delegationDepth: 1 }
        : {},
    requestHeader: () => ({ config: { ...selection } }),
    log: sessionLog,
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

  const modelInfoFor = (model) => {
    if (options.unsupported) return { id: model, name: "Mock" };
    return {
      id: model,
      name: "Mock",
      reasoning: {
        efforts: options.efforts ?? EFFORTS,
        defaultEffort: "high",
        ...(options.minimum === undefined ? {} : { minimum: options.minimum }),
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
  if (options.noJudgeStream !== true) {
    const textOfJudge = (value) => {
      if (value instanceof Error) throw value;
      if (typeof value === "string") return value;
      return JSON.stringify(value);
    };
    const makeStream = (text) => (async function* () {
      yield { type: "text-delta", index: 0, text };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
    llm.stream = async (request) => {
      judgeRequests.push(request);
      if (options.deferJudge === true) {
        return await new Promise((resolve, reject) => {
          heldJudge.push({
            resolve: (value) => {
              try {
                resolve(makeStream(textOfJudge(value)));
              } catch (error) {
                reject(error);
              }
            },
            reject,
          });
        });
      }
      let value = judgeItems.length > 0 ? judgeItems.shift() : DEFAULT_JUDGE;
      if (typeof value === "function") value = value(request);
      if (value && typeof value.then === "function") value = await value;
      return makeStream(textOfJudge(value));
    };
  }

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
    logger: {
      warn: (...args) => warnings.push(args.join(" ")),
      debug: () => {},
      info: () => {},
    },
  };

  let changes = 0;
  const notifications = [];
  let engine;
  engine = new AutoEffortEngine(ctx, store, (sessionId) => {
    changes += 1;
    if (sessionId && engine) {
      notifications.push({ sessionId, judging: engine.viewFor(sessionId).judging });
    }
  });
  engine.start();

  const setPlanMode = (value) => {
    planActive = value;
  };
  const setCurrent = (value) => {
    selection = { ...value };
  };
  const current = () => ({ ...selection });
  const makeMessage = (text, extra = {}) => ({
    id: `message-${++messageSeq}`,
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text }, ...(extra.content ?? [])],
  });
  const insert = (text, extra = {}) => {
    const message = makeMessage(text, extra);
    agent.inbox.nextTurn = [message];
    emit("agent/inbox/inserted", { agent, message });
    return message;
  };
  const runPreStep = async (messages, stepOptions = {}) => {
    const captured = { ...selection };
    const event = {
      agent,
      messages,
      step: stepOptions.step ?? 1,
      turn: stepOptions.turn ?? 1,
      signal: (stepOptions.controller ?? new AbortController()).signal,
      modelSelection: captured,
    };
    let decision = { kind: "enter", messages };
    const next = typeof stepOptions.next === "function" ? stepOptions.next : async () => decision;
    for (const hook of [...(listeners.get("agent/pre-step") ?? [])]) {
      decision = await hook(event, next);
    }
    return { decision, event, captured };
  };
  const send = async (text, extra = {}) => {
    const message = insert(text, extra);
    const result = await runPreStep([message]);
    return { ...result, message };
  };
  const queue = (texts) => {
    const messages = texts.map((text) => makeMessage(text));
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
  const setJudge = (...items) => {
    judgeItems = [...items];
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
  const resolveJudge = async (value) => {
    await settle();
    for (const entry of heldJudge.splice(0)) entry.resolve(value);
    await settle();
  };

  return {
    agent,
    engine,
    store,
    session,
    insert,
    send,
    queue,
    runPreStep,
    current,
    changes: () => changes,
    notifications,
    setPlanMode,
    setCurrent,
    setStatus,
    setEfforts,
    setJudge,
    emitEvent,
    settle,
    heldModelInfo,
    heldJudge,
    judgeRequests,
    warnings,
    resolveCount: () => resolveCount,
    manual,
    releaseModelInfo,
    rejectModelInfo,
    resolveJudge,
    async warm() {
      await engine.ensureCapabilitiesForSession(agent.id);
    },
    dispose() {
      engine.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("judge verdicts map step counts to effort tiers while the model route stays fixed", async () => {
  const h = harness({
    initialEffort: "high",
    judge: [
      { complexity: "simple", steps: [] },
      { complexity: "normal", steps: ["分析", "修改"] },
      { complexity: "normal", steps: ["一", "二", "三", "四"] },
      { complexity: "complex", steps: ["1", "2", "3", "4", "5", "6", "7"] },
    ],
  });
  try {
    await h.warm();
    let sent = await h.send("第一个问题");
    assert.equal(h.current().reasoningEffort, "low");
    assert.equal(h.current().provider, "mock");
    assert.equal(h.current().model, "mock-model");
    assert.equal(h.engine.viewFor("session-1").lastDecision.router, "judge");
    assert.equal(h.engine.viewFor("session-1").lastDecision.stepCount, 0);
    assert.equal(h.engine.viewFor("session-1").lastDecision.agentCount, 0);
    assert.equal(sent.decision.messages.length, 1, "no plan note for zero steps");

    await h.send("第二个问题");
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.agentCount, 1);

    sent = await h.send("第三个问题");
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.agentCount, 2);
    const notice = sent.decision.messages.find((message) => message.source?.kind === "auto-effort");
    assert.ok(notice, "a plan note is injected");
    assert.match(notice.content[0].text, /"suggestedSubagents":2/);

    await h.send("第四个问题");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.engine.viewFor("session-1").lastDecision.agentCount, 3);
    assert.equal(h.current().provider, "mock");
    assert.equal(h.current().model, "mock-model");
  } finally {
    h.dispose();
  }
});

test("the judge uses the current route at its lowest effort and runs once per turn", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    const { message, event, decision } = await h.send("帮我修复这个 bug");
    assert.equal(h.judgeRequests.length, 1);
    assert.equal(h.judgeRequests[0].provider, "mock");
    assert.equal(h.judgeRequests[0].model, "mock-model");
    assert.equal(h.judgeRequests[0].reasoningEffort, "low");
    assert.match(h.judgeRequests[0].messages[0].content[0].text, /帮我修复这个 bug/);
    assert.equal(h.judgeRequests[0].purpose, "auto-effort-judge");
    assert.equal(event.modelSelection.reasoningEffort, "high");
    assert.equal(decision.messages.length, 2);

    await h.runPreStep([message], { step: 2, turn: 1 });
    assert.equal(h.judgeRequests.length, 1, "later steps keep the turn's one setting");
    assert.equal(h.current().reasoningEffort, "high");
  } finally {
    h.dispose();
  }
});

test("short follow-up context is included in the judge input", async () => {
  const history = [
    {
      type: "user/message",
      data: {
        id: "old-user",
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "刚才的报错是 X" }],
      },
    },
    {
      type: "assistant/message",
      data: {
        message: {
          id: "old-assistant",
          role: "assistant",
          source: { kind: "model" },
          content: [{ type: "text", text: "我来看看" }],
        },
      },
    },
  ];
  const h = harness({ initialEffort: "high", history });
  try {
    await h.warm();
    await h.send("那接下来怎么办？");
    assert.equal(h.judgeRequests.length, 1);
    const input = h.judgeRequests[0].messages[0].content[0].text;
    assert.match(input, /刚才的报错是 X/);
    assert.match(input, /我来看看/);
    assert.match(input, /那接下来怎么办/);
  } finally {
    h.dispose();
  }
});

test("greetings and plan mode do not call the judge", async () => {
  const h = harness({ initialEffort: "high", judge: [{ complexity: "simple", steps: [] }] });
  try {
    await h.warm();
    await h.send("你好");
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.judgeRequests.length, 0);

    h.setPlanMode(true);
    h.setCurrent({ provider: "mock", model: "mock-model", reasoningEffort: "high" });
    await h.send("请帮我制定计划");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.judgeRequests.length, 0);

    h.setPlanMode(false);
    h.setCurrent({ provider: "mock", model: "mock-model", reasoningEffort: "high" });
    await h.send("谢谢");
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.judgeRequests.length, 0);
  } finally {
    h.dispose();
  }
});

test("a failed or invalid judge falls back to the deterministic rules", async () => {
  const h = harness({
    initialEffort: "high",
    judge: ["not json", new Error("network down")],
  });
  try {
    await h.warm();
    let sent = await h.send("帮我修复这个 bug");
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.router, "fallback");
    assert.equal(h.engine.viewFor("session-1").lastDecision.judgeError, "JUDGE_PARSE");
    assert.equal(sent.decision.messages.length, 1, "fallback injects no plan");

    sent = await h.send("请帮我重构这个模块");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.engine.viewFor("session-1").lastDecision.router, "fallback");
    assert.equal(h.engine.viewFor("session-1").lastDecision.judgeError, "JUDGE_STREAM");
    assert.equal(sent.decision.messages.length, 1);
  } finally {
    h.dispose();
  }
});

test("auto off or an unsupported model leaves the selection untouched", async () => {
  const off = harness({ auto: false, initialEffort: "max", planActive: true });
  try {
    off.insert("你好");
    await off.runPreStep(off.agent.inbox.nextTurn);
    assert.equal(off.current().reasoningEffort, "max");
  } finally {
    off.dispose();
  }

  const unsupported = harness({ unsupported: true, initialEffort: "max", planActive: true });
  try {
    await unsupported.warm();
    await unsupported.send("你好");
    assert.equal(unsupported.current().reasoningEffort, "max");
  } finally {
    unsupported.dispose();
  }
});

test("an unsupported model does not spend a judge call", async () => {
  const h = harness({ unsupported: true, initialEffort: "max" });
  try {
    await h.warm();
    await h.send("帮我修复这个 bug");
    assert.equal(h.judgeRequests.length, 0);
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.engine.viewFor("session-1").judging, false);
    assert.equal(h.notifications.at(-1)?.judging, false);
  } finally {
    h.dispose();
  }
});

test("the plugin's own selection is not mistaken for a manual takeover", async () => {
  const h = harness({ initialEffort: "low" });
  try {
    await h.warm();
    const result = await h.send("帮我修复这个 bug");
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(result.captured.reasoningEffort, "high", "the current step sees the judged effort");
    assert.equal(h.store.isPaused("session-1"), false);
    const decision = h.engine.viewFor("session-1").lastDecision;
    assert.equal(decision.reason, "model-judge");
    assert.equal(decision.router, "judge");
    assert.equal(decision.stepCount, 2);
    const notice = result.decision.messages.find((message) => message.source?.kind === "auto-effort");
    assert.ok(notice);
    assert.match(notice.content[0].text, /<auto-effort-plan>/);
  } finally {
    h.dispose();
  }
});

test("a manual change pauses only that session and resume works", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    h.manual({ provider: "mock", model: "mock-model", reasoningEffort: "max" });
    assert.equal(h.store.isPaused("session-1"), true);
    await h.send("你好");
    assert.equal(h.current().reasoningEffort, "max");

    assert.equal(h.engine.resumeSession("session-1"), true);
    await h.send("你好");
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.store.isPaused("session-1"), false);
  } finally {
    h.dispose();
  }
});

test("busy sessions, queued batches, subagents and delegated sessions are left alone", async () => {
  const busy = harness({ status: "running" });
  try {
    await busy.warm();
    await busy.send("你好");
    assert.equal(busy.current().reasoningEffort, "high");
    assert.equal(busy.judgeRequests.length, 0);
  } finally {
    busy.dispose();
  }

  const queued = harness();
  try {
    await queued.warm();
    const messages = queued.queue(["你好", "谢谢"]);
    await queued.runPreStep(messages);
    assert.equal(queued.current().reasoningEffort, "high");
    assert.equal(queued.judgeRequests.length, 0);
  } finally {
    queued.dispose();
  }

  const child = harness({ subagent: true });
  try {
    await child.warm();
    await child.send("你好");
    assert.equal(child.current().reasoningEffort, "high");
  } finally {
    child.dispose();
  }

  const delegated = harness({ delegationDepth: true });
  try {
    await delegated.warm();
    await delegated.send("你好");
    assert.equal(delegated.current().reasoningEffort, "high");
  } finally {
    delegated.dispose();
  }
});

test("the legacy 0.2 agents.roots registry still works", async () => {
  const h = harness({ legacyRoots: true, initialEffort: "high" });
  try {
    await h.warm();
    await h.send("你好");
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

test("a missing engine method disables auto switching", () => {
  const h = harness({ breakLlm: true, initialEffort: "high" });
  try {
    assert.deepEqual(h.engine.viewFor("session-1").contract, {
      state: "incompatible",
      missing: ["ctx.llm.resolveModelInfo"],
    });
    h.insert("你好");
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
    h.insert("你好");
    assert.equal(h.current().reasoningEffort, "high");
    const contract = h.engine.viewFor("session-1").contract;
    assert.equal(contract.state, "incompatible");
    assert.ok(contract.missing.includes("agent.model.select"));
  } finally {
    h.dispose();
  }
});

test("the first pre-step waits for capability lookup before applying", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    const message = h.insert("你好");
    const step = h.runPreStep([message]);
    await h.settle();
    assert.equal(h.current().reasoningEffort, "high");
    await h.releaseModelInfo();
    await step;
    assert.equal(h.current().reasoningEffort, "off");
    assert.equal(h.engine.viewFor("session-1").lastDecision.reason, "small-talk");
  } finally {
    h.dispose();
  }
});

test("a failed capability lookup is visible and a later message can retry", async () => {
  const h = harness({
    initialEffort: "high",
    deferModelInfo: true,
    judge: [{ complexity: "simple", steps: [] }],
  });
  try {
    const message = h.insert("你好");
    const step = h.runPreStep([message]);
    await h.settle();
    await h.rejectModelInfo();
    await step;
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.skipped, "error");

    for (const info of h.engine.routeInfo.values()) info.at = 0;
    const retry = h.send("什么是 React？");
    await h.settle();
    await h.releaseModelInfo();
    await retry;
    assert.equal(h.current().reasoningEffort, "low");
    assert.equal(h.engine.viewFor("session-1").lastDecision.router, "judge");
  } finally {
    h.dispose();
  }
});

test("auto off, a manual takeover, or a route change drops pending work", async () => {
  const off = harness({ initialEffort: "high", deferJudge: true });
  try {
    await off.warm();
    off.insert("帮我修复这个 bug");
    await off.settle();
    assert.equal(off.heldJudge.length, 1);
    off.engine.toggleAuto("session-1");
    await off.resolveJudge({ complexity: "normal", steps: ["a", "b"] });
    await off.runPreStep(off.agent.inbox.nextTurn);
    assert.equal(off.current().reasoningEffort, "high");
  } finally {
    off.dispose();
  }

  const manual = harness({ initialEffort: "high", deferJudge: true });
  try {
    await manual.warm();
    manual.insert("帮我修复这个 bug");
    await manual.settle();
    manual.manual({ provider: "other", model: "other-model", reasoningEffort: "high" });
    await manual.resolveJudge({ complexity: "normal", steps: ["a", "b"] });
    await manual.runPreStep(manual.agent.inbox.nextTurn);
    assert.deepEqual(manual.current(), { provider: "other", model: "other-model", reasoningEffort: "high" });
    assert.equal(manual.store.isPaused("session-1"), true);
  } finally {
    manual.dispose();
  }
});

test("cancelling while the first pre-step already waits releases the turn", async () => {
  const off = harness({ initialEffort: "high", deferJudge: true });
  try {
    await off.warm();
    const message = off.insert("帮我修复这个 bug");
    const step = off.runPreStep([message]);
    await off.settle();
    assert.equal(off.heldJudge.length, 1);
    off.engine.toggleAuto("session-1");
    await step;
    assert.equal(off.current().reasoningEffort, "high");
    assert.equal(off.store.auto, false);
    await off.resolveJudge({ complexity: "normal", steps: ["a", "b"] });
  } finally {
    off.dispose();
  }

  const manual = harness({ initialEffort: "high", deferJudge: true });
  try {
    await manual.warm();
    const message = manual.insert("帮我修复这个 bug");
    const step = manual.runPreStep([message]);
    await manual.settle();
    manual.manual({ provider: "other", model: "other-model", reasoningEffort: "high" });
    await step;
    assert.deepEqual(manual.current(), { provider: "other", model: "other-model", reasoningEffort: "high" });
    assert.equal(manual.store.isPaused("session-1"), true);
    await manual.resolveJudge({ complexity: "normal", steps: ["a", "b"] });
  } finally {
    manual.dispose();
  }
});

test("stopping the engine drops pending work without applying it later", async () => {
  const h = harness({ initialEffort: "high", deferJudge: true });
  try {
    await h.warm();
    h.insert("帮我修复这个 bug");
    await h.settle();
    assert.equal(h.engine.turnPreps.size, 1);
    h.engine.stop();
    assert.equal(h.engine.turnPreps.size, 0);
    await h.resolveJudge({ complexity: "normal", steps: ["a", "b"] });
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
    assert.ok(h.resolveCount() >= 2);
  } finally {
    h.dispose();
  }
});

test("a stale capability result cannot overwrite a refreshed route", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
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
    await failed.send("帮我修复这个 bug");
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
    await noop.send("帮我修复这个 bug");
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
    await h.send("你好");
    assert.equal(h.current().reasoningEffort, "off");
    h.manual({ provider: "mock", model: "mock-model", reasoningEffort: "max" });
    assert.equal(h.store.isPaused("session-1"), false);

    await h.send("谢谢");
    assert.equal(h.current().reasoningEffort, "max");
    assert.equal(h.store.isPaused("session-1"), true);
  } finally {
    h.dispose();
  }
});

test("without a stream service the plugin falls back to the rules", async () => {
  const h = harness({ initialEffort: "high", noJudgeStream: true });
  try {
    await h.warm();
    await h.send("帮我修复这个 bug");
    assert.equal(h.current().reasoningEffort, "high");
    const decision = h.engine.viewFor("session-1").lastDecision;
    assert.equal(decision.router, "fallback");
    assert.equal(decision.judgeError, "JUDGE_UNSUPPORTED");
  } finally {
    h.dispose();
  }
});

test("aborting while capability lookup is pending releases the first pre-step", async () => {
  const h = harness({ initialEffort: "high", deferModelInfo: true });
  try {
    const message = h.insert("你好");
    const controller = new AbortController();
    const step = h.runPreStep([message], { controller });
    await h.settle();
    assert.equal(h.engine.viewFor("session-1").judging, true);
    controller.abort();
    await step;
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").judging, false);
    assert.equal(h.notifications.at(-1)?.judging, false);
    await h.releaseModelInfo();
  } finally {
    h.dispose();
  }
});

test("a replaced pending message with the same id is judged again", async () => {
  const h = harness({ initialEffort: "high", deferJudge: true });
  try {
    await h.warm();
    const first = h.insert("旧任务");
    await h.settle();
    assert.equal(h.heldJudge.length, 1);

    h.emitEvent("agent/inbox/discarded", { agent: h.agent, message: first });
    const edited = {
      ...first,
      content: [{ type: "text", text: "新的任务内容" }],
    };
    h.agent.inbox.nextTurn = [edited];
    h.emitEvent("agent/inbox/inserted", { agent: h.agent, message: edited });
    await h.settle();
    assert.equal(h.heldJudge.length, 2, "the edited message starts a new judge request");

    const step = h.runPreStep([edited]);
    await h.resolveJudge({ complexity: "normal", steps: ["a", "b"] });
    await step;
    assert.equal(h.judgeRequests.length, 2);
    assert.equal(h.engine.viewFor("session-1").lastDecision.router, "judge");
    assert.equal(h.current().reasoningEffort, "high");
  } finally {
    h.dispose();
  }
});

test("a turn ending before the plugin's pre-step drops the stale judging state", async () => {
  const h = harness({ initialEffort: "high" });
  try {
    await h.warm();
    h.insert("帮我修复这个 bug");
    await h.settle();
    assert.equal(h.engine.viewFor("session-1").judging, true);

    h.agent.inbox.nextTurn = [];
    h.emitEvent("session/event", h.session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    });
    assert.equal(h.engine.viewFor("session-1").judging, false);
    assert.equal(h.notifications.at(-1)?.judging, false);
  } finally {
    h.dispose();
  }
});

test("a Stop before the first pre-step cancels the judge even when keepInbox leaves the message queued", async () => {
  const h = harness({ initialEffort: "high", deferJudge: true });
  try {
    await h.warm();
    const message = h.insert("帮我修复这个 bug");
    await h.settle();
    assert.equal(h.engine.viewFor("session-1").judging, true);
    assert.equal(h.heldJudge.length, 1);
    assert.equal(h.agent.inbox.nextTurn[0], message);

    // Stop during systemPrompt.assemble: pre-step is never called, and
    // keepInbox puts the claimed message back into nextTurn.
    h.emitEvent("session/event", h.session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } },
    });

    assert.equal(h.engine.viewFor("session-1").judging, false);
    assert.equal(h.engine.turnPreps.size, 0);
    assert.equal(h.judgeRequests[0].signal?.aborted, true);
    assert.equal(h.notifications.at(-1)?.judging, false);
  } finally {
    h.dispose();
  }
});

test("a downstream pre-step that removes all messages gets no plan notice", async () => {
  const h = harness({ initialEffort: "low" });
  try {
    await h.warm();
    const message = h.insert("帮我修复这个 bug");
    const result = await h.runPreStep([message], {
      next: async () => ({ kind: "enter", messages: [] }),
    });
    assert.deepEqual(result.decision.messages, []);
    assert.equal(h.current().reasoningEffort, "high");
    assert.equal(h.engine.viewFor("session-1").lastDecision.router, "judge");
  } finally {
    h.dispose();
  }
});

test("the judge budget respects a route's minimum reasoning max tokens", async () => {
  const h = harness({
    initialEffort: "high",
    minimum: { effort: "high", maxTokens: 8192 },
  });
  try {
    await h.warm();
    await h.send("帮我修复这个 bug");
    assert.equal(h.judgeRequests.length, 1);
    assert.equal(h.judgeRequests[0].maxTokens, 8192);
  } finally {
    h.dispose();
  }
});
