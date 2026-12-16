import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function defaultFile() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "dsh-go", "dsh-go-auto-effort", "state.json");
}

function normalizePaused(value) {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((sessionId) => typeof sessionId === "string" && sessionId !== ""));
}

/**
 * The persistent state is intentionally tiny: one global switch plus the IDs
 * of sessions where the user manually took over. No message text, decisions,
 * model credentials, or command history belongs here.
 */
export class StateStore {
  constructor(file = defaultFile()) {
    this.file = file;
    this.auto = false;
    this.paused = new Set();
    this.lastError = "";
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      this.auto = raw?.auto === true;
      this.paused = normalizePaused(raw?.paused);
    } catch {
      this.auto = false;
      this.paused = new Set();
    }
  }

  setAuto(value) {
    this.auto = value === true;
    this.save();
  }

  isPaused(sessionId) {
    return this.paused.has(sessionId);
  }

  pause(sessionId) {
    if (typeof sessionId !== "string" || sessionId === "" || this.paused.has(sessionId)) return;
    this.paused.add(sessionId);
    if (this.paused.size > 200) {
      const oldest = this.paused.values().next().value;
      if (oldest !== undefined) this.paused.delete(oldest);
    }
    this.save();
  }

  resume(sessionId) {
    if (!this.paused.delete(sessionId)) return;
    this.save();
  }

  save() {
    const payload = `${JSON.stringify({ v: 1, auto: this.auto, paused: [...this.paused] }, null, 2)}\n`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, this.file);
      this.lastError = "";
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }
}
