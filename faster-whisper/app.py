import os
import secrets
import tempfile
from pathlib import Path

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from faster_whisper import WhisperModel

API_KEY = os.environ["STT_API_KEY"]
MODEL_NAME = os.getenv("WHISPER_MODEL", "base.en")
CPU_THREADS = int(os.getenv("WHISPER_CPU_THREADS", "2"))
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(20 * 1024 * 1024)))

app = FastAPI(title="ANTI-SBAC BOT Speech Recognition")

# CPU INT8 keeps the service compatible with ordinary Railway CPU containers.
model = WhisperModel(
    MODEL_NAME,
    device="cpu",
    compute_type="int8",
    cpu_threads=CPU_THREADS,
)


@app.get("/health")
def health():
    return {"status": "ready", "model": MODEL_NAME}


@app.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    authorization: str = Header(default=""),
):
    if not secrets.compare_digest(authorization, f"Bearer {API_KEY}"):
        raise HTTPException(status_code=401, detail="Unauthorized")

    suffix = Path(file.filename or "speech.wav").suffix or ".wav"
    temp_path = None
    try:
        contents = await file.read(MAX_UPLOAD_BYTES + 1)
        if not contents:
            raise HTTPException(status_code=400, detail="Empty audio upload")
        if len(contents) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Audio upload is too large")

        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temp:
            temp.write(contents)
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
    except Exception as error:
        raise HTTPException(status_code=500, detail="Transcription failed") from error
    finally:
        if temp_path and os.path.exists(temp_path):
            os.unlink(temp_path)
