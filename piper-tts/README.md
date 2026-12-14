# Piper TTS service

Private text-to-speech service for the Discord worker. It uses the maintained Piper Python package and the English US Lessac medium voice by default.

## Railway deployment

1. In the same Railway project and environment as the Discord worker, add another service from this repository.
2. Set its Root Directory to `/piper-tts`.
3. Set `PIPER_API_KEY` to a long random secret.
4. Deploy. The Docker image installs Piper and downloads the configured voice model.
5. On the Discord worker service, set:
   - `PIPER_URL=http://piper-tts.railway.internal:8000/synthesize`
   - `PIPER_API_KEY` to the exact same secret.
6. Redeploy the Discord worker.

Keep the Piper service private. The example internal hostname assumes the Railway service is named `piper-tts`.

## Settings

- `PIPER_VOICE`: voice model name. Default: `en_US-lessac-medium`.
- `PIPER_LENGTH_SCALE`: speaking speed multiplier. Lower is faster; default is `0.95`.

The default model is downloaded during image build. If changing the voice, update the Dockerfile download command and model path together, then rebuild.

## API

- `GET /health`: reports readiness and the loaded voice.
- `POST /synthesize`: accepts JSON `{"text":"Hello there"}` and requires `Authorization: Bearer <PIPER_API_KEY>`. Returns WAV audio.

Piper and its voice models have their own licenses. Check the selected voice's model card before redistributing audio or using it in a commercial project.
