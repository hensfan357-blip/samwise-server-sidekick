# SAM Discord bot worker

The always-on half of the bot. It keeps the Discord connection open, listens in text and
voice channels, and sends everything to the Lovable app ("the brain") for the reply.

## What it does
- **Text:** replies when @mentioned, in DMs, or in every message of channels listed in `LISTEN_CHANNEL_IDS`.
- **Voice:** `@Bot join` joins your voice channel; it listens, transcribes, answers in the SAM voice. `@Bot leave` leaves.
- **/chat** is answered by the Lovable app directly (see "Slash commands").

## Environment variables
| Name | Value |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Bot token from the Discord Developer Portal → Bot |
| `BRAIN_URL` | Your published Lovable app URL, e.g. `https://project--<id>.lovable.app` (no trailing slash) |
| `BRAIN_SHARED_SECRET` | The same value saved as `BRAIN_SHARED_SECRET` in the Lovable app |
| `LISTEN_CHANNEL_IDS` | Optional, comma-separated channel IDs where it answers every message |

## Discord Developer Portal setup
1. Bot → enable **Message Content Intent** and **Server Members Intent**.
2. General Information → **Interactions Endpoint URL** = `<BRAIN_URL>/api/public/discord/interactions`.
3. Copy the **Public Key** into the Lovable app's `DISCORD_PUBLIC_KEY` secret.
4. Register `/chat` once: press **Register /chat command** on the dashboard (or `DISCORD_BOT_TOKEN=... npm run register`).

## Deploy
**Railway / Render:** create a new service from this repo, set root directory to `worker`,
start command `npm start`, add the env vars. On Render use a *Background Worker* (not a web service).

**VPS:**
```bash
cd worker && npm install
DISCORD_BOT_TOKEN=... BRAIN_URL=... BRAIN_SHARED_SECRET=... npx pm2 start bot.js --name sam-bot
```
Requires Node 20+. `@discordjs/opus` builds natively; if it fails, install build tools (`apt install build-essential python3`).
