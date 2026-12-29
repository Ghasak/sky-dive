#!/usr/bin/env bash
# `npm run update`: builds a new app, swaps it with the running one, and puts the old one back when the new one fails.
set -euo pipefail
cd "$(dirname "$0")/.."

name="sky-dive"
label="local.$name"
app="$PWD/release/$name.app"
old="$PWD/release/previous.app"
new="$PWD/release/update.noindex/$name.app" # Spotlight skips .noindex folders
status="$HOME/Library/Application Support/$name/status.json"
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
lsregister="${LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}"
main="^$app/Contents/MacOS/$name( |\$)"

running() { pgrep -f "$main" >/dev/null; }
loaded() { launchctl print "$domain/$label" >/dev/null 2>&1; }

stop_app() {
  if loaded; then launchctl bootout "$domain/$label" 2>/dev/null || true; fi
  pkill -TERM -f "$main" || true # a normal quit, also for an app that was opened by hand
  for _ in $(seq 100); do
    if ! running && ! loaded; then return 0; fi
    sleep 0.1
  done
  return 1
}

# Under launchd it also comes back after a crash. The app writes the plist itself.
start_app() {
  if grep -qF "<string>$app/Contents/MacOS/$name</string>" "$plist" 2>/dev/null &&
    launchctl bootstrap "$domain" "$plist"; then
    echo "Started by launchd."
  else
    open -g "$app" --args --hidden
    echo "Started."
  fi
}

# Prints what the app says about itself. 1: nothing newer than $1 yet. 2: it cannot hear or control.
report() {
  node - "$status" "$1" <<'JS'
const [file, since] = process.argv.slice(-2);
let s;
try {
  s = JSON.parse(require("fs").readFileSync(file, "utf8"));
  if (s.time < Number(since) || s.parakeet === "loading") process.exit(1);
  process.kill(s.pid, 0);
} catch {
  process.exit(1);
}
const line = (what, value) => console.log(`${what}:`.padEnd(15) + value);
const allowed = (yes) => (yes ? "allowed" : "MISSING: allow it in System Settings, Privacy & Security");
line("App", `running, version ${s.version}, pid ${s.pid}`);
line("Parakeet", s.parakeet);
line("Brain", s.brain);
line("Accessibility", allowed(s.accessibility));
line("Screen", allowed(s.screen));
process.exit(s.parakeet === "ready" ? 0 : 2);
JS
}

# Starts the app and waits up to 60 s. The first start after a build needs about 30 s for Parakeet.
start_and_check() {
  local since end code
  since="$(node -e 'console.log(Date.now())')"
  start_app
  end=$((SECONDS + ${SKY_WAIT:-60}))
  while [ "$SECONDS" -lt "$end" ]; do
    code=0
    report "$since" || code=$?
    case $code in
      0) return 0 ;;
      2) return 1 ;;
    esac
    sleep 1
  done
  echo "No ready answer from the app in ${SKY_WAIT:-60} s."
  return 1
}

rm -rf "$PWD/release/update.noindex"
trap 'rm -rf "$PWD/release/update.noindex"' EXIT
echo "Building..."
npm run build
bash scripts/build-app.sh "$new"

echo "Stopping the running app..."
if ! stop_app; then
  echo "The running app did not quit. Nothing was changed."
  exit 1
fi
had_old=""
if [ -d "$app" ]; then
  had_old=1
  rm -rf "$old"
  mv "$app" "$old"
  "$lsregister" -u "$old" >/dev/null 2>&1 || true # so nothing opens the old one by mistake
fi
mv "$new" "$app"
"$lsregister" -f "$app"

if start_and_check; then
  echo "Update done."
  exit 0
fi

if [ -z "$had_old" ]; then
  echo "The new app failed, and there is no earlier one to put back."
  exit 1
fi
echo "The new app failed. Putting the old one back..."
stop_app || pkill -KILL -f "$main" || true
rm -rf "$app"
mv "$old" "$app"
"$lsregister" -f "$app"
start_app
sleep 5
if running; then echo "The old app runs again."; else echo "The old app did not start. Open $app by hand."; fi
exit 1
