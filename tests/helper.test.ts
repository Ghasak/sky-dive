import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NativeHelper } from "../engine/helper.js";

// A stand-in for the Swift helper: it answers every line with its process id, and dies on "die".
const SCRIPT = `#!/usr/bin/env node
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, cmd } = JSON.parse(line);
  if (cmd === "die") process.exit(1);
  if (cmd === "hang") return;
  process.stdout.write(JSON.stringify({ id, ok: true, pid: process.pid }) + "\\n");
});
`;

describe("helper", () => {
  it("starts a dead helper again, more slowly when it keeps dying, and calls wait for it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sky-dive-"));
    const binary = path.join(dir, "helper");
    fs.writeFileSync(binary, SCRIPT, { mode: 0o755 });
    const helper = new NativeHelper(binary, () => {});
    const first = (await helper.call("pid")).pid;
    await expect(helper.call("die")).rejects.toThrow("stopped");
    const second = (await helper.call("pid")).pid;
    expect(second).not.toBe(first);
    await expect(helper.call("die")).rejects.toThrow("stopped");
    const at = Date.now();
    expect((await helper.call("pid")).pid).not.toBe(second);
    expect(Date.now() - at).toBeGreaterThanOrEqual(400);
    helper.dispose();
    await expect(helper.call("pid")).rejects.toThrow("stopped");
    fs.rmSync(dir, { recursive: true });
  });

  it("replaces a helper that hangs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sky-dive-"));
    const binary = path.join(dir, "helper");
    fs.writeFileSync(binary, SCRIPT, { mode: 0o755 });
    const helper = new NativeHelper(binary, () => {}, 300);
    const first = (await helper.call("pid")).pid;
    await expect(helper.call("hang")).rejects.toThrow("did not answer (hang)");
    expect((await helper.call("pid")).pid).not.toBe(first);
    helper.dispose();
    fs.rmSync(dir, { recursive: true });
  });
});
