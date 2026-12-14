import { createFileRoute } from "@tanstack/react-router";
import { checkWorkerAuth, think, speak, toBase64, hear } from "@/lib/brain.server";

// Official SBAC Bot application ID
const SBAC_APP_ID = "1548901909912485959";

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
        const authorId = String(form.get("authorId") ?? "").slice(0, 32);
        const isBot = String(form.get("isBot") ?? "false").toLowerCase() === "true";
        const applicationId = String(form.get("applicationId") ?? "").slice(0, 32);

        if (!(audio instanceof Blob) || !channelId) {
          return new Response("Bad request", { status: 400 });
        }

        // Ignore tiny or huge clips
        if (audio.size < 1024 || audio.size > 20_000_000) {
          return Response.json({ transcript: "", reply: null, audio: null });
        }

        const transcript = await hear(audio);
        if (transcript.length < 2) {
          return Response.json({ transcript, reply: null, audio: null });
        }

        // Auto-detect SBAC Bot for rival mode
        const isRival =
          applicationId === SBAC_APP_ID ||
          authorId === SBAC_APP_ID ||
          (isBot && /sbac/i.test(author));

        // Build a clearer speaker label so the model knows exactly who is talking
        let speakerLabel = author;
        if (isRival) {
          speakerLabel = `SBAC Bot (rival)`;
        } else if (isBot) {
          speakerLabel = `${author} (bot)`;
        }

        const { reply, settings } = await think(
          channelId,
          speakerLabel,
          transcript,
          true, // voice
          isRival,
          false,
        );

        // Don't speak silence
        if (!reply || reply === "[SILENCE]") {
          return Response.json({ transcript, reply: null, audio: null });
        }

        return Response.json({
          transcript,
          reply,
          audio: toBase64(speak(reply, settings)),
          rival: isRival,
        });
      },
    },
  },
});
