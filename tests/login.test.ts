import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { syncLaunchAgent } from "../electron/login.js";

describe("login item", () => {
  it("writes the LaunchAgent only when it differs, and removes it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sky-dive-"));
    const agents = path.join(dir, "LaunchAgents");
    const file = path.join(agents, "local.sky-dive.plist");
    syncLaunchAgent(true, "/A & B/sky-dive", agents);
    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("<string>/A &amp; B/sky-dive</string>\n    <string>--hidden</string>");
    expect(content).toContain("<key>SuccessfulExit</key><false/>");
    fs.utimesSync(file, 0, 0);
    syncLaunchAgent(true, "/A & B/sky-dive", agents);
    expect(fs.statSync(file).mtimeMs).toBe(0);
    syncLaunchAgent(false, "", agents);
    syncLaunchAgent(false, "", agents);
    expect(fs.existsSync(file)).toBe(false);
    fs.rmSync(dir, { recursive: true });
  });
});
