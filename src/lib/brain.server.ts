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

const HISTORY = 12;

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

/** Ask the NVIDIA model for a reply, using this channel's recent history. */
export async function think(channelId: string, author: string, text: string, voice: boolean) {
  const s = await loadSettings();
  const { data: past } = await supabaseAdmin
    .from("chat_messages")
    .select("role, author, content")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(HISTORY);
  const history = (past ?? []).reverse().map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.role === "assistant" ? m.content : `${m.author ?? "someone"}: ${m.content}`,
  }));
  const system = [
    `Your name is ${s.bot_name}. You are a Discord bot.`,
    `Personality: ${s.personality}`,
    `Your goal: ${s.goal}`,
    voice
      ? "VOICE MODE RULES (strict): Reply to the latest speaker with ONE natural, direct sentence of 8 words or fewer. Never roleplay, narrate actions, describe scenes, use stage directions, write dialogue tags, or pretend events are happening. Do not use asterisks, parentheses, or sound effects. No long explanations, greetings to the group, repeated points, or unsolicited commentary. Answer only what was said. If no useful response is needed, output exactly [SILENCE]. Plain spoken words only. No emojis, markdown, or links."
      : "Keep replies under 1500 characters. Discord markdown is fine.",
    "Messages are prefixed with the speaker's name.",
  ].join("\n");

  const key = process.env["NVIDIA_API_KEY"];
  if (!key) throw new Error("NVIDIA_API_KEY is not set");
  const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: s.model,
      max_tokens: voice ? 72 : 600,
      temperature: voice ? 0.4 : 0.8,
      // Reasoning models otherwise spend the whole budget thinking and return no reply.
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: "system", content: system },
        ...history,
        { role: "user", content: `${author}: ${text}` },
      ],
    }),
  });
  if (!res.ok) {
    console.error("NVIDIA error", res.status, await res.text());
    throw new Error(`NVIDIA API returned ${res.status}`);
  }
  const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  let reply =
    (json.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim() || "...";

  // Enforce the short spoken style even if the model ignores its instructions.
  if (voice && reply !== "[SILENCE]") {
    reply = reply
      .replace(/\*[^*]*\*/g, "")
      .replace(/\([^)]*\)/g, "")
      .replace(/^["']|["']$/g, "")
      .trim();
    reply = (reply.match(/[^.!?]+[.!?]?/)?.[0] ?? "").trim();
    const words = reply.match(/\S+/g) ?? [];
    reply = words.slice(0, 8).join(" ").replace(/[,:;]+$/g, "");
    if (reply && !/[.!?]$/.test(reply)) reply += ".";
    if (!reply) reply = "[SILENCE]";
  }

  await supabaseAdmin.from("chat_messages").insert([
    { channel_id: channelId, role: "user", author, content: text },
    { channel_id: channelId, role: "assistant", author: s.bot_name, content: reply },
  ]);
  return { reply, settings: s };
}

/** Render text with the SAM voice as a WAV file. */
export function speak(text: string, s: Pick<BotSettings, "sam_pitch" | "sam_speed">): Uint8Array {
  const clean = text.replace(/[^\x20-\x7E]/g, " ").replace(/[*_`~>#|]/g, "").slice(0, 600);
  // Slightly lower pitch and slower speed than SAM's standard dashboard defaults.
  // The dashboard values remain the user's source settings.
  const sam = new SamJs({
    pitch: Math.max(0, Math.round(s.sam_pitch * 0.92)),
    speed: Math.max(1, Math.round(s.sam_speed * 0.86)),
  });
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
