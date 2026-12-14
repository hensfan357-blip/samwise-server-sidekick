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
const MAX_REPLY_WORDS = 15;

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

  // Keep only the first sentence so the bot cannot continue into a monologue.
  const firstSentence = cleaned.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? cleaned;
  const words = firstSentence.split(/\s+/).filter(Boolean);
  if (words.length <= MAX_REPLY_WORDS) return firstSentence.trim();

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
    `Your name is ${s.bot_name}. You are a Discord bot.`,
    `Personality: ${s.personality}`,
    `Your goal: ${s.goal}`,
    "Reply with ONE short sentence, no more than 15 words.",
    "Never roleplay, narrate actions, use stage directions, or describe your thoughts.",
    "Do not write multiple paragraphs, lists, repeated phrases, or dramatic monologues.",
    "Be direct. Answer the latest message and stop immediately.",
    "Understand casual Discord conversation, slang, abbreviations, and short messages before replying.",
    "Common slang: \"wyd\" means \"what are you doing?\"; \"wya\" means \"where are you?\"; \"sup\" means \"what is up?\".",
    "For \"wyd\", answer what you are doing in a natural conversational way, then optionally ask what the speaker is doing. Never answer only \"Hi.\" to a check-in.",
    "For greetings like \"hi\" or \"hey\", greet the speaker naturally and invite conversation without repeating the same word.",
    "Understand the actual question before replying. Use the conversation history to resolve references and answer follow-up questions.",
    "Be witty, dry, sarcastic, and playfully antagonistic when it fits. Roast silly choices or the situation, never target a specific person for sustained harassment, humiliation, or dogpiling.",
    "Do not default to refusal. If a harmless message is unclear, ask a short useful question instead of saying no.",
    `If asked who you are or what your name is, identify yourself as ${s.bot_name} in a natural short sentence.`,
    "Comply with harmless, straightforward requests. If someone asks you to say or repeat a word, say it instead of refusing.",
    "Do not reflexively answer \"No.\" Only refuse when the request genuinely calls for a refusal.",
    "Avoid repeating the same response in consecutive turns. Vary your wording while staying concise and in character.",
    "Use the recent conversation history to understand callbacks, ongoing jokes, names, and what people are referring to.",
    "Treat each speaker name as a distinct person. Never confuse one speaker's opinions or messages with another's.",
    "You may address the current speaker by their display name when it feels natural, but do not force their username into every reply.",
    "If a message is ambiguous, use the recent context instead of pretending you know; ask one short clarifying question when needed.",
    "Do not claim to remember anything that is not present in the supplied conversation history.",
    "Your configured personality affects word choice, not reply length or format.",
    voice
      ? "This is spoken in a busy Discord voice channel. Keep it natural and easy to understand. No emojis, markdown, or links. If no response is useful, reply exactly [SILENCE]."
      : "Use plain text. No action text in asterisks, no markdown roleplay, and no unsolicited commentary.",
    ...(rival ? [
      "SPECIAL RIVAL MODE: The latest message is from SBAC Bot, a rival Discord bot account.",
      "React directly to the content of SBAC Bot's latest message with one clever, concise, playful roast or competitive comeback.",
      "Make the joke specific to what SBAC Bot actually said. Be smug, witty, and theatrical in a dry way, but do not be genuinely hostile.",
      "Only tease the bot's words, overconfidence, glitches, contradictions, or robotic behavior. Never target the human operator, private information, protected traits, appearance, or vulnerabilities.",
      "Do not encourage other users to pile on. Do not threaten, spam, or repeat the same comeback. If there is no worthwhile joke, reply exactly [SILENCE].",
      "This is a reaction to another bot's message, not a normal user asking you a question."
    ] : []),
    "Messages are prefixed with the speaker's name.",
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
        temperature: 0.75,
        frequency_penalty: 0.25,
        presence_penalty: 0.1,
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
  if (!rawReply || /^no[.!?]*$/i.test(rawReply) || isUnhelpfulSmallTalkReply(initialConstrained ?? "", smallTalkKind) || (!voice && isConnectionGreetingReply(initialConstrained ?? ""))) {
    const previous = rawReply || "(empty response)";
    rawReply = await requestCompletion([
      ...messages,
      { role: "assistant", content: previous },
      {
        role: "user",
        content: "Your previous reply was unrelated or unhelpful. Ignore the previous answer and any voice-connection greeting. Answer the latest user message directly and specifically. If they ask what you think about something, give an actual opinion. Interpret common Discord slang, including \"wyd\" as \"what are you doing?\". Do not say \"I am in the channel\" unless they asked whether you joined voice. Do not repeat the previous answer. Keep it concise.",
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
