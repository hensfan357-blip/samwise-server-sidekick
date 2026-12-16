import io
import os
import secrets
import subprocess
import tempfile
import wave

from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from piper_tts import PiperVoice, SynthesisConfig

app = FastAPI(title="ANTI-SBAC BOT Piper TTS")

API_KEY = os.environ.get("PIPER_API_KEY", "")
VOICE_NAME = os.environ.get("PIPER_VOICE", "en_US-ryan-medium")
VOICE_PATH = os.environ.get("PIPER_MODEL_PATH", f"/models/{VOICE_NAME}.onnx")
SPEECH_SPEED = min(1.5, max(0.85, float(os.environ.get("PIPER_LENGTH_SCALE", "1.25"))))

if not API_KEY:
    raise RuntimeError("PIPER_API_KEY must be set")

voice = PiperVoice.load(VOICE_PATH)
synthesis_config = SynthesisConfig(length_scale=SPEECH_SPEED)


class SynthesisRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500)


def apply_scary_effect(wav_bytes: bytes) -> bytes:
    """Deeper + pixelated. Falls back to original if ffmpeg fails."""
    with tempfile.TemporaryDirectory() as tmp:
        in_path = os.path.join(tmp, "in.wav")
        out_path = os.path.join(tmp, "out.wav")

        with open(in_path, "wb") as f:
            f.write(wav_bytes)

        # Simpler chain = more reliable across ffmpeg builds
        filters = [
            "asetrate=22050*0.85,aresample=22050,acrusher=bits=7:mode=log:aa=1",
            "aresample=12000,acrusher=bits=7:mode=log:aa=1,aresample=24000",
        ]

        for af in filters:
            cmd = [
                "ffmpeg",
                "-y",
                "-i",
                in_path,
                "-af",
                af,
                "-ar",
                "24000",
                out_path,
            ]
            try:
                subprocess.run(cmd, check=True, capture_output=True, timeout=20)
                with open(out_path, "rb") as f:
                    data = f.read()
                if len(data) > 1000:
                    return data
            except Exception:
                continue

        return wav_bytes


@app.get("/health")
def health():
    return {
        "status": "ready",
        "voice": VOICE_NAME,
        "length_scale": SPEECH_SPEED,
        "effect": "scary deeper + pixelated",
    }


@app.post("/synthesize")
def synthesize(
    body: SynthesisRequest,
    authorization: str = Header(default=""),
):
    if not secrets.compare_digest(authorization, f"Bearer {API_KEY}"):
        raise HTTPException(status_code=401, detail="Unauthorized")

    text = " ".join(body.text.split())
    if not text:
        raise HTTPException(status_code=400, detail="Text is empty")

    output = io.BytesIO()
    try:
        with wave.open(output, "wb") as wav_file:
            voice.synthesize_wav(text, wav_file, syn_config=synthesis_config)
    except Exception:
        raise HTTPException(status_code=500, detail="Speech synthesis failed")

    clean_wav = output.getvalue()
    if not clean_wav:
        raise HTTPException(status_code=500, detail="Empty audio")

    final_wav = apply_scary_effect(clean_wav)
    return Response(content=final_wav, media_type="audio/wav")
