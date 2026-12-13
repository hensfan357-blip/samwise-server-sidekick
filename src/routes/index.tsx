import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useSuspenseQuery, queryOptions, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getBotSettings, updateBotSettings, previewVoice, registerCommands } from "@/lib/settings.functions";

const APP_ID = "1581788215642165341";
const INVITE = `https://discord.com/oauth2/authorize?client_id=${APP_ID}&permissions=3214336&scope=bot%20applications.commands`;
const settingsQuery = queryOptions({ queryKey: ["bot-settings"], queryFn: () => getBotSettings() });

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "SAM Bot Control — personality, goal and voice" },
      { name: "description", content: "Set your Discord bot's personality, goal, AI model and retro SAM voice." },
      { property: "og:title", content: "SAM Bot Control" },
      { property: "og:description", content: "Set your Discord bot's personality, goal, AI model and retro SAM voice." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(settingsQuery),
  component: Dashboard,
  errorComponent: ({ error }) => (
    <div className="p-10 font-mono text-2xl">ERROR: {error instanceof Error ? error.message : "unknown"}</div>
  ),
  notFoundComponent: () => <div className="p-10 font-mono text-2xl">NOT FOUND</div>,
});

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="font-mono text-xl uppercase tracking-widest text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

const inputCls =
  "w-full border border-input bg-background px-3 py-2 text-sm text-foreground outline-hidden focus:border-ring";

function Dashboard() {
  const { data } = useSuspenseQuery(settingsQuery);
  const qc = useQueryClient();
  const [s, setS] = useState(data);
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [sample, setSample] = useState("Hello. I am Sam. The software automatic mouth.");
  const save = useServerFn(updateBotSettings);
  const voice = useServerFn(previewVoice);
  const register = useServerFn(registerCommands);
  const regM = useMutation({
    mutationFn: register,
    onSuccess: (r) => setStatus(r.ok ? "/CHAT COMMAND REGISTERED." : r.error.toUpperCase()),
    onError: () => setStatus("REGISTER FAILED"),
  });

  const saveM = useMutation({
    mutationFn: save,
    onSuccess: async (r) => {
      setStatus(r.ok ? "SAVED. THE BOT USES THIS FROM ITS NEXT REPLY." : r.error.toUpperCase());
      if (r.ok) await qc.invalidateQueries({ queryKey: ["bot-settings"] });
    },
    onError: () => setStatus("SAVE FAILED"),
  });
  const voiceM = useMutation({
    mutationFn: voice,
    onSuccess: (r) => void new Audio(`data:audio/wav;base64,${r.wav}`).play(),
  });

  return (
    <main className="mx-auto max-w-3xl px-5 py-10">
      <header className="mb-8 border-b border-border pb-6">
        <p className="font-mono text-xl text-muted-foreground">READY.</p>
        <h1 className="font-mono text-6xl leading-none text-foreground">{s.bot_name} BOT CONTROL</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Shape how your Discord bot thinks and sounds. It chats in text channels, answers /chat, and talks in
          voice channels with the 1982 SAM voice.
        </p>
        <a
          href={INVITE}
          target="_blank"
          rel="noreferrer"
          className="mt-4 inline-block bg-primary px-4 py-2 font-mono text-xl text-primary-foreground hover:opacity-90"
        >
          &gt; ADD BOT TO A SERVER
        </a>
      </header>

      <section className="space-y-5 border border-border bg-card p-5">
        <Field label="Bot name">
          <input className={inputCls} value={s.bot_name} onChange={(e) => setS({ ...s, bot_name: e.target.value })} />
        </Field>
        <Field label="Personality">
          <textarea rows={5} className={inputCls} value={s.personality} onChange={(e) => setS({ ...s, personality: e.target.value })} />
        </Field>
        <Field label="Goal">
          <textarea rows={3} className={inputCls} value={s.goal} onChange={(e) => setS({ ...s, goal: e.target.value })} />
        </Field>
        <Field label="NVIDIA model">
          <input className={inputCls} value={s.model} onChange={(e) => setS({ ...s, model: e.target.value })} />
          <span className="text-xs text-muted-foreground">Any chat model ID from build.nvidia.com, e.g. nvidia/nemotron-3.5-lightning-30b-a3b</span>
        </Field>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label={`Voice pitch: ${s.sam_pitch}`}>
            <input type="range" min={20} max={200} value={s.sam_pitch} onChange={(e) => setS({ ...s, sam_pitch: Number(e.target.value) })} className="w-full accent-(--primary)" />
          </Field>
          <Field label={`Voice speed: ${s.sam_speed}`}>
            <input type="range" min={30} max={200} value={s.sam_speed} onChange={(e) => setS({ ...s, sam_speed: Number(e.target.value) })} className="w-full accent-(--primary)" />
          </Field>
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          <input className={inputCls} value={sample} onChange={(e) => setSample(e.target.value)} aria-label="Voice test text" />
          <button
            className="border border-border px-4 font-mono text-xl hover:bg-accent disabled:opacity-50"
            disabled={voiceM.isPending || !sample.trim()}
            onClick={() => voiceM.mutate({ data: { text: sample, sam_pitch: s.sam_pitch, sam_speed: s.sam_speed } })}
          >
            {voiceM.isPending ? "..." : "▶ HEAR IT"}
          </button>
        </div>
      </section>

      <section className="mt-6 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <Field label="Dashboard password">
          <input type="password" className={inputCls} value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <button
          className="bg-primary px-6 py-2 font-mono text-2xl text-primary-foreground hover:opacity-90 disabled:opacity-50"
          disabled={saveM.isPending || !password}
          onClick={() => saveM.mutate({ data: { password, settings: s } })}
        >
          {saveM.isPending ? "SAVING..." : "SAVE"}
        </button>
        <button
          className="border border-border px-4 py-2 font-mono text-xl hover:bg-accent disabled:opacity-50 sm:col-span-2 sm:justify-self-start"
          disabled={regM.isPending || !password}
          onClick={() => regM.mutate({ data: { password } })}
        >
          {regM.isPending ? "..." : "REGISTER /CHAT COMMAND"}
        </button>
      </section>
      {status && <p className="mt-3 font-mono text-xl" role="status">{status}</p>}
    </main>
  );
}
