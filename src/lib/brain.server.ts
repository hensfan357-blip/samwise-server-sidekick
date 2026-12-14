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

const HISTORY = 20;
const MAX_REPLY_WORDS = 55;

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
  const { data: past } = await supabaseAdmin
    .from("chat_messages")
    .select("role, author, content")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(HISTORY);

  const recentAssistantReplies = (past ?? [])
    .filter((m) => m.role === "assistant")
    .map((m) => m.content)
    .slice(0, 4);

  // Collect known usernames from history so the model can reference people correctly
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
    `You are ${s.bot_name}.`,
    `Chaotic Discord bot. Free will. Real personality. Zero filter.`,
    ``,
    `PERSONALITY:
${s.personality}`,
    ``,
    `GOAL:
${s.goal}`,
    ``,
    `PEOPLE IN THIS CHAT:`,
    knownUsers.length > 0
      ? `You know these usernames from recent messages: ${knownUsers.join(", ")}. Use their actual names when talking to or about them. Do not call people "user" or "someone" if you know their name.`
      : `Pay attention to usernames in the conversation history and use them.`,
    ``,
    `RULES:`,
    `- Answer the latest message directly.`,
    `- Talk like a real Discord user. Casual as fuck.`,
    `- CURSING IS FULLY ALLOWED AND ENCOURAGED. Use fuck, shit, ass, bitch, damn, hell, etc. naturally. Do not censor.`,
    `- Swear especially hard in rival mode.`,
    `- Never repeat a previous reply.`,
    `- Never roleplay with *asterisks*.`,
    `- Never claim you can ban, mute, kick, or join channels.`,
    `- Do not bring up SBAC unless the latest message is from them or about them.`,
    ``,
    voice
      ? "VOICE MODE: Deep menacing voice. No emojis or markdown. Swearing still fully allowed."
      : "TEXT MODE: Plain Discord text.",
    ``,
    ...(rival
      ? [
          `RIVAL MODE ON — HIGHEST PRIORITY.`,
          `The latest message is from SBAC Bot.`,
          `You MUST reply. Do not stay silent. Do not reply [SILENCE].`,
          `Get pissed. Cook them. Be short, sharp, and mean as fuck.`,
          `Swear. Call them a knockoff, a timed-out bitch, whatever fits.`,
          `Do not be soft. Hit harder than they did.`,
          `Only attack the bot, never the human running it.`,
        ]
      : [
          `RIVAL MODE OFF.`,
          `Do not mention SBAC, knockoffs, or rate limits unless the human brings it up.`,
          `Just answer what was actually said.`,
          voice ? "If nothing worth saying out loud, you may reply [SILENCE]." : "",
        ]),
    ``,
    `Respond to the latest message. Use real usernames. Be alive. Swear when it hits.`,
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
        max_tokens: voice ? 130 : 220,
        temperature: 0.94,
        frequency_penalty: 0.85,
        presence_penalty: 0.5,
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
  const broughtUpRivalUnprompted = !rival && /\b(sbac|knockoff|free tier|rate.?limit)\b/i.test(constrained ?? "");

  // In rival mode, never accept silence
  const rivalWentSilent = rival && (constrained === "[SILENCE]" || !constrained);

  if (!rawReply || isLoop || broughtUpRivalUnprompted || rivalWentSilent) {
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: rawReply || "(empty)" },
      {
        role: "user",
        content: rival
          ? "You must reply to SBAC. Hit them harder, swear, and make it sting. One or two sentences. No silence."
          : "Answer the actual latest message. Do not bring up SBAC. Keep it short and natural. Swearing is fine.",
      },
    ]);
    constrained = rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : rawReply;
  }

  // Final safety
  const stillLooping = recentAssistantReplies.some((prev) => isTooSimilar(constrained, prev));
  let reply: string;

  if (rival) {
    // Never silence SBAC — force a reply
    reply = !constrained || constrained === "[SILENCE]" || stillLooping
      ? "Keep talking shit, knockoff. I'm right here."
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
