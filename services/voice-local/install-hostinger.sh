#!/usr/bin/env bash
set -euo pipefail

# One-shot installer for BusinzCalls Self-Hosted Voice Service (Piper TTS + faster-whisper)
# Runs 100% locally on Hostinger VPS CPU with zero API credits required.

BASE_DIR="/opt/businz-voice"
MODELS_DIR="$BASE_DIR/models"
VENV_DIR="$BASE_DIR/venv"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== 1. Installing system packages (ffmpeg, python3-venv) ==="
apt-get update -qq
apt-get install -y -qq ffmpeg python3-venv python3-pip curl

echo "=== 2. Setting up Python virtual environment at $VENV_DIR ==="
mkdir -p "$MODELS_DIR"
if [ ! -d "$VENV_DIR" ]; then
  python3 -m venv "$VENV_DIR"
fi
"$VENV_DIR/bin/pip" install -q --upgrade pip
"$VENV_DIR/bin/pip" install -q fastapi uvicorn python-multipart faster-whisper piper-tts

echo "=== 3. Copying server.py ==="
cp "$SCRIPT_DIR/server.py" "$BASE_DIR/server.py"

echo "=== 4. Downloading Piper ONNX voice models (English + Tamil) ==="
EN_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx"
TA_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main/ta/ta_IN/google/medium/ta_IN-google-medium.onnx"

if [ ! -f "$MODELS_DIR/en_US-lessac-medium.onnx" ]; then
  curl -fsSL -L -o "$MODELS_DIR/en_US-lessac-medium.onnx" "$EN_BASE"
  curl -fsSL -L -o "$MODELS_DIR/en_US-lessac-medium.onnx.json" "${EN_BASE}.json"
fi

if [ ! -f "$MODELS_DIR/ta_IN-google-medium.onnx" ]; then
  curl -fsSL -L -o "$MODELS_DIR/ta_IN-google-medium.onnx" "$TA_BASE" || echo "WARN: Tamil model download failed — English voice still ready."
  curl -fsSL -L -o "$MODELS_DIR/ta_IN-google-medium.onnx.json" "${TA_BASE}.json" || true
fi

echo "=== 5. Starting businz-voice via PM2 on 127.0.0.1:8090 ==="
pm2 delete businz-voice >/dev/null 2>&1 || true
PIPER_MODELS_DIR="$MODELS_DIR" WHISPER_MODEL="${WHISPER_MODEL:-small}" \
  pm2 start "$VENV_DIR/bin/uvicorn" \
  --name businz-voice \
  --interpreter none \
  --cwd "$BASE_DIR" \
  -- server:app --host 127.0.0.1 --port 8090
pm2 save

echo "=== 6. Configuring LOCAL_VOICE_URL in /etc/businzcalls/prod.env ==="
ENV_FILE="/etc/businzcalls/prod.env"
if [ -f "$ENV_FILE" ]; then
  if grep -q "^LOCAL_VOICE_URL=" "$ENV_FILE"; then
    sed -i 's|^LOCAL_VOICE_URL=.*|LOCAL_VOICE_URL=http://127.0.0.1:8090|' "$ENV_FILE"
  else
    echo "LOCAL_VOICE_URL=http://127.0.0.1:8090" >> "$ENV_FILE"
  fi
fi

sleep 2
echo "=== 7. Health Check ==="
curl -sS http://127.0.0.1:8090/health || echo "Starting up..."
echo ""
echo "DONE! Self-hosted voice service installed on 127.0.0.1:8090."
