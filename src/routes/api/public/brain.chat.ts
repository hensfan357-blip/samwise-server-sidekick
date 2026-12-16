import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { checkWorkerAuth, think, speak, toBase64 } from "@/lib/brain.server";

const Body = z.object({
  channelId: z.string().min(1).max(64),
  author: z.string().min(1).max(100),
  text: z.string().max(4000).optional().default(""),
  imageUrls: z.array(z.string().url().max(500)).max(4).optional().default([]),
  speak: z.boolean().optional(),
  voice: z.boolean().optional(),
  rival: z.boolean().optional(),
  ephemeral: z.boolean().optional(),
}).refine((b) => (b.text && b.text.trim().length > 0) || (b.imageUrls && b.imageUrls.length > 0), {
  message: "text or imageUrls required",
});

export const Route = createFileRoute("/api/public/brain/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!checkWorkerAuth(request)) return new Response("Unauthorized", { status: 401 });
        const parsed = Body.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return new Response("Bad request", { status: 400 });
        const b = parsed.data;
        const text = (b.text || "").trim() || (b.imageUrls.length ? "[sent an image]" : "");
        const { reply, settings } = await think(
          b.channelId,
          b.author,
          text,
          !!(b.voice || b.speak),
          !!b.rival,
          !!b.ephemeral,
          b.imageUrls ?? [],
        );
        return Response.json({ reply, audio: b.speak ? toBase64(speak(reply, settings)) : null });
      },
    },
  },
});
