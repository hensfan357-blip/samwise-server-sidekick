import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

export const settingsSchema = z.object({
  bot_name: z.string().min(1).max(40),
  personality: z.string().min(1).max(4000),
  goal: z.string().min(1).max(2000),
  model: z.string().min(1).max(120),
  sam_pitch: z.number().int().min(0).max(255),
  sam_speed: z.number().int().min(1).max(255),
});

export const getBotSettings = createServerFn({ method: "GET" }).handler(async () => {
  const { loadSettings } = await import("./brain.server");
  return loadSettings();
});

export const updateBotSettings = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ password: z.string(), settings: settingsSchema }).parse(d))
  .handler(async ({ data }) => {
    const pw = process.env["DASHBOARD_PASSWORD"];
    if (!pw || data.password !== pw) return { ok: false as const, error: "Wrong dashboard password" };
    const { saveSettings } = await import("./brain.server");
    await saveSettings(data.settings);
    return { ok: true as const };
  });

export const previewVoice = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z.object({ text: z.string().min(1).max(300), sam_pitch: z.number().int(), sam_speed: z.number().int() }).parse(d),
  )
  .handler(async ({ data }) => {
    const { speak, toBase64 } = await import("./brain.server");
    return { wav: toBase64(speak(data.text, data)) };
  });

export const registerCommands = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ password: z.string() }).parse(d))
  .handler(async ({ data }) => {
    const pw = process.env["DASHBOARD_PASSWORD"];
    if (!pw || data.password !== pw) return { ok: false as const, error: "Wrong dashboard password" };
    const token = process.env["DISCORD_BOT_TOKEN"];
    if (!token) return { ok: false as const, error: "Bot token is not set" };
    const res = await fetch("https://discord.com/api/v10/applications/1581788215642165341/commands", {
      method: "PUT",
      headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          name: "chat",
          description: "Talk to the bot",
          options: [{ type: 3, name: "message", description: "What you want to say", required: true }],
        },
      ]),
    });
    if (!res.ok) {
      console.error("Discord register failed", res.status, await res.text());
      return { ok: false as const, error: `Discord refused (${res.status})` };
    }
    return { ok: true as const };
  });
