import assert from "node:assert/strict";
import test from "node:test";
import { checkAgentContract, checkEngineContract } from "../lib/compat.js";

function engineCtx() {
  return {
    on: () => () => {},
    agents: {
      list: () => [],
      get: () => undefined,
    },
    llm: {
      resolveModelInfo: async () => ({}),
    },
  };
}

function agent() {
  return {
    id: "session-1",
    status: "idle",
    session: { id: "session-1", header: {} },
    inbox: { nextTurn: [] },
    model: {
      current: () => undefined,
      select: () => {},
    },
  };
}

test("the current engine shape passes the contract check", () => {
  assert.deepEqual(checkEngineContract(engineCtx()), { ok: true, missing: [] });
  assert.deepEqual(checkAgentContract(agent()), { ok: true, missing: [] });
});

test("the legacy 0.2 roots registry passes too", () => {
  const ctx = engineCtx();
  delete ctx.agents.list;
  ctx.agents.roots = () => [];
  assert.deepEqual(checkEngineContract(ctx), { ok: true, missing: [] });
});

test("every missing engine capability is named", () => {
  const check = checkEngineContract({
    agents: {},
    llm: {},
  });
  assert.equal(check.ok, false);
  assert.deepEqual(check.missing, [
    "ctx.on",
    "ctx.agents.list",
    "ctx.agents.get",
    "ctx.llm.resolveModelInfo",
  ]);
});

test("a changed agent shape is reported field by field", () => {
  const check = checkAgentContract({
    id: "",
    status: undefined,
    session: {},
    inbox: {},
    model: {},
  });
  assert.equal(check.ok, false);
  assert.deepEqual(check.missing, [
    "agent.id",
    "agent.status",
    "agent.session.id",
    "agent.session.header",
    "agent.model.current",
    "agent.model.select",
    "agent.inbox.nextTurn",
  ]);
  assert.deepEqual(checkAgentContract(null), { ok: false, missing: ["agent"] });
});
