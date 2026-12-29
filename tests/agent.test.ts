import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, asksToSend, confirms } from "../engine/agent.js";
import type { Decision } from "../engine/decider.js";
import { Memory } from "../engine/memory.js";
import type { AgentEvent } from "../shared/types.js";

type Sent = {
  messages: Array<{ role: string; content: string; images?: string[]; tool_calls?: unknown[] }>;
  tools: Array<{ function: { name: string } }>;
};

interface Fake {
  approveShell?: () => Promise<boolean>;
  memory?: Memory;
  fail?: string;
  frozen?: boolean;
  /** The focused field is the prompt of a terminal. */
  terminal?: boolean;
  /** This button shows after so many looks. */
  appears?: { text: string; after: number };
  app?: string;
  /** The name of the only button. */
  button?: string;
  /** The screen print of each look, in order. */
  prints?: string[];
  /** The quick brain: its answer for these words, after 10 ms. Without it the quick brain is off. */
  quick?: (said: string) => Partial<Decision> | null | "never";
  reached?: number;
  /** Is this another job than the running task? */
  separate?: (said: string) => number;
  /** What it thinks of each picture, in order. */
  loading?: number[];
  /** How long the brain needs for each reply. */
  brainMs?: number[];
  model?: string;
}
const after = <T>(ms: number, value: T, signal?: AbortSignal | null) =>
  new Promise<T>((ok, no) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => ok(value), ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), no(signal.reason)), { once: true });
  });

/** Fake Ollama and fake helper: plays the given replies in order and records what was sent. */
function setup(replies: object[], fake: Fake = {}) {
  const sent: Sent[] = [];
  const commands: string[] = [];
  const passed: unknown[] = [];
  const aborted: number[] = [];
  let acted = 0;
  const agent = new Agent({
    helper: async (cmd, args) => {
      commands.push(cmd);
      passed.push(args);
      if (cmd === fake.fail) throw new Error("no such app");
      if (cmd === "apps") return { front: "Safari", running: ["Safari"], installed: ["Notes"] };
      if (cmd === "ready") return {};
      if (cmd === "point") return { what: 'Button "Export" in Safari', image: "POINT" };
      if (cmd !== "observe") return acted++, {};
      const print = fake.prints?.shift() ?? (fake.frozen ? "same" : `p${acted}`);
      return { app: fake.app ?? "Safari", print, image: "IMG", width: 1536, height: 864, elements: [fake.terminal ? '[1] TextField "Terminal input" (5,5) focused' : `[1] Button "${fake.button ?? "Go"}" (5,5)`, ...(fake.appears && fake.appears.after-- <= 0 ? [`[2] Button "${fake.appears.text}" (50,50)`] : [])] };
    },
    approveShell: fake.approveShell ?? (async () => false),
    memory: fake.memory,
    decide: async (_model, input, signal) => {
      const answer = fake.quick!(input.said);
      if (answer === "never") return after(5000, null, signal);
      return after(10, answer && { steps: null, say: "", addressed: 1, correction: 0, needsAnswer: 1, ...answer }, signal);
    },
    isSeparate: async (_model, said) => after(10, fake.separate?.(said) ?? 0),
    goalReached: async () => after(10, fake.reached ?? 0),
    stillLoading: async () => after(10, fake.loading?.shift() ?? 0),
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/api/show")) return Response.json({ capabilities: ["tools", "vision"] });
      if (String(url).endsWith("/api/tags")) return Response.json({ models: [{ name: "test-model" }] });
      init?.signal?.throwIfAborted();
      const turn = sent.push(JSON.parse(String(init?.body)) as Sent) - 1;
      await after(fake.brainMs?.[turn] ?? 0, null, init?.signal).catch((e) => {
        aborted.push(turn);
        throw e;
      });
      return new Response(`${JSON.stringify({ message: replies.shift() })}\n{"done":true}\n`);
    },
  });
  const options = { model: fake.model ?? "test-model", quickModel: fake.quick ? "quick" : "" };
  const start = (text: string, voice: boolean, events: AgentEvent[]) =>
    agent.run(text, { ...options, voice }, (e) => events.push(e));
  const run = async (text: string) => {
    const events: AgentEvent[] = [];
    await start(text, false, events);
    return events.slice(1); // the first is always "accepted", tested below
  };
  const speak = async (text: string) => {
    const events: AgentEvent[] = [];
    await start(text, true, events);
    return events;
  };
  return { agent, run, speak, sent, commands, passed, aborted };
}
const call = (name: string, args: object = {}) => ({ role: "assistant", content: "", tool_calls: [{ function: { name, arguments: args } }] });
const say = (content: string) => ({ role: "assistant", content });
const words = (s: Sent) => s.messages.slice(1).map((m) => m.content.split("\n\n[context")[0]);

describe("agent", () => {
  it("acts, shows the brain the new screen, and keeps only the newest picture", async () => {
    const t = setup([call("click", { element: 1 }), call("press_keys", { keys: "return" }), say("Done.")]);
    expect((await t.run("press go")).at(-1)).toEqual({ type: "done" });
    expect(t.commands).toEqual(["click", "observe", "keys", "observe"]);
    expect(t.sent[2].messages.filter((m) => m.images)).toHaveLength(1);
    expect(t.sent[2].messages.filter((m) => m.content.includes("Screen now"))).toHaveLength(1);
  });

  it("looks before the first action, waits for the window, and sends a window action", async () => {
    const t = setup([call("window", { action: "close", app: "Terminal" }), say("Done.")]);
    expect((await t.run("get rid of the terminal"))[0]).toEqual({ type: "action", text: "Closing Terminal" });
    expect(t.commands).toEqual(["observe", "window", "ready", "observe"]);
    expect(t.passed[1]).toEqual({ action: "close", app: "Terminal" });
  });

  it("says when an action changed nothing", async () => {
    const t = setup([call("press_keys", { keys: "cmd+s" }), say("Hm.")], { frozen: true });
    await t.run("save it");
    expect(t.sent[1].messages.at(-1)?.content).toMatch(/The screen did not change/);
    expect(t.commands).toEqual(["observe", "keys", "observe", "observe"]);
  });

  it("types into the app the task works in, not into the one in front", async () => {
    const both = [
      { function: { name: "open_app", arguments: { name: "Notes" } } },
      { function: { name: "type_text", arguments: { text: "hi" } } },
      { function: { name: "click", arguments: { x: 1, y: 1 } } },
      { function: { name: "type_text", arguments: { text: "there" } } },
    ];
    const t = setup([{ role: "assistant", content: "", tool_calls: both }, call("type_text", { text: "again" }), say("Done.")]);
    await t.run("write hi in notes");
    const typed = t.passed.filter((_, i) => t.commands[i] === "type");
    // After a click any app can be in front, until the next look names it.
    expect(typed).toEqual([{ text: "hi", app: "Notes", send: false }, { text: "there", app: undefined, send: false }, { text: "again", app: "Safari", send: false }]);
  });

  it("lets Return go to a terminal prompt only when the user's own words ask for it", () => {
    for (const s of ["Write hi and send it.", "run ls", "Press enter.", "Yes, please.", "Go ahead."]) expect(asksToSend(s)).toBe(true);
    for (const s of ["Write hello in this box.", "Write hi but don't send it.", "Do not press return.", "Delete the text."]) expect(asksToSend(s)).toBe(false);
  });

  it("deletes, sends and buys only after a yes", async () => {
    const trash = setup([call("press_keys", { keys: "cmd+backspace" }), say("Move old.pdf to the Trash?"), call("press_keys", { keys: "cmd+delete" }), say("Done.")], { app: "Finder" });
    await trash.run("delete the old report");
    expect(trash.commands).not.toContain("keys");
    expect(trash.sent[1].messages.at(-1)?.content).toMatch(/^Failed: Not done.*needs the user's yes/);
    await trash.run("yes please");
    expect(trash.commands).toContain("keys");

    for (const button of ["Buy now", "Send", "Move to Trash", "Delete", "Place your order"]) {
      const t = setup([call("look"), call("click", { element: 1 }), call("click", { x: 9, y: 6 }), say("Shall I?")], { button });
      await t.run("do the thing on this page");
      expect(t.commands).not.toContain("click");
    }
    for (const button of ["Sender details", "Go", "Postcode"]) {
      const t = setup([call("look"), call("click", { element: 1 }), say("Done.")], { button });
      await t.run("do the thing on this page");
      expect(t.commands).toContain("click");
    }
    expect(confirms("yes", "It is noon.")).toBe(false);
    expect(confirms("No, don't.", "Send it?")).toBe(false);
    expect(confirms("Yes, delete it.", "Just say the word and I'll move it to the Trash.")).toBe(true);
    expect(confirms("Press the send button.", "")).toBe(true);
    expect(confirms("Send an email to Sam.", "")).toBe(false);
  });

  it("warns when the brain chooses the same menu command again in one task", async () => {
    const pdf = () => call("menu", { path: ["File", "Export as PDF"] });
    const t = setup([pdf(), pdf(), say("Done."), pdf(), say("Done.")]);
    await t.run("export this");
    await t.run("export that");
    const warned = t.sent.map((s) => /exactly this before/.test(s.messages.at(-1)?.content ?? ""));
    expect(warned).toEqual([false, false, true, false, false]);
  });

  it("waits for a text without the brain, and does not use old element numbers after it", async () => {
    const wait = { function: { name: "wait", arguments: { seconds: 5, until: "saved" } } };
    const click = { function: { name: "click", arguments: { element: 1 } } };
    const t = setup([{ role: "assistant", content: "", tool_calls: [wait, click] }, say("Saved.")], { appears: { text: "Saved", after: 2 } });
    await t.run("tell me when it is saved");
    expect(t.commands.filter((c) => c === "click")).toEqual([]);
    const answers = t.sent[1].messages.slice(-2).map((m) => m.content);
    expect(answers[0]).toMatch(/^OK, after 0\.\d s/);
    expect(answers[1]).toMatch(/^Skipped, because the wait/);
    expect(t.sent).toHaveLength(2);
  });

  it("never sends cmd+q, but still locks the screen", async () => {
    const t = setup([call("press_keys", { keys: "Command + Q" }), call("press_keys", { keys: "ctrl+cmd+q" }), say("OK")]);
    await t.run("get rid of that window");
    expect(t.passed.filter((_, i) => t.commands[i] === "keys")).toEqual([{ keys: "ctrl+cmd+q", app: "Safari", send: false }]);
    expect(t.sent[1].messages.at(-1)?.content).toMatch(/^Failed: cmd\+q was not sent.*window tool with action quit/);
  });

  it("stops looking at a screen that stays the same, learns nothing, and keeps the history whole", async () => {
    const memory = new Memory(":memory:");
    const replies = [call("press_keys", { keys: "cmd+t" }), call("look"), call("wait", { seconds: 0.2 }), call("look"), say("OK")];
    const t = setup(replies, { memory, frozen: true });
    const events = await t.run("make a fresh tab");
    expect(events.slice(-2)).toEqual([{ type: "delta", text: expect.stringContaining("did not change") }, { type: "done" }]);
    expect(t.sent).toHaveLength(4);
    expect(t.sent[2].messages.at(-1)?.content).toMatch(/same as before, so looking again will not help/);
    expect(memory.count()).toBe(0);
    await t.run("what happened");
    const roles = t.sent[4].messages.map((m) => m.role);
    expect(roles).toEqual(["system", "user", ...Array(4).fill(["assistant", "tool"]).flat(), "assistant", "user"]);
  });

  it("starts that count again when the screen changes, as a loading page does", async () => {
    const looks = Array.from({ length: 6 }, () => call("look"));
    const t = setup([...looks, say("Loaded.")], { prints: ["a", "a", "a", "b", "b", "b"] });
    expect((await t.run("is it there yet")).at(-2)).toEqual({ type: "delta", text: "Loaded." });
    expect(t.sent).toHaveLength(7);
  });

  it("stops looking when the screen cannot be seen at all", async () => {
    const t = setup([call("look"), call("look"), call("look"), say("Never.")], { fail: "observe" });
    expect((await t.run("what is on there")).at(-1)).toEqual({ type: "done" });
    expect(t.sent).toHaveLength(3);
  });

  it("keeps the instruction when stopped before the brain answers", async () => {
    const t = setup([say("OK")]);
    const first = t.run("find my notes");
    expect(t.agent.stop("Stopped by you")).toBe(true);
    expect((await first).at(-1)).toEqual({ type: "cancelled", reason: "Stopped by you" });
    await t.run("Continue the task you were doing.");
    expect(words(t.sent[0])).toEqual(["find my notes", "Continue the task you were doing."]);
    expect(t.sent[0].messages[1].content).toBe("find my notes");
  });

  it("stops while a shell question is open, and every tool call still has an answer", async () => {
    const t = setup([call("run_shell", { command: "true" }), say("OK")], { approveShell: () => new Promise(() => {}) });
    const first = t.run("run it");
    await new Promise((r) => setTimeout(r, 30));
    t.agent.stop("Stopped by you");
    expect((await first).at(-1)?.type).toBe("cancelled");
    await t.run("Continue the task you were doing.");
    expect(t.sent[1].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
  });

  it("never runs a refused shell command, and opens only http and https", async () => {
    const file = path.join(os.tmpdir(), `sky-dive-refused-${process.pid}`);
    const t = setup([call("run_shell", { command: `touch '${file}'` }), call("open_url", { url: "file:///sky-dive-none" }), say("OK")]);
    await t.run("do it");
    expect(t.sent[1].messages.at(-1)?.content).toMatch(/did not allow/);
    expect(t.sent[2].messages.at(-1)?.content).toMatch(/Only http/);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("runs a simple request without the brain, which then knows about it", async () => {
    const t = setup([say("Sure.")]);
    const events = await t.run("Open Safari.");
    expect(events.map((e) => e.type)).toEqual(["action", "delta", "done"]);
    expect(t.commands).toEqual(["open_app"]);
    expect(t.sent).toHaveLength(0);
    await t.run("what did you just do");
    expect(t.sent[0].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
  });

  it("hands a failed shortcut to the brain", async () => {
    const t = setup([say("There is no such app.")], { fail: "open_app" });
    await t.run("Open Nonsense.");
    expect(t.sent[0].messages[3].content).toMatch(/^Failed: no such app[\s\S]*Screen now/);
    expect(t.sent[0].messages[1].content).toMatch(/^Open Nonsense\.\n\n\[context/);
  });

  it("learns a clean run, replays it, and forgets it when corrected", async () => {
    const memory = new Memory(":memory:");
    const open = call("open_app", { name: "Calendar" });
    const t = setup([open, say("Done."), say("Sorry."), open, say("Done.")], { memory });
    await t.run("bring up my calendar");
    expect((await t.run("bring up my calendar")).at(-2)).toEqual({ type: "delta", text: "Done." });
    expect(t.sent).toHaveLength(2);
    await t.run("wrong");
    expect(memory.count()).toBe(0);
    await t.run("bring up my calendar");
    expect(t.sent).toHaveLength(5);
    expect(t.sent[0].tools.map((x) => x.function.name)).toContain("remember");
  });

  it("saves clicks by their label, and no run that ends in a question", async () => {
    const memory = new Memory(":memory:");
    const t = setup([call("click", { element: 1 }), say("Should I send it?"), call("click", { element: 1 }), say("Done.")], { memory });
    await t.run("send the weekly report");
    expect(memory.count()).toBe(0);
    await t.run("send the weekly report");
    expect(memory.hints("send the weekly report")).toContain('click "Go"');
  });

  it("offers no remember tool without a memory", async () => {
    const t = setup([say("Hi.")]);
    await t.run("hello there");
    expect(t.sent[0].tools.map((x) => x.function.name).includes("remember")).toBe(false);
  });
});

const openNotes = { steps: [{ name: "open_app", args: { name: "Notes" } }], say: "Opened Notes." };

describe("two brains", () => {
  it("sends the area around the pointer when the user asks about this", async () => {
    const t = setup([say("The export button."), say("Hi.")]);
    await t.run("what is this?");
    const asked = t.sent[0].messages.at(-1)!;
    expect(asked.images).toEqual(["POINT"]);
    expect(asked.content).toContain('Under the pointer: Button "Export" in Safari');
    await t.run("what is the weather this week");
    expect(t.commands.filter((c) => c === "point")).toHaveLength(1);
    expect(t.sent[1].messages.some((x) => x.images)).toBe(false);
  });

});

describe("local brain", () => {
  it("ignores stale quick-model settings and uses the local brain", async () => {
    const t = setup([say("Hi.")], { quick: () => ({ steps: [], say: "Skipped." }) });
    expect((await t.speak("hello")).map((e) => e.type)).toEqual(["accepted", "delta", "done"]);
    expect(t.sent).toHaveLength(1);
  });

  it("stops a running local brain", async () => {
    const t = setup([say("Brain words.")], { brainMs: [5000] });
    const run = t.speak("tell me a story");
    await after(30, null);
    expect(t.agent.stop("Stopped by you")).toBe(true);
    expect(await run).toEqual([{ type: "accepted" }, { type: "cancelled", reason: "Stopped by you" }]);
    expect(t.aborted).toEqual([0]);
  });

});
