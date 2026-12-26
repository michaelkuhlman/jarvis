#!/bin/bash
# Jarvis setup for macOS: installs everything Jarvis needs. Safe to run again: finished steps are skipped.
#
#   bash scripts/setup-mac.sh
#
# Needs an Apple Silicon Mac (M1 or newer) with macOS 14 or newer. Never asks for a password: everything goes into
# the Jarvis folder, apart from uv and Claude Code (~/.local/bin), the app launcher and the daily update check.
#
#   --deps-only    only dependencies + models (used after an update); no launcher or update check
#   --no-launcher  skip Jarvis.app (~/Applications + a link on the desktop)
#   --no-task      skip the daily update check (launchd)
#   --relaunch     start Jarvis when done
#   --test         run the offline engine test at the end (no mic or speakers needed)
#
# Keep it compatible with bash 3.2, which is what macOS ships.
set -euo pipefail

DEPS_ONLY=0 NO_LAUNCHER=0 NO_TASK=0 RELAUNCH=0 TEST=0
for a in "$@"; do
  case "$a" in
    --deps-only) DEPS_ONLY=1 ;;
    --no-launcher) NO_LAUNCHER=1 ;;
    --no-task) NO_TASK=1 ;;
    --relaunch) RELAUNCH=1 ;;
    --test) TEST=1 ;;
    *) echo "Unknown option: $a" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$ROOT/data"
TOOLS="$ROOT/.tools"
CACHE="$ROOT/.cache"
mkdir -p "$DATA" "$TOOLS/bin" "$CACHE"
LOG="$DATA/setup.log"

NODE_VERSION=v26.15.1
NODE_SHA=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515
WHISPER_COMMIT=5eaee0cc9024eb9e9a99469199920c8b7f5cb9ec # b5907, the build Windows uses
CMAKE_VERSION=4.5.1

say() { echo "$*"; echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >>"$LOG"; }
fail() { say "ERROR: $*"; exit 1; }
trap 'say "ERROR: setup stopped at line $LINENO. See the output above."' ERR
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
jarvis_running() { pgrep -f "$ROOT/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" >/dev/null 2>&1; }

say "=== Jarvis setup in $ROOT"

# ---------------------------------------------------------------- this Mac
[ "$(uname -s)" = Darwin ] || fail "This script is for macOS. On Windows run scripts\\setup.ps1."
if [ "$(uname -m)" != arm64 ]; then
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
    fail "This terminal runs under Rosetta. Run: arch -arm64 /bin/bash \"$0\" $*"
  fi
  fail "Jarvis needs an Apple Silicon Mac (M1 or newer): its speech software has no Intel Mac version."
fi
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || fail "Jarvis needs macOS 14 or newer (this is $(sw_vers -productVersion)). Update macOS first."

if ! xcode-select -p >/dev/null 2>&1; then
  say "Apple's Command Line Tools are missing. A window opens: click Install, then Agree (5-15 minutes)."
  xcode-select --install >/dev/null 2>&1 || true
  i=0
  until xcode-select -p >/dev/null 2>&1; do
    i=$((i + 1))
    [ $i -lt 360 ] || fail "The Command Line Tools are still missing after an hour. Run: xcode-select --install"
    sleep 10
  done
fi

export PATH="$TOOLS/bin:$TOOLS/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# ---------------------------------------------------------------- Node.js (its own copy), uv, Claude Code
if [ "$("$TOOLS/node/bin/node" -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  say "Downloading Node.js $NODE_VERSION ..."
  tgz="$CACHE/node.tar.gz"
  curl -fL --retry 4 --retry-delay 3 -sS -o "$tgz" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-arm64.tar.gz"
  [ "$(sha "$tgz")" = "$NODE_SHA" ] || { rm -f "$tgz"; fail "Checksum mismatch for Node.js"; }
  rm -rf "$TOOLS/node"
  mkdir -p "$TOOLS/node"
  tar -xzf "$tgz" -C "$TOOLS/node" --strip-components 1
  rm -f "$tgz"
fi
if ! command -v uv >/dev/null 2>&1; then
  say "Installing uv (Python manager) ..."
  curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$HOME/.local/bin" UV_NO_MODIFY_PATH=1 sh
fi
if ! command -v claude >/dev/null 2>&1; then
  say "Installing Claude Code (official installer) ..."
  curl -fsSL https://claude.ai/install.sh | bash
fi
# Jarvis opened from the Finder does not see the shell's PATH, so remember an unusual location (npm under nvm, ...).
c="$(command -v claude || true)"
case "$c" in
  "") fail "Claude Code did not install. See https://claude.com/claude-code" ;;
  "$HOME/.local/bin/claude" | /opt/homebrew/bin/claude | /usr/local/bin/claude | "$TOOLS/bin/claude") ;;
  *) ln -sf "$c" "$TOOLS/bin/claude" ;;
esac

# A dependency update needs Jarvis closed.
if [ $RELAUNCH = 1 ]; then
  i=0
  while jarvis_running && [ $i -lt 40 ]; do sleep 0.5; i=$((i + 1)); done
fi

# ---------------------------------------------------------------- Node packages (Electron, terminal, QR codes)
ELECTRON_APP="$ROOT/node_modules/electron/dist/Electron.app"
lock="$(sha "$ROOT/package-lock.json")"
if [ ! -d "$ELECTRON_APP" ] || [ "$(cat "$ROOT/node_modules/.jarvis-lock" 2>/dev/null || true)" != "$lock" ]; then
  if jarvis_running; then
    say "Jarvis is open, so the Node packages will update the next time it starts."
    date >"$DATA/pending-setup"
  else
    say "Installing Node packages ..."
    (cd "$ROOT" && npm ci --no-audit --no-fund)
    [ -d "$ELECTRON_APP" ] || (cd "$ROOT" && node node_modules/electron/install.js)
    [ -d "$ELECTRON_APP" ] || fail "Electron did not install ($ELECTRON_APP is missing)."
    echo "$lock" >"$ROOT/node_modules/.jarvis-lock"
  fi
fi
# node-pty's npm package can lose this flag; without it no terminal starts ("posix_spawnp failed").
chmod +x "$ROOT"/node_modules/node-pty/prebuilds/darwin-*/spawn-helper 2>/dev/null || true

# ---------------------------------------------------------------- Python voice engine
PY="$ROOT/venv/bin/python"
if [ ! -x "$PY" ]; then
  say "Creating the Python environment (Python 3.13) ..."
  uv venv --python 3.13 "$ROOT/venv"
fi
req="$(sha "$ROOT/requirements.txt")"
if [ "$(cat "$ROOT/venv/.jarvis-requirements" 2>/dev/null || true)" != "$req" ]; then
  if jarvis_running; then
    say "Jarvis is open, so the Python packages will update the next time it starts."
    date >"$DATA/pending-setup"
  else
    say "Installing Python packages (wake word, speech recognition, voices) ..."
    uv pip install --python "$PY" -r "$ROOT/requirements.txt"
    echo "$req" >"$ROOT/venv/.jarvis-requirements"
  fi
fi
if ! ls "$ROOT"/venv/lib/python3*/site-packages/openwakeword/resources/models/hey_jarvis_v0.1.onnx >/dev/null 2>&1; then
  say 'Downloading the "Hey Jarvis" wake-word model ...'
  "$PY" -c "from openwakeword.utils import download_models; download_models(['hey_jarvis'])"
fi

# ---------------------------------------------------------------- models (verified by SHA-256, same as setup.ps1)
HF=https://huggingface.co
KO=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
PV=$HF/jgkawell/jarvis/resolve/main/en/en_GB/jarvis
get() { # path url sha256
  local dest="$ROOT/$1"
  if [ -f "$dest" ] && [ "$(sha "$dest")" = "$3" ]; then return 0; fi
  mkdir -p "$(dirname "$dest")"
  say "Downloading $(basename "$dest") ..."
  curl -fL --retry 4 --retry-delay 3 -sS -o "$dest.part" "$2" || fail "Download failed: $2"
  [ "$(sha "$dest.part")" = "$3" ] || { rm -f "$dest.part"; fail "Checksum mismatch for $2"; }
  mv -f "$dest.part" "$dest"
}
get models/ggml-base.en.bin "$HF/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin" a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002
get models/ggml-small.en-q5_1.bin "$HF/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin" bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30
get models/kokoro-v1.0.int8.onnx "$KO/kokoro-v1.0.int8.onnx" 6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb
get models/voices-v1.0.bin "$KO/voices-v1.0.bin" bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d
get models/piper/jarvis-high.onnx "$PV/high/jarvis-high.onnx" 9791877d9c099fabbf30be2825e011451c39b3431e21e81e866f5b6507e72993
get models/piper/jarvis-high.onnx.json "$PV/high/jarvis-high.onnx.json" d0b8772d81c1da2fcdfd79e90bff027f46f040450e1deb89b43a9f6b1946c5a7
get models/piper/jarvis-medium.onnx "$PV/medium/jarvis-medium.onnx" 3f6534bd4050931b4c7d16ef777bafa2d90eb1e7baa8af9358623ffe609506da
get models/piper/jarvis-medium.onnx.json "$PV/medium/jarvis-medium.onnx.json" f2c2d77f64ed6e771fc7d2defa59cd47d6bd03c3e7602c732d63ea46954f2553

# ---------------------------------------------------------------- whisper.cpp (no Mac download exists, so build it)
WHISPER="$ROOT/whispercpp/Release/whisper-cli"
if [ ! -x "$WHISPER" ]; then
  say "Building whisper.cpp (speech recognition, a few minutes) ..."
  src="$CACHE/whisper-src"
  rm -rf "$src"
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 https://github.com/ggml-org/whisper.cpp.git "$WHISPER_COMMIT"
  git -C "$src" checkout -q FETCH_HEAD
  # Plain CPU build: whisper-cli starts fresh for every request, and a GPU build would spend that time on start-up.
  uvx --from "cmake==$CMAKE_VERSION" cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DGGML_METAL=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF >"$DATA/whisper-build.log" 2>&1 ||
    fail "whisper.cpp could not be configured. See data/whisper-build.log"
  uvx --from "cmake==$CMAKE_VERSION" cmake --build "$src/build" --config Release --target whisper-cli -j 4 >>"$DATA/whisper-build.log" 2>&1 ||
    fail "whisper.cpp did not build. See data/whisper-build.log"
  mkdir -p "$(dirname "$WHISPER")"
  cp "$src/build/bin/whisper-cli" "$WHISPER"
  rm -rf "$src"
fi

# ---------------------------------------------------------------- update bookkeeping
rm -f "$CACHE/node.tar.gz"
if [ ! -f "$DATA/update-state.json" ] && [ -d "$ROOT/.git" ]; then
  echo "{\"lastSynced\": \"$(git -C "$ROOT" rev-parse HEAD)\"}" >"$DATA/update-state.json"
fi
if ! jarvis_running; then rm -f "$DATA/pending-setup"; fi

if [ $DEPS_ONLY = 0 ]; then
  # ---------------------------------------------------------------- Jarvis.app: a small launcher
  if [ $NO_LAUNCHER = 0 ]; then
    app="$HOME/Applications/Jarvis.app"
    mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
    # "open" makes Electron its own app, so macOS asks for (and remembers) the microphone for it, not for a terminal.
    printf '#!/bin/bash\nexec /usr/bin/open -n -a %q --args %q\n' "$ELECTRON_APP" "$ROOT" >"$app/Contents/MacOS/jarvis"
    chmod +x "$app/Contents/MacOS/jarvis"
    cat >"$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Jarvis</string>
  <key>CFBundleIdentifier</key><string>com.jarvis.launcher</string>
  <key>CFBundleExecutable</key><string>jarvis</string>
  <key>CFBundleIconFile</key><string>jarvis</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict></plist>
EOF
    icons="$CACHE/jarvis.iconset"
    rm -rf "$icons"
    mkdir -p "$icons"
    for s in 16 32 128 256; do
      sips -z $s $s "$ROOT/assets/jarvis.png" --out "$icons/icon_${s}x${s}.png" >/dev/null
      sips -z $((s * 2)) $((s * 2)) "$ROOT/assets/jarvis.png" --out "$icons/icon_${s}x${s}@2x.png" >/dev/null
    done
    iconutil -c icns "$icons" -o "$app/Contents/Resources/jarvis.icns" || say "Icon skipped."
    rm -rf "$icons"
    if [ ! -e "$HOME/Desktop/Jarvis.app" ]; then ln -s "$app" "$HOME/Desktop/Jarvis.app" 2>/dev/null || true; fi
    say "Launcher: Jarvis in ~/Applications (also in Spotlight), with a link on the desktop."
  fi

  # ---------------------------------------------------------------- daily update check
  if [ $NO_TASK = 0 ]; then
    "$PY" "$ROOT/scripts/update-mac.py" --register || say "The daily update check could not be registered."
  fi
fi

# ---------------------------------------------------------------- self-test + launch
if [ $TEST = 1 ]; then
  say "Running the offline engine test ..."
  "$PY" "$ROOT/tests/test_engine.py"
fi
if [ $RELAUNCH = 1 ]; then /usr/bin/open -n -a "$ELECTRON_APP" --args "$ROOT"; fi
say "=== Jarvis setup finished."
