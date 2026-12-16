import { reasonLabels } from "./classify.js";
import { usableEfforts } from "./levels.js";

const STRIP_ID = "auto-effort-strip";
const PANEL_ID = "auto-effort";

const LEVEL_ZH = {
  off: "不思考",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "更高",
  max: "最高",
};

const UI = {
  zh: {
    modeOn: "自动思考：已开启",
    modeOff: "自动思考：已关闭",
    compatReady: "接口自检：通过",
    compatChecking: "接口自检：检查中",
    compatFailed: "接口自检：未通过，自动切档已停用",
    compatUnavailable: "接口自检：引擎尚未就绪",
    compatHint: (list) =>
      list === ""
        ? "引擎接口已变化，自动切档已停用；需要适配插件后才能恢复。"
        : `缺少接口：${list}。自动切档已停用，需要适配插件后才能恢复。`,
    sessionIncompatible: "本会话：接口不兼容，自动已停用",
    sessionNone: "当前未选择对话",
    sessionOff: "本会话：自动已关闭",
    sessionNotLoaded: "本会话：对话尚未加载",
    sessionManual: "本会话：手动优先",
    sessionUnmanaged: "本会话：不干预子代理",
    sessionAuto: "本会话：下一轮自动选择",
    sessionUnsupported: "本会话：不支持思考档位",
    sessionLoading: "本会话：正在读取档位",
    sessionFailed: "本会话：档位读取失败",
    supportNoSession: "模型档位：打开一个对话后查看",
    supportNoAgent: "模型档位：对话尚未加载",
    supportNoModel: "模型档位：当前没有可用模型",
    supportLoading: "模型档位：正在读取…",
    supportFailed: "模型档位：读取失败",
    supportUnsupported: "模型档位：当前模型不提供思考档位",
    supportLevels: (list) => `模型档位：${list}`,
    currentLevel: (name) => `当前思考档位：${name}`,
    currentLevelDefault: "当前思考档位：默认",
    lastWaiting: "最近判断：等待下一轮消息",
    lastDecision: (reason, name, applied, failed) =>
      `最近判断：${reason} → ${name}${applied ? "" : failed ? "（切换失败）" : "（无需切换）"}`,
    lastSkippedLoading: "最近判断：档位读取中，本轮未调整",
    lastSkippedError: "最近判断：档位读取失败，本轮未调整",
    hint: "自动只改本会话的思考档位，不改模型；在 App 中手动选档后，本会话会暂停自动，直到恢复。只处理空闲对话的下一条消息。",
    saveFailed: "状态保存失败，重启后设置可能丢失。",
    toggle: "切换自动",
    resume: "恢复本会话",
    engineNotReady: "引擎尚未就绪",
    toggledOn: "已开启自动思考",
    toggledOff: "已关闭自动思考",
    resumeNoSession: "请先打开一个对话",
    resumeAutoOff: "请先开启自动思考",
    resumeNotPaused: "本会话没有被手动接管",
    resumed: "已恢复本会话的自动思考",
    stripOff: "思考：自动关",
    stripManual: "思考：手动优先",
    stripUnsupported: "思考：不支持",
    stripReading: "思考：自动·读取中",
    stripUnknown: "思考：档位未知",
    stripAuto: (name) => `思考：自动·${name}`,
    stripAutoOnly: "思考：自动",
    stripUnmanaged: "思考：不干预",
    stripIncompatible: "思考：接口不兼容",
    stripChecking: "思考：检查中",
  },
  en: {
    modeOn: "Auto effort: on",
    modeOff: "Auto effort: off",
    compatReady: "Interface check: passed",
    compatChecking: "Interface check: running",
    compatFailed: "Interface check: failed; auto switching is off",
    compatUnavailable: "Interface check: engine not ready",
    compatHint: (list) =>
      list === ""
        ? "The engine interface changed, so auto switching is off. The plugin needs adapting."
        : `Missing interface: ${list}. Auto switching is off; the plugin needs adapting.`,
    sessionIncompatible: "This chat: interface incompatible; auto is off",
    sessionNone: "No chat selected",
    sessionOff: "This chat: auto is off",
    sessionNotLoaded: "This chat: not loaded yet",
    sessionManual: "This chat: manual",
    sessionUnmanaged: "This chat: subagents are left alone",
    sessionAuto: "This chat: auto on the next turn",
    sessionUnsupported: "This chat: no reasoning levels",
    sessionLoading: "This chat: reading levels",
    sessionFailed: "This chat: could not read levels",
    supportNoSession: "Model levels: open a chat to inspect",
    supportNoAgent: "Model levels: chat not loaded yet",
    supportNoModel: "Model levels: no model available",
    supportLoading: "Model levels: reading…",
    supportFailed: "Model levels: lookup failed",
    supportUnsupported: "Model levels: this model offers none",
    supportLevels: (list) => `Model levels: ${list}`,
    currentLevel: (name) => `Current thinking effort: ${name}`,
    currentLevelDefault: "Current thinking effort: default",
    lastWaiting: "Last decision: waiting for the next message",
    lastDecision: (reason, name, applied, failed) =>
      `Last decision: ${reason} → ${name}${applied ? "" : failed ? " (switch failed)" : " (already set)"}`,
    lastSkippedLoading: "Last decision: levels were still loading; this turn was not changed",
    lastSkippedError: "Last decision: could not read levels; this turn was not changed",
    hint: "Auto changes only this chat's reasoning effort, never its model. Choosing a level manually pauses auto for this chat until you resume it. Only the next message of an idle chat is handled.",
    saveFailed: "Could not save settings; they may be lost after a restart.",
    toggle: "Toggle auto",
    resume: "Resume chat",
    engineNotReady: "The engine is not ready",
    toggledOn: "Auto effort enabled",
    toggledOff: "Auto effort disabled",
    resumeNoSession: "Open a chat first",
    resumeAutoOff: "Turn auto effort on first",
    resumeNotPaused: "This chat is not paused",
    resumed: "Auto effort resumed for this chat",
    stripOff: "Thinking: off",
    stripManual: "Thinking: manual",
    stripUnsupported: "Thinking: unsupported",
    stripReading: "Thinking: auto·reading",
    stripUnknown: "Thinking: unknown",
    stripAuto: (name) => `Thinking: auto·${name}`,
    stripAutoOnly: "Thinking: auto",
    stripUnmanaged: "Thinking: untouched",
    stripIncompatible: "Thinking: incompatible",
    stripChecking: "Thinking: checking",
  },
};

function language(caps) {
  return String(caps?.locale ?? "").toLowerCase().startsWith("en") ? "en" : "zh";
}

function words(caps) {
  return UI[language(caps)];
}

function localized(entry, languageCode) {
  return entry ? entry[languageCode] ?? entry.zh : "";
}

function clip(text) {
  return [...text].slice(0, 24).join("");
}

function levelLabel(id, name, languageCode, efforts) {
  if (typeof id !== "string" || id === "") {
    if (typeof name === "string" && name !== "") return name;
    return languageCode === "zh" ? "默认" : "default";
  }
  if (languageCode === "zh" && LEVEL_ZH[id.toLowerCase()]) return LEVEL_ZH[id.toLowerCase()];
  const providerName = efforts?.find((effort) => effort?.id === id)?.name;
  return providerName || name || id;
}

function capabilities(routeInfo, languageCode) {
  if (!routeInfo) return { state: "loading" };
  if (routeInfo.status === "ready") {
    const levels = usableEfforts(routeInfo.efforts);
    if (levels.length === 0) return { state: "unsupported" };
    return {
      state: "ready",
      list: levels.map((effort) => levelLabel(effort.id, effort.name, languageCode, routeInfo.efforts)).join(" / "),
    };
  }
  if (routeInfo.status === "error") return { state: "error" };
  return { state: "loading" };
}

function currentLevelName(view, languageCode) {
  const selection = view.selection;
  if (!selection) return undefined;
  const info = view.routeInfo;
  const id = selection.reasoningEffort ?? (info?.status === "ready" ? info.defaultEffort : undefined);
  if (!id) return undefined;
  return levelLabel(id, undefined, languageCode, info?.efforts);
}

function viewState(shared, sessionId) {
  const engine = shared.engine;
  const store = shared.store;
  const view = engine?.viewFor(sessionId) ?? {
    auto: store.auto,
    paused: sessionId ? store.isPaused(sessionId) : false,
    agentExists: false,
    managed: false,
    selection: undefined,
    routeInfo: undefined,
    lastDecision: undefined,
    storeError: store.lastError,
    contract: undefined,
  };
  return { engine, store, view };
}

function ensureCapabilities(shared, sessionId) {
  if (!sessionId || !shared.engine) return;
  try {
    void shared.engine.ensureCapabilitiesForSession(sessionId);
  } catch {
    // The panel is still readable when capability lookup is unavailable.
  }
}

function sessionSummary(shared, sessionId, languageCode, ui) {
  const { engine, view } = viewState(shared, sessionId);
  if (!sessionId) return ui.sessionNone;
  if (!shared.store.auto) return ui.sessionOff;
  if (!engine) return ui.sessionNotLoaded;
  if (view.contract?.state === "incompatible") return ui.sessionIncompatible;
  if (!view.agentExists) return ui.sessionNotLoaded;
  if (!view.managed) return ui.sessionUnmanaged;
  if (view.paused) return ui.sessionManual;
  if (!view.selection) return ui.sessionNotLoaded;
  const cap = capabilities(view.routeInfo, languageCode);
  if (cap.state === "ready") return ui.sessionAuto;
  if (cap.state === "loading") return ui.sessionLoading;
  if (cap.state === "unsupported") return ui.sessionUnsupported;
  return ui.sessionFailed;
}

function panelData(shared, sessionId, languageCode) {
  const { engine, store, view } = viewState(shared, sessionId);
  const ui = UI[languageCode];
  const cap = capabilities(view.routeInfo, languageCode);
  const compatState = view.contract?.state;

  let compatLine;
  if (compatState === "ready") compatLine = ui.compatReady;
  else if (compatState === "incompatible") compatLine = ui.compatFailed;
  else if (compatState === "checking") compatLine = ui.compatChecking;
  else compatLine = ui.compatUnavailable;

  let supportLine;
  if (!sessionId) supportLine = ui.supportNoSession;
  else if (!engine) supportLine = ui.supportNoAgent;
  else if (!view.agentExists) supportLine = ui.supportNoAgent;
  else if (!view.selection) supportLine = ui.supportNoModel;
  else if (cap.state === "ready") supportLine = ui.supportLevels(cap.list);
  else if (cap.state === "loading") supportLine = ui.supportLoading;
  else if (cap.state === "unsupported") supportLine = ui.supportUnsupported;
  else supportLine = ui.supportFailed;

  const currentName = currentLevelName(view, languageCode);
  const levelLine = currentName === undefined
    ? (sessionId ? ui.currentLevelDefault : "")
    : ui.currentLevel(currentName);

  const last = view.lastDecision;
  const lastLine = last?.skipped
    ? (last.skipped === "error" ? ui.lastSkippedError : ui.lastSkippedLoading)
    : last
      ? ui.lastDecision(
          localized(reasonLabels[last.reason], languageCode) || last.reason,
          levelLabel(last.effortId, last.effortName, languageCode, view.routeInfo?.efforts),
          last.applied,
          last.failed === true,
        )
      : ui.lastWaiting;

  const missing = compatState === "incompatible" && Array.isArray(view.contract?.missing)
    ? view.contract.missing.join(", ")
    : "";
  const baseHint = compatState === "incompatible" ? ui.compatHint(missing) : ui.hint;
  const hint = store.lastError ? `${baseHint} ${ui.saveFailed}` : baseHint;
  return {
    modeLine: store.auto ? ui.modeOn : ui.modeOff,
    compatLine,
    sessionLine: sessionSummary(shared, sessionId, languageCode, ui),
    supportLine,
    levelLine,
    lastLine,
    hintLine: hint,
  };
}

function stripText(shared, sessionId, languageCode) {
  const { engine, store, view } = viewState(shared, sessionId);
  const ui = UI[languageCode];
  if (!store.auto) return clip(ui.stripOff);
  if (!engine) return clip(ui.stripAutoOnly);
  if (view.contract?.state === "incompatible") return clip(ui.stripIncompatible);
  if (view.contract?.state === "checking") return clip(ui.stripChecking);
  if (!sessionId) return clip(ui.stripAutoOnly);
  if (!view.agentExists) return clip(ui.stripAutoOnly);
  if (!view.managed) return clip(ui.stripUnmanaged);
  if (view.paused) return clip(ui.stripManual);
  if (!view.selection) return clip(ui.stripAutoOnly);
  const cap = capabilities(view.routeInfo, languageCode);
  if (cap.state === "loading") return clip(ui.stripReading);
  if (cap.state === "error") return clip(ui.stripUnknown);
  if (cap.state === "unsupported") return clip(ui.stripUnsupported);
  const name = currentLevelName(view, languageCode);
  return clip(name ? ui.stripAuto(name) : ui.stripAutoOnly);
}

function panelView(caps) {
  const languageCode = language(caps);
  const ui = UI[languageCode];
  return {
    type: "stack",
    children: [
      { type: "text", text: { $: "data.modeLine" } },
      { type: "text", text: { $: "data.compatLine" }, tone: "muted" },
      { type: "text", text: { $: "data.sessionLine" } },
      { type: "text", text: { $: "data.supportLine" } },
      { type: "text", text: { $: "data.levelLine" } },
      { type: "text", text: { $: "data.lastLine" } },
      {
        type: "actions",
        items: [
          { label: ui.toggle, action: "toggle", icon: "power", style: "primary" },
          { label: ui.resume, action: "resume", icon: "refresh" },
        ],
      },
      { type: "text", text: { $: "data.hintLine" }, tone: "muted" },
    ],
  };
}

function subscribe(shared, sessionId, locale, push) {
  const entry = { sessionId, push };
  shared.subscriptions.add(entry);
  return () => shared.subscriptions.delete(entry);
}

/**
 * Register the native strip and panel. This does not require the engine
 * services, which lets the dsh-go checker load the UI independently.
 */
export function registerUi(ctx, shared) {
  shared.subscriptions ??= new Set();

  ctx.dshGo.strip(STRIP_ID, (scope, emit, caps) => {
    const sessionId = scope?.sessionId;
    const languageCode = language(caps);
    const push = () => emit({ text: stripText(shared, sessionId, languageCode) });
    ensureCapabilities(shared, sessionId);
    push();
    return subscribe(shared, sessionId, languageCode, push);
  });

  ctx.dshGo.panel(PANEL_ID, {
    view: (_scope, caps) => panelView(caps),
    data: (scope, emit, caps) => {
      const sessionId = scope?.sessionId;
      const languageCode = language(caps);
      const push = () => emit(panelData(shared, sessionId, languageCode));
      ensureCapabilities(shared, sessionId);
      push();
      return subscribe(shared, sessionId, languageCode, push);
    },
    actions: {
      toggle: (scope, event) => {
        const ui = words({ locale: event?.locale });
        if (!shared.engine) return { toast: ui.engineNotReady };
        const on = shared.engine.toggleAuto(scope?.sessionId);
        return { refresh: true, toast: on ? ui.toggledOn : ui.toggledOff };
      },
      resume: (scope, event) => {
        const ui = words({ locale: event?.locale });
        const sessionId = scope?.sessionId;
        if (!shared.engine) return { toast: ui.engineNotReady };
        if (!sessionId) return { toast: ui.resumeNoSession };
        if (!shared.store.auto) return { toast: ui.resumeAutoOff };
        if (!shared.store.isPaused(sessionId)) return { toast: ui.resumeNotPaused };
        const resumed = shared.engine.resumeSession(sessionId);
        return { refresh: true, toast: resumed ? ui.resumed : ui.resumeNotPaused };
      },
    },
  });
}

export { STRIP_ID, PANEL_ID };
