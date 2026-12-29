import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../engine/config.js";
import { DEFAULT_SETTINGS } from "../shared/types.js";

describe("config", () => {
  it("survives a broken file and bad input, and keeps the file private", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sky-dive-"));
    const file = path.join(dir, "new", "config.json");
    expect(new ConfigStore(path.join(dir, "missing.json")).getSettings()).toEqual(DEFAULT_SETTINGS);
    new ConfigStore(file).update({ voice: "v", brainModel: 5, speakAnswers: false, extra: "x" });
    expect(new ConfigStore(file).getSettings()).toEqual({ ...DEFAULT_SETTINGS, voice: "v", speakAnswers: false });
    expect(new ConfigStore(file).update({ brainModel: "remote|model", quickModel: "cloud" }))
      .toEqual({ ...DEFAULT_SETTINGS, voice: "v", speakAnswers: false });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.writeFileSync(file, "{broken");
    expect(new ConfigStore(file).update(null)).toEqual(DEFAULT_SETTINGS);
    fs.rmSync(dir, { recursive: true });
  });
});
