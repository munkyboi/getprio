import type { RefObject } from "react";
import { useEffect, useRef, type ReactNode } from 'react';
import { Alert, Anchor, Button, Container, Group, Loader, Paper, Stack, Text, Title } from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { ApiError, apiRequest, runtimeApiBaseUrl } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { activeMemberships } from '../vendor/workspace';
import BrandMark from './BrandMark';
import { coordinateMaintenanceStream } from './maintenanceStreamCoordinator';

type Status = { revision: string; enabled: boolean; forceScreen: boolean; message: string };
const STATUS_KEY = ['public-maintenance'];
const MAX_BACKOFF_MS = 60_000;
function verifiedStatus(value: unknown): Status {
  if (!value || typeof value !== 'object' || !('revision' in value)
    || typeof value.revision !== 'string' || !/^[1-9]\d{0,18}$/.test(value.revision)
    || !('enabled' in value) || typeof value.enabled !== 'boolean'
    || !('forceScreen' in value) || typeof value.forceScreen !== 'boolean' || (value.forceScreen && !value.enabled)
    || !('message' in value) || typeof value.message !== 'string' || !value.message.trim() || value.message.length > 500) {
    throw new Error('The maintenance status could not be verified. Please try again.');
  }
  return { revision: value.revision, enabled: value.enabled, forceScreen: value.forceScreen, message: value.message };
}
async function readStatus(signal: AbortSignal): Promise<Status> {
  const value = await apiRequest<unknown>('/public/maintenance', { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), skipAuthRefresh: true });
  return verifiedStatus(value);
}
function continuationPath(path: string) {
  return path === '/login' || path === '/oauth/callback' || path === '/payment/return'
    || path === '/account/security' || path === '/account/tickets' || path === '/account/bookings'
    || /^\/account\/bookings\/[^/]+$/.test(path)
    || /^\/(ticket|monitor|t|queue-board)\//.test(path)
    || /^\/vendors\/[^/]+\/bookings\/[^/]+$/.test(path);
}

export interface MaintenancePresentationModel {
  pending: boolean; forced: boolean; enabled: boolean; message: string; isError: boolean; isFetching: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>; children: ReactNode; onRetry: () => void;
}
export default function MaintenanceBoundary({ children, renderPresentation }: { children: ReactNode; renderPresentation?: (model: MaintenancePresentationModel) => ReactNode }) {
  const { user } = useAuth();
  const { pathname, search } = useLocation();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: async ({ signal }) => {
      const next = await readStatus(signal);
      const previous = queryClient.getQueryData<Status>(STATUS_KEY);
      return previous && BigInt(previous.revision) > BigInt(next.revision) ? previous : next;
    },
    staleTime: 60_000, refetchOnWindowFocus: false, refetchOnReconnect: false,
    retry: false,
  });
  const refetch = useRef(status.refetch);
  refetch.current = status.refetch;
  const retryAt = useRef(0);
  const retryAction = useRef<() => void>(() => {});
  const initialCheckPending = status.isPending && !status.isFetched;
  useEffect(() => {
    if (initialCheckPending) return;
    const isHidden = () => document.visibilityState === 'hidden';
    let closed = false;
    let stream: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    let leader = false;
    let coordinator: ReturnType<typeof coordinateMaintenanceStream> | null = null;
    let lastHintRead = 0;
    let hintReading = false;
    let hintRevision = 0n;
    let hintTimer: ReturnType<typeof setTimeout> | null = null;
    const initialError = queryClient.getQueryState(STATUS_KEY)?.error;
    if (initialError instanceof ApiError && initialError.status === 429) {
      failures = 1;
      retryAt.current = Math.max(retryAt.current, initialError.retryAt || Date.now() + MAX_BACKOFF_MS);
    }
    const closeStream = () => {
      stream?.close();
      stream = null;
      if (watchdog) { clearTimeout(watchdog); }
      watchdog = null;
    };
    const clearTimer = () => {
      if (timer) { clearTimeout(timer); }
      timer = null;
    };
    const delay = () => Math.min(MAX_BACKOFF_MS, 2_000 * 2 ** Math.min(failures, 5));
    const schedule = (callback: () => void) => {
      if (closed || isHidden() || !leader) return;
      clearTimer();
      timer = setTimeout(callback, Math.max(delay(), retryAt.current - Date.now(), 0));
    };
    const recover = async () => {
      if (closed || isHidden() || !leader) return;
      if (Date.now() < retryAt.current) { schedule(recover); return; }
      try {
        const result = await refetch.current();
        if (closed) return;
        if (result.error) throw result.error;
        if (isHidden()) return;
        if (result.data) connect();
        else schedule(recover);
      } catch (error) {
        if (closed) return;
        failures += 1;
        if (error instanceof ApiError && error.status === 429)
          retryAt.current = Math.max(retryAt.current, error.retryAt || Date.now() + MAX_BACKOFF_MS);
        schedule(recover);
      }
    };
    const connect = () => {
      if (closed || isHidden() || !leader) return;
      if (Date.now() < retryAt.current) { schedule(recover); return; }
      closeStream();
      try {
        const next = new EventSource(`${runtimeApiBaseUrl()}/public/maintenance/stream`);
        stream = next;
        const keepAlive = () => {
          if (watchdog) clearTimeout(watchdog);
          watchdog = setTimeout(() => {
            if (stream !== next) return;
            closeStream(); failures += 1; schedule(recover);
          }, 60_000);
        };
        keepAlive();
        next.addEventListener('heartbeat', () => {
          keepAlive();
          const current = queryClient.getQueryData<Status>(STATUS_KEY);
          if (current) coordinator?.publish({ revision: current.revision });
        });
        next.addEventListener('maintenance', (event) => {
          if (closed || stream !== next) return;
          keepAlive();
          try {
            const snapshot = verifiedStatus(JSON.parse((event as MessageEvent).data));
            const current = queryClient.getQueryData<Status>(STATUS_KEY);
            if (current && BigInt(snapshot.revision) < BigInt(current.revision)) return;
            failures = 0;
            if (!current || BigInt(snapshot.revision) > BigInt(current.revision)) queryClient.setQueryData(STATUS_KEY, snapshot);
            coordinator?.publish({ revision: snapshot.revision });
          } catch { closeStream(); failures += 1; schedule(recover); }
        });
        next.onerror = () => {
          if (stream !== next) return;
          closeStream();
          failures += 1;
          // EventSource hides HTTP status and Retry-After; avoid reconnecting
          // sooner than the maintenance stream's 30-second admission delay.
          retryAt.current = Math.max(retryAt.current, Date.now() + 30_000 + Math.random() * 5_000);
          schedule(recover);
        };
      } catch { failures += 1; schedule(recover); }
    };
    const processHint = () => {
      if (closed || isHidden() || leader || hintReading) return;
      const current = queryClient.getQueryData<Status>(STATUS_KEY);
      if (current && BigInt(current.revision) >= hintRevision) return;
      const wait = Math.max(lastHintRead + 5_000 - Date.now(), retryAt.current - Date.now(), 0);
      if (wait) {
        if (!hintTimer) { hintTimer = setTimeout(() => { hintTimer = null; processHint(); }, wait); }
        return;
      }
      lastHintRead = Date.now();
      hintReading = true;
      const requestedRevision = hintRevision;
      void refetch.current().then(result => {
        if (result.error instanceof ApiError && result.error.status === 429)
          retryAt.current = Math.max(retryAt.current, result.error.retryAt || Date.now() + MAX_BACKOFF_MS);
      }).finally(() => { hintReading = false; if (!closed && hintRevision > requestedRevision) processHint(); });
    };
    const startCoordination = () => {
      if (closed || isHidden() || coordinator) return;
      coordinator = coordinateMaintenanceStream({
        onLeadership: value => {
          leader = value;
          if (!value) { closeStream(); clearTimer(); }
          else if (queryClient.getQueryData(STATUS_KEY)) connect();
          else void recover();
        },
        onMessage: value => {
          if (leader || isHidden() ||
            !value || typeof value !== 'object' || !('revision' in value) ||
            typeof value.revision !== 'string' || !/^[1-9]\d{0,18}$/.test(value.revision)) return;
          hintRevision = BigInt(value.revision) > hintRevision ? BigInt(value.revision) : hintRevision;
          processHint();
        },
      });
    };
    const visibility = () => {
      if (isHidden()) {
        coordinator?.stop(); coordinator = null; closeStream(); clearTimer();
        if (hintTimer) { clearTimeout(hintTimer); }
        hintTimer = null;
      }
      else {
        startCoordination();
        if (Date.now() >= retryAt.current) void refetch.current().then(result => {
          if (result.error instanceof ApiError && result.error.status === 429)
            retryAt.current = Math.max(retryAt.current, result.error.retryAt || Date.now() + MAX_BACKOFF_MS);
        });
      }
    };
    retryAction.current = () => {
      if (Date.now() < retryAt.current) return;
      // A manual status read must not interrupt a healthy stream. The stream can
      // still deliver an authoritative change while that read is slow or fails.
      if (stream || !leader) void refetch.current().then((result) => {
        if (closed || !(result.error instanceof ApiError) || result.error.status !== 429) return;
        retryAt.current = Math.max(retryAt.current, result.error.retryAt || Date.now() + MAX_BACKOFF_MS);
      });
      else { clearTimer(); void recover(); }
    };
    document.addEventListener('visibilitychange', visibility);
    startCoordination();
    return () => {
      coordinator?.stop(); coordinator = null; closed = true; closeStream(); clearTimer();
      if (hintTimer) { clearTimeout(hintTimer); }
      document.removeEventListener('visibilitychange', visibility); retryAction.current = () => {};
    };
  }, [initialCheckPending, queryClient]);
  const staffPath = pathname.startsWith('/dashboard') && activeMemberships(user?.tenants || []).length > 0;
  // This only keeps the return UI reachable. The backend independently verifies
  // the stored paid payment and OTP; query parameters never authorize intake.
  const bookingPaymentReturn = /^\/vendors\/[^/]+\/book(?:\/[^/]+)?$/.test(pathname) && /^\d+$/.test(new URLSearchParams(search).get('booking_sms_payment') || '');
  const exempt = continuationPath(pathname) || bookingPaymentReturn || staffPath || user?.roles.includes('platform_admin');
  const forced = status.data?.enabled && status.data.forceScreen && !exempt;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!forced) return;
    const previousTitle = document.title;
    document.title = 'Maintenance | GetPrio';
    heading.current?.focus();
    return () => { document.title = previousTitle; };
  }, [forced]);
  if (renderPresentation) return renderPresentation({ pending: !exempt && initialCheckPending, forced: Boolean(forced), enabled: Boolean(status.data?.enabled), message: status.data?.message || "", isError: status.isError, isFetching: status.isFetching, headingRef: heading, children, onRetry: () => retryAction.current() });
  if (!exempt && initialCheckPending) return <Container className="maintenance-page" size="sm"><Stack align="center"><Loader aria-label="Checking service availability" /><Text>Checking service availability…</Text></Stack></Container>;
  if (forced) return <Container className="maintenance-page" size="sm">
    <Paper p="xl" radius="xl" withBorder><Stack gap="lg">
      <BrandMark />
      <Title ref={heading} tabIndex={-1} order={1}>GetPrio is undergoing maintenance</Title>
      <Text>{status.data?.message}</Text>
      <Text c="dimmed">New bookings and queue joins are temporarily paused. Existing tickets, bookings, and vendor services remain available.</Text>
      {status.isError ? <Alert color="red" title="Could not check the latest status">Please try again. Your existing tickets and bookings are unchanged.</Alert> : null}
      <Button mih={44} loading={status.isFetching} onClick={() => retryAction.current()}>Check again</Button>
      <Group gap="md" wrap="wrap"><Anchor component={Link} to="/login">Staff / admin sign in</Anchor><Anchor component={Link} to="/account/tickets">My existing tickets</Anchor><Anchor component={Link} to="/account/bookings">My existing bookings</Anchor></Group>
      <Text size="sm" c="dimmed">This page checks automatically and will return to your original page when maintenance ends.</Text>
    </Stack></Paper>
  </Container>;
  return <>
    {status.data?.enabled ? <Alert className="maintenance-notice" color="yellow" title="New bookings and queue joins are paused">{status.data.message} Existing services can continue.</Alert> : null}
    {children}
  </>;
}
