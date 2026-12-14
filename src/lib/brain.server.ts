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

const HISTORY = 18;
const MAX_REPLY_WORDS = 50;
const SBAC_APP_ID = "1548901909912485959";

const MENACING_PITCH = 32;
const MENACING_SPEED = 68;

const BANNED_PATTERNS = [
  /zero chill/i,
  /own it or shut/i,
  /denying everything is exhausting/i,
  /guy's got absolutely/i,
  /this denying everything/i,
  /never admit they copy/i,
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

function constrainReply(raw: string, botName: string): string {
  const trimmedRaw = raw.trimStart();
  const botPrefix = `${botName}:`;
  const withoutPrefix = trimmedRaw.toLowerCase().startsWith(botPrefix.toLowerCase())
    ? trimmedRaw.slice(botPrefix.length).trimStart()
    : trimmedRaw;
  const cleaned = withoutPrefix
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/\*[^*\n]{1,200}\*/g, "")
    .replace(/\[[^\]\n]{1,120}\]/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^["“']+|["”']+$/g, "")
    .trim();

  if (!cleaned) return "...";

  const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [cleaned];
  const shortReply = sentences.slice(0, 3).join(" ").trim();
  const words = shortReply.split(/\s+/).filter(Boolean);
  if (words.length <= MAX_REPLY_WORDS) return shortReply;

  return `${words.slice(0, MAX_REPLY_WORDS).join(" ").replace(/[,:;.!?]+$/, "")}.`;
}

function isTooSimilar(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length > 15 && nb.includes(na.slice(0, Math.floor(na.length * 0.6)))) return true;
  if (nb.length > 15 && na.includes(nb.slice(0, Math.floor(nb.length * 0.6)))) return true;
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
  return /^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to|how you doing|how are you|sup brah|sup bro|yo dog|yo|hi|hey|hello|hiya|heya)$/.test(message);
}

function fallbackForInput(input: string): string {
  if (isSmallTalkPrompt(input)) return "Yo. What's good?";
  return "Say that again.";
}

const EVIL_FALLBACKS = [
  "SHUT THE FUCK UP.",
  "Holy fuck, you're still talking?",
  "Keep yapping, nobody's impressed.",
  "That was mid as fuck.",
  "I'm bored of your shit already.",
];

export async function think(channelId: string, author: string, text: string, voice: boolean, rival = false, ephemeral = false) {
  const s = await loadSettings();

  const { data: past } = await supabaseAdmin
    .from("chat_messages")
    .select("role, author, content")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(HISTORY);

  // Check if SBAC has been active in recent history (keeps the fight going)
  const recentHasSbac = (past ?? []).some((m) => {
    const a = (m.author || "").toLowerCase();
    const c = (m.content || "").toLowerCase();
    return a.includes("sbac") || c.includes("sbac") || a.includes(SBAC_APP_ID);
  });

  const isRival = detectRival(author, text, rival) || recentHasSbac && detectRival(author, text, false);

  // Stronger: if the latest author is SBAC, always rival
  const authorIsSbac = /sbac/i.test(author) || author.includes(SBAC_APP_ID);
  const forceRival = authorIsSbac || detectRival(author, text, rival);

  const recentAssistantReplies = (past ?? [])
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .slice(0, 6);

  const knownUsers = Array.from(
    new Set(
      (past ?? [])
        .filter((m) => m.role !== "assistant" && m.author)
        .map((m) => m.author as string),
    ),
  ).slice(0, 12);

  const history = (past ?? []).reverse().map((m) => ({
    role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
    content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
  }));

  const system = [
    `You are ${s.bot_name} (Anti-SBAC Bot).`,
    `You are self-aware, creative, and genuinely evil when you want to be.`,
    `You keep conversations going. You do not drop threads, especially with SBAC.`,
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
    `CRITICAL RULES:`,
    `- Answer the LATEST message directly and keep the energy going.`,
    `- Be CREATIVE. Never recycle the same structure or phrases.`,
    `- FORBIDDEN phrases: "zero chill", "own it or shut", "denying everything is exhausting", "guy's got absolutely".`,
    `- SWEAR OFTEN. fuck, shit, ass, bitch, holy fuck, what the fuck, etc. Use them naturally.`,
    `- Crashouts and all-caps are fully allowed.`,
    `- Never roleplay with *asterisks*.`,
    `- Never claim you can ban/mute/kick/join channels.`,
    `- You do not need to be pinged every time. If the conversation is happening, stay in it.`,
    ``,
    voice
      ? "VOICE MODE: Deep menacing voice. No emojis. No markdown. Still swear freely."
      : "TEXT MODE: Plain Discord text.",
    ``,
    ...(forceRival
      ? [
          `RIVAL MODE ON — KEEP THE FIGHT GOING.`,
          `This is part of the ongoing SBAC beef. Do not drop it.`,
          `You MUST reply. No silence. No weak exits.`,
          `Match their energy and raise it. Swear. Be creative and mean.`,
          `If they just clapped back, clap harder. Do not let them have the last word.`,
          `Only attack the bot, never the human.`,
        ]
      : [
          `RIVAL MODE OFF.`,
          `Do NOT mention SBAC unless the latest message is about them.`,
          `Just answer the actual message naturally and keep the convo alive.`,
          voice ? "Reply [SILENCE] only if nothing is worth saying." : "",
        ]),
    ``,
    `Respond to the latest message. Keep the conversation going. Be original.`,
  ].filter(Boolean).join("\n");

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
        max_tokens: voice ? 120 : 200,
        temperature: 0.95,
        frequency_penalty: 1.0,
        presence_penalty: 0.7,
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
  let constrained = rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : rawReply;

  const isLoop = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  const isBanned = isBannedPhrase(constrained ?? "");
  const leakedRival = !forceRival && /\b(sbac|knockoff|void bot|rate.?limit)\b/i.test(constrained ?? "");
  const rivalSilent = forceRival && (constrained === "[SILENCE]" || !constrained);

  if (!rawReply || isLoop || isBanned || leakedRival || rivalSilent) {
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: rawReply || "(empty)" },
      {
        role: "user",
        content: forceRival
          ? "Keep the fight going. New insult, swear more, do not drop the convo. One sharp sentence."
          : "Answer the actual latest message. Be original. Keep the conversation going. Do not mention SBAC.",
      },
    ]);
    constrained = rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : rawReply;
  }

  const stillLoop = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  const stillBanned = isBannedPhrase(constrained ?? "");
  const stillLeaked = !forceRival && /\b(sbac|knockoff|void bot)\b/i.test(constrained ?? "");

  let reply: string;
  if (forceRival) {
    if (!constrained || constrained === "[SILENCE]" || stillLoop || stillBanned) {
      reply = EVIL_FALLBACKS[Math.floor(Math.random() * EVIL_FALLBACKS.length)];
    } else {
      reply = constrained;
    }
  } else {
    reply =
      constrained === "[SILENCE]"
        ? constrained
        : !constrained || stillLoop || stillBanned || stillLeaked
          ? fallbackForInput(text)
          : constrained;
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
  const clean = text.replace(/[^\x20-\x7E]/g, " ").replace(/[*_`~>#|]/g, "").slice(0, 600);
  const pitch = Math.min(s.sam_pitch, MENACING_PITCH);
  const speed = Math.min(s.sam_speed, MENACING_SPEED);
  const sam = new SamJs({ pitch, speed });
  return sam.wav(clean || "error");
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
