import os
import secrets
import tempfile
from pathlib import Path

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from faster_whisper import WhisperModel

app = FastAPI(title="ANTI-SBAC BOT speech recognition")

API_KEY = os.environ.get("STT_API_KEY", "")
MODEL_NAME = os.environ.get("WHISPER_MODEL", "base.en")

if not API_KEY:
    raise RuntimeError("STT_API_KEY must be set")

# Railway CPU service: INT8 keeps memory usage lower than full precision.
model = WhisperModel(
    MODEL_NAME,
    device="cpu",
    compute_type="int8",
    cpu_threads=int(os.environ.get("WHISPER_CPU_THREADS", "2")),
)


@app.get("/health")
def health():
    return {"status": "ready", "model": MODEL_NAME}


@app.post("/transcribe")
def transcribe(
    file: UploadFile = File(...),
    authorization: str = Header(default=""),
):
    if not secrets.compare_digest(authorization, f"Bearer {API_KEY}"):
        raise HTTPException(status_code=401, detail="Unauthorized")

    suffix = Path(file.filename or "speech.wav").suffix or ".wav"
    temp_path = None
    try:
        audio = file.file.read(20_000_001)
        if len(audio) < 1024:
            raise HTTPException(status_code=400, detail="Audio is too short")
        if len(audio) > 20_000_000:
            raise HTTPException(status_code=413, detail="Audio file is too large")

        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temp:
            temp.write(audio)
            temp_path = temp.name

        segments, info = model.transcribe(
            temp_path,
            beam_size=1,
            vad_filter=True,
        )
        transcript = " ".join(segment.text.strip() for segment in segments).strip()
        return {"text": transcript, "language": info.language}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Transcription failed")
    finally:
        if temp_path and os.path.exists(temp_path):
            os.unlink(temp_path)
        file.file.close()
