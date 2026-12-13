# Samwise Server Sidekick

Make a Discord app. It chats in servers and in VCs (voice channels), with a personality and goal. It uses Speech to Text and TTS: TTS uses the retro Software Automatic Mouth (SAM) voice, and the AI uses the NVIDIA models API.

Discord Application ID: 1581788215642165341 (public; use it for the invite link and slash command registration).

Decided split:
- Lovable app: a dashboard where I set the bot's personality and goal, plus the "brain" that sends chats to the NVIDIA model and handles speech-to-text and text-to-speech (SAM voice). It also handles slash commands like /chat directly.
- Always-on bot worker: Lovable apps can't hold a persistent Discord gateway/voice connection, so write a small discord.js bot worker (in the repo, with deploy instructions for a host like Railway, Render or a VPS) that stays in servers and voice channels, sends what people say to the Lovable brain, and speaks or posts the replies.

The Discord bot token and NVIDIA API key (from build.nvidia.com) must be requested through the secure secrets flow, never pasted in chat.

This project was built with [Lovable](https://lovable.dev).

**Live app**: https://samwise-server-sidekick.lovable.app

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/08828462-7af0-4cf5-9d0d-2c58bda065ae).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
