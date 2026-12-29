import fs from "node:fs";
import path from "node:path";

const LABEL = "local.sky-dive";

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Starts the app hidden at login, and again only after a crash: a normal Quit exits with 0.
 * launchd runs the executable inside the bundle, so macOS gives it the permissions of the app.
 */
function launchAgent(executable: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(executable)}</string>
    <string>--hidden</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>AssociatedBundleIdentifiers</key><string>${LABEL}</string>
</dict>
</plist>
`;
}

/** Writes or removes the LaunchAgent in `dir`. launchd reads it at the next login. */
export function syncLaunchAgent(on: boolean, executable: string, dir: string): void {
  const file = path.join(dir, `${LABEL}.plist`);
  if (!on) return fs.rmSync(file, { force: true });
  const content = launchAgent(executable);
  // Written only when it differs, because macOS announces every new background item.
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, content);
}
