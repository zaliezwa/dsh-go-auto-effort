import assert from "node:assert/strict";
import test from "node:test";
import { chooseEffort, effortName, judgeEffort, usableEfforts } from "../lib/levels.js";

const deepseek = [
  { id: "off", name: "Off" },
  { id: "low", name: "Low" },
  { id: "high", name: "High" },
  { id: "max", name: "Max" },
];

test("the four automatic tiers map to off, low, high and max", () => {
  assert.equal(chooseEffort(deepseek, "trivial").id, "off");
  assert.equal(chooseEffort(deepseek, "simple").id, "low");
  assert.equal(chooseEffort(deepseek, "normal").id, "high");
  assert.equal(chooseEffort(deepseek, "hard").id, "max");
});

test("medium, minimal and xhigh stay outside the four-tier policy", () => {
  const offered = [
    { id: "off", name: "Off" },
    { id: "minimal", name: "Minimal" },
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "xhigh", name: "Extra high" },
    { id: "max", name: "Max" },
  ];
  assert.deepEqual(usableEfforts(offered).map((level) => level.id), ["off", "low", "max"]);
  assert.equal(chooseEffort(offered, "trivial").id, "off");
  assert.equal(chooseEffort(offered, "simple").id, "low");
  // No high: fall forward to max, never pick the ignored medium level.
  assert.equal(chooseEffort(offered, "normal").id, "max");
  assert.equal(chooseEffort(offered, "hard").id, "max");
});

test("a model that only exposes off (or only ignored tiers) is unsupported", () => {
  assert.deepEqual(usableEfforts([{ id: "off", name: "不思考" }]), []);
  assert.equal(chooseEffort([{ id: "off", name: "Off" }], "hard"), undefined);
  assert.deepEqual(usableEfforts([{ id: "medium", name: "Medium" }, { id: "off", name: "Off" }]), []);
  assert.equal(chooseEffort([{ id: "medium", name: "Medium" }], "normal"), undefined);
});

test("missing tiers fall forward inside the allowed four levels", () => {
  const noHigh = [
    { id: "off", name: "Off" },
    { id: "low", name: "Low" },
    { id: "max", name: "Max" },
  ];
  assert.equal(chooseEffort(noHigh, "normal").id, "max");

  const onlyMax = [{ id: "max", name: "Max" }];
  assert.equal(chooseEffort(onlyMax, "trivial").id, "max");
  assert.equal(chooseEffort(onlyMax, "simple").id, "max");

  const onlyLow = [
    { id: "off", name: "Off" },
    { id: "low", name: "Low" },
  ];
  assert.equal(chooseEffort(onlyLow, "hard").id, "low");
});

test("localized display names still map to the four tiers", () => {
  const localized = [
    { id: "none", name: "不思考" },
    { id: "low", name: "低" },
    { id: "elevated", name: "高" },
    { id: "maximum", name: "最高" },
  ];
  assert.equal(chooseEffort(localized, "trivial").id, "none");
  assert.equal(chooseEffort(localized, "normal").id, "elevated");
  assert.equal(chooseEffort(localized, "hard").id, "maximum");
});

test("provider display names are retained", () => {
  assert.equal(effortName(deepseek, "max"), "Max");
  assert.equal(effortName(deepseek, "missing"), "missing");
  assert.equal(effortName(undefined, "max"), undefined);
});

test("the judge prefers low, then off, and otherwise omits the effort", () => {
  assert.equal(judgeEffort(deepseek).id, "low");
  assert.equal(judgeEffort([{ id: "off", name: "Off" }, { id: "high", name: "High" }]).id, "off");
  assert.equal(judgeEffort([{ id: "off", name: "不思考" }]).id, "off");
  assert.equal(judgeEffort([{ id: "high", name: "High" }, { id: "max", name: "Max" }]), undefined);
  assert.equal(judgeEffort(undefined), undefined);
});
