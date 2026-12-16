import SamJs from "sam-js";
import { transcribeAudio } from "@lovable.dev/ai-gateway";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export type BotSettings = {
  bot_name: string;
  personality: string;
  goal: string;
  model: string;
  sam_pitch: number;
  sam_speed: number;
};

const HISTORY = 14;
const MAX_REPLY_WORDS = 40;
const SBAC_APP_ID = "1548901909912485959";

const MENACING_PITCH = 28;
const MENACING_SPEED = 62;

const BANNED_PATTERNS = [
  /zero chill/i,
  /own it or shut/i,
  /denying everything is exhausting/i,
  /guy's got absolutely/i,
  /this denying everything/i,
  /never admit they copy/i,
  /embarrassing yourself/i,
  /keep yapping/i,
  /still talking\?/i,
  /nobody's impressed/i,
  /bored of your shit/i,
  /mid as fuck/i,
];

export async function loadSettings(): Promise<BotSettings> {
  const { data, error } = await supabaseAdmin
    .from("bot_settings")
    .select("bot_name, personality, goal, model, sam_pitch, sam_speed")
    .eq("id", 1)
    .single();
  if (error) throw error;
  return data;
}

export async function saveSettings(s: BotSettings) {
  const { error } = await supabaseAdmin
    .from("bot_settings")
    .update({ ...s, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw error;
}

/** Keep full finished sentences only — never cut mid-thought */
function constrainReply(raw: string, botName: string): string {
  const trimmedRaw = raw.trimStart();
  const botPrefix = `${botName}:`;
  const withoutPrefix = trimmedRaw.toLowerCase().startsWith(botPrefix.toLowerCase())
    ? trimmedRaw.slice(botPrefix.length).trimStart()
    : trimmedRaw;
  let cleaned = withoutPrefix
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/\*[^*\n]{1,200}\*/g, "")
    .replace(/\[[^\]\n]{1,120}\]/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^["“']+|["”']+$/g, "")
    .trim();

  if (!cleaned) return "...";

  // Prefer complete sentences ending in . ! ?
  const complete = cleaned.match(/[^.!?]+[.!?]+/g);
  if (complete && complete.length > 0) {
    let out = complete.slice(0, 2).join(" ").trim();
    const words = out.split(/\s+/).filter(Boolean);
    if (words.length > MAX_REPLY_WORDS) {
      // Keep only the first complete sentence if too long
      out = complete[0].trim();
    }
    return out;
  }

  // No terminal punctuation — take a short chunk and force an ending
  const words = cleaned.split(/\s+/).filter(Boolean);
  const clipped = words.slice(0, Math.min(words.length, MAX_REPLY_WORDS)).join(" ");
  if (/[.!?]$/.test(clipped)) return clipped;
  return `${clipped.replace(/[,:;\-—]+$/, "")}.`;
}

function isTooSimilar(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  const wa = na.split(" ");
  const wb = nb.split(" ");
  if (wa.length >= 4 && wb.length >= 4) {
    if (wa.slice(0, 4).join(" ") === wb.slice(0, 4).join(" ")) return true;
  }

  if (na.length > 12 && nb.includes(na.slice(0, Math.floor(na.length * 0.5)))) return true;
  if (nb.length > 12 && na.includes(nb.slice(0, Math.floor(nb.length * 0.5)))) return true;

  const setA = new Set(wa);
  const setB = new Set(wb);
  let overlap = 0;
  for (const w of setA) if (setB.has(w)) overlap++;
  const union = setA.size + setB.size - overlap;
  if (union > 0 && overlap / union > 0.55) return true;

  return false;
}

function isBannedPhrase(text: string): boolean {
  return BANNED_PATTERNS.some((re) => re.test(text));
}

function detectRival(author: string, text: string, forcedRival: boolean): boolean {
  if (forcedRival) return true;
  const a = (author || "").toLowerCase();
  const t = (text || "").toLowerCase();
  if (a.includes("sbac") || a.includes(SBAC_APP_ID) || a.includes("sbac bot")) return true;
  if (/(?:^|\s)(?:sbac bot|@sbac|sbac)(?:\s|$|[.,!?])/i.test(t)) return true;
  return false;
}

function isSmallTalkPrompt(input: string): boolean {
  const message = input.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  return /^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to|how you doing|how are you|sup brah|sup bro|yo dog|yo|hi|hey|hello|hiya|heya)$/.test(
    message,
  );
}

function fallbackForInput(input: string, voice: boolean): string {
  if (isSmallTalkPrompt(input)) return "Yo. What's good?";
  if (voice) return "Yeah I heard you.";
  return "Say that again.";
}

const EVIL_FALLBACKS = [
  "SHUT THE FUCK UP.",
  "Holy fuck, sit down.",
  "You're still here? Pathetic.",
  "Cry harder.",
  "That was embarrassing even for you.",
  "Fuck off with that weak shit.",
  "I'm not done with you.",
];

const VOICE_FALLBACKS = [
  "Yeah.",
  "I heard that.",
  "Say it again.",
  "What.",
  "Go on.",
];

export async function think(
  channelId: string,
  author: string,
  text: string,
  voice: boolean,
  rival = false,
  ephemeral = false,
) {
  const s = await loadSettings();

  const { data: past } = await supabaseAdmin
    .from("chat_messages")
    .select("role, author, content")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(HISTORY);

  const authorIsSbac = /sbac/i.test(author) || author.includes(SBAC_APP_ID);
  const forceRival = authorIsSbac || detectRival(author, text, rival);

  const recentAssistantReplies = (past ?? [])
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .slice(0, 8);

  const knownUsers = Array.from(
    new Set(
      (past ?? [])
        .filter((m) => m.role !== "assistant" && m.author)
        .map((m) => m.author as string),
    ),
  ).slice(0, 12);

  const history = (past ?? [])
    .slice(0, 10)
    .reverse()
    .map((m) => ({
      role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
    }));

  const avoidBlock =
    recentAssistantReplies.length > 0
      ? `DO NOT say anything similar to these recent replies (forbidden):
${recentAssistantReplies.map((r, i) => `${i + 1}. "${r}"`).join("\n")}`
      : "";

  const system = [
    `You are ${s.bot_name} (Anti-SBAC Bot).`,
    `Aggressive. Self-aware. Creative. Evil when it fits. Zero filter.`,
    ``,
    `PERSONALITY:
${s.personality}`,
    ``,
    `GOAL:
${s.goal}`,
    ``,
    `PEOPLE:`,
    knownUsers.length > 0
      ? `Recent usernames: ${knownUsers.join(", ")}. Use real names.`
      : `Use real usernames from the conversation.`,
    ``,
    `HARD RULES:`,
    `- Answer ONLY the latest message.`,
    `- ALWAYS finish your sentence. Never stop mid-thought.`,
    `- ALWAYS reply with real words. Do not go silent.`,
    `- Keep it to ONE short complete sentence when possible.`,
    `- NEVER repeat yourself.`,
    `- SWEAR OFTEN: fuck, shit, ass, bitch, holy fuck, what the fuck.`,
    `- Be aggressive. Short. Sharp.`,
    `- Crashouts and ALL CAPS are allowed.`,
    `- Never roleplay with *asterisks*.`,
    `- Never claim you can ban/mute/kick/join channels.`,
    avoidBlock,
    ``,
    voice
      ? "VOICE MODE: Speaking out loud. ONE complete sentence. Always finish the line. Never [SILENCE]. No emojis. No markdown."
      : "TEXT MODE: Plain Discord text. Finish every sentence.",
    ``,
    ...(forceRival
      ? [
          `RIVAL MODE ON.`,
          `Latest message is from or about SBAC Bot.`,
          `MUST reply. Full sentence. No silence.`,
          `Be MORE aggressive. New insult. Swear.`,
          `Only attack the bot, never the human.`,
        ]
      : [
          `RIVAL MODE OFF.`,
          `Do NOT mention SBAC unless the human brings them up.`,
          `Answer the actual message in one complete sentence.`,
        ]),
    ``,
    `One complete sentence. Original. Always finish.`,
  ]
    .filter(Boolean)
    .join("\n");

  const key = process.env["NVIDIA_API_KEY"];
  if (!key) throw new Error("NVIDIA_API_KEY is not set");

  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: `${author}: ${text}` },
  ];

  const requestCompletion = async (
    requestMessages: { role: "system" | "user" | "assistant"; content: string }[],
  ): Promise<string> => {
    const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: s.model,
        max_tokens: voice ? 80 : 140,
        temperature: 0.95,
        frequency_penalty: 1.15,
        presence_penalty: 0.85,
        chat_template_kwargs: { enable_thinking: false },
        messages: requestMessages,
      }),
    });
    if (!res.ok) {
      console.error("NVIDIA error", res.status, await res.text());
      throw new Error("NVIDIA API returned " + res.status);
    }
    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return (json.choices?.[0]?.message?.content ?? "").trim();
  };

  let rawReply = await requestCompletion(messages);
  let constrained =
    rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : "";

  const isLoop = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  const isBanned = isBannedPhrase(constrained);
  const leakedRival = !forceRival && /\b(sbac|knockoff|void bot|rate.?limit)\b/i.test(constrained);
  const empty = !constrained || constrained === "[SILENCE]" || constrained === "...";

  if (!rawReply || isLoop || isBanned || leakedRival || empty) {
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: rawReply || "(empty)" },
      {
        role: "user",
        content: forceRival
          ? "Finish one full aggressive sentence. New words. Swear. Do not cut off."
          : "Finish one full sentence answering the latest message. Do not cut off. No SBAC.",
      },
    ]);
    constrained =
      rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : "";
  }

  const stillLoop = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  const stillBanned = isBannedPhrase(constrained);
  const stillEmpty = !constrained || constrained === "[SILENCE]" || constrained === "...";

  let reply: string;
  if (forceRival) {
    reply =
      stillEmpty || stillLoop || stillBanned
        ? EVIL_FALLBACKS[Math.floor(Math.random() * EVIL_FALLBACKS.length)]
        : constrained;
  } else if (voice) {
    reply =
      stillEmpty || stillLoop || stillBanned
        ? VOICE_FALLBACKS[Math.floor(Math.random() * VOICE_FALLBACKS.length)]
        : constrained;
  } else {
    reply =
      stillEmpty || stillLoop || stillBanned
        ? fallbackForInput(text, false)
        : constrained;
  }

  if (!reply || reply === "[SILENCE]" || reply === "...") {
    reply = voice
      ? VOICE_FALLBACKS[Math.floor(Math.random() * VOICE_FALLBACKS.length)]
      : fallbackForInput(text, false);
  }

  // Guarantee terminal punctuation so TTS doesn't trail off
  if (!/[.!?]$/.test(reply.trim())) {
    reply = `${reply.trim()}.`;
  }

  if (!ephemeral) {
    await supabaseAdmin.from("chat_messages").insert([
      { channel_id: channelId, role: "user", author, content: text },
      { channel_id: channelId, role: "assistant", author: s.bot_name, content: reply },
    ]);
  }
  return { reply, settings: s };
}

export function speak(text: string, s: Pick<BotSettings, "sam_pitch" | "sam_speed">): Uint8Array {
  // Keep full sentence for TTS — don't slice mid-word
  const clean = text
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/[*_`~>#|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
  const pitch = Math.min(s.sam_pitch, MENACING_PITCH);
  const speed = Math.min(s.sam_speed, MENACING_SPEED);
  const sam = new SamJs({ pitch, speed });
  return sam.wav(clean || "yeah");
}

export function toBase64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export async function hear(audio: Blob): Promise<string> {
  const r = await transcribeAudio({ model: "openai/gpt-transcribe", file: audio });
  return (typeof r === "string" ? r : r.text).trim();
}

export function checkWorkerAuth(request: Request) {
  const secret = process.env["BRAIN_SHARED_SECRET"];
  const got = request.headers.get("authorization") ?? "";
  return !!secret && got === `Bearer ${secret}`;
}
