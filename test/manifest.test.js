import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { name as entryName } from "../lib/index.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const patch = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");

test("package, patch, and entry names agree", () => {
  assert.equal(pkg.name, "dsh-go-auto-effort");
  assert.equal(entryName, "dsh-go-auto-effort");
  assert.match(patch, /name: dsh-go-auto-effort\b/);
});

test("native manifest stays within the tiny surface area", () => {
  const contributes = pkg.dshGo.contributes;
  const ids = [...contributes["composer.strip"], ...contributes.panels].map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "contribution ids must be unique");
  assert.equal(contributes["composer.strip"].length, 1);
  assert.equal(contributes.panels.length, 1);
  assert.equal(contributes["composer.strip"][0].panel, contributes.panels[0].id);
  assert.equal(pkg.dshGo.v, 1);
  assert.equal(pkg.wants, undefined, "the plugin should not request clipboard or drafts");
});
