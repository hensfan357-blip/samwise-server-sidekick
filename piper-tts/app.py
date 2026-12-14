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

# Higher = slower = deeper
SPEECH_SPEED = min(1.4, max(0.8, float(os.environ.get("PIPER_LENGTH_SCALE", "1.18"))))

if not API_KEY:
    raise RuntimeError("PIPER_API_KEY must be set")

voice = PiperVoice.load(VOICE_PATH)
synthesis_config = SynthesisConfig(length_scale=SPEECH_SPEED)


class SynthesisRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500)


def apply_pixelation(wav_bytes: bytes) -> bytes:
    """Make the voice deeper-feeling + slightly pixelated / lo-fi."""
    with tempfile.TemporaryDirectory() as tmp:
        in_path = os.path.join(tmp, "in.wav")
        out_path = os.path.join(tmp, "out.wav")

        with open(in_path, "wb") as f:
            f.write(wav_bytes)

        # Downsample + bitcrush + resample back up = pixelated digital texture
        cmd = [
            "ffmpeg", "-y",
            "-i", in_path,
            "-af", "aresample=12000,acrusher=bits=8:mode=log:aa=1,aresample=24000",
            "-ar", "24000",
            out_path,
        ]

        try:
            subprocess.run(cmd, check=True, capture_output=True)
        except subprocess.CalledProcessError:
            # If ffmpeg fails for any reason, just return the original
            return wav_bytes

        with open(out_path, "rb") as f:
            return f.read()


@app.get("/health")
def health():
    return {
        "status": "ready",
        "voice": VOICE_NAME,
        "length_scale": SPEECH_SPEED,
        "effect": "deeper + pixelated",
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

    # 1. Generate clean speech with Piper
    output = io.BytesIO()
    try:
        with wave.open(output, "wb") as wav_file:
            voice.synthesize_wav(text, wav_file, syn_config=synthesis_config)
    except Exception:
        raise HTTPException(status_code=500, detail="Speech synthesis failed")

    clean_wav = output.getvalue()

    # 2. Apply deeper + pixelated effect
    final_wav = apply_pixelation(clean_wav)

    return Response(content=final_wav, media_type="audio/wav")
