import io
import os
import secrets
import wave

from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from piper_tts import PiperVoice, SynthesisConfig

app = FastAPI(title="ANTI-SBAC BOT Piper TTS")

API_KEY = os.environ.get("PIPER_API_KEY", "")
VOICE_NAME = os.environ.get("PIPER_VOICE", "en_US-ryan-medium")
VOICE_PATH = os.environ.get("PIPER_MODEL_PATH", f"/models/{VOICE_NAME}.onnx")

# Higher length_scale = slower = deeper / more deliberate
# 1.15–1.25 feels noticeably deeper and heavier
SPEECH_SPEED = min(1.4, max(0.8, float(os.environ.get("PIPER_LENGTH_SCALE", "1.18"))))

if not API_KEY:
    raise RuntimeError("PIPER_API_KEY must be set")

voice = PiperVoice.load(VOICE_PATH)
synthesis_config = SynthesisConfig(length_scale=SPEECH_SPEED)


class SynthesisRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500)


@app.get("/health")
def health():
    return {"status": "ready", "voice": VOICE_NAME, "length_scale": SPEECH_SPEED}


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

    return Response(content=output.getvalue(), media_type="audio/wav")
