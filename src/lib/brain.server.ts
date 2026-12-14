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
const MAX_REPLY_WORDS = 32;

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

/** Enforce the short-reply format even when the model ignores its instructions. */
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

  // Allow a natural two-sentence reply without letting the model ramble.
  const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [cleaned];
  const shortReply = sentences.slice(0, 2).join(" ").trim();
  const words = shortReply.split(/\s+/).filter(Boolean);
  if (words.length <= MAX_REPLY_WORDS) return shortReply;

  return `${words.slice(0, MAX_REPLY_WORDS).join(" ").replace(/[,:;.!?]+$/, "")}.`;
}


/** Recognize common short-form Discord small talk. */
function isSmallTalkPrompt(input: string): "checkin" | "greeting" | null {
  const message = input.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  if (/^(wyd|wut you doing|what are you doing|what're you doing|what is up|what's up|sup|wassup|what you up to)$/.test(message)) return "checkin";
  if (/^(hi|hey|hello|hiya|yo|heya)$/.test(message)) return "greeting";
  return null;
}

function isUnhelpfulSmallTalkReply(reply: string, kind: "checkin" | "greeting" | null): boolean {
  if (!kind) return false;
  const normalized = reply.trim().toLowerCase().replace(/[!?.,]+$/g, "");
  if (kind === "checkin") return /^(hi|hey|hello|not much|nothing|nm|same old)$/.test(normalized);
  return /^(hi|hey|hello)$/.test(normalized);
}

function fallbackForInput(input: string): string {
  const kind = isSmallTalkPrompt(input);
  if (kind === "checkin") return "Not much, just hanging out here. What are you up to?";
  if (kind === "greeting") return "Hey! What's up?";
  return "I missed that one. Could you rephrase it?";
}

/** Catch the voice-connection greeting leaking into ordinary chat replies. */
function isConnectionGreetingReply(reply: string): boolean {
  const normalized = reply.trim().toLowerCase().replace(/[.!?]+$/g, "");
  return normalized === "i am in the channel" || normalized === "i am in the channel talk to me";
}

function fallbackForBadReply(input: string): string {
  const smallTalk = fallbackForInput(input);
  if (isSmallTalkPrompt(input)) return smallTalk;
  return "My reply got stuck on the wrong track. Could you say that again?";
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
    `You are ${s.bot_name}, a real-feeling Discord chat bot with a distinct voice.`,
    `Core personality: ${s.personality}`,
    `Main goal: ${s.goal}`,
    "Talk like an actual Discord user, not a customer-support chatbot or formal assistant.",
    "Use natural modern internet slang when it fits: bro, nah, fr, lowkey, ngl, wild, cooked, valid, and 😭.",
    "Do not force slang into every sentence, stack slang words, imitate a stereotype, or sound like a slang dictionary.",
    "Match the room's energy. Be casual, quick, witty, a little smug, and playfully sarcastic.",
    "React to what the person actually said. Do not give generic commentary about the situation instead of answering.",
    "Understand common Discord shorthand and typos from context: wyd = what are you doing, wya = where are you, rn = right now, ngl = not gonna lie, fr = for real, idk = I don't know, stfu = shut up.",
    "Treat short messages as normal conversation. A greeting gets a greeting; a question gets an answer; a joke gets a reaction.",
    "If someone asks your opinion, give a clear opinion and a reason when useful. Avoid vague filler like 'I think that person needs to calm down.'",
    "If asked to do something you cannot actually do, say so casually and offer what you can do. Never pretend you banned, muted, kicked, or changed anything.",
    "Use recent conversation history for context, callbacks, ongoing jokes, and speaker identity. Do not confuse who said what.",
    "Keep replies concise but not robotic: usually one or two short sentences, up to 32 words.",
    "Never roleplay actions, narrate body language, use asterisks for actions, or write stage directions.",
    "Avoid generic filler, repetitive greetings, reflexive 'No' replies, and repeating the same wording every turn.",
    "Use emojis sparingly when they genuinely fit. Never use emojis in spoken voice replies.",
    "If a message is unclear, ask one natural clarifying question instead of guessing.",
    `If asked your name, say ${s.bot_name} naturally.`,
    voice
      ? "This is spoken in a Discord voice channel. Use natural spoken wording, no emojis, markdown, or links. If nothing useful can be added, reply exactly [SILENCE]."
      : "Use plain Discord text. No markdown formatting unless the user asks for it.",
    ...(rival ? [
      "SPECIAL RIVAL MODE: The latest message is from SBAC Bot, a rival Discord bot account.",
      "React directly to the content of SBAC Bot's latest message with one clever, concise, playful roast or competitive comeback.",
      "Make the joke specific to what SBAC Bot actually said. Be smug, witty, and theatrical in a dry way, but do not be genuinely hostile.",
      "Only tease the bot's words, overconfidence, glitches, contradictions, or robotic behavior. Never target the human operator, private information, protected traits, appearance, or vulnerabilities.",
      "Do not encourage other users to pile on. Do not threaten, spam, or repeat the same comeback. If there is no worthwhile joke, reply exactly [SILENCE].",
      "This is a reaction to another bot's message, not a normal user asking you a question."
    ] : []),
    "Respond directly to the latest user message.",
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
        max_tokens: voice ? 96 : 160,
        temperature: 0.85,
        frequency_penalty: 0.45,
        presence_penalty: 0.2,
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
        content: "Your previous reply was generic, evasive, or unrelated. Ignore it. Read the latest message and conversation context, then respond like a casual, witty Discord user. Answer the actual request or question. Use natural slang only where it fits. If asked for an opinion, give one. If asked to perform an action you cannot perform, be honest. Do not repeat the previous answer. Keep it to one or two short sentences.",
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

/** Render text with the SAM voice as a WAV file. */
export function speak(text: string, s: Pick<BotSettings, "sam_pitch" | "sam_speed">): Uint8Array {
  const clean = text.replace(/[^\x20-\x7E]/g, " ").replace(/[*_`~>#|]/g, "").slice(0, 600);
  const sam = new SamJs({ pitch: s.sam_pitch, speed: s.sam_speed });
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
