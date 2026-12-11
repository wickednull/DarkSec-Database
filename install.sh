#!/usr/bin/env bash
# Install the DarkSec runtime, document tools and Python dependencies.
#
# Supported: Debian/Ubuntu (apt), Fedora (dnf), Arch (pacman), openSUSE
# (zypper), Alpine (apk) and macOS (Homebrew). Run from the repository root:
#
#   ./install.sh                 core app + document/OCR tools + Piper TTS
#   ./install.sh --with-sdr      also install optional radio/GPS tools
#   ./install.sh --no-venv       use the system Python instead of .venv
#   ./install.sh --no-system     skip system packages (tools already installed)
#   ./install.sh --no-piper      skip the optional Piper neural TTS setup
#
set -euo pipefail
cd "$(dirname "$0")"

WITH_SDR=0
MAKE_VENV=1
SKIP_SYSTEM=0
WITH_PIPER=1
[ "${PIPER_SKIP:-0}" = "1" ] && WITH_PIPER=0
for arg in "$@"; do
  case "$arg" in
    --with-sdr) WITH_SDR=1 ;;
    --no-venv) MAKE_VENV=0 ;;
    --no-system) SKIP_SYSTEM=1 ;;
    --no-piper) WITH_PIPER=0 ;;
    -h|--help)
      awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if [ "${SKIP_SYSTEM:-0}" -eq 0 ] && [ "$(id -u)" -ne 0 ] && [ ! -t 0 ]; then
  cat >&2 <<'EOF'
This installer needs an interactive terminal so sudo can ask for your password.
Open a terminal in this folder and run:

    bash install.sh

If the tools are already installed and you do not want system packages, run:

    bash install.sh --no-system
EOF
  exit 1
fi

SUDO=""
if [ "$SKIP_SYSTEM" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "This installer needs root or sudo for system packages." >&2
    echo "Alternatively run: bash install.sh --no-system" >&2
    exit 1
  fi
fi

PM=""
if [ "$SKIP_SYSTEM" -eq 1 ]; then
  PM=""
elif command -v apt-get >/dev/null 2>&1; then PM=apt
elif command -v dnf >/dev/null 2>&1; then PM=dnf
elif command -v pacman >/dev/null 2>&1; then PM=pacman
elif command -v zypper >/dev/null 2>&1; then PM=zypper
elif command -v apk >/dev/null 2>&1; then PM=apk
elif command -v brew >/dev/null 2>&1; then PM=brew
fi

INSTALL_LOG="${TMPDIR:-/tmp}/darksec-install.log"
: > "$INSTALL_LOG" 2>/dev/null || INSTALL_LOG="/tmp/darksec-install.log"

echo "NightWatch installer"
echo "Package manager: ${PM:-not detected}"
echo "Log: $INSTALL_LOG"
echo

install_one() {
  local package="$1"
  case "$PM" in
    apt)
      DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y --no-install-recommends "$package" >>"$INSTALL_LOG" 2>&1
      ;;
    dnf)
      $SUDO dnf install -y "$package" >>"$INSTALL_LOG" 2>&1
      ;;
    pacman)
      $SUDO pacman -S --needed --noconfirm "$package" >>"$INSTALL_LOG" 2>&1
      ;;
    zypper)
      $SUDO zypper --non-interactive install "$package" >>"$INSTALL_LOG" 2>&1
      ;;
    apk)
      $SUDO apk add --no-cache "$package" >>"$INSTALL_LOG" 2>&1
      ;;
    brew)
      brew install "$package" >>"$INSTALL_LOG" 2>&1
      ;;
    *)
      return 1
      ;;
  esac
}

install_group() {
  local label="$1"; shift
  local failed=()
  for package in "$@"; do
    printf '  %-28s ' "$package"
    if install_one "$package"; then
      echo "ok"
    else
      echo "skipped/unavailable (see $INSTALL_LOG)"
      failed+=("$package")
    fi
  done
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "  Note: could not install: ${failed[*]}"
  fi
}

fetch_url() {
  local url="$1" out="$2"
  mkdir -p "$(dirname "$out")"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 2 --connect-timeout 15 -o "$out" "$url" >>"$INSTALL_LOG" 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$out" "$url" >>"$INSTALL_LOG" 2>&1
  else
    "$PYTHON" - "$url" "$out" >>"$INSTALL_LOG" 2>&1 <<'PY'
import sys, urllib.request
urllib.request.urlretrieve(sys.argv[1], sys.argv[2])
PY
  fi
}

download_piper_voice() {
  local root="$1" base="$2" voice="$3"
  local locale rest quality name lang url ext target
  # en_US-lessac-medium -> en/en_US/lessac/medium/en_US-lessac-medium.onnx
  locale="${voice%%-*}"
  rest="${voice#*-}"
  quality="${rest##*-}"
  name="${rest%-*}"
  lang="${locale%%_*}"
  url="$base/$lang/$locale/$name/$quality/$voice"
  for ext in .onnx .onnx.json; do
    target="$root/voices/$voice$ext"
    if [ -s "$target" ] && { [ "$ext" = ".onnx.json" ] || [ "$(wc -c <"$target" 2>/dev/null || echo 0)" -gt 1000000 ]; }; then
      echo "  Voice file present: $(basename "$target")"
      continue
    fi
    echo "  Downloading $(basename "$target")…"
    if ! fetch_url "$url$ext" "$target.tmp"; then
      rm -f "$target.tmp"
      echo "  Piper: voice download failed for $voice (offline?)." >&2
      return 1
    fi
    mv "$target.tmp" "$target"
  done
}

install_piper() {
  local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
  local bin_home="${XDG_BIN_HOME:-$HOME/.local/bin}"
  local root="$data_home/piper"
  local voices="${PIPER_VOICE:-${PIPER_VOICES_INSTALL:-en_US-lessac-medium en_US-joe-medium en_US-danny-low}}"
  local base="${PIPER_VOICE_BASE:-https://huggingface.co/rhasspy/piper-voices/resolve/main}"
  local voice failed=0
  echo
  echo "Setting up optional Piper neural TTS (voices: $voices)"
  mkdir -p "$root/voices" "$bin_home" 2>/dev/null || true

  # Keep Piper in its own venv; it pulls onnxruntime and should not be mixed
  # into the app's requirements. --system-site-packages lets an existing
  # onnxruntime be reused where a wheel is unavailable.
  if [ ! -x "$root/venv/bin/python" ]; then
    echo "  Creating isolated Piper environment…"
    if ! "$PYTHON" -m venv --system-site-packages "$root/venv" >>"$INSTALL_LOG" 2>&1; then
      echo "  Piper: could not create a venv (see $INSTALL_LOG). espeak-ng remains available." >&2
      return 1
    fi
  fi
  local ppy="$root/venv/bin/python"
  if [ ! -x "$root/venv/bin/piper" ] && [ ! -x "$root/venv/bin/piper.exe" ]; then
    echo "  Installing piper-tts (downloads onnxruntime; this can take a minute)…"
    if ! "$ppy" -m pip install --no-cache-dir --upgrade pip >>"$INSTALL_LOG" 2>&1 \
       || ! "$ppy" -m pip install --no-cache-dir piper-tts >>"$INSTALL_LOG" 2>&1; then
      echo "  Piper: pip install failed (see $INSTALL_LOG). espeak-ng remains available." >&2
      return 1
    fi
  fi
  # Expose a stable piper command the app checks explicitly.
  if [ -x "$root/venv/bin/piper" ]; then
    ln -sf "$root/venv/bin/piper" "$bin_home/piper" 2>/dev/null || true
  elif [ ! -x "$bin_home/piper" ]; then
    cat > "$bin_home/piper" <<EOF
#!/usr/bin/env bash
exec "$ppy" -m piper "\$@"
EOF
    chmod +x "$bin_home/piper" 2>/dev/null || true
  fi

  for voice in $voices; do
    download_piper_voice "$root" "$base" "$voice" || failed=1
  done
  echo "  Piper ready: $bin_home/piper"
  echo "  Voices:      $root/voices"
  if [ "$failed" -ne 0 ]; then
    echo "  Some Piper voices could not be downloaded; espeak-ng remains available." >&2
    return 1
  fi
  echo "  (Set PIPER_VOICE=name or PIPER_VOICES_INSTALL=\"name1 name2\" to choose voices.)"
}

if [ -n "$PM" ]; then
  if [ "$PM" = "apt" ]; then
    echo "Updating the package index (this can take a minute)…"
    if ! $SUDO apt-get update -y >>"$INSTALL_LOG" 2>&1; then
      echo "Package index update failed; continuing with installed packages." >&2
    fi
  elif [ "$PM" = "brew" ]; then
    brew update >/dev/null 2>&1 || true
  fi

  case "$PM" in
    apt)
      BASE_PKGS=(python3 python3-venv python3-pip poppler-utils tesseract-ocr
                 tesseract-ocr-eng djvulibre-bin ffmpeg sox espeak-ng git nodejs npm)
      SDR_PKGS=(rtl-sdr hackrf soapysdr-tools soapysdr-module-rtlsdr soapysdr-module-hackrf gpsd-clients multimon-ng direwolf)
      ;;
    dnf)
      BASE_PKGS=(python3 python3-pip poppler-utils tesseract tesseract-langpack-eng
                 djvulibre ffmpeg sox espeak-ng git nodejs npm)
      SDR_PKGS=(rtl-sdr hackrf SoapySDR SoapyRTLSDR SoapyHackRF gpsd-clients multimon-ng direwolf)
      ;;
    pacman)
      BASE_PKGS=(python python-pip poppler tesseract tesseract-data-eng djvulibre
                 ffmpeg sox espeak-ng git nodejs npm)
      SDR_PKGS=(rtl-sdr hackrf soapysdr soapyrtlsdr soapyhackrf gpsd multimon-ng direwolf)
      ;;
    zypper)
      BASE_PKGS=(python3 python3-pip poppler-tools tesseract-ocr
                 tesseract-ocr-traineddata-english djvulibre ffmpeg sox espeak-ng git nodejs npm)
      SDR_PKGS=(rtl-sdr hackrf SoapySDR SoapyRTLSDR SoapyHackRF gpsd multimon-ng direwolf)
      ;;
    apk)
      BASE_PKGS=(python3 py3-pip poppler-utils tesseract-ocr tesseract-ocr-data-eng
                 djvulibre ffmpeg sox espeak-ng git nodejs npm)
      SDR_PKGS=(rtl-sdr hackrf gpsd-clients multimon-ng direwolf)
      ;;
    brew)
      BASE_PKGS=(python3 poppler tesseract djvulibre ffmpeg sox espeak git node npm)
      SDR_PKGS=(rtl-sdr hackrf gpsd multimon-ng direwolf)
      ;;
  esac

  echo "Installing document, OCR and runtime tools:"
  install_group "base" "${BASE_PKGS[@]}"
  echo

  if [ "$WITH_SDR" -eq 1 ]; then
    echo "Installing optional SDR / GPS tools:"
    install_group "sdr" "${SDR_PKGS[@]}"
    echo
    echo "Radio hardware may need a replug (or logout/login) for udev rules."
    echo
  fi
else
  if [ "$SKIP_SYSTEM" -eq 1 ]; then
    echo "Skipping system packages (--no-system)."
  else
    echo "No supported package manager found. Install these packages manually:"
  fi
  echo "  poppler-utils, tesseract-ocr (+ English data), djvulibre-bin, ffmpeg, sox, espeak-ng, git"
  echo "  Python 3.11+ with pip and venv"
  echo
fi

PYTHON=python3
if ! command -v python3 >/dev/null 2>&1; then
  if command -v python >/dev/null 2>&1; then
    PYTHON=python
  else
    echo "Python 3 is not installed." >&2
    exit 1
  fi
fi

if ! "$PYTHON" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)'; then
  echo
  echo "Python 3.11+ is required; found $("$PYTHON" -V 2>&1)." >&2
  echo "Install a newer Python, then rerun ./install.sh." >&2
  exit 1
fi

if [ "$MAKE_VENV" -eq 1 ]; then
  if [ ! -x ".venv/bin/python" ] && [ ! -x ".venv/Scripts/python.exe" ]; then
    echo "Creating Python virtual environment in .venv"
    if ! "$PYTHON" -m venv .venv; then
      echo "Could not create .venv. Install the Python venv package (python3-venv) and retry." >&2
      exit 1
    fi
  fi
  if [ -x ".venv/bin/python" ]; then
    PYTHON=".venv/bin/python"
  else
    PYTHON=".venv/Scripts/python.exe"
  fi
fi

echo
echo "Installing Python requirements with $PYTHON"
"$PYTHON" -m pip install --upgrade pip >/dev/null
"$PYTHON" -m pip install -r requirements.txt

if [ -f package.json ] && command -v npm >/dev/null 2>&1; then
  echo
  echo "Installing desktop shell packages (npm)"
  if npm install --no-audit --no-fund; then
    echo "Desktop shell packages installed."
  else
    echo "npm install failed; the web launcher still works." >&2
  fi
fi

if [ "$WITH_PIPER" -eq 1 ]; then
  install_piper || true
else
  echo
  echo "Skipping Piper neural TTS (--no-piper). espeak-ng remains available."
fi

echo
echo "Verifying installation"
if [ "$WITH_SDR" -eq 1 ]; then
  DOCTOR_OK=0
  "$PYTHON" tools/doctor.py --strict --sdr || DOCTOR_OK=$?
else
  DOCTOR_OK=0
  "$PYTHON" tools/doctor.py --strict || DOCTOR_OK=$?
fi
if [ "$DOCTOR_OK" -eq 0 ]; then
  echo
  echo "Install complete."
  echo "  Web:      ./launch-web.sh"
  echo "  Desktop:  ./launch-desktop.sh"

  # Desktop menu entry. Point it at *this* checkout so the launcher can never
  # drift to an old copy, and prefer the Electron shell when it installed.
  if [ "$(id -u)" -ne 0 ]; then
    if [ -x node_modules/.bin/electron ]; then
      LAUNCHER="$PWD/launch-desktop.sh"
    else
      LAUNCHER="$PWD/launch-web.sh"
    fi
    DESKTOP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    ICON_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
    # Install a named icon rather than an absolute Icon= path. Icon-theme
    # overlays (for example Daemon Icon Forge) cannot regenerate or override an
    # absolute path and can keep serving a stale square copy after an update.
    if mkdir -p "$DESKTOP_DIR" "$ICON_ROOT" 2>/dev/null; then
      install -Dm644 "$PWD/ui/img/app-icon-1024.png" "$ICON_ROOT/1024x1024/apps/nightwatch.png" 2>/dev/null || true
      install -Dm644 "$PWD/ui/img/icon-512.png" "$ICON_ROOT/512x512/apps/nightwatch.png" 2>/dev/null || true
      install -Dm644 "$PWD/ui/img/icon-192.png" "$ICON_ROOT/192x192/apps/nightwatch.png" 2>/dev/null || true
      cat > "$DESKTOP_DIR/darksec-survival-db.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=NightWatch
Comment=Offline-first field console
Exec="$LAUNCHER"
Path=$PWD
Icon=nightwatch
Terminal=false
Categories=Utility;
StartupNotify=true
EOF
      chmod +x "$DESKTOP_DIR/darksec-survival-db.desktop" 2>/dev/null || true
      if command -v gtk-update-icon-cache >/dev/null 2>&1; then
        gtk-update-icon-cache -f -t "$ICON_ROOT" >/dev/null 2>&1 || true
      fi
      if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true
      fi
      echo "  Menu:     NightWatch"
    fi
  fi
else
  echo
  echo "Install finished, but some required tools are still missing (see above)." >&2
  exit 1
fi
