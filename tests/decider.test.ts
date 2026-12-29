import { describe, expect, it, vi } from "vitest";
import { decide, goalReached, isSeparate, stillLoading } from "../engine/decider.js";

describe("disabled quick brain", () => {
  it("never sends screen or speech data, even with a saved model", async () => {
    const fetchImpl = vi.fn();
    const signal = new AbortController().signal;
    expect(await decide("old|model", { said: "hello", frontApp: "", lastAction: "", apps: [], elements: [], running: false }, signal, fetchImpl)).toBeNull();
    expect(await isSeparate("old|model", "hello", "task", signal, fetchImpl)).toBe(0);
    expect(await goalReached("old|model", { goal: "task", done: [], app: "", title: "", elements: [], image: "IMG" }, signal, fetchImpl)).toBe(0);
    expect(await stillLoading("old|model", "IMG", signal, fetchImpl)).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
