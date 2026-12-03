import { apiRequest, ApiError } from "../api/client";
let cooldown: ApiError | null = null;
let cooldownUntil = 0;
const FALLBACK_COOLDOWN_MS = 30_000;
export function queueReadCoolingDown(now = Date.now()) { return now < cooldownUntil; }
export function queueReadCooldownDelay(now = Date.now()) { return Math.max(0, cooldownUntil - now); }
export function queueReadRetry(_attempt: number, error: unknown) {
  return !(error instanceof ApiError && error.status === 429) && _attempt < 1;
}
type QueuePageState = { hasNextPage: boolean; isPending: boolean; isFetchingNextPage: boolean; isFetchNextPageError: boolean; error: unknown };
/** No automatic error loop; retry a rate-limited next page once its shared deadline passes. */
export function queueAutoPageDelay(state: QueuePageState): number | null {
  if (!state.hasNextPage || state.isPending || state.isFetchingNextPage) return null;
  if (state.isFetchNextPageError && !(state.error instanceof ApiError && state.error.status === 429)) return null;
  return queueReadCoolingDown() ? queueReadCooldownDelay() + 25 : 0;
}
export function scheduleQueueAutoPage(state: QueuePageState, fetch: () => void) {
  const delay = queueAutoPageDelay(state);
  if (delay === null) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    if (queueReadCoolingDown()) { timer = setTimeout(run, queueReadCooldownDelay() + 25); return; }
    fetch();
  };
  if (delay) timer = setTimeout(run, delay);
  else run();
  return () => { if (timer !== undefined) clearTimeout(timer); };
}
/** A single 429 pauses automatic queue reads across the Vendor page. */
export async function withQueueReadCooldown<T>(read: () => Promise<T>): Promise<T> {
  if (queueReadCoolingDown() && cooldown) throw cooldown;
  try { return await read(); } catch (error) {
    if (error instanceof ApiError && error.status === 429) {
      cooldown = error;
      cooldownUntil = error.retryAt && error.retryAt > Date.now() ? error.retryAt : Date.now() + FALLBACK_COOLDOWN_MS;
    }
    throw error;
  }
}
/** Share the server's cooldown across per-ticket reads in this browser page. */
export async function queueReadRequest<T>(path:string,options:{token:string;signal?:AbortSignal}):Promise<T> {
  return withQueueReadCooldown(() => apiRequest<T>(path,options));
}
