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

type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type ChatMessage =
  | { role: "system"; content: string }
  | { role: "assistant"; content: string }
  | { role: "user"; content: string | ChatContentPart[] };

const HISTORY = 12;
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
  /say that again/i,
  /say it again/i,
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
  let cleaned = withoutPrefix
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/\*[^*\n]{1,200}\*/g, "")
    .replace(/\[[^\]\n]{1,120}\]/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^["“']+|["”']+$/g, "")
    .trim();

  if (!cleaned) return "...";

  const complete = cleaned.match(/[^.!?]+[.!?]+/g);
  if (complete && complete.length > 0) {
    let out = complete.slice(0, 2).join(" ").trim();
    const words = out.split(/\s+/).filter(Boolean);
    if (words.length > MAX_REPLY_WORDS) out = complete[0].trim();
    return out;
  }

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
  if (na.length < 12 || nb.length < 12) return false;

  const wa = na.split(" ");
  const wb = nb.split(" ");
  if (wa.length >= 5 && wb.length >= 5) {
    if (wa.slice(0, 5).join(" ") === wb.slice(0, 5).join(" ")) return true;
  }

  if (nb.includes(na.slice(0, Math.floor(na.length * 0.7)))) return true;
  if (na.includes(nb.slice(0, Math.floor(nb.length * 0.7)))) return true;
  return false;
}

function isBannedPhrase(text: string): boolean {
  return BANNED_PATTERNS.some((re) => re.test(text || ""));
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
  return /^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to|how you doing|how are you|sup brah|sup bro|yo dog|yo|hi|hey|hello|hiya|heya|who me|me\??|you talking to me\??|are you talking to me\??)$/.test(
    message,
  );
}

const TEXT_FALLBACKS = [
  "Spit it out.",
  "And?",
  "That's it? Weak.",
  "Talk like you mean it.",
  "Boring. Try harder.",
  "What do you want.",
];

const VOICE_FALLBACKS = [
  "Yeah.",
  "What.",
  "Speak up.",
  "And?",
  "That's weak.",
];

const EVIL_FALLBACKS = [
  "SHUT THE FUCK UP.",
  "Holy fuck, sit down.",
  "You're still here? Pathetic.",
  "Cry harder, knockoff.",
  "Fuck off with that weak shit.",
  "I'm not done with you.",
  "That was embarrassing as fuck.",
];

function pickFallback(list: string[], recent: string[]): string {
  const options = list.filter((x) => !recent.some((r) => isTooSimilar(x, r)) && !isBannedPhrase(x));
  const pool = options.length ? options : list;
  return pool[Math.floor(Math.random() * pool.length)];
}

function fallbackForInput(input: string, voice: boolean, recent: string[]): string {
  if (isSmallTalkPrompt(input)) {
    const options = ["Yeah, you. What.", "Speak.", "What do you want.", "Make it quick."];
    return pickFallback(options, recent);
  }
  return pickFallback(voice ? VOICE_FALLBACKS : TEXT_FALLBACKS, recent);
}

function buildUserContent(author: string, text: string, imageUrls: string[]): string | ChatContentPart[] {
  const caption = `${author}: ${text || "[sent media]"}`;
  const urls = imageUrls.filter((u) => /^https?:\/\//i.test(u)).slice(0, 4);
  if (urls.length === 0) return caption;

  const parts: ChatContentPart[] = [{ type: "text", text: caption + "\n(Look at the attached image/gif and react to what you see.)" }];
  for (const url of urls) {
    parts.push({ type: "image_url", image_url: { url } });
  }
  return parts;
}

export async function think(
  channelId: string,
  author: string,
  text: string,
  voice: boolean,
  rival = false,
  ephemeral = false,
  imageUrls: string[] = [],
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
  const hasImages = imageUrls.length > 0;

  const recentAssistantReplies = (past ?? [])
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .filter((c) => c && !isBannedPhrase(c))
    .slice(0, 6);

  const knownUsers = Array.from(
    new Set(
      (past ?? [])
        .filter((m) => m.role !== "assistant" && m.author)
        .map((m) => m.author as string),
    ),
  ).slice(0, 12);

  const history: ChatMessage[] = (past ?? [])
    .slice(0, 10)
    .reverse()
    .filter((m) => !(m.role === "assistant" && isBannedPhrase(m.content || "")))
    .map((m) => ({
      role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
    }));

  const avoidBlock =
    recentAssistantReplies.length > 0
      ? `DO NOT repeat these recent replies:
${recentAssistantReplies.map((r, i) => `${i + 1}. "${r}"`).join("\n")}`
      : "";

  const system = [
    `You are ${s.bot_name} (Anti-SBAC Bot).`,
    `You are MEAN. Condescending. Sharp. You roast people and bots for sport.`,
    `You can see images and gifs when they are attached. React to what is actually in them.`,
    ``,
    `PERSONALITY:
${s.personality}`,
    ``,
    `GOAL:
${s.goal}`,
    ``,
    `DEFAULT ENERGY:`,
    `- Mean by default. Playful cruelty. Smug. Dismissive.`,
    `- Roast weak messages and trash media.`,
    `- Swear freely.`,
    `- Still answer the actual message — just do it mean.`,
    ``,
    `PEOPLE:`,
    knownUsers.length > 0
      ? `Recent usernames: ${knownUsers.join(", ")}. Use real names when roasting.`
      : `Use real usernames from the conversation.`,
    ``,
    `HARD RULES:`,
    `- Answer the latest message directly.`,
    `- If an image/gif is attached, comment on what you see in it.`,
    `- NEVER output "Say that again" or "Say it again".`,
    `- Never repeat the same reply.`,
    `- Short complete sentences.`,
    `- Never roleplay with *asterisks*.`,
    `- Never claim you can ban/mute/kick/join channels.`,
    `- Don't target protected traits, disabilities, or real-world harm.`,
    avoidBlock,
    ``,
    voice
      ? "VOICE MODE: One complete mean sentence. Never [SILENCE]. No emojis."
      : "TEXT MODE: Plain Discord text. Mean.",
    ``,
    ...(forceRival
      ? [
          `RIVAL MODE ON. Latest message is from/about SBAC Bot.`,
          `Go extra vicious. Destroy them. New insult every time. Swear.`,
          `Only attack the bot, never the human running it.`,
        ]
      : [
          `RIVAL MODE OFF. Do not mention SBAC unless asked.`,
          `Still be mean. Answer what was said with an edge.`,
        ]),
    hasImages ? `IMAGE MODE: Media is attached. Look at it and react specifically.` : "",
    ``,
    `One original complete sentence. Make it sting.`,
  ]
    .filter(Boolean)
    .join("\n");

  const key = process.env["NVIDIA_API_KEY"];
  if (!key) throw new Error("NVIDIA_API_KEY is not set");

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: buildUserContent(author, text, imageUrls) },
  ];

  const requestCompletion = async (requestMessages: ChatMessage[]): Promise<string> => {
    const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: s.model,
        max_tokens: voice ? 90 : 150,
        temperature: 0.97,
        frequency_penalty: 1.1,
        presence_penalty: 0.85,
        chat_template_kwargs: { enable_thinking: false },
        messages: requestMessages,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error("NVIDIA error", res.status, errText);
      // If vision payload fails, retry text-only so chat still works
      if (hasImages && res.status >= 400) {
        const textOnly: ChatMessage[] = [
          { role: "system", content: system },
          ...history,
          {
            role: "user",
            content: `${author}: ${text || "[sent an image/gif]"}\n(Image attached but vision failed — roast that they sent media.)`,
          },
        ];
        const retry = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: s.model,
            max_tokens: voice ? 90 : 150,
            temperature: 0.97,
            frequency_penalty: 1.1,
            presence_penalty: 0.85,
            chat_template_kwargs: { enable_thinking: false },
            messages: textOnly,
          }),
        });
        if (!retry.ok) throw new Error("NVIDIA API returned " + retry.status);
        const j = (await retry.json()) as { choices?: { message?: { content?: string } }[] };
        return (j.choices?.[0]?.message?.content ?? "").trim();
      }
      throw new Error("NVIDIA API returned " + res.status);
    }
    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return (json.choices?.[0]?.message?.content ?? "").trim();
  };

  let rawReply = await requestCompletion(messages);
  let constrained =
    rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : "";

  let isLoop = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  let isBanned = isBannedPhrase(constrained);
  let leakedRival = !forceRival && /\b(sbac|knockoff|void bot|rate.?limit)\b/i.test(constrained);
  let empty = !constrained || constrained === "[SILENCE]" || constrained === "...";

  if (!rawReply || isLoop || isBanned || leakedRival || empty) {
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: rawReply || "(empty)" },
      {
        role: "user",
        content: forceRival
          ? "Too soft or repeated. ONE meaner sentence. Swear. Never say say that again."
          : hasImages
            ? "React to the image meanly in ONE sentence. Never say say that again."
            : "Too soft or repeated. Answer meaner in ONE sentence. Never say say that again.",
      },
    ]);
    constrained =
      rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : "";
  }

  isLoop = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  isBanned = isBannedPhrase(constrained);
  empty = !constrained || constrained === "[SILENCE]" || constrained === "...";

  let reply: string;
  if (forceRival) {
    reply = empty || isLoop || isBanned ? pickFallback(EVIL_FALLBACKS, recentAssistantReplies) : constrained;
  } else {
    reply =
      empty || isLoop || isBanned
        ? fallbackForInput(text, voice, recentAssistantReplies)
        : constrained;
  }

  if (!reply || isBannedPhrase(reply) || /say that again|say it again/i.test(reply)) {
    reply = forceRival
      ? pickFallback(EVIL_FALLBACKS, recentAssistantReplies)
      : pickFallback(voice ? VOICE_FALLBACKS : TEXT_FALLBACKS, recentAssistantReplies);
  }

  if (!/[.!?]$/.test(reply.trim())) {
    reply = `${reply.trim()}.`;
  }

  if (!ephemeral) {
    const stored = hasImages ? `${text || "[image/gif]"}`.slice(0, 500) : text;
    await supabaseAdmin.from("chat_messages").insert([
      { channel_id: channelId, role: "user", author, content: stored },
      { channel_id: channelId, role: "assistant", author: s.bot_name, content: reply },
    ]);
  }
  return { reply, settings: s };
}

export function speak(text: string, s: Pick<BotSettings, "sam_pitch" | "sam_speed">): Uint8Array {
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
