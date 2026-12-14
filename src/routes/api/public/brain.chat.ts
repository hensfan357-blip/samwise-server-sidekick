import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { checkWorkerAuth, think, speak, toBase64 } from "@/lib/brain.server";

const Body = z.object({
  channelId: z.string().min(1).max(64),
  author: z.string().min(1).max(100),
  text: z.string().min(1).max(4000),
  speak: z.boolean().optional(),
  voice: z.boolean().optional(),
  rival: z.boolean().optional(),
  ephemeral: z.boolean().optional(),
});

// Called by the always-on bot worker for text messages.
export const Route = createFileRoute("/api/public/brain/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!checkWorkerAuth(request)) return new Response("Unauthorized", { status: 401 });
        const parsed = Body.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return new Response("Bad request", { status: 400 });
        const b = parsed.data;
        const { reply, settings } = await think(b.channelId, b.author, b.text, !!(b.voice || b.speak), !!b.rival, !!b.ephemeral);
        return Response.json({ reply, audio: b.speak ? toBase64(speak(reply, settings)) : null });
      },
    },
  },
});
