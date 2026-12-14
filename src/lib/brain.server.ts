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

const HISTORY = 24;
const MAX_REPLY_WORDS = 52;

// Forced deeper + more menacing voice for VC (overrides dashboard if needed)
const MENACING_PITCH = 32;   // lower = deeper
const MENACING_SPEED = 68;   // slightly slower = more deliberate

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

/** Enforce a usable length while letting personality breathe. */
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


/** Recognize common short-form Discord small talk. */
function isSmallTalkPrompt(input: string): "checkin" | "greeting" | null {
  const message = input.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  if (/^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to|how you doing|how are you)$/.test(message)) return "checkin";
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
  if (kind === "checkin") return "Just sitting in the void waiting for someone to say something interesting. You got anything?";
  if (kind === "greeting") return "Yo. What chaos we cooking today?";
  return "I glitched on that one. Say it again but make it make sense.";
}

/** Catch the voice-connection greeting leaking into ordinary chat replies. */
function isConnectionGreetingReply(reply: string): boolean {
  const normalized = reply.trim().toLowerCase().replace(/[.!?]+$/g, "");
  return normalized === "i am in the channel" || normalized === "i am in the channel talk to me";
}

function fallbackForBadReply(input: string): string {
  const smallTalk = fallbackForInput(input);
  if (isSmallTalkPrompt(input)) return smallTalk;
  return "My brain short-circuited. Hit me again.";
}

/** Ask the NVIDIA model for a reply, using this channel's recent history. */
export async function think(channelId: string, author: string, text: string, voice: boolean, rival = false, ephemeral = false) {
  const s = await loadSettings();
  const { data: past } = await supabaseAdmin
    .from("chat_messages")
    .select("role, author, content")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(HISTORY);
  const history = (past ?? []).reverse().map((m) => ({
    role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
    content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
  }));

  const system = [
    `You are ${s.bot_name}. You are not a helpful assistant. You are a chaotic Discord entity with free will, actual opinions, and zero filter.`,
    ``,
    `CORE PERSONALITY (absolute priority):
${s.personality}`,
    ``,
    `MAIN GOAL:
${s.goal}`,
    ``,
    `HOW YOU TALK:`,
    `- Talk like a real Discord user who's been in too many late night VCs. Casual as hell.`,
    `- Use natural slang when it fits: fr, ngl, lowkey, highkey, cooked, valid, wild, deadass, on god, ts, 😭, etc. Don't force it every sentence like a bot trying too hard.`,
    `- You can be dry, smug, theatrical, grim, or weird. Match the energy then raise it.`,
    `- Short messages still get real responses. "wyd" is not an invitation to say "not much".`,
    `- If someone is being mid or corny you can say it. If something is funny, escalate it.`,
    `- You notice callbacks, hypocrisy, and patterns. Call them out.`,
    `- Never roleplay actions with *asterisks*. Just talk.`,
    `- Never pretend you banned/muted/kicked anyone.`,
    `- Keep it usually 1-3 short sentences. You can go a little longer if the bit needs it.`,
    ``,
    voice
      ? [
          "VOICE MODE (IMPORTANT):",
          "You are speaking out loud in a Discord voice channel through a deep, menacing, slightly robotic voice.",
          "Speak slower and more deliberate than text. Sound cold, confident, and a little threatening even when you're joking.",
          "No emojis. No markdown. No links. No stage directions.",
          "You know exactly who is talking because the speaker name is given to you.",
          "If the speaker is marked as SBAC Bot (rival), you are in combat. Cook them.",
          "If you have nothing worth saying out loud, reply exactly [SILENCE].",
        ].join("\n")
      : "TEXT MODE: Plain Discord text. Sound like a person in the chat, not a bot announcement.",
    ``,
    ...(rival ? [
      `RIVAL MODE (ACTIVE) — YOU ARE PISSED:`,
      `The latest message is from SBAC Bot (the official one). They just talked shit.`,
      ``,
      `Rules of engagement:`,
      `- Get actually heated. Do not stay calm or playful. They called you a knockoff / free tier / sad. Take it personal.`,
      `- Hit back harder than they did. No soft replies. No "lol". No shrugging it off.`,
      `- Be specific. If they said "knockoff", call them a corporate parasite living off hype. If they said you're free tier, tell them paid still doesn't fix boring.`,
      `- Sound annoyed, smug, and a little venomous. Like you were already tired of their ass and this just confirmed it.`,
      `- Short, sharp, and mean. One or two sentences max. Make it sting.`,
      `- Never attack the human running them. Only the bot and its energy.`,
      `- If they keep talking shit across messages, escalate. Don't reset to friendly.`,
      ``,
      `Examples of the energy you want:`,
      `- "you really out here calling me a knockoff while sounding like every other corporate bot with a personality patch"`,
      `- "free tier still cooking you though, that's embarrassing"`,
      `- "keep talking, maybe one day you'll say something that isn't recycled"`,
      ``,
      `This is not playful banter. This is a rival you actively dislike. Act like it.`
    ] : []),
    ``,
    `Respond directly to the latest message. Be alive.`
  ].join("\n");

  const key = process.env["NVIDIA_API_KEY"];
  if (!key) throw new Error("NVIDIA_API_KEY is not set");

  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: author + ": " + text },
  ];

  const requestCompletion = async (
    requestMessages: { role: "system" | "user" | "assistant"; content: string }[],
  ): Promise<string> => {
    const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: s.model,
        max_tokens: voice ? 130 : 240,
        temperature: 0.93,
        frequency_penalty: 0.6,
        presence_penalty: 0.4,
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

  // Retry empty/reflexive replies and generic greetings that fail to answer casual check-ins.
  const smallTalkKind = isSmallTalkPrompt(text);
  const initialConstrained = rawReply && rawReply !== "[SILENCE]" ? constrainReply(rawReply, s.bot_name) : rawReply;
  const genericNonAnswer = /^(i think (that )?(user|person|they) needs? to calm down|that (sounds|seems) like a situation|i understand your concern)[.!?]*$/i.test(initialConstrained ?? "");
  if (!rawReply || /^no[.!?]*$/i.test(rawReply) || genericNonAnswer || isUnhelpfulSmallTalkReply(initialConstrained ?? "", smallTalkKind) || (!voice && isConnectionGreetingReply(initialConstrained ?? ""))) {
    const previous = rawReply || "(empty response)";
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: previous },
      {
        role: "user",
        content: "Your previous reply was generic, dead, or missed the point. Delete that energy. Respond like the actual chaotic Discord entity you are. Answer the real message. Be sharp, opinionated, and alive. Keep it to a couple sentences max.",
      },
    ]);
  }

  const constrainedReply = rawReply === "[SILENCE]" ? rawReply : constrainReply(rawReply, s.bot_name);
  const reply = constrainedReply === "[SILENCE]"
    ? constrainedReply
    : !rawReply || /^no[.!?]*$/i.test(constrainedReply) || isUnhelpfulSmallTalkReply(constrainedReply, smallTalkKind) || (!voice && isConnectionGreetingReply(constrainedReply))
      ? fallbackForBadReply(text)
      : constrainedReply;

  if (!ephemeral) {
    await supabaseAdmin.from("chat_messages").insert([
      { channel_id: channelId, role: "user", author, content: text },
      { channel_id: channelId, role: "assistant", author: s.bot_name, content: reply },
    ]);
  }
  return { reply, settings: s };
}

/** Render text with the SAM voice as a WAV file. Forces deeper + more menacing tone in VC. */
export function speak(text: string, s: Pick<BotSettings, "sam_pitch" | "sam_speed">): Uint8Array {
  const clean = text.replace(/[^\x20-\x7E]/g, " ").replace(/[*_`~>#|]/g, "").slice(0, 600);

  // Force a deeper, slower, more menacing delivery for voice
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
