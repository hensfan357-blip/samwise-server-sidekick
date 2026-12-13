import { createFileRoute } from "@tanstack/react-router";
import { checkWorkerAuth, think, speak, toBase64, hear } from "@/lib/brain.server";

// Called by the bot worker with a WAV clip of someone talking in a voice channel.
export const Route = createFileRoute("/api/public/brain/voice")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!checkWorkerAuth(request)) return new Response("Unauthorized", { status: 401 });
        const form = await request.formData();
        const audio = form.get("audio");
        const channelId = String(form.get("channelId") ?? "").slice(0, 64);
        const author = String(form.get("author") ?? "someone").slice(0, 100);
        if (!(audio instanceof Blob) || !channelId) return new Response("Bad request", { status: 400 });
        if (audio.size < 1024 || audio.size > 20_000_000) return Response.json({ transcript: "", reply: null, audio: null });
        const transcript = await hear(audio);
        if (transcript.length < 2) return Response.json({ transcript, reply: null, audio: null });
        const { reply, settings } = await think(channelId, author, transcript, true);
        return Response.json({ transcript, reply, audio: toBase64(speak(reply, settings)) });
      },
    },
  },
});
