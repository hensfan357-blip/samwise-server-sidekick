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
  if (!r.ok) throw new Error(`brain ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
  return r.json();
}

async function synthesizeSpeech(text) {
  if (!PIPER_URL || !PIPER_API_KEY) throw new Error("Piper is not configured. Set PIPER_URL and PIPER_API_KEY.");
  const clean = String(text || "yeah").replace(/\s+/g, " ").trim().slice(0, 400);
  const r = await fetch(PIPER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${PIPER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: clean }),
  });
  if (!r.ok) throw new Error(`Piper TTS ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 1000) throw new Error(`Piper returned tiny audio (${buf.length} bytes)`);
  return buf;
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

/** Collect image/gif URLs from attachments + embeds */
function extractImageUrls(msg) {
  const urls = [];
  for (const att of msg.attachments.values()) {
    const name = (att.name || "").toLowerCase();
    const type = (att.contentType || "").toLowerCase();
    const isImage =
      type.startsWith("image/") ||
      /\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ||
      /\.(png|jpe?g|gif|webp|bmp)(\?|$)/i.test(att.url || "");
    if (isImage && att.url) urls.push(att.url);
  }
  for (const emb of msg.embeds || []) {
    if (emb.image?.url) urls.push(emb.image.url);
    if (emb.thumbnail?.url) urls.push(emb.thumbnail.url);
    // Tenor / Giphy style
    if (emb.url && /\.(gif|png|jpe?g|webp)(\?|$)/i.test(emb.url)) urls.push(emb.url);
  }
  return [...new Set(urls)].slice(0, 4);
}

// ---------- text ----------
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

const RIVAL_BOT_ID = "1548901909912485959";
const rivalReplyAt = new Map();
const RIVAL_REPLY_COOLDOWN_MS = 12_000;
const otherBotReplyAt = new Map();
const OTHER_BOT_COOLDOWN_MS = 8_000;

client.on(Events.MessageCreate, async (msg) => {
  if (!claimMessage(msg.id)) {
    console.warn("[dedupe] Ignored duplicate message " + msg.id);
    return;
  }

  if (msg.author.id === client.user?.id) return;

  if (msg.author.id === RIVAL_BOT_ID) {
    if (msg.guild) await reactToRivalBot(msg).catch((error) => console.error("[rival] Reaction failed:", error));
    return;
  }

  const text = msg.content
    .replace(new RegExp(`<@!?${client.user.id}>`, "g"), "")
    .replace(/^\s*\d+[.)]\s*/, "")
    .trim();
  const imageUrls = extractImageUrls(msg);

  // Need text and/or images
  if (!text && imageUrls.length === 0) return;

  if (!msg.author.bot && text) {
    if (msg.guild && /^(?:join(?:\s+(?:vc|call|voice))?|come here)$/i.test(text)) return joinUser(msg);
    if (msg.guild && /^(?:leave(?:\s+(?:vc|call|voice))?|go away)$/i.test(text)) {
      getVoiceConnection(msg.guild.id)?.destroy();
      players.delete(msg.guild.id);
      return msg.reply("Goodbye.");
    }
  }

  const mentioned = msg.mentions.users.has(client.user.id);
  const isDm = !msg.guild;
  const listening = LISTEN_CHANNELS.includes(msg.channelId);
  const referenced = msg.reference ? await msg.fetchReference().catch(() => null) : null;
  const isReplyToBot = referenced?.author?.id === client.user.id;

  if (msg.author.bot) {
    if (!mentioned && !isReplyToBot && !listening) return;
    const now = Date.now();
    const last = otherBotReplyAt.get(msg.channelId) ?? 0;
    if (now - last < OTHER_BOT_COOLDOWN_MS) return;
    otherBotReplyAt.set(msg.channelId, now);
  } else if (!mentioned && !isReplyToBot && !isDm && !listening) {
    return;
  }

  try {
    await msg.channel.sendTyping();
    const displayName = msg.member?.displayName ?? msg.author.globalName ?? msg.author.username;
    const author = msg.author.bot
      ? `${displayName} (@${msg.author.username}, bot)`
      : `${displayName} (@${msg.author.username})`;
    const { reply } = await brainChat({
      channelId: msg.channelId,
      author,
      text: text || (imageUrls.length ? "[sent an image/gif]" : ""),
      imageUrls,
      rival: false,
    });
    if (!reply || reply.trim() === "[SILENCE]") return;
    await msg.reply({ content: reply.slice(0, 2000), allowedMentions: { parse: [] } });
  } catch (e) {
    console.error(e);
    if (!msg.author.bot) await msg.reply("My circuits glitched. Try again.");
  }
});

async function reactToRivalBot(msg) {
  const text = msg.content.trim().slice(0, 1500);
  const imageUrls = extractImageUrls(msg);
  if (!text && imageUrls.length === 0) return;

  const now = Date.now();
  const lastReply = rivalReplyAt.get(msg.channelId) ?? 0;
  if (now - lastReply < RIVAL_REPLY_COOLDOWN_MS) return;
  rivalReplyAt.set(msg.channelId, now);

  const displayName = msg.member?.displayName ?? msg.author.globalName ?? msg.author.username;
  const author = "SBAC Bot (" + displayName + ", rival bot)";
  const { reply } = await brainChat({
    channelId: msg.channelId,
    author,
    text: text ? ('SBAC Bot just said: "' + text + '"') : "SBAC Bot sent media.",
    imageUrls,
    rival: true,
  });

  if (!reply || reply.trim() === "[SILENCE]") return;
  await msg.reply({ content: reply.slice(0, 500), allowedMentions: { parse: [] } });
}

// ---------- voice ----------
const players = new Map();

const GLOBAL_VOICE_COOLDOWN_MS = 3_000;
const PER_USER_VOICE_COOLDOWN_MS = 5_000;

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

    conn.on("stateChange", (oldState, newState) => {
      console.log(`[voice] State: ${oldState.status} -> ${newState.status}`);
    });
    conn.on("error", (error) => {
      console.error("[voice] Connection error:", error);
    });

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
    player.on("error", (err) => {
      console.error("[voice] Player error:", err);
      playNext(state);
    });

    conn.receiver.speaking.on("start", (userId) => {
      if (userId === client.user.id) return;
      state.lastActivityAt = Date.now();
      if (state.busy.has(userId)) return;
      state.busy.add(userId);
      listen(conn, vc, userId, state).finally(() => state.busy.delete(userId));
    });

    console.log(`[voice] Connected to ${vc.name} in ${vc.guild.name}`);

    try {
      const { reply } = await brainChat({
        channelId: vc.id,
        author: client.user.username,
        text: 'Say a short aggressive join line like "I\'m in. Speak." One short sentence only.',
        voice: true,
        ephemeral: true,
      });
      const line = reply && reply.trim() !== "[SILENCE]" ? reply : "I'm in. Speak.";
      console.log(`[voice] Playing Piper join greeting: ${line}`);
      enqueue(state, await synthesizeSpeech(line));
    } catch (greetingError) {
      console.error("[voice] Join greeting failed:", greetingError);
      try {
        enqueue(state, await synthesizeSpeech("I'm in. Speak."));
      } catch (e2) {
        console.error("[voice] Fallback greeting also failed — check PIPER_URL/PIPER_API_KEY:", e2);
      }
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
  const opus = conn.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 900 } });
  const decoder = new prism.opus.Decoder({ frameSize: 960, channels: 2, rate: 48000 });
  const chunks = [];
  await new Promise((resolve) => {
    opus.pipe(decoder);
    decoder.on("data", (c) => chunks.push(c));
    decoder.on("end", resolve);
    decoder.on("error", resolve);
  });
  const pcm = Buffer.concat(chunks);
  if (pcm.length < 48000 * 4 * 0.5) return;
  if (!STT_URL || !STT_API_KEY) {
    console.warn("[voice] STT not configured — cannot transcribe");
    return;
  }
  const wav = pcmToWav(pcm, 48000, 2);
  const member = vc.guild.members.cache.get(userId);
  const discordUser = await client.users.fetch(userId).catch(() => null);
  const isBotSpeaker = Boolean(discordUser?.bot);
  const displayName = member?.displayName ?? discordUser?.globalName ?? discordUser?.username ?? "someone";
  let author = discordUser?.username ? `${displayName} (@${discordUser.username})` : displayName;
  if (isBotSpeaker) author += " (bot)";
  if (userId === RIVAL_BOT_ID || /sbac/i.test(displayName) || /sbac/i.test(discordUser?.username ?? "")) {
    author = "SBAC Bot (rival bot)";
  }

  try {
    const now = Date.now();
    if (now - state.lastReplyAt < GLOBAL_VOICE_COOLDOWN_MS) {
      console.log(`[voice] Global cooldown, skip ${author}`);
      return;
    }
    if (now - (state.userReplyAt.get(userId) ?? 0) < PER_USER_VOICE_COOLDOWN_MS) {
      console.log(`[voice] Per-user cooldown, skip ${author}`);
      return;
    }

    const transcript = await transcribeAudio(wav);
    console.log(`[voice] transcript ${author}: ${transcript}`);
    if (transcript.length < 2) return;

    state.lastReplyAt = Date.now();
    state.userReplyAt.set(userId, state.lastReplyAt);

    const isRival =
      userId === RIVAL_BOT_ID ||
      /sbac/i.test(displayName) ||
      /sbac/i.test(discordUser?.username ?? "");

    const { reply } = await brainChat({
      channelId: vc.id,
      author,
      text: transcript,
      voice: true,
      rival: isRival,
    });
    console.log(`[voice] ${author}: ${transcript} -> ${reply}`);

    const line = !reply || reply.trim() === "[SILENCE]" ? "Yeah." : reply.trim();

    try {
      const audio = await synthesizeSpeech(line);
      enqueue(state, audio);
    } catch (ttsErr) {
      console.error("[voice] Piper failed:", ttsErr);
    }
  } catch (e) {
    console.error("[voice] listen error:", e);
  }
}

function scheduleAmbientRemark(vc, state, conn) {
  const delay = 90_000 + Math.floor(Math.random() * 90_000);
  const timer = setTimeout(async () => {
    if (getVoiceConnection(vc.guild.id) !== conn || conn.state.status !== VoiceConnectionStatus.Ready) return;
    scheduleAmbientRemark(vc, state, conn);

    const humansPresent = vc.members.filter((member) => !member.user.bot).size > 0;
    if (!humansPresent) return;
    if (state.player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0 || state.busy.size > 0) return;
    if (Date.now() - state.lastActivityAt < 45_000) return;

    const activityAtRequest = state.lastActivityAt;
    try {
      const { reply } = await brainChat({
        channelId: vc.id,
        author: client.user.username,
        text: "Make one brief unsolicited voice-chat remark. Short complete sentence. Aggressive or funny. If nothing, reply exactly [SILENCE].",
        voice: true,
      });

      if (!reply || reply.trim() === "[SILENCE]") return;
      if (state.lastActivityAt !== activityAtRequest) return;
      if (state.player.state.status !== AudioPlayerStatus.Idle || state.queue.length > 0) return;

      const wav = await synthesizeSpeech(reply);
      if (state.lastActivityAt !== activityAtRequest) return;
      console.log(`[voice] Ambient remark: ${reply}`);
      enqueue(state, wav);
    } catch (error) {
      console.error("[voice] Ambient remark failed:", error);
    }
  }, delay);
  timer.unref?.();
}

function enqueue(state, wav) {
  if (!wav || wav.length < 500) {
    console.warn("[voice] Refusing to enqueue empty/tiny wav");
    return;
  }
  state.queue.push(wav);
  console.log(`[voice] Queued audio (${wav.length} bytes), queue=${state.queue.length}, player=${state.player.state.status}`);
  if (state.player.state.status === AudioPlayerStatus.Idle) playNext(state);
}

function playNext(state) {
  const wav = state.queue.shift();
  if (!wav) return;
  try {
    const ff = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error",
      "-i", "pipe:0",
      "-f", "s16le", "-ar", "48000", "-ac", "2",
      "pipe:1",
    ], { stdio: ["pipe", "pipe", "pipe"] });

    ff.stderr.on("data", (d) => console.error("[voice] ffmpeg:", d.toString().slice(0, 300)));
    ff.on("error", (err) => {
      console.error("[voice] ffmpeg spawn error:", err);
      playNext(state);
    });
    ff.on("close", (code) => {
      if (code && code !== 0) console.error("[voice] ffmpeg exited", code);
    });

    Readable.from(wav).pipe(ff.stdin);
    const resource = createAudioResource(ff.stdout, { inputType: StreamType.Raw });
    state.player.play(resource);
    console.log("[voice] Playing next clip");
  } catch (e) {
    console.error("[voice] playNext failed:", e);
    playNext(state);
  }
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
