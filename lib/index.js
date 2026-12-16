import { ENGINE_SERVICE_NAMES } from "./compat.js";
import { AutoEffortEngine } from "./engine.js";
import { registerUi } from "./panel.js";
import { StateStore } from "./store.js";

export const name = "dsh-go-auto-effort";

/**
 * Compose the dsh-go UI and the engine bridge.
 *
 * The UI is registered as soon as the native bridge exists. The engine bridge
 * is a nested injection so the UI can still be inspected on hosts where the
 * engine services are absent; auto mode starts off, so that fallback cannot
 * change any model selection.
 */
export function apply(ctx) {
  const store = new StateStore();
  const shared = {
    store,
    engine: null,
    subscriptions: new Set(),
    notify(sessionId) {
      for (const entry of [...this.subscriptions]) {
        if (sessionId === undefined || entry.sessionId === undefined || entry.sessionId === sessionId) {
          try {
            entry.push();
          } catch {
            // A closed app surface must not break engine event handling.
          }
        }
      }
    },
  };

  ctx.inject(["dshGo"], (uiCtx) => {
    registerUi(uiCtx, shared);

    uiCtx.inject(ENGINE_SERVICE_NAMES, (engineCtx) => {
      const engine = new AutoEffortEngine(engineCtx, store, (sessionId) => shared.notify(sessionId));
      shared.engine = engine;
      engine.start();

      if (typeof engineCtx.effect === "function") {
        engineCtx.effect(() => () => {
          if (shared.engine === engine) shared.engine = null;
          engine.stop();
          shared.notify();
        });
      }
    });
  });
}
