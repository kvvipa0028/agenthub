#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP_DIR="$ROOT_DIR/apps/desktop"
TAURI_DIR="$DESKTOP_DIR/src-tauri"
BIN_PATH="$TAURI_DIR/target/release/agenthub-desktop"
OUT_APP="$DESKTOP_DIR/dist-macos/AgentHub Desktop.app"
USER_APP="$HOME/Applications/AgentHub Desktop.app"

echo "1) Building React frontend..."
npm run build -w @agenthub/desktop --prefix "$ROOT_DIR"

echo "2) Building Rust Tauri release binary (custom-protocol embedded assets)..."
cargo build --release --features custom-protocol --manifest-path "$TAURI_DIR/Cargo.toml"

if ! strings "$BIN_PATH" | grep '/assets/index-' >/dev/null 2>&1; then
  echo "FATAL: release binary is missing embedded frontend /assets/index-* bundle!" >&2
  exit 1
fi

echo "3) Assembling macOS .app bundle..."
rm -rf "$OUT_APP"
mkdir -p "$OUT_APP/Contents/MacOS" "$OUT_APP/Contents/Resources"
cp "$BIN_PATH" "$OUT_APP/Contents/MacOS/agenthub-desktop"
chmod 755 "$OUT_APP/Contents/MacOS/agenthub-desktop"
cp "$TAURI_DIR/icons/icon.icns" "$OUT_APP/Contents/Resources/icon.icns"

cat > "$OUT_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>AgentHub Desktop</string>
  <key>CFBundleExecutable</key>
  <string>agenthub-desktop</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.agenthub.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>AgentHub Desktop</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.5.0</string>
  <key>CFBundleVersion</key>
  <string>1.5.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$OUT_APP"

mkdir -p "$HOME/Applications"
rm -rf "$USER_APP"
cp -R "$OUT_APP" "$USER_APP"

echo "Packaged: $OUT_APP"
echo "Installed: $USER_APP"
