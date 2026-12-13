import { AsyncLocalStorage } from "node:async_hooks";

type Ctx = { waitUntil?: (p: Promise<unknown>) => void } | undefined;
export const execContext = new AsyncLocalStorage<Ctx>();

// Keeps work alive after the response on Workers; in Node dev the promise just keeps running.
export function runAfterResponse(p: Promise<unknown>) {
  const ctx = execContext.getStore();
  const safe = p.catch((e: unknown) => console.error(e));
  ctx?.waitUntil?.(safe);
}
