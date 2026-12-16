import assert from "node:assert/strict";
import test from "node:test";
import { chooseEffort, effortName, usableEfforts } from "../lib/levels.js";

const deepseek = [
  { id: "off", name: "Off" },
  { id: "low", name: "Low" },
  { id: "high", name: "High" },
  { id: "max", name: "Max" },
];

test("DeepSeek levels map to low, high, max", () => {
  assert.equal(chooseEffort(deepseek, "simple").id, "low");
  assert.equal(chooseEffort(deepseek, "normal").id, "high");
  assert.equal(chooseEffort(deepseek, "hard").id, "max");
});

test("off is never offered or selected", () => {
  assert.deepEqual(usableEfforts(deepseek).map((level) => level.id), ["low", "high", "max"]);
  assert.deepEqual(usableEfforts([{ id: "off", name: "不思考" }]), []);
  assert.equal(chooseEffort([{ id: "off", name: "Off" }], "hard"), undefined);
});

test("a single useful level is returned for every tier", () => {
  const only = [{ id: "high", name: "High" }];
  assert.equal(chooseEffort(only, "simple").id, "high");
  assert.equal(chooseEffort(only, "normal").id, "high");
  assert.equal(chooseEffort(only, "hard").id, "high");
});

test("normal stays high when high exists; with two levels it never falls to the lowest", () => {
  const two = [
    { id: "low", name: "Low" },
    { id: "max", name: "Max" },
  ];
  assert.equal(chooseEffort(two, "simple").id, "low");
  assert.equal(chooseEffort(two, "normal").id, "max");
  assert.equal(chooseEffort(two, "hard").id, "max");
});

test("an upper middle level is used for normal when high is absent", () => {
  const four = [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" },
    { id: "max", name: "Max" },
  ];
  assert.equal(chooseEffort(four, "simple").id, "low");
  assert.equal(chooseEffort(four, "normal").id, "high");
  assert.equal(chooseEffort(four, "hard").id, "max");

  const noHigh = [
    { id: "minimal", name: "Minimal" },
    { id: "low", name: "Low" },
    { id: "xhigh", name: "Extra high" },
    { id: "max", name: "Max" },
  ];
  assert.equal(chooseEffort(noHigh, "simple").id, "low");
  assert.equal(chooseEffort(noHigh, "normal").id, "xhigh");
  assert.equal(chooseEffort(noHigh, "hard").id, "max");
});

test("provider display names are retained", () => {
  assert.equal(effortName(deepseek, "max"), "Max");
  assert.equal(effortName(deepseek, "missing"), "missing");
  assert.equal(effortName(undefined, "max"), undefined);
});
