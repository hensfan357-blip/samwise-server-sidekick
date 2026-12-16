import { createFileRoute } from "@tanstack/react-router";
import { checkWorkerAuth, think, speak, toBase64, hear } from "@/lib/brain.server";

const SBAC_APP_ID = "1548901909912485959";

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
        const sbacInChannel = String(form.get("sbacInChannel") ?? "false").toLowerCase() === "true";

        if (!(audio instanceof Blob) || !channelId) {
          return new Response("Bad request", { status: 400 });
        }

        if (audio.size < 1024 || audio.size > 20_000_000) {
          return Response.json({ transcript: "", reply: null, audio: null });
        }

        const transcript = await hear(audio);
        if (transcript.length < 2) {
          return Response.json({ transcript, reply: null, audio: null });
        }

        const isRival =
          applicationId === SBAC_APP_ID ||
          authorId === SBAC_APP_ID ||
          (isBot && /sbac/i.test(author)) ||
          /sbac bot/i.test(author);

        let speakerLabel = author;
        if (isRival) speakerLabel = "SBAC Bot (rival)";
        else if (isBot) speakerLabel = `${author} (bot)`;

        const contextNote =
          sbacInChannel && !isRival
            ? " [Note: SBAC Bot is also currently in this voice channel]"
            : "";

        const { reply, settings } = await think(
          channelId,
          speakerLabel,
          transcript + contextNote,
          true,
          isRival,
          false,
        );

        // Always speak something if we got a real transcript
        const finalReply =
          !reply || reply === "[SILENCE]" || reply === "..."
            ? isRival
              ? "I'm still here."
              : "Yeah."
            : reply;

        return Response.json({
          transcript,
          reply: finalReply,
          audio: toBase64(speak(finalReply, settings)),
          rival: isRival,
        });
      },
    },
  },
});
