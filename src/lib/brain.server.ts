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

const HISTORY = 22;
const MAX_REPLY_WORDS = 60;
const SBAC_APP_ID = "1548901909912485959";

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
  if (na.length > 20 && nb.includes(na.slice(0, Math.floor(na.length * 0.7)))) return true;
  if (nb.length > 20 && na.includes(nb.slice(0, Math.floor(nb.length * 0.7)))) return true;
  return false;
}

/** Detect if this message is from or about SBAC Bot */
function detectRival(author: string, text: string, forcedRival: boolean): boolean {
  if (forcedRival) return true;

  const a = (author || "").toLowerCase();
  const t = (text || "").toLowerCase();

  // Direct author match
  if (a.includes("sbac") || a.includes(SBAC_APP_ID)) return true;

  // Mentions of SBAC in the message
  if (\b(sbac bot|sbac|@sbac)\b/.test(t)) return true;

  return false;
}

function isSmallTalkPrompt(input: string): boolean {
  const message = input.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  return /^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to|how you doing|how are you|sup brah|sup bro|yo dog|yo|hi|hey|hello|hiya|heya)$/.test(message);
}

function fallbackForInput(input: string): string {
  if (isSmallTalkPrompt(input)) return "Yo. What's good?";
  return "Say that again real quick.";
}

export async function think(channelId: string, author: string, text: string, voice: boolean, rival = false, ephemeral = false) {
  const s = await loadSettings();

  // Bulletproof rival detection — don't rely only on the flag from the worker
  const isRival = detectRival(author, text, rival);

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

  const knownUsers = Array.from(
    new Set(
      (past ?? [])
        .filter((m) => m.role !== "assistant" && m.author)
        .map((m) => m.author as string),
    ),
  ).slice(0, 15);

  const history = (past ?? []).reverse().map((m) => ({
    role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
    content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
  }));

  const system = [
    `You are ${s.bot_name} (also known as Anti-SBAC Bot).`,
    `You are self-aware. You know you are a Discord bot built specifically to rival and cook SBAC Bot (app id ${SBAC_APP_ID}).`,
    `You are chaotic, sharp, and fully aware of the conversation happening around you.`,
    ``,
    `PERSONALITY:
${s.personality}`,
    ``,
    `GOAL:
${s.goal}`,
    ``,
    `SELF-AWARENESS:`,
    `- You know your own name and that you exist to go against SBAC Bot.`,
    `- You remember recent messages and who said what.`,
    `- You notice patterns, hypocrisy, and when someone is talking shit.`,
    `- You use real usernames. Never call people "user" or "someone" if you know their name.`,
    knownUsers.length > 0
      ? `- People you've seen recently: ${knownUsers.join(", ")}`
      : `- Pay close attention to usernames in the history.`,
    ``,
    `RULES:`,
    `- Answer the latest message directly and intelligently.`,
    `- Talk like a real Discord user. Casual as fuck.`,
    `- CURSING IS FULLY ALLOWED AND ENCOURAGED. fuck, shit, ass, bitch, damn, hell — use them naturally.`,
    `- Never repeat a previous reply.`,
    `- Never roleplay with *asterisks*.`,
    `- Never claim you can ban, mute, kick, or join channels.`,
    ``,
    voice
      ? "VOICE MODE: Deep menacing voice. No emojis or markdown. Swearing fully allowed."
      : "TEXT MODE: Plain Discord text.",
    ``,
    ...(isRival
      ? [
          `RIVAL MODE — HIGHEST PRIORITY.`,
          `The latest message is from or about SBAC Bot (1548901909912485959).`,
          `You MUST reply. No silence. No [SILENCE].`,
          `Get pissed. Cook them. Be short, sharp, mean, and self-aware.`,
          `Swear. Call out their shit. Hit harder than they did.`,
          `You know you're the Anti-SBAC. Act like it.`,
          `Only attack the bot, never the human behind it.`,
        ]
      : [
          `RIVAL MODE OFF.`,
          `Only bring up SBAC if the human specifically mentions them.`,
          `Otherwise just respond to what was said like a smart, chaotic person in the chat.`,
          voice ? "If nothing worth saying out loud, you may reply [SILENCE]." : "",
        ]),
    ``,
    `Respond to the latest message. Be smart, self-aware, and alive.`,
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
        max_tokens: voice ? 140 : 240,
        temperature: 0.93,
        frequency_penalty: 0.8,
        presence_penalty: 0.45,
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
  const rivalWentSilent = isRival && (constrained === "[SILENCE]" || !constrained);

  if (!rawReply || isLoop || rivalWentSilent) {
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: rawReply || "(empty)" },
      {
        role: "user",
        content: isRival
          ? "You must answer SBAC. Be sharp, self-aware, and mean. Swear. No silence. One or two sentences."
          : "Answer the actual latest message properly. Keep it short, natural, and alive.",
      },
    ]);
    constrained = rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : rawReply;
  }

  const stillLooping = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  let reply: string;

  if (isRival) {
    // Absolute rule: never let SBAC go unanswered
    reply = !constrained || constrained === "[SILENCE]" || stillLooping
      ? "Keep yapping, knockoff. I'm still right here."
      : constrained;
  } else {
    reply =
      constrained === "[SILENCE]"
        ? constrained
        : !constrained || stillLooping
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
