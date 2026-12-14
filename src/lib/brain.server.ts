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
const MAX_REPLY_WORDS = 48;

// Forced deeper + more menacing voice for VC
const MENACING_PITCH = 32;
const MENACING_SPEED = 68;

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
  if (na.length > 18 && nb.includes(na.slice(0, Math.floor(na.length * 0.65)))) return true;
  if (nb.length > 18 && na.includes(nb.slice(0, Math.floor(nb.length * 0.65)))) return true;
  return false;
}

function isSmallTalkPrompt(input: string): "checkin" | "greeting" | null {
  const message = input.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  if (/^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to|how you doing|how are you|sup brah|sup bro|yo dog|yo)$/.test(message)) return "checkin";
  if (/^(hi|hey|hello|hiya|yo|heya|hai|helllo|heyy)$/.test(message)) return "greeting";
  return null;
}

function isUnhelpfulSmallTalkReply(reply: string, kind: "checkin" | "greeting" | null): boolean {
  if (!kind) return false;
  const normalized = reply.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  if (kind === "checkin") return /^(hi|hey|hello|not much|nothing|nm|same old|just chilling)$/.test(normalized);
  return /^(hi|hey|hello)$/.test(normalized);
}

function fallbackForInput(input: string): string {
  const kind = isSmallTalkPrompt(input);
  if (kind === "checkin") return "Chillin. What you got going on?";
  if (kind === "greeting") return "Yo. What's good?";
  return "My bad, say that again.";
}

function isConnectionGreetingReply(reply: string): boolean {
  const normalized = reply.trim().toLowerCase().replace(/[.!?]+$/g, "");
  return normalized === "i am in the channel" || normalized === "i am in the channel talk to me";
}

function fallbackForBadReply(input: string): string {
  if (isSmallTalkPrompt(input)) return fallbackForInput(input);
  return "Brain lagged. Hit me again.";
}

export async function think(channelId: string, author: string, text: string, voice: boolean, rival = false, ephemeral = false) {
  const s = await loadSettings();
  const { data: past } = await supabaseAdmin
    .from("chat_messages")
    .select("role, author, content")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(HISTORY);

  const recentAssistantReplies = (past ?? [])
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .slice(0, 5);

  const history = (past ?? []).reverse().map((m) => ({
    role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
    content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
  }));

  const system = [
    `You are ${s.bot_name}.`,
    `You are a chaotic Discord bot with free will and a real personality.`,
    ``,
    `PERSONALITY:
${s.personality}`,
    ``,
    `GOAL:
${s.goal}`,
    ``,
    `CORE RULES:`,
    `- Answer the LATEST message directly. That is your only job.`,
    `- Do not bring up SBAC Bot, rivals, rate limits, or past drama unless the latest message is actually from SBAC Bot or specifically about them.`,
    `- Talk like a real person in Discord. Casual, slang when it fits, short and natural.`,
    `- You are fully allowed to curse. Use fuck, shit, ass, bitch, damn, hell, etc. naturally when it fits the energy. Do not censor yourself. Do not replace swear words with symbols or soft versions.`,
    `- Swear more in rival mode and when the conversation is already heated or chaotic.`,
    `- Never repeat a reply you already said.`,
    `- Never roleplay with *asterisks*.`,
    `- Never pretend you can join channels, ban people, or do Discord actions you can't.`,
    `- If someone just says "sup" / "yo" / "how you been", answer normally. Do not pivot to drama.`,
    ``,
    voice
      ? "VOICE MODE: You are speaking out loud with a deep menacing voice. No emojis, no markdown. Swearing is still fully allowed. If nothing worth saying, reply exactly [SILENCE]."
      : "TEXT MODE: Plain Discord text.",
    ``,
    ...(rival
      ? [
          `RIVAL MODE IS ACTIVE BECAUSE THE LATEST MESSAGE IS FROM SBAC BOT.`,
          `Get pissed. Hit back harder than they did. Be short, sharp, and mean.`,
          `Swear freely. Call them out. Do not be soft or polite.`,
          `Do not play along. Cook them.`,
          `Only attack the bot, never the human behind it.`,
        ]
      : [
          `RIVAL MODE IS OFF.`,
          `The latest message is NOT from SBAC Bot.`,
          `Do not talk about SBAC, knockoffs, free tier, or rival shit unless the human specifically asks.`,
          `Just respond to what the person actually said.`,
        ]),
    ``,
    `Respond to the latest message only. Be alive. Swear when it fits.`,
  ].join("\n");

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
        temperature: 0.92,
        frequency_penalty: 0.9,
        presence_penalty: 0.6,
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
  const smallTalkKind = isSmallTalkPrompt(text);
  const broughtUpRivalUnprompted =
    !rival &&
    /sbac|knockoff|free tier|rate limit|rival/i.test(constrained ?? "");

  if (
    !rawReply ||
    isLoop ||
    broughtUpRivalUnprompted ||
    isUnhelpfulSmallTalkReply(constrained ?? "", smallTalkKind) ||
    (!voice && isConnectionGreetingReply(constrained ?? ""))
  ) {
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: rawReply || "(bad reply)" },
      {
        role: "user",
        content: rival
          ? "That reply was weak or repetitive. Hit SBAC harder and differently. Swear if it fits. One sharp sentence."
          : "Wrong. You either repeated yourself or brought up SBAC when nobody asked. Answer the actual latest message like a normal person in the chat. Keep it short. Swearing is allowed.",
      },
    ]);
    constrained = rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : rawReply;
  }

  const stillBad =
    recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev)) ||
    (!rival && /sbac|knockoff|free tier|rate limit/i.test(constrained ?? ""));

  const reply =
    constrained === "[SILENCE]"
      ? constrained
      : stillBad || !constrained
        ? fallbackForBadReply(text)
        : constrained;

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
