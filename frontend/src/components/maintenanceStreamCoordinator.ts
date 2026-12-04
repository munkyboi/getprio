/** Coordinate only public maintenance snapshots among visible tabs of this origin. */
export function coordinateMaintenanceStream(options: {
  onLeadership: (leader: boolean) => void;
  onMessage: (message: unknown) => void;
}) {
  let stopped = false;
  let leader = false;
  let release: (() => void) | undefined;
  let channel: BroadcastChannel | undefined;
  const controller = new AbortController();
  const setLeader = (value: boolean) => {
    if (stopped || leader === value) return;
    leader = value;
    options.onLeadership(value);
  };
  const fallback = () => { if (!stopped) setLeader(true); };
  try {
    if (typeof BroadcastChannel === 'undefined' || !navigator.locks?.request) fallback();
    else {
      channel = new BroadcastChannel('getprio-public-maintenance-v1');
      channel.onmessage = event => { if (!stopped) options.onMessage(event.data); };
      void navigator.locks.request('getprio-public-maintenance-v1', {signal: controller.signal}, async () => {
        if (stopped) return;
        setLeader(true);
        await new Promise<void>(resolve => { release = resolve; });
      }).catch(() => { if (!stopped) fallback(); });
    }
  } catch { channel?.close(); channel = undefined; fallback(); }
  return {
    publish(message: unknown) { if (!stopped && leader) channel?.postMessage(message); },
    stop() {
      if (stopped) return;
      if (leader) options.onLeadership(false);
      stopped = true;
      controller.abort();
      release?.();
      channel?.close();
    },
  };
}
