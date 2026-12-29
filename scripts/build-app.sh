#!/usr/bin/env bash
# Makes release/sky-dive.app (or a staged update) from the Electron that npm installed.
# `npm run app` builds first.
set -euo pipefail
cd "$(dirname "$0")/.."

name="sky-dive"
version="$(node -p 'require("./package.json").version')"
app="${1:-release/$name.app}"
case "$app" in
  "release/$name.app"|"$PWD/release/update.noindex/$name.app") ;;
  *) echo "Unexpected app output path" >&2; exit 1 ;;
esac
[[ "$app" = /* ]] || app="$PWD/$app"
if [[ -L release || -L release/update.noindex || -L "$app" ]]; then
  echo "Refusing to build through a symlink" >&2
  exit 1
fi
res="$app/Contents/Resources"

for file in dist/index.html dist-electron/main.cjs dist-electron/preload.cjs native/build/sky-dive-helper; do
  [ -f "$file" ] || { echo "Missing $file. Run: npm run build" >&2; exit 1; }
done

# Electron downloads its app on first use, not at npm install. This does nothing when it is there.
node node_modules/electron/install.js

# A running app reads its files while it runs, so it is never deleted under its feet.
if pgrep -f "^$app/Contents/" >/dev/null; then
  echo "$app is running. Use: npm run update" >&2
  exit 1
fi
if [[ -e "$app" ]]; then
  [[ -x "$app/Contents/MacOS/$name" ]] || { echo "Unexpected output directory" >&2; exit 1; }
  rm -rf "$app"
fi
mkdir -p "$(dirname "$app")"
cp -Rc node_modules/electron/dist/Electron.app "$app"
rm "$res/default_app.asar"

mkdir "$res/app"
cp THIRD_PARTY_NOTICES.md "$res/app/"
cp -R dist dist-electron "$res/app/"
# No "type": "module" here, because main and preload are CommonJS.
printf '{"name":"%s","version":"%s","main":"dist-electron/main.cjs"}\n' "$name" "$version" > "$res/app/package.json"
cp native/build/sky-dive-helper "$res/sky-dive-helper"

iconset="$(mktemp -d)/icon.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" public/icon.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) public/icon.png --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$res/$name.icns"
rm -rf "$(dirname "$iconset")" "$res/electron.icns"

# Electron only counts as packaged when its executable is not named Electron.
mv "$app/Contents/MacOS/Electron" "$app/Contents/MacOS/$name"

plist="$app/Contents/Info.plist"
set_key() { plutil -replace "$1" -string "$2" "$plist"; }
set_key CFBundleExecutable "$name"
set_key CFBundleIdentifier "local.$name"
set_key CFBundleName "$name"
set_key CFBundleDisplayName "$name"
set_key CFBundleShortVersionString "$version"
set_key CFBundleVersion "$version"
set_key CFBundleIconFile "$name.icns"
set_key NSMicrophoneUsageDescription "$name listens to your voice. The audio stays on this Mac."
plutil -remove ElectronAsarIntegrity "$plist" # it names the asar that is gone

xattr -cr "$app"

# macOS knows an app by its signature. With the same certificate in every build, the permissions stay.
certificate="$name Local Dev"
identities="$(security find-identity -p codesigning)"
identity="$(awk -v quoted="\"$certificate\"" 'index($0, quoted) && !hash { hash = $2 } END { print hash }' <<<"$identities")"
if [ -z "$identity" ]; then
  echo "WARNING: no certificate \"$certificate\", so the signature is ad hoc and macOS forgets the permissions" >&2
  echo "WARNING: after each build. Make the certificate once with: bash scripts/make-cert.sh" >&2
fi

# Signs $1 with the identifier $2 and, with a certificate, a requirement that only needs those two.
sign() {
  if [ -n "$identity" ]; then
    codesign --force --sign "$identity" --identifier "$2" \
      -r="designated => identifier \"$2\" and certificate leaf = H\"$identity\"" "$1"
  else
    codesign --force --sign - --identifier "$2" "$1"
  fi
}
sign "$res/sky-dive-helper" "local.$name.helper"
codesign --force --deep --sign "${identity:--}" "$app" # Electron's frameworks and helper apps
sign "$app" "local.$name"                              # then the app itself, with its requirement
codesign --verify --deep --strict "$app"

# macOS must know the app, or the Accessibility prompt cannot add it to its list.
if [ -z "${1:-}" ]; then
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
fi
echo "Built $app"
