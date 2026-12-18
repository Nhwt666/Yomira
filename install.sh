#!/usr/bin/env bash
# Yomira (Tokyo Ghoul Edition) — macOS & Linux One-Command Installer (Zero Node.js / Git Required)
# Remote usage: curl -fsSL https://raw.githubusercontent.com/Nhwt666/Yomira/main/install.sh | bash
# Local usage:  ./install.sh [--dir <path>] [--no-open] [--offline]
set -euo pipefail

DIR="${YOMIRA_DIR:-}"
NO_OPEN="${YOMIRA_NO_OPEN:-0}"
OFFLINE="${YOMIRA_OFFLINE:-0}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --no-open) NO_OPEN="1"; shift ;;
    --offline) OFFLINE="1"; shift ;;
    *) shift ;;
  esac
done

OS_NAME="$(uname -s)"
if [ -z "$DIR" ]; then
  if [ "$OS_NAME" = "Darwin" ]; then
    DIR="$HOME/Library/Application Support/Yomira/extension"
  else
    DIR="$HOME/.local/share/yomira/extension"
  fi
fi

RELEASE_ZIP_URL="https://github.com/Nhwt666/Yomira/releases/latest/download/yomira-extension.zip"
MAIN_ARCHIVE_URL="https://github.com/Nhwt666/Yomira/archive/refs/heads/main.zip"
GATEWAY_HEALTH_URL="https://comiclens-guest-gateway.nhutlmao251.workers.dev/v1/health"

copy_clean_extension() {
  local src_root="$1"
  local dest_dir="$2"
  rm -rf "$dest_dir"
  mkdir -p "$dest_dir"
  for entry in manifest.json src assets LICENSE; do
    if [ -e "$src_root/$entry" ]; then
      cp -R "$src_root/$entry" "$dest_dir/"
    elif [ "$entry" != "LICENSE" ]; then
      echo "Missing required extension entry: $entry" >&2
      exit 1
    fi
  done
  if [ ! -f "$dest_dir/src/background/service-worker.js" ] || [ ! -f "$dest_dir/assets/ocr/ppocrv5_mobile_det.onnx" ]; then
    echo "Invalid extension package (missing service-worker or PP-OCRv5 ONNX)." >&2
    exit 1
  fi
}

echo ""
echo "=== Yomira — One-Command Extension Installer (No Node.js / Git Required) ==="
echo "Target directory: $DIR"

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

TEMP_DIR=""
cleanup() {
  if [ -n "$TEMP_DIR" ] && [ -d "$TEMP_DIR" ]; then
    rm -rf "$TEMP_DIR"
  fi
}
trap cleanup EXIT

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/manifest.json" ] && [ -f "$SCRIPT_DIR/assets/ocr/ppocrv5_mobile_det.onnx" ]; then
  echo "[1/4] Local source detected; copying clean extension..."
  copy_clean_extension "$SCRIPT_DIR" "$DIR"
else
  for cmd in curl unzip; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "Required tool '$cmd' not found. Please install $cmd and re-run." >&2
      exit 1
    fi
  done

  TEMP_DIR="$(mktemp -d)"
  ZIP_FILE="$TEMP_DIR/yomira.zip"
  EXTRACT_DIR="$TEMP_DIR/extracted"
  mkdir -p "$EXTRACT_DIR"

  echo "[1/4] Downloading Yomira from GitHub..."
  if ! curl -fsSL --connect-timeout 15 --max-time 90 "$RELEASE_ZIP_URL" -o "$ZIP_FILE" 2>/dev/null; then
    curl -fsSL --connect-timeout 15 --max-time 90 "$MAIN_ARCHIVE_URL" -o "$ZIP_FILE"
  fi

  echo "[2/4] Extracting archive & verifying PP-OCRv5 OCR assets..."
  unzip -q "$ZIP_FILE" -d "$EXTRACT_DIR"

  SOURCE_ROOT=""
  if [ -f "$EXTRACT_DIR/manifest.json" ]; then
    SOURCE_ROOT="$EXTRACT_DIR"
  else
    FOUND_MANIFEST="$(find "$EXTRACT_DIR" -maxdepth 2 -name manifest.json | head -n 1 || true)"
    if [ -z "$FOUND_MANIFEST" ]; then
      echo "manifest.json not found in downloaded archive." >&2
      exit 1
    fi
    SOURCE_ROOT="$(dirname "$FOUND_MANIFEST")"
  fi

  copy_clean_extension "$SOURCE_ROOT" "$DIR"
fi

echo "[3/4] Installed clean extension (manifest, src, assets, PP-OCRv5) -> $DIR"

if [ "$OFFLINE" != "1" ] && command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 5 "$GATEWAY_HEALTH_URL" >/dev/null 2>&1; then
    echo "      Free Guest Gateway: Online"
  else
    echo "      Note: Free Guest Gateway check failed (OpenRouter/BYOK/Local AI still available)."
  fi
fi

if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$DIR" | pbcopy && echo "[4/4] Copied extension path to Clipboard."
elif command -v wl-copy >/dev/null 2>&1; then
  printf '%s' "$DIR" | wl-copy && echo "[4/4] Copied extension path to Clipboard."
elif command -v xclip >/dev/null 2>&1; then
  printf '%s' "$DIR" | xclip -selection clipboard && echo "[4/4] Copied extension path to Clipboard."
elif command -v xsel >/dev/null 2>&1; then
  printf '%s' "$DIR" | xsel --clipboard --input && echo "[4/4] Copied extension path to Clipboard."
fi

if [ "$NO_OPEN" != "1" ]; then
  if [ "$OS_NAME" = "Darwin" ] && [ -d "/Applications/Google Chrome.app" ]; then
    open -a "Google Chrome" "chrome://extensions" >/dev/null 2>&1 || true
  elif command -v google-chrome >/dev/null 2>&1; then
    (google-chrome "chrome://extensions" >/dev/null 2>&1 &) || true
  elif command -v chromium >/dev/null 2>&1; then
    (chromium "chrome://extensions" >/dev/null 2>&1 &) || true
  fi
fi

echo ""
echo "Final browser confirmation (required by Chrome/Edge for GitHub builds):"
echo "  1. Enable 'Developer mode' in top-right of chrome://extensions"
echo "  2. Click 'Load unpacked' and select: $DIR"
echo "  3. Pin Yomira from the Extensions puzzle menu and start translating!"
echo ""
