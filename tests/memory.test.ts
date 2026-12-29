import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { isCorrection, Memory, type Step } from "../engine/memory.js";

const step = (name: string, args: Record<string, unknown> = {}): Step => ({ name, args });
const safari = [step("open_app", { name: "Safari" })];
const temp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sky-dive-")), "memory.db");
const bytes = (file: string) =>
  [file, `${file}-wal`, `${file}-shm`, `${file}.broken`].map((f) => (fs.existsSync(f) ? fs.readFileSync(f, "latin1") : "")).join("");

describe("memory", () => {
  it("replays the same request and forgets it", () => {
    const m = new Memory(":memory:");
    expect(m.learn("Hey, can you open Safari, please?", safari)).toBe(true);
    expect(m.recall("open safari")).toEqual(safari);
    expect(m.recall("do not open safari")).toBeNull();
    expect(m.recall("open safari 2")).toBeNull();
    expect(m.learn("start the day", [step("press_keys", { keys: "command+t" }), step("window", { action: "left_half", app: "Mail" })])).toBe(true);
    expect(m.recall("start the day")?.[0]).toEqual(step("press_keys", { keys: "cmd+t" }));
    expect(m.forgetLast()).toBe(true);
    expect(m.recall("start the day")).toBeNull();
    expect(m.forget("Open Safari.")).toBe(true);
    expect(m.forget("open safari")).toBe(false);
    expect(m.forgetLast()).toBe(false);
    m.close();
  });

  it("knows a correction from a request", () => {
    for (const t of ["no", "Wrong.", "that's wrong", "Not that!", "undo that", "That’s not what I wanted", "no, I meant Safari", "nope, that's not it", "you got that wrong"]) {
      expect([t, isCorrection(t)]).toEqual([t, true]);
    }
    for (const t of ["no more notifications", "what is wrong with my Mac", "open safari", "undo my last commit", "not now"]) {
      expect([t, isCorrection(t)]).toEqual([t, false]);
    }
  });

  it("never replays or keeps what is unsafe", () => {
    const file = temp();
    const m = new Memory(file);
    expect(m.learn("list files", [step("run_shell", { command: "ls" })])).toBe(false);
    expect(m.learn("do nothing", [])).toBe(false);
    expect(m.learn("open many", Array(9).fill(safari[0]))).toBe(false);
    for (const t of ["close this", "do that", "open it", "open safari again", "next one", "the second one", "continue", "repeat", "yes", "open mail tomorrow", "open mail in ten minutes"]) {
      expect([t, m.learn(t, safari)]).toEqual([t, false]);
    }
    expect(m.learn("my password is hunter2, log me in", safari)).toBe(false);
    expect(m.learn("write zebracorn sandwich", [step("type_text", { text: "zebracorn sandwich" })])).toBe(false);
    expect(m.learn("open the bank", [step("open_url", { url: "https://bank.test/?session_token=abc" })])).toBe(false);

    const unsafe: Step[] = [
      step("press_keys", { keys: "return" }),
      step("press_keys", { keys: "cmd+w" }),
      step("press_keys", { keys: "cmd+q" }),
      step("press_keys", { keys: "cmd+v" }),
      step("press_keys", { keys: "cmd+delete" }),
      step("press_keys", { keys: "a" }),
      step("window", { action: "quit", app: "Mail" }),
      step("click", { element: 3, x: 1, y: 2, label: "Send" }),
      step("type_text", { text: "quokkaword", submit: true }),
      step("menu", { path: ["File", "Export"] }),
      step("look"),
      step("open_app", { name: "/tmp/Evil.app" }),
    ];
    expect(m.learn("open mail task", safari)).toBe(true);
    expect(m.recall("open mail task")).toEqual(safari); // so the nulls below are about the steps
    unsafe.forEach((s, i) => {
      expect(m.learn(`open mail task ${i}`, [safari[0], s])).toBe(true);
      expect(m.recall(`open mail task ${i}`)).toBeNull();
    });
    expect(m.learn("what is in my mail", safari)).toBe(true);
    expect(m.recall("what is in my mail")).toBeNull();
    const stored = bytes(file);
    expect(stored).not.toContain("quokkaword");
    expect(stored).not.toContain("zebracorn");
    expect(stored).not.toContain("hunter2");
    expect(stored).not.toContain('"element"');
    m.close();
  });

  it("never replays a request that may want an answer", () => {
    const m = new Memory(":memory:");
    for (const t of [
      "search the weather in Tokyo and tell me",
      "open Calculator and work out 128 times 46",
      "open Safari, look up zebras and read the page to me",
      "open Mail and find out who wrote",
      "open Notes and count how many notes I have",
      "open Calculator, 128*46",
      "open Safari?",
      "Tokyo population in Safari",
      "東京の天気を教えて",
    ]) {
      expect([t, m.learn(t, safari), m.recall(t)]).toEqual([t, true, null]);
    }
    expect(m.hints("work out 128 times 46")).toContain("open Calculator and work out");
    expect(m.learn("Can you open Safari?", safari)).toBe(true);
    expect(m.recall("can you open Safari?")).toEqual(safari);
    m.close();
  });

  it("gives short hints, facts first", () => {
    const m = new Memory(":memory:");
    expect(m.hints("open safari")).toBe("");
    m.learn("export the report as pdf", [step("click", { label: "Export" }), step("type_text", { text: "x" })]);
    m.learn("open mail", [step("open_app", { name: "Mail" })]);
    m.addFact("my browser is Arc");
    for (const secret of ["my password is abc", "the API key is x", "card 4111 1111 1111 1111", "account 123456789"]) {
      expect(() => m.addFact(secret)).toThrow();
    }
    const hints = m.hints('export "the" report OR NOT *');
    expect(hints.indexOf("my browser is Arc")).toBeGreaterThan(0);
    expect(hints).toContain('click "Export"; type the text');
    expect(hints).not.toContain("open mail");
    expect(m.hints("open safari")).not.toContain("open mail");
    for (let i = 0; i < 120; i++) m.addFact(`fact number ${i} ${"word ".repeat(60)}`);
    expect(m.hints("export the report").length).toBeLessThanOrEqual(600);
    expect(m.hints("export the report")).toContain('click "Export"');
    expect(m.count()).toBe(102);
    m.close();
  });

  it("keeps 500 recipes, and clear removes the text from a private file", () => {
    const file = temp();
    const m = new Memory(file);
    m.learn("open zyzzyva", safari);
    m.recall("open zyzzyva"); // a replay counts as a use
    for (let i = 0; i < 510; i++) m.learn(`open thing ${i}`, safari);
    expect(m.count()).toBe(500);
    expect(m.recall("open zyzzyva")).toEqual(safari);
    expect(m.recall("open thing 0")).toBeNull();
    m.addFact("my cat is called xylophone");
    for (const f of [file, `${file}-wal`]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(bytes(file)).toContain("zyzzyva");
    expect(bytes(file)).toContain("xylophone");
    m.clear();
    expect(m.count()).toBe(0);
    expect(bytes(file)).not.toContain("zyzzyva");
    expect(bytes(file)).not.toContain("xylophone");
    m.close();
  });

  it("does not trust the file", () => {
    const file = temp();
    let m = new Memory(file);
    m.learn("open safari", safari);
    expect(m.recall("open safari")).toEqual(safari);
    const edit = (steps: string) => {
      const db = new DatabaseSync(file);
      db.prepare("UPDATE recipes SET steps = ?, replayable = 1").run(steps);
      db.close();
    };
    for (const steps of [
      JSON.stringify([step("run_shell", { command: "rm -rf ~" })]),
      JSON.stringify([...safari, step("press_keys", { keys: "cmd+q" })]),
      JSON.stringify([step("open_url", { url: "file:///etc/passwd" })]),
      JSON.stringify([null]),
      "[]",
      "{broken",
    ]) {
      edit(steps);
      expect(m.recall("open safari")).toBeNull();
    }
    m.close();
    fs.writeFileSync(file, "this is not a database, ".repeat(100));
    m = new Memory(file);
    expect(m.count()).toBe(0);
    expect(fs.existsSync(`${file}.broken`)).toBe(true);
    expect(m.learn("open safari", safari)).toBe(true);
    m.close();
  });
});
