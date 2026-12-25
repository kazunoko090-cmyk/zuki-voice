#!/bin/bash
# Zuki Voice ネイティブアプリを組む
#   ./native/build.sh            組むだけ（native/.build/Zuki Voice.app。今のアプリには触らない）
#   ./native/build.sh --test     試し用を組む（native/.build/ZVTest.app。送り先・置き場所・貼り付けが別）
#   ./native/build.sh --install  組んである native/.build/Zuki Voice.app を /Applications に入れる
#                                （入れた後、許可の入れ直しが要る。先にずくの OK をもらう）
set -euo pipefail
cd "$(dirname "$0")"

OUT="$PWD/.build"
DEST="/Applications/Zuki Voice.app"
MODE="${1:-}"

if [ "$MODE" = "--install" ]; then
  APP="$OUT/Zuki Voice.app"
  codesign --verify --strict "$APP"
  pkill -x ZukiVoice 2>/dev/null || true
  rm -rf "$DEST"
  ditto "$APP" "$DEST"
  codesign --verify --strict "$DEST"
  echo "入れました: $DEST"
  exit 0
fi

NAME="Zuki Voice"; EXE="ZukiVoice"; BID="com.kazunoko090.zukivoice.app"; FLAGS=(); EXTRA=()
if [ "$MODE" = "--test" ]; then
  NAME="ZVTest"; EXE="ZVTest"; BID="com.kazunoko090.zukivoice.test"; FLAGS=(-D TESTING); EXTRA=(testing.swift)
fi
APP="$OUT/$NAME.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Command Line Tools の既知の不具合（include/swift に module.modulemap と bridging.modulemap が
# 二重にあって「redefinition of module 'SwiftBridging'」になる）を、システムを触らずに
# 古い方を空ファイルに見せかけて回避する。SDK はコンパイラと版が合う 15.2 を使う。
cat > "$TMP/vfs.yaml" <<'YAML'
{ "version": 0, "case-sensitive": "false", "roots": [
  { "name": "/Library/Developer/CommandLineTools/usr/include/swift", "type": "directory",
    "contents": [ { "name": "module.modulemap", "type": "file", "external-contents": "/dev/null" } ] } ] }
YAML
SDK="/Library/Developer/CommandLineTools/SDKs/MacOSX15.2.sdk"
[ -d "$SDK" ] || SDK="$(xcrun --show-sdk-path)"

swiftc -O -swift-version 5 -target arm64-apple-macosx13.0 -sdk "$SDK" ${FLAGS[@]+"${FLAGS[@]}"} \
  -Xcc -ivfsoverlay -Xcc "$TMP/vfs.yaml" -vfsoverlay "$TMP/vfs.yaml" \
  -o "$TMP/$EXE" main.swift compress.swift send.swift unsent.swift ${EXTRA[@]+"${EXTRA[@]}"} \
  -framework AppKit -framework AVFoundation -framework CoreAudio -framework AudioToolbox -framework ServiceManagement

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$TMP/$EXE" "$APP/Contents/MacOS/$EXE"
cp Info.plist "$APP/Contents/Info.plist"
if [ "$MODE" = "--test" ]; then
  P="$APP/Contents/Info.plist"
  plutil -replace CFBundleExecutable -string "$EXE" "$P"
  plutil -replace CFBundleIdentifier -string "$BID" "$P"
  plutil -replace CFBundleName -string "$NAME" "$P"
  plutil -replace NSAppTransportSecurity -json '{"NSAllowsLocalNetworking":true,"NSAllowsArbitraryLoads":true}' "$P"
fi
# 署名：この Mac だけの自分用の証明書（2026-12-25 ずく OK）。組み直しても「同じアプリ」に見えるので、許可が外れない。
# 無い時は ad-hoc（組むたびに許可の入れ直しが要る）
KC="$HOME/Library/Keychains/zukivoice-sign.keychain-db"
KP="$HOME/Library/Application Support/ZukiVoice/sign/keychain-pass"
if [ -f "$KC" ] && [ -f "$KP" ]; then
  security unlock-keychain -p "$(cat "$KP")" "$KC"
  ID="$(security find-identity -p codesigning "$KC" | grep -oE '[0-9A-F]{40}' | head -1)"
  codesign --force --sign "$ID" --keychain "$KC" --timestamp=none --identifier "$BID" \
    -r="designated => identifier \"$BID\" and certificate leaf = H\"$ID\"" "$APP"
else
  echo "自分用の証明書が無いので ad-hoc で署名します（入れ替えたら許可の入れ直しが要ります）"
  codesign --force --sign - --identifier "$BID" "$APP"
fi
codesign --verify --strict "$APP"
echo "組みました: $APP"
