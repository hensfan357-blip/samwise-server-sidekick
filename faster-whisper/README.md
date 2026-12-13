# Faster-Whisper service

This service provides local speech-to-text for the Discord worker. It runs the open-source Faster-Whisper model on the Railway service CPU; it does not use a paid transcription API.

## Railway deployment

1. In the same Railway project **and environment** as the Discord worker, create another service from this GitHub repository.
2. Set the new service's **Root Directory** to `/faster-whisper`.
3. Set these variables on the Faster-Whisper service:
   - `PORT=8000`
   - `STT_API_KEY` = a long random secret
   - `WHISPER_MODEL=base.en`
   - `WHISPER_CPU_THREADS=2` (optional)
4. Deploy it. The Dockerfile installs the dependencies and downloads the model when the service starts for the first time.
5. On the Discord worker service, set:
   - `STT_URL=http://faster-whisper.railway.internal:8000/transcribe`
   - `STT_API_KEY` = the exact same secret
6. Redeploy the Discord worker. The Faster-Whisper service does not need a public domain; keep it private.

The service name must be `faster-whisper` for the example private hostname above. If you choose another service name, update `STT_URL` to match it.

## Model choices

- `base.en`: default English-only model; good starting point for a small service.
- `small.en`: potentially better recognition, but uses more memory and CPU.
- `base`: multilingual alternative if the bot needs languages other than English.

Railway compute is billed according to the Railway plan and resource usage. The software/model is open source, but hosting is not automatically free.

## API

`GET /health` returns service status.

`POST /transcribe` accepts a multipart form field named `file` and requires `Authorization: Bearer <STT_API_KEY>`. It returns `{ "text": "recognized speech", "language": "en" }`.
