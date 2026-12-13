<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `get_connector_setup_url` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Architecture
- Two halves: this app is the "brain" (dashboard, NVIDIA chat, SAM TTS, speech-to-text, /chat interactions); `worker/` is a separate Node discord.js process deployed off-Lovable — why: Workers can't hold Discord gateway/voice connections.
- Worker → brain calls hit `/api/public/brain/*` with `Authorization: Bearer BRAIN_SHARED_SECRET` — why: public routes must verify the caller.
- Chat model calls go to NVIDIA's OpenAI-compatible API with `chat_template_kwargs.enable_thinking=false` — why: reasoning models otherwise return empty content.
- SAM TTS runs server-side via `sam-js` `wav()`; speech-to-text uses the AI Gateway transcription default.
- Slow /chat replies use a deferred response + `runAfterResponse` (AsyncLocalStorage over the Worker ctx set in src/server.ts) — why: Discord requires an answer within 3s.
- Dashboard writes check the DASHBOARD_PASSWORD secret; tables have RLS on with no policies and are only touched through the server admin client.
