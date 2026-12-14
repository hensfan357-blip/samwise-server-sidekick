# Discord bot worker

The always-on worker keeps the Discord connection open, handles text messages, listens in voice channels, and sends conversation requests to the brain service.

## What it does
- **Text:** replies when @mentioned, when someone replies directly to the bot, in DMs, or in channels listed in `LISTEN_CHANNEL_IDS`.
- **Voice:** `@Bot join` joins your voice channel, listens through Faster-Whisper, and speaks replies using Piper. `@Bot leave` leaves.
- **Identity:** passes each speaker's server display name and Discord username to the brain so it can distinguish people in conversation.
- **/chat** is answered by the brain service directly.

## Environment variables
| Name | Value |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Bot token from the Discord Developer Portal → Bot |
| `BRAIN_URL` | Published brain app URL, no trailing slash |
| `BRAIN_SHARED_SECRET` | Same value configured in the brain app |
| `LISTEN_CHANNEL_IDS` | Optional, comma-separated channel IDs where it answers every message |
| `STT_URL` | Private Faster-Whisper URL ending in `/transcribe` |
| `STT_API_KEY` | Same secret configured on Faster-Whisper |
| `PIPER_URL` | Private Piper URL ending in `/synthesize` |
| `PIPER_API_KEY` | Same secret configured on Piper |

Example private Railway URLs:
- `STT_URL=http://faster-whisper.railway.internal:8000/transcribe`
- `PIPER_URL=http://piper-tts.railway.internal:8000/synthesize`

## Discord Developer Portal setup
1. Enable **Message Content Intent** and **Server Members Intent** in Bot settings.
2. Set the Interactions Endpoint URL to `<BRAIN_URL>/api/public/discord/interactions`.
3. Copy the Public Key into the brain app's `DISCORD_PUBLIC_KEY` secret.
4. Register `/chat` once from the dashboard.

## Deploy
Create a Railway service from this repo with root directory `/worker`, start command `npm start`, and Node 22.12 or newer.

The worker, Faster-Whisper, and Piper services should be in the same Railway project and environment so their private hostnames resolve. Keep the STT and Piper services private.
