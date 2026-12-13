// Always-on Discord worker: stays in servers and voice channels, sends what people
// say to the private Faster-Whisper service, then asks the brain to reply (SAM voice).
import { Client, GatewayIntentBits, Partials, Events } from "discord.js";
import {
  joinVoiceChannel, getVoiceConnection, EndBehaviorType, createAudioPlayer,
  createAudioResource, AudioPlayerStatus, StreamType,
} from "@discordjs/voice";
import prism from "prism-media";
import ffmpegPath from "ffmpeg-static";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";

const {
  DISCORD_BOT_TOKEN, BRAIN_URL, BRAIN_SHARED_SECRET,
  STT_URL, STT_API_KEY,
} = process.env;
const LISTEN_CHANNELS = (process.env.LISTEN_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!DISCORD_BOT_TOKEN || !BRAIN_URL || !BRAIN_SHARED_SECRET || !STT_URL || !STT_API_KEY) {
  console.error("Set DISCORD_BOT_TOKEN, BRAIN_URL, BRAIN_SHARED_SECRET, STT_URL and STT_API_KEY");
  process.exit(1);
}
const auth = { Authorization: `Bearer ${BRAIN_SHARED_SECRET}` };

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

async function brainChat(body) {
  const r = await fetch(`${BRAIN_URL}/api/public/brain/chat`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`brain ${r.status}`);
  return r.json();
}

async function transcribeAudio(wav) {
  const form = new FormData();
  form.set("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
  const r = await fetch(STT_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${STT_API_KEY}` },
    body: form,
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    throw new Error(`speech recognition ${r.status}: ${detail.slice(0, 300)}`);
  }
  const result = await r.json();
  return String(result.text ?? "").trim();
}

// ---------- text ----------
client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot) return;
  const mentioned = msg.mentions.users.has(client.user.id);
  const isDm = !msg.guild;
  const listening = LISTEN_CHANNELS.includes(msg.channelId);
  if (!mentioned && !isDm && !listening) return;
  const text = msg.content.replace(/<@!?\\d+>/g, "").trim();
  if (!text) return;

  if (msg.guild && /^(join|join vc|come here)$/i.test(text)) return joinUser(msg);
  if (msg.guild && /^(leave|leave vc|go away)$/i.test(text)) {
    getVoiceConnection(msg.guild.id)?.destroy();
    return msg.reply("Goodbye.");
  }

  try {
    await msg.channel.sendTyping();
    const name = msg.member?.displayName ?? msg.author.username;
    const { reply } = await brainChat({ channelId: msg.channelId, author: name, text });
    await msg.reply({ content: reply.slice(0, 2000), allowedMentions: { parse: [] } });
  } catch (e) {
    console.error(e);
    await msg.reply("My circuits glitched. Try again.");
  }
});

// ---------- voice ----------
const players = new Map(); // guildId -> { player, queue: Buffer[] }

function joinUser(msg) {
  const vc = msg.member?.voice?.channel;
  if (!vc) return msg.reply("Join a voice channel first, then ask me again.");
  const conn = joinVoiceChannel({
    channelId: vc.id, guildId: vc.guild.id, adapterCreator: vc.guild.voiceAdapterCreator, selfDeaf: false,
  });
  const player = createAudioPlayer();
  conn.subscribe(player);
  const state = { player, queue: [], busy: new Set() };
  players.set(vc.guild.id, state);
  player.on(AudioPlayerStatus.Idle, () => playNext(state));

  conn.receiver.speaking.on("start", (userId) => {
    if (state.busy.has(userId)) return;
    state.busy.add(userId);
    listen(conn, vc, userId, state).finally(() => state.busy.delete(userId));
  });
  return msg.reply(`Joined ${vc.name}. Talk to me.`);
}

async function listen(conn, vc, userId, state) {
  const opus = conn.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 } });
  const decoder = new prism.opus.Decoder({ frameSize: 960, channels: 2, rate: 48000 });
  const chunks = [];
  await new Promise((resolve) => {
    opus.pipe(decoder);
    decoder.on("data", (c) => chunks.push(c));
    decoder.on("end", resolve);
    decoder.on("error", resolve);
  });
  const pcm = Buffer.concat(chunks);
  if (pcm.length < 48000 * 4 * 0.6) return; // under ~0.6s: ignore
  const wav = pcmToWav(pcm, 48000, 2);
  const member = vc.guild.members.cache.get(userId);
  const author = member?.displayName ?? "someone";

  try {
    const transcript = await transcribeAudio(wav);
    if (transcript.length < 2) return;
    const { reply, audio } = await brainChat({
      channelId: vc.id,
      author,
      text: transcript,
      speak: true,
    });
    console.log(`[voice] ${author}: ${transcript} -> ${reply}`);
    if (audio) enqueue(state, Buffer.from(audio, "base64"));
  } catch (e) {
    console.error(e);
  }
}

function enqueue(state, wav) {
  state.queue.push(wav);
  if (state.player.state.status === AudioPlayerStatus.Idle) playNext(state);
}

function playNext(state) {
  const wav = state.queue.shift();
  if (!wav) return;
  // SAM renders 22.05kHz 8-bit mono; ffmpeg converts it to what Discord wants.
  const ff = spawn(ffmpegPath, ["-i", "pipe:0", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
  Readable.from(wav).pipe(ff.stdin);
  state.player.play(createAudioResource(ff.stdout, { inputType: StreamType.Raw }));
}

function pcmToWav(pcm, rate, channels) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

client.once(Events.ClientReady, (c) => console.log(`Logged in as ${c.user.tag}`));
client.login(DISCORD_BOT_TOKEN);
