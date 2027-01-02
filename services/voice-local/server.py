"""Self-hosted free unlimited voice service for BusinzCalls (CPU-friendly).

Provides:
  - GET  /health      -> status, loaded Whisper model & available Piper voices
  - POST /speak       -> Piper TTS (Tamil ta_IN & English en_US) -> audio/wav
  - POST /transcribe  -> faster-whisper STT (CPU int8) -> JSON { text, language }
"""

import io
import os
import subprocess
import tempfile
import wave
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile  # type: ignore[import-not-found]
from fastapi.responses import Response  # type: ignore[import-not-found]
from pydantic import BaseModel  # type: ignore[import-not-found]

MODELS_DIR = Path(os.environ.get("PIPER_MODELS_DIR", "/opt/businz-voice/models"))
WHISPER_MODEL_NAME = os.environ.get("WHISPER_MODEL", "base")
WHISPER_THREADS = int(os.environ.get("WHISPER_THREADS", "4"))
EN_MODEL_NAME = os.environ.get("PIPER_EN_MODEL", "en_US-lessac-medium.onnx")
TA_MODEL_NAME = os.environ.get("PIPER_TA_MODEL", "ta_IN-google-medium.onnx")

app = FastAPI(title="BusinzCalls Local Voice Service")

_whisper_model = None
_piper_voices = {}


def get_whisper():
    global _whisper_model
    if _whisper_model is None:
        from faster_whisper import WhisperModel  # type: ignore[import-not-found]

        _whisper_model = WhisperModel(
            WHISPER_MODEL_NAME,
            device="cpu",
            compute_type="int8",
            cpu_threads=WHISPER_THREADS,
        )
    return _whisper_model


def get_piper_voice(filename: str):
    if filename in _piper_voices:
        return _piper_voices[filename]
    model_path = MODELS_DIR / filename
    if not model_path.exists():
        return None
    from piper.voice import PiperVoice  # type: ignore[import-not-found]

    voice = PiperVoice.load(str(model_path))
    _piper_voices[filename] = voice
    return voice


class SpeakRequest(BaseModel):
    text: str
    language: Optional[str] = "en"
    voice: Optional[str] = None


@app.get("/health")
def health():
    available = [p.name for p in sorted(MODELS_DIR.glob("*.onnx"))] if MODELS_DIR.exists() else []
    return {
        "ok": True,
        "whisperModel": WHISPER_MODEL_NAME,
        "piperVoices": available,
        "hasTamil": (MODELS_DIR / TA_MODEL_NAME).exists(),
        "hasEnglish": (MODELS_DIR / EN_MODEL_NAME).exists(),
    }


@app.post("/speak")
def speak(req: SpeakRequest):
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text is required.")
    if len(text) > 1500:
        text = text[:1500]

    lang = (req.language or "en").lower()
    use_tamil = lang.startswith("ta") or lang == "tanglish" or any(
        "\u0b80" <= ch <= "\u0bff" for ch in text
    )

    candidates = []
    if req.voice:
        candidates.append(req.voice if req.voice.endswith(".onnx") else f"{req.voice}.onnx")
    if use_tamil:
        candidates.extend([TA_MODEL_NAME, EN_MODEL_NAME])
    else:
        candidates.extend([EN_MODEL_NAME, TA_MODEL_NAME])

    voice = None
    for name in candidates:
        voice = get_piper_voice(name)
        if voice is not None:
            break

    if voice is None:
        raise HTTPException(
            status_code=503,
            detail=f"No Piper ONNX voice models found in {MODELS_DIR}.",
        )

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav_file:
        # piper-tts >= 1.3 supports synthesize_wav; older versions use synthesize
        if hasattr(voice, "synthesize_wav"):
            voice.synthesize_wav(text, wav_file)
        else:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(voice.config.sample_rate)
            for chunk in voice.synthesize(text):
                wav_file.writeframes(chunk.audio_int16_bytes)

    return Response(
        content=buf.getvalue(),
        media_type="audio/wav",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    language: Optional[str] = Form(default=None),
):
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty audio upload.")

    suffix = Path(file.filename or "audio.webm").suffix or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp_in:
        tmp_in.write(raw)
        in_path = tmp_in.name

    wav_path = in_path + ".wav"
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", in_path, "-ar", "16000", "-ac", "1", wav_path],
            check=True,
            timeout=20,
        )
        model = get_whisper()
        lang_hint = None
        if language:
            l = language.strip().lower()
            if l in ("en", "ta", "hi", "te", "ml", "kn"):
                lang_hint = l

        # Read the 16kHz mono PCM WAV directly to bypass PyAV compatibility issues on Python 3.14.
        import numpy as np  # type: ignore[import-not-found]
        with wave.open(wav_path, "rb") as wf:
            pcm = wf.readframes(wf.getnframes())
        audio_np = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0

        segments, info = model.transcribe(
            audio_np,
            language=lang_hint,
            beam_size=1,
            best_of=1,
            temperature=0.0,
            condition_on_previous_text=False,
            vad_filter=False,
            initial_prompt=(
                "VRM Structures India business phone call about solar and steel. "
                "Common terms: BOS kit, solar BOS kit, 1 kW, 3 kilowatt, 5 kW, 10 kW, "
                "solar structure, mounting structure, ACDB, DCDB, earthing kit, "
                "lightning arrestor, MC4 connector, solar cable, GI structure, roof sheet, "
                "quotation, price, rate, delivery, quantity, set, numbers, VRM Structures. "
                "Locations: Chennai, Coimbatore, Madurai, Trichy, Salem, Erode, Tiruppur, "
                "Vellore, Hosur, Thanjavur, Tirunelveli, Nagercoil, Kanchipuram, Karur, "
                "Dindigul, Namakkal, Pondicherry, Bengaluru, Bangalore, Hyderabad, Kochi. "
                "English or Tanglish: hello, hi, vanakkam, ok, seri, venum, illa, sollunga."
            ),
        )
        text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
        return {
            "text": text,
            "language": getattr(info, "language", None),
        }
    except subprocess.CalledProcessError as e:
        raise HTTPException(status_code=500, detail=f"ffmpeg conversion failed: {e}")
    finally:
        for p in (in_path, wav_path):
            try:
                os.unlink(p)
            except OSError:
                pass
