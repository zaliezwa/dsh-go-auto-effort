import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerUi } from "../lib/panel.js";
import { StateStore } from "../lib/store.js";

function registered(shared) {
  let stripText;
  let panelData;
  const ctx = {
    dshGo: {
      strip(_id, handler) {
        handler({ sessionId: "session-1" }, (view) => {
          stripText = view.text;
        }, { locale: "zh-CN" });
        return () => {};
      },
      panel(_id, config) {
        config.data({ sessionId: "session-1" }, (data) => {
          panelData = data;
        }, { locale: "zh-CN" });
      },
    },
  };
  registerUi(ctx, shared);
  return { stripText: () => stripText, panelData: () => panelData };
}

function view(contract) {
  return {
    auto: true,
    paused: false,
    agentExists: true,
    managed: true,
    selection: { provider: "mock", model: "mock-model", reasoningEffort: "high" },
    routeInfo: {
      status: "ready",
      efforts: [{ id: "off", name: "Off" }, { id: "high", name: "High" }],
      defaultEffort: "high",
    },
    lastDecision: undefined,
    judging: false,
    storeError: "",
    contract,
  };
}

function makeShared(engineView) {
  const dir = mkdtempSync(join(tmpdir(), "auto-effort-panel-"));
  const store = new StateStore(join(dir, "state.json"));
  store.setAuto(true);
  const shared = {
    store,
    engine: engineView === undefined ? null : {
      viewFor: () => engineView,
      ensureCapabilitiesForSession() {},
    },
    subscriptions: new Set(),
    notify() {},
  };
  return { shared, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the panel shows the engine interface check as passed", () => {
  const { shared, cleanup } = makeShared(view({ state: "ready", missing: [] }));
  try {
    const ui = registered(shared);
    assert.equal(ui.stripText(), "思考：自动·高");
    assert.equal(ui.panelData().compatLine, "接口自检：通过");
    assert.equal(ui.panelData().sessionLine, "本会话：下一轮自动选择");
  } finally {
    cleanup();
  }
});

test("an incompatible engine is visible and disables the status", () => {
  const { shared, cleanup } = makeShared(
    view({ state: "incompatible", missing: ["agent.model.select"] }),
  );
  try {
    const ui = registered(shared);
    assert.equal(ui.stripText(), "思考：接口不兼容");
    assert.equal(ui.panelData().compatLine, "接口自检：未通过，自动切档已停用");
    assert.match(ui.panelData().sessionLine, /接口不兼容/);
    assert.match(ui.panelData().hintLine, /agent\.model\.select/);
  } finally {
    cleanup();
  }
});

test("a missing engine service leaves the panel readable", () => {
  const { shared, cleanup } = makeShared(undefined);
  try {
    const ui = registered(shared);
    assert.equal(ui.stripText(), "思考：自动");
    assert.equal(ui.panelData().compatLine, "接口自检：引擎尚未就绪");
    assert.equal(ui.panelData().sessionLine, "本会话：对话尚未加载");
    assert.equal(ui.panelData().levelLine, "当前思考档位：未知");
  } finally {
    cleanup();
  }
});

test("the panel reports a decision skipped while capabilities were loading", () => {
  const engineView = view({ state: "ready", missing: [] });
  engineView.lastDecision = { skipped: "loading", at: 1 };
  const { shared, cleanup } = makeShared(engineView);
  try {
    const ui = registered(shared);
    assert.equal(ui.panelData().lastLine, "最近判断：档位读取中，本轮未调整");
  } finally {
    cleanup();
  }
});

test("the panel reports a decision skipped after a capability lookup failure", () => {
  const engineView = view({ state: "ready", missing: [] });
  engineView.lastDecision = { skipped: "error", at: 1 };
  const { shared, cleanup } = makeShared(engineView);
  try {
    const ui = registered(shared);
    assert.equal(ui.panelData().lastLine, "最近判断：档位读取失败，本轮未调整");
  } finally {
    cleanup();
  }
});

test("the panel distinguishes a failed switch from a no-op", () => {
  const failedView = view({ state: "ready", missing: [] });
  failedView.lastDecision = {
    reason: "normal-task",
    effortId: "high",
    effortName: "High",
    applied: false,
    failed: true,
    at: 1,
  };
  const failed = makeShared(failedView);
  try {
    const ui = registered(failed.shared);
    assert.equal(ui.panelData().lastLine, "最近判断：普通任务 → 高（切换失败）");
  } finally {
    failed.cleanup();
  }

  const noopView = view({ state: "ready", missing: [] });
  noopView.lastDecision = {
    reason: "normal-task",
    effortId: "high",
    effortName: "High",
    applied: false,
    failed: false,
    at: 1,
  };
  const noop = makeShared(noopView);
  try {
    const ui = registered(noop.shared);
    assert.equal(ui.panelData().lastLine, "最近判断：普通任务 → 高（无需切换）");
  } finally {
    noop.cleanup();
  }
});

test("the panel shows the judge's step count and helper-agent suggestion", () => {
  const engineView = view({ state: "ready", missing: [] });
  engineView.lastDecision = {
    reason: "model-judge",
    effortId: "high",
    effortName: "High",
    applied: true,
    failed: false,
    router: "judge",
    stepCount: 3,
    agentCount: 1,
    at: 1,
  };
  const { shared, cleanup } = makeShared(engineView);
  try {
    const ui = registered(shared);
    assert.equal(ui.panelData().lastLine, "最近判断：模型判断 → 高 · 3 步 · 建议子代理 1");
  } finally {
    cleanup();
  }
});

test("the panel marks a fallback decision and a judge in progress", () => {
  const engineView = view({ state: "ready", missing: [] });
  engineView.lastDecision = {
    reason: "normal-task",
    effortId: "high",
    effortName: "High",
    applied: true,
    failed: false,
    router: "fallback",
    judgeError: "JUDGE_TIMEOUT",
    at: 1,
  };
  const { shared, cleanup } = makeShared(engineView);
  try {
    const ui = registered(shared);
    assert.equal(ui.panelData().lastLine, "最近判断：普通任务 → 高 · 判断失败，已按规则兜底");

    engineView.judging = true;
    const judgingUi = registered(shared);
    assert.equal(judgingUi.panelData().sessionLine, "本会话：正在判断本轮…");
    assert.equal(judgingUi.stripText(), "思考：自动·判断中");
  } finally {
    cleanup();
  }
});
