import { createFileRoute } from "@tanstack/react-router";
import { verifyKey } from "discord-interactions";
import { think } from "@/lib/brain.server";
import { runAfterResponse } from "@/lib/wait-until.server";

const APP_ID = "1581788215642165341";

type Interaction = {
  type: number;
  token: string;
  channel_id?: string;
  data?: { name?: string; options?: { name: string; value: unknown }[] };
  member?: { user?: { username?: string; global_name?: string } };
  user?: { username?: string; global_name?: string };
};

// Discord's Interactions Endpoint URL: handles slash commands like /chat.
export const Route = createFileRoute("/api/public/discord/interactions")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const sig = request.headers.get("x-signature-ed25519") ?? "";
        const ts = request.headers.get("x-signature-timestamp") ?? "";
        const raw = await request.text();
        const pk = process.env["DISCORD_PUBLIC_KEY"] ?? "";
        if (!pk || !(await verifyKey(raw, sig, ts, pk))) return new Response("Bad signature", { status: 401 });
        const i = JSON.parse(raw) as Interaction;
        if (i.type === 1) return Response.json({ type: 1 });
        if (i.type === 2 && i.data?.name === "chat") {
          const msg = String(i.data.options?.find((o) => o.name === "message")?.value ?? "").slice(0, 2000);
          const u = i.member?.user ?? i.user;
          const author = u?.global_name && u?.username
            ? `${u.global_name} (@${u.username})`
            : u?.username ?? "someone";
          const channelId = i.channel_id ?? "dm";
          runAfterResponse(
            (async () => {
              let content: string;
              try {
                content = (await think(channelId, author, msg, false)).reply;
              } catch (e) {
                console.error(e);
                content = "My circuits glitched. Try again in a moment.";
              }
              const text = `> **${author}:** ${msg.slice(0, 300)}\n${content}`.slice(0, 2000);
              await fetch(`https://discord.com/api/v10/webhooks/${APP_ID}/${i.token}/messages/@original`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
              });
            })(),
          );
          return Response.json({ type: 5 });
        }
        return Response.json({ type: 4, data: { content: "Unknown command.", flags: 64 } });
      },
    },
  },
});
