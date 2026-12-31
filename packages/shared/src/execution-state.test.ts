import { describe, expect, it } from "vitest";
import { isEmptyExecutionState } from "./index.js";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

describe("isEmptyExecutionState", () => {
  it("treats an absent state as empty", () => {
    expect(isEmptyExecutionState(null)).toBe(true);
    expect(isEmptyExecutionState(undefined)).toBe(true);
  });

  it("treats a reset row holding only the delivery history as empty", () => {
    expect(isEmptyExecutionState({ deliveredByAgentIds: [AGENT_ID] })).toBe(true);
    expect(isEmptyExecutionState({ deliveredByAgentIds: [] })).toBe(true);
    expect(isEmptyExecutionState({})).toBe(false);
  });

  it("treats any state with live execution fields as non-empty", () => {
    expect(isEmptyExecutionState({ status: "pending", deliveredByAgentIds: [AGENT_ID] })).toBe(false);
    expect(isEmptyExecutionState({ status: "idle" })).toBe(false);
    expect(isEmptyExecutionState({ deliveredByAgentIds: [AGENT_ID], monitor: null })).toBe(false);
    expect(isEmptyExecutionState({ currentStageId: AGENT_ID })).toBe(false);
  });

  it("treats non-object values as non-empty", () => {
    expect(isEmptyExecutionState("pending")).toBe(false);
    expect(isEmptyExecutionState([{ deliveredByAgentIds: [AGENT_ID] }])).toBe(false);
    expect(isEmptyExecutionState([])).toBe(false);
    expect(isEmptyExecutionState(0)).toBe(false);
  });
});
