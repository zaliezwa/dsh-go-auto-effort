import assert from "node:assert/strict";
import test from "node:test";
import { classifyTask } from "../lib/classify.js";

test("pure greetings and acknowledgements use the trivial tier", () => {
  assert.deepEqual(classifyTask({ text: "你好" }), { difficulty: "trivial", reason: "small-talk" });
  assert.deepEqual(classifyTask({ text: "Thanks" }), { difficulty: "trivial", reason: "small-talk" });
  assert.deepEqual(classifyTask({ text: "好的，谢谢！" }), { difficulty: "trivial", reason: "small-talk" });
  assert.deepEqual(classifyTask({ text: "OK!" }), { difficulty: "trivial", reason: "small-talk" });
});

test("short simple questions and text transforms use the simple tier", () => {
  assert.deepEqual(classifyTask({ text: "什么是 React？" }), { difficulty: "simple", reason: "simple-task" });
  assert.deepEqual(classifyTask({ text: "帮我翻译：I love you" }), {
    difficulty: "simple",
    reason: "simple-task",
  });
});

test("a greeting with real content is not small talk", () => {
  assert.equal(classifyTask({ text: "你好，今天天气怎么样？" }).difficulty, "simple");
  assert.equal(classifyTask({ text: "你好，帮我写个脚本" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "好的，继续" }).difficulty, "normal");
});

test("plan mode is always the hard tier", () => {
  assert.deepEqual(classifyTask({ text: "你好", planMode: true }), { difficulty: "hard", reason: "plan-mode" });
  assert.deepEqual(classifyTask({ text: "", planMode: true }), { difficulty: "hard", reason: "plan-mode" });
});

test("explicit complex requests use the hard tier", () => {
  assert.equal(classifyTask({ text: "请帮我规划一个系统迁移方案" }).difficulty, "hard");
  assert.equal(classifyTask({ text: "帮我重构这个模块" }).difficulty, "hard");
  assert.equal(classifyTask({ text: "Debug the distributed concurrency issue" }).difficulty, "hard");
});

test("work requests default to normal, not simple", () => {
  assert.equal(classifyTask({ text: "帮我修复这个 bug" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "把项目里的测试跑一下" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "What does this code do?" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "继续" }).difficulty, "normal");
});

test("attachments, context references, and code keep the effort up", () => {
  assert.deepEqual(classifyTask({ text: "你好", hasAttachments: true }), {
    difficulty: "normal",
    reason: "with-attachments",
  });
  assert.equal(classifyTask({ text: "总结这段内容" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "解释这个函数" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "看看这个 https://example.com" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "请检查 ```const x = 1```" }).difficulty, "normal");
});

test("context-dependent follow-ups stay at normal instead of low", () => {
  for (const text of ["为什么这里报错？", "哪里错了？", "Why does this fail?", "它为什么不动了？"]) {
    assert.equal(classifyTask({ text }).difficulty, "normal", text);
  }
});

test("self-contained simple questions and transforms stay low", () => {
  assert.equal(classifyTask({ text: "什么是 React？" }).difficulty, "simple");
  assert.equal(classifyTask({ text: "Why is the sky blue?" }).difficulty, "simple");
  assert.equal(classifyTask({ text: "How do I center a div?" }).difficulty, "simple");
  assert.equal(classifyTask({ text: "帮我翻译：I love you" }).difficulty, "simple");
});

test("failure words are conservative even in definitions", () => {
  assert.equal(classifyTask({ text: "What is an error?" }).difficulty, "normal");
});

test("a complex topic in a short factual question does not become low", () => {
  assert.equal(classifyTask({ text: "什么是分布式系统？" }).difficulty, "normal");
  assert.equal(classifyTask({ text: "What is a distributed system?" }).difficulty, "normal");
});

test("long or code-heavy inputs are hard", () => {
  assert.equal(classifyTask({ text: "x".repeat(401) }).difficulty, "hard");
  const code = "```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n```";
  assert.equal(classifyTask({ text: code }).difficulty, "hard");
});

test("missing text is neutral, never low", () => {
  assert.deepEqual(classifyTask({ text: "   " }), { difficulty: "normal", reason: "empty" });
  assert.deepEqual(classifyTask({}), { difficulty: "normal", reason: "empty" });
});
