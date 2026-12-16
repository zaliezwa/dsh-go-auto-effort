import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StateStore } from "../lib/store.js";

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "auto-effort-store-"));
  return { dir, file: join(dir, "nested", "state.json") };
}

test("defaults to off and persists the switch", () => {
  const { dir, file } = tempFile();
  try {
    const first = new StateStore(file);
    assert.equal(first.auto, false);
    first.setAuto(true);
    const second = new StateStore(file);
    assert.equal(second.auto, true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).auto, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual takeovers persist per session and clear on resume", () => {
  const { dir, file } = tempFile();
  try {
    const first = new StateStore(file);
    first.pause("session-a");
    first.pause("session-b");
    assert.equal(first.isPaused("session-a"), true);

    const second = new StateStore(file);
    assert.equal(second.isPaused("session-a"), true);
    assert.equal(second.isPaused("session-b"), true);
    assert.equal(second.isPaused("session-c"), false);
    second.resume("session-a");
    assert.equal(second.isPaused("session-a"), false);
    assert.equal(new StateStore(file).isPaused("session-a"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a damaged file falls back to safe defaults without throwing", () => {
  const { dir, file } = tempFile();
  try {
    new StateStore(file).setAuto(true);
    writeFileSync(file, "{ this is not json", "utf8");
    const recovered = new StateStore(file);
    assert.equal(recovered.auto, false);
    assert.equal(recovered.paused.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state contains only the switch and session ids", () => {
  const { dir, file } = tempFile();
  try {
    const store = new StateStore(file);
    store.setAuto(true);
    store.pause("session-a");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(raw).sort(), ["auto", "paused", "v"]);
    assert.deepEqual(raw.paused, ["session-a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
