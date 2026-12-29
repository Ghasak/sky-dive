import { describe, expect, it } from "vitest";
import { isEcho, isFiller, isStop, isUnfinished, Listener, SentenceSplitter, SpeechDetector, toPcmBase64 } from "../src/lib/speech.js";

const feed = (d: SpeechDetector, rms: number, n: number, talking = false) =>
  Array.from({ length: n }, () => d.push(rms, talking)).filter(Boolean);

describe("speech", () => {
  it("finds start and end, and ignores room noise and short clicks", () => {
    const d = new SpeechDetector(450);
    expect(feed(d, 0.003, 100)).toEqual([]);
    expect(feed(d, 0.2, 2)).toEqual([]);
    expect(feed(d, 0.003, 5)).toEqual([]);
    expect(feed(d, 0.1, 20)).toEqual(["start"]);
    expect(feed(d, 0.003, 10)).toEqual([]);
    expect(feed(d, 0.003, 5)).toEqual(["end"]);
  });
  it("needs louder and longer speech to interrupt the assistant", () => {
    const d = new SpeechDetector(450);
    expect(feed(d, 0.015, 30, true)).toEqual([]);
    expect(feed(d, 0.1, 7, true)).toEqual(["start"]);
  });
  it("does not learn its own echo as room noise", () => {
    const d = new SpeechDetector(450);
    feed(d, 0.02, 100, true);
    expect(feed(d, 0.05, 5)).toEqual(["start"]);
  });
  it("keeps a sentence together when the speaker pauses in the middle", async () => {
    // The fake transcriber answers with the number of loud frames it was given.
    const transcribe = async (pcm: string) => {
      const bytes = atob(pcm);
      let loud = 0;
      for (let i = 1; i < bytes.length; i += 1024) if (bytes.charCodeAt(i) === 0x33) loud++;
      return `${loud}.`;
    };
    const finals: string[][] = [];
    const listener = new Listener(transcribe, {
      start: () => {},
      partial: () => {},
      final: (text, said) => finals.push([text, said]),
      error: (e) => {
        throw e;
      },
    });
    const hear = async (value: number, frames: number) => {
      for (let i = 0; i < frames; i++) listener.push(new Float32Array(512).fill(value));
      await new Promise((r) => setTimeout(r));
    };
    const word = async () => {
      await hear(0.4, 10);
      await hear(0, 25); // 800 ms
    };
    await word();
    await word();
    expect(finals).toEqual([["10.", "10."], ["20.", "10."]]);
    await hear(0, 60);
    await word();
    listener.forget();
    await word();
    expect(finals.slice(2)).toEqual([["10.", "10."], ["10.", "10."]]);
    listener.forget();
    await hear(0.4, 950); // half a minute of steady noise still ends
    expect(finals.length).toBe(5);
  });
  it("ends a command while somebody further away goes on talking", () => {
    const d = new SpeechDetector(450);
    feed(d, 0.02, 30); // the other person
    feed(d, 0.12, 30); // the user
    expect(feed(d, 0.03, 30)).toEqual(["end"]);
    expect(feed(d, 0.03, 60)).toEqual([]); // and the other person starts nothing
    expect(feed(d, 0.09, 10)).toEqual(["start"]);
  });
  it("ends when no new words come, so a fan or music cannot keep it listening", async () => {
    let words = "Open Safari.";
    const finals: string[] = [];
    const l = new Listener(async () => words, { start: () => {}, partial: () => {}, final: (text) => finals.push(text), error: () => {} });
    const noise = async (n: number) => {
      for (let i = 0; i < n; i++) {
        l.push(new Float32Array(512).fill(0.1));
        await new Promise((r) => setTimeout(r));
      }
    };
    await noise(120);
    expect(finals[0]).toBe("Open Safari.");
    words = "";
    await noise(200);
    expect(l.speaking).toBe(false);
  });
  it("waits for the rest of a sentence that sounds unfinished", async () => {
    for (const s of ["Hi, Hello", "And the prompt is about", "Go to the box and.", "It seems you cannot find it. So the prompt is a cloud, uh you can see it."]) expect(isUnfinished(s)).toBe(true);
    for (const s of ["Write hello in this box.", "stop", "", "Are you listening to me right now?"]) expect(isUnfinished(s)).toBe(false);
    const finals: string[] = [];
    const listener = new Listener(async (pcm) => (pcm.length > 60_000 ? "Write to Tom." : "Write to"), {
      start: () => {}, partial: () => {}, final: (text) => finals.push(text), error: () => {},
    });
    const word = async () => {
      for (let i = 0; i < 25; i++) listener.push(new Float32Array(512).fill(i < 10 ? 0.4 : 0));
      await new Promise((r) => setTimeout(r, 20));
    };
    await word();
    expect(finals).toEqual([]);
    await word();
    await new Promise((r) => setTimeout(r, 900));
    expect(finals).toEqual(["Write to Tom."]);
  });
  it("cuts streamed text into clean sentences", () => {
    const s = new SentenceSplitter();
    expect(s.push("Opening **Safari")).toEqual([]);
    expect(s.push("** now. It costs 3.5 dollars")).toEqual(["Opening Safari now."]);
    expect(s.push("!\n ")).toEqual(["It costs 3.5 dollars!"]);
    expect(s.push("Done")).toEqual([]);
    expect(s.flush()).toEqual(["Done"]);
  });
  it("tells instructions from fillers, echo and stop words", () => {
    expect(isFiller("Um, hmm.")).toBe(true);
    expect(isFiller("")).toBe(true);
    expect(isFiller("Open mail")).toBe(false);
    expect(isEcho("I'm ready.", "Hi, I'm ready. What should I do?")).toBe(true);
    expect(isEcho("open mail", "Hi, I'm ready.")).toBe(false);
    expect(isStop("Please stop.")).toBe(true);
    expect(isStop("Never mind.")).toBe(true);
    expect(isStop("Stop, stop!")).toBe(true);
    expect(isStop("Cancel that.")).toBe(true);
    expect(isStop("stop the music in Spotify")).toBe(false);
  });
  it("encodes 16-bit little-endian PCM", () => {
    expect(atob(toPcmBase64([new Float32Array([0, 1, -1])]))).toBe("\x00\x00\xff\x7f\x01\x80");
  });
});
