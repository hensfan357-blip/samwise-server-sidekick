// Always-on Discord worker: stays in servers and voice channels, sends what people
// say to the private Faster-Whisper service, then asks the brain to reply (Piper voice).
import { Client, GatewayIntentBits, Partials, Events } from "discord.js";
import {
  joinVoiceChannel, getVoiceConnection, EndBehaviorType, createAudioPlayer,
  createAudioResource, AudioPlayerStatus, StreamType, VoiceConnectionStatus, entersState,
} from "@discordjs/voice";
import prism from "prism-media";
import ffmpegPath from "ffmpeg-static";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";

const {
  DISCORD_BOT_TOKEN, BRAIN_URL, BRAIN_SHARED_SECRET,
  STT_URL, STT_API_KEY, PIPER_URL, PIPER_API_KEY,
} = process.env;
const LISTEN_CHANNELS = (process.env.LISTEN_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// Piper is hosted as a separate private Railway service.
if (!PIPER_URL || !PIPER_API_KEY) {
  console.warn("PIPER_URL/PIPER_API_KEY missing. Voice chat will connect, but Piper speech is disabled.");
}
if (!DISCORD_BOT_TOKEN || !BRAIN_URL || !BRAIN_SHARED_SECRET) {
  console.error("Set DISCORD_BOT_TOKEN, BRAIN_URL and BRAIN_SHARED_SECRET");
  process.exit(1);
}
if (!STT_URL || !STT_API_KEY) {
  console.warn("STT_URL/STT_API_KEY missing. Discord text and voice joining will work, but voice transcription is disabled.");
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

async function synthesizeSpeech(text) {
  if (!PIPER_URL || !PIPER_API_KEY) throw new Error("Piper is not configured. Set PIPER_URL and PIPER_API_KEY.");
  const r = await fetch(PIPER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${PIPER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: String(text).slice(0, 500) }),
  });
  if (!r.ok) throw new Error(`Piper TTS ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return Buffer.from(await r.arrayBuffer());
}

async function transcribeAudio(wav) {
  if (!STT_URL || !STT_API_KEY) throw new Error("Voice transcription is not configured. Set STT_URL and STT_API_KEY.");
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
// Deduplicate repeated gateway deliveries within this worker process.
// Keep Railway at one worker replica; this map cannot coordinate separate replicas.
const processedMessageIds = new Map();
const MESSAGE_DEDUPE_TTL_MS = 10 * 60_000;
function claimMessage(messageId) {
  const now = Date.now();
  const previous = processedMessageIds.get(messageId);
  if (previous && now - previous < MESSAGE_DEDUPE_TTL_MS) return false;
  processedMessageIds.set(messageId, now);
  if (processedMessageIds.size > 3000) {
    for (const [id, seenAt] of processedMessageIds) {
      if (now - seenAt >= MESSAGE_DEDUPE_TTL_MS || processedMessageIds.size > 2500) processedMessageIds.delete(id);
      if (processedMessageIds.size <= 2500) break;
    }
  }
  return true;
}

// This exact bot account is SBAC Bot. Rival reactions are channel-cooldown limited.
const RIVAL_BOT_ID = "1548901909912485959";
const rivalReplyAt = new Map();
const RIVAL_REPLY_COOLDOWN_MS = 25_000;

client.on(Events.MessageCreate, async (msg) => {
  if (!claimMessage(msg.id)) {
    console.warn("[dedupe] Ignored duplicate message " + msg.id + " on instance " + (process.env.RAILWAY_REPLICA_ID ?? process.env.HOSTNAME ?? process.pid));
    return;
  }
  if (msg.author.id === RIVAL_BOT_ID) {
    if (msg.guild) await reactToRivalBot(msg).catch((error) => console.error("[rival] Reaction failed:", error));
    return;
  }
  if (msg.author.bot) return;
  // Remove this bot's actual Discord mention by ID. This also works for nickname mentions.
  // Strip optional list numbering so "1. @Bot join" is still understood as a command.
  const text = msg.content
    .replace(new RegExp(`<@!?${client.user.id}>`, "g"), "")
    .replace(/^\s*\d+[.)]\s*/, "")
    .trim();
  if (!text) return;

  // Voice commands are handled before AI chat, even when the bot is mentioned first.
  if (msg.guild && /^(?:join(?:\s+(?:vc|call|voice))?|come here)$/i.test(text)) return joinUser(msg);
  if (msg.guild && /^(?:leave(?:\s+(?:vc|call|voice))?|go away)$/i.test(text)) {
    getVoiceConnection(msg.guild.id)?.destroy();
    players.delete(msg.guild.id);
    return msg.reply("Goodbye.");
  }

  const mentioned = msg.mentions.users.has(client.user.id);
  const isDm = !msg.guild;
  const listening = LISTEN_CHANNELS.includes(msg.channelId);
  const referenced = msg.reference ? await msg.fetchReference().catch(() => null) : null;
  const isReplyToBot = referenced?.author?.id === client.user.id;
  if (!mentioned && !isReplyToBot && !isDm && !listening) return;

  try {
    await msg.channel.sendTyping();
    const displayName = msg.member?.displayName ?? msg.author.globalName ?? msg.author.username;
    const author = `${displayName} (@${msg.author.username})`;
    const { reply } = await brainChat({ channelId: msg.channelId, author, text });
    await msg.reply({ content: reply.slice(0, 2000), allowedMentions: { parse: [] } });
  } catch (e) {
    console.error(e);
    await msg.reply("My circuits glitched. Try again.");
  }
});

async function reactToRivalBot(msg) {
  const text = msg.content.trim().slice(0, 1500);
  if (!text) return;

  const now = Date.now();
  const lastReply = rivalReplyAt.get(msg.channelId) ?? 0;
  if (now - lastReply < RIVAL_REPLY_COOLDOWN_MS) return;
  rivalReplyAt.set(msg.channelId, now);

  const displayName = msg.member?.displayName ?? msg.author.globalName ?? msg.author.username;
  const author = "SBAC Bot (" + displayName + ", rival bot)";
  const { reply } = await brainChat({
    channelId: msg.channelId,
    author,
    text: 'SBAC Bot just said: "' + text + '"',
    rival: true,
  });

  if (!reply || reply.trim() === "[SILENCE]") return;
  await msg.reply({ content: reply.slice(0, 500), allowedMentions: { parse: [] } });
}

// ---------- voice ----------
const players = new Map(); // guildId -> { player, queue: Buffer[] }

async function joinUser(msg) {
  const vc = msg.member?.voice?.channel;
  if (!vc) return msg.reply("Join a voice channel first, then ask me again.");

  try {
    const old = getVoiceConnection(vc.guild.id);
    if (old) old.destroy();

    const conn = joinVoiceChannel({
      channelId: vc.id,
      guildId: vc.guild.id,
      adapterCreator: vc.guild.voiceAdapterCreator,
      selfDeaf: false,
    });

    // Log every handshake transition so Railway shows where Discord voice setup stalls.
    conn.on("stateChange", (oldState, newState) => {
      console.log(`[voice] State: ${oldState.status} -> ${newState.status}`);
    });
    conn.on("error", (error) => {
      console.error("[voice] Connection error:", error);
    });

    // Don't claim success until Discord confirms the voice connection is ready.
    await entersState(conn, VoiceConnectionStatus.Ready, 20_000);

    const player = createAudioPlayer();
    conn.subscribe(player);
    const state = {
      player,
      queue: [],
      busy: new Set(),
      lastReplyAt: 0,
      userReplyAt: new Map(),
      lastActivityAt: Date.now(),
    };
    players.set(vc.guild.id, state);
    player.on(AudioPlayerStatus.Idle, () => playNext(state));

    conn.receiver.speaking.on("start", (userId) => {
      if (userId === client.user.id) return;
      state.lastActivityAt = Date.now();
      if (state.busy.has(userId)) return;
      // Ignore overlapping speech while Piper is talking or another reply is queued.
      if (player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0) return;
      state.busy.add(userId);
      listen(conn, vc, userId, state).finally(() => state.busy.delete(userId));
    });

    console.log(`[voice] Connected to ${vc.name} in ${vc.guild.name}`);

    // Generate the greeting with Piper after Discord confirms Ready.
    try {
      const { reply } = await brainChat({
        channelId: vc.id,
        author: client.user.username,
        text: 'For a voice connection test, say exactly: "I am in the channel. Talk to me." Do not add anything else.',
        voice: true,
        ephemeral: true,
      });
      console.log(`[voice] Playing Piper join greeting: ${reply}`);
      enqueue(state, await synthesizeSpeech(reply));
    } catch (greetingError) {
      console.error("[voice] Join greeting failed:", greetingError);
    }

    scheduleAmbientRemark(vc, state, conn);
    return msg.reply("Yeah boi im connected");
  } catch (error) {
    const current = getVoiceConnection(vc.guild.id);
    console.error("[voice] Failed to join:", {
      name: error?.name,
      message: error?.message,
      state: current?.state?.status ?? "no connection",
      stack: error?.stack,
    });
    current?.destroy();
    return msg.reply("I couldn't connect to that voice channel. Check my voice permissions and the Railway logs.");
  }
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
  if (pcm.length < 48000 * 4 * 0.9) return; // Ignore very short noises.
  if (!STT_URL || !STT_API_KEY) return;
  const wav = pcmToWav(pcm, 48000, 2);
  const member = vc.guild.members.cache.get(userId);
  const discordUser = await client.users.fetch(userId).catch(() => null);
  const displayName = member?.displayName ?? discordUser?.globalName ?? discordUser?.username ?? "someone";
  const author = discordUser?.username ? `${displayName} (@${discordUser.username})` : displayName;

  try {
    // Avoid turning every overlapping conversation into a bot monologue.
    const now = Date.now();
    if (now - state.lastReplyAt < 8_000 || now - (state.userReplyAt.get(userId) ?? 0) < 15_000) return;

    const transcript = await transcribeAudio(wav);
    if (transcript.length < 3) return;

    // Re-check after transcription because another speaker may have been processed meanwhile.
    const readyAt = Date.now();
    if (readyAt - state.lastReplyAt < 8_000 || state.player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0) return;
    state.lastReplyAt = readyAt;
    state.userReplyAt.set(userId, readyAt);

    const { reply } = await brainChat({
      channelId: vc.id,
      author,
      text: transcript,
      voice: true,
    });
    console.log(`[voice] ${author}: ${transcript} -> ${reply}`);
    if (reply.trim() === "[SILENCE]") return;
    if (state.queue.length === 0) enqueue(state, await synthesizeSpeech(reply));
  } catch (e) {
    console.error(e);
  }
}

function scheduleAmbientRemark(vc, state, conn) {
  // Wait 60–150 seconds between possible remarks so the bot never becomes a yapper.
  const delay = 60_000 + Math.floor(Math.random() * 90_000);
  const timer = setTimeout(async () => {
    if (getVoiceConnection(vc.guild.id) !== conn || conn.state.status !== VoiceConnectionStatus.Ready) return;

    // Schedule the next check first; this one may decide to stay quiet.
    scheduleAmbientRemark(vc, state, conn);

    const humansPresent = vc.members.filter((member) => !member.user.bot).size > 0;
    if (!humansPresent) return;
    if (state.player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0 || state.busy.size > 0) return;
    if (Date.now() - state.lastActivityAt < 35_000) return;

    const activityAtRequest = state.lastActivityAt;
    try {
      const { reply } = await brainChat({
        channelId: vc.id,
        author: client.user.username,
        text: "Make one brief unsolicited voice-chat remark. Be sarcastic, smug, randomly funny, and lightly mean in a playful roast way. You may tease the server's chaos, awkward silence, silly decisions, or harmless behavior. Do not target protected traits, appearance, disability, or personal vulnerabilities. No slurs, threats, or genuinely cruel insults. Do not repeat recent remarks. If you have nothing funny or relevant to add, reply exactly [SILENCE].",
        voice: true,
      });

      // Never cut across a person who started talking while the brain was thinking.
      if (!reply || reply.trim() === "[SILENCE]") return;
      if (state.lastActivityAt !== activityAtRequest || Date.now() - state.lastActivityAt < 35_000) return;
      if (state.player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0) return;

      const wav = await synthesizeSpeech(reply);
      if (state.lastActivityAt !== activityAtRequest || Date.now() - state.lastActivityAt < 35_000) return;
      if (state.player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0) return;
      console.log(`[voice] Ambient remark: ${reply}`);
      enqueue(state, wav);
    } catch (error) {
      console.error("[voice] Ambient remark failed:", error);
    }
  }, delay);
  timer.unref?.();
}

function enqueue(state, wav) {
  state.queue.push(wav);
  if (state.player.state.status === AudioPlayerStatus.Idle) playNext(state);
}

function playNext(state) {
  const wav = state.queue.shift();
  if (!wav) return;
  // Piper returns WAV; ffmpeg reads its actual sample rate and converts it for Discord.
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

client.once(Events.ClientReady, (c) => console.log("Logged in as " + c.user.tag + "; worker instance " + (process.env.RAILWAY_REPLICA_ID ?? process.env.HOSTNAME ?? process.pid)));
client.login(DISCORD_BOT_TOKEN);
