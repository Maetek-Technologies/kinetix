import { type FetchLike, type KinetikClient, createKinetikClient } from '@maetek/kinetik-client';
import type { CheckoutSession, GeoPoint, KinetikStreamEventType } from '@maetek/kinetik-core';
import {
  DEMO_TOKENS,
  DOWNTOWN_DROPOFF,
  DOWNTOWN_PICKUP,
  METRORIDE_TENANT_ID,
  createMetroRideApp,
} from '@maetek/kinetik-example-rideshare';
import { KinetikProvider, useOperatorEvents } from '@maetek/kinetik-react';
import { KinetikTargetProvider, formatMinorUnits } from '@maetek/kinetik-ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type OfflineCommandQueue,
  type QueuedOperatorCommand,
  createOfflineCommandQueue,
  flushOfflineQueue,
  generateIdempotencyKey,
} from './offline/queue';
import { createWatchLocationProvider } from './platform/location';

const OPERATOR_TOKEN_KEY = 'kinetik_operator_token';
const DEFAULT_LIVE_SERVER_URL = 'https://api.kinetik.build';
const LOCAL_SERVER_URL = 'http://localhost:4000';
const OPERATOR_ID = 'drv_42';
const OPERATOR_STREAM_EVENT_TYPES: readonly KinetikStreamEventType[] = [
  'session.created',
  'session.transitioned',
  'session.unavailable',
  'tenant.snapshot',
];
const QUEUE_REFRESH_EVENT_TYPES = new Set<KinetikStreamEventType>(OPERATOR_STREAM_EVENT_TYPES);

function OperatorLiveStream({
  enabled,
  onRefresh,
}: {
  enabled: boolean;
  onRefresh: () => void;
}) {
  useOperatorEvents({
    enabled,
    types: OPERATOR_STREAM_EVENT_TYPES,
    onEvent: (event) => {
      if (QUEUE_REFRESH_EVENT_TYPES.has(event.type)) {
        onRefresh();
      }
    },
  });
  return null;
}

function readStoredOperatorToken(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(OPERATOR_TOKEN_KEY) : null;
  } catch {
    return null;
  }
}

function saveStoredOperatorToken(token: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(OPERATOR_TOKEN_KEY, token);
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

export interface OperatorAppProps {
  queue?: OfflineCommandQueue;
  initialMode?: 'demo' | 'live';
  liveClient?: KinetikClient;
  initialServerUrl?: string;
  initialToken?: string;
  pollIntervalMs?: number;
}

interface OperatorRuntime {
  mode: 'demo' | 'live';
  driverClient: KinetikClient;
  riderClient: KinetikClient | null;
}

export function App({
  queue: providedQueue,
  initialMode = 'demo',
  liveClient,
  initialServerUrl,
  initialToken,
  pollIntervalMs = 4000,
}: OperatorAppProps) {
  const queue = useMemo(() => providedQueue ?? createOfflineCommandQueue(), [providedQueue]);
  const locationProvider = useMemo(() => createWatchLocationProvider(true), []);

  const [mode, setMode] = useState<'demo' | 'live'>(initialMode);
  const [serverUrl, setServerUrl] = useState<string>(initialServerUrl ?? DEFAULT_LIVE_SERVER_URL);
  const [authToken, setAuthToken] = useState<string>(
    () => initialToken ?? readStoredOperatorToken() ?? DEMO_TOKENS.driver,
  );
  const [online, setOnline] = useState(true);
  const [watchingGps, setWatchingGps] = useState(false);
  const [env, setEnv] = useState<OperatorRuntime | null>(null);
  const [session, setSession] = useState<CheckoutSession | null>(null);
  const [pendingOffers, setPendingOffers] = useState<CheckoutSession[]>([]);
  const [assignedTrips, setAssignedTrips] = useState<CheckoutSession[]>([]);
  const [queueLoading, setQueueLoading] = useState(false);
  const [pendingQueue, setPendingQueue] = useState<QueuedOperatorCommand[]>([]);
  const [eventLog, setEventLog] = useState<string[]>([]);
  const [lastCoords, setLastCoords] = useState<GeoPoint | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [actualDistanceMiles, setActualDistanceMiles] = useState(5.5);
  const [actualDurationMinutes, setActualDurationMinutes] = useState(16);
  const [tipMinor, setTipMinor] = useState(500);

  const onlineRef = useRef(online);
  onlineRef.current = online;

  const appendLog = useCallback((message: string) => {
    setEventLog((prev) => [message, ...prev].slice(0, 12));
  }, []);

  const refreshQueue = useCallback(async () => {
    setPendingQueue(await queue.list());
  }, [queue]);

  const refreshDispatchQueue = useCallback(async (client: KinetikClient) => {
    setQueueLoading(true);
    try {
      const [offersRes, activeRes] = await Promise.all([
        client.listSessions({ state: 'PreAuthHold', status: 'active', limit: 20 }),
        client.listSessions({ status: 'active', limit: 20 }),
      ]);
      setPendingOffers(offersRes.sessions);
      setAssignedTrips(activeRes.sessions.filter((item) => Boolean(item.operatorId)));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueLoading(false);
    }
  }, []);

  const spawnOffer = useCallback(
    async (runtime: OperatorRuntime) => {
      if (!runtime.riderClient) return;
      const { quote } = await runtime.riderClient.createQuote({
        productSlug: 'metroride-standard',
        inputs: {
          origin: DOWNTOWN_PICKUP,
          destination: DOWNTOWN_DROPOFF,
          vehicleTier: 'standard',
          passengerCount: 2,
        },
      });
      const created = await runtime.riderClient.createSession({ quoteId: quote.id });
      const authorized = await runtime.riderClient.dispatchEvent(created.session.id, {
        event: 'AUTHORIZE_PAYMENT',
        payload: { paymentMethodId: 'pm_rider_card' },
      });
      setSession(authorized.session);
      setLastCoords(null);
      appendLog(`Dispatch offer received (${authorized.session.id})`);
      await refreshDispatchQueue(runtime.driverClient);
    },
    [appendLog, refreshDispatchQueue],
  );

  useEffect(() => {
    let active = true;
    const boot = async () => {
      setError(null);
      if (mode === 'demo') {
        const { kinetik } = await createMetroRideApp({ now: () => '2026-12-22T08:00:00Z' });
        const inProcessFetch: FetchLike = async (input, init) => {
          const { signal: _signal, ...rest } = init ?? {};
          return kinetik.fetch(new Request(input, rest));
        };
        const runtime: OperatorRuntime = {
          mode: 'demo',
          riderClient: createKinetikClient({
            baseUrl: 'http://metroride.local',
            tenantId: METRORIDE_TENANT_ID,
            getAuthToken: () => DEMO_TOKENS.rider,
            fetch: inProcessFetch,
          }),
          driverClient: createKinetikClient({
            baseUrl: 'http://metroride.local',
            tenantId: METRORIDE_TENANT_ID,
            getAuthToken: () => DEMO_TOKENS.driver,
            fetch: inProcessFetch,
          }),
        };

        if (!active) return;
        setEnv(runtime);
        await spawnOffer(runtime);
        await refreshQueue();
        return;
      }

      const driverClient =
        liveClient ??
        createKinetikClient({
          baseUrl: serverUrl,
          tenantId: METRORIDE_TENANT_ID,
          getAuthToken: () => authToken,
        });
      const runtime: OperatorRuntime = {
        mode: 'live',
        driverClient,
        riderClient: null,
      };
      if (!active) return;
      setSession(null);
      setLastCoords(null);
      setEnv(runtime);
      await refreshDispatchQueue(driverClient);
      await refreshQueue();
    };
    void boot();
    return () => {
      active = false;
    };
  }, [mode, liveClient, serverUrl, authToken, spawnOffer, refreshDispatchQueue, refreshQueue]);

  // Poll dispatch queue in Live Server Mode when online.
  useEffect(() => {
    if (mode !== 'live' || !online || !env || pollIntervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void refreshDispatchQueue(env.driverClient);
    }, pollIntervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [mode, online, env, pollIntervalMs, refreshDispatchQueue]);

  // Flush queued commands automatically when connectivity returns.
  useEffect(() => {
    if (!online || !env) {
      return;
    }

    let cancelled = false;
    const sync = async () => {
      const current = await queue.list();
      if (current.length === 0) {
        return;
      }
      const result = await flushOfflineQueue(queue, env.driverClient);
      if (cancelled) return;
      await refreshQueue();
      if (result.flushed > 0) {
        appendLog(`Flushed ${result.flushed} offline command(s)`);
      }
      for (const entry of result.dropped) {
        appendLog(
          `Dropped offline ${entry.command.event ?? entry.command.kind}: ${entry.code} (${entry.message})`,
        );
      }
      if (result.error) {
        setError(`Sync paused: ${result.error}`);
      } else if (result.dropped.length > 0) {
        const first = result.dropped[0];
        const detail = first
          ? `: ${first.command.event ?? first.command.kind} — ${first.message}`
          : '';
        setError(
          `${result.dropped.length} offline step(s) were refused and not applied${detail}. They will not be retried; repeat the action if it still applies.`,
        );
      }
      if (session) {
        const latest = await env.driverClient.getSession(session.id);
        if (!cancelled) {
          setSession(latest.session);
        }
      }
      if (!cancelled) {
        await refreshDispatchQueue(env.driverClient);
      }
    };

    void sync();
    return () => {
      cancelled = true;
    };
  }, [online, env, queue, refreshQueue, refreshDispatchQueue, appendLog, session]);

  const sendOrQueueTransition = useCallback(
    async (event: string, payload: Record<string, unknown> = {}) => {
      if (!env || !session) return;
      setBusy(true);
      setError(null);
      const idempotencyKey = generateIdempotencyKey();

      try {
        if (!onlineRef.current) {
          await queue.enqueue({
            idempotencyKey,
            sessionId: session.id,
            kind: 'transition',
            event,
            payload,
            createdAt: new Date().toISOString(),
            attempts: 0,
          });
          await refreshQueue();
          appendLog(`Queued offline: ${event}`);
          return;
        }

        const res = await env.driverClient.dispatchEvent(
          session.id,
          { event, payload },
          { idempotencyKey },
        );
        setSession(res.session);
        appendLog(`Transitioned -> ${res.toState}`);
        await refreshDispatchQueue(env.driverClient);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [env, session, queue, refreshQueue, refreshDispatchQueue, appendLog],
  );

  const sendOrQueueTelemetry = useCallback(
    async (coordinates: GeoPoint) => {
      if (!env || !session) return;
      const payload = { coordinates, heading: 45, speedKmh: 36, etaSeconds: 150 };
      setLastCoords(coordinates);

      if (!onlineRef.current) {
        await queue.enqueue({
          idempotencyKey: generateIdempotencyKey(),
          sessionId: session.id,
          kind: 'telemetry',
          payload,
          createdAt: new Date().toISOString(),
          attempts: 0,
        });
        await refreshQueue();
        appendLog(
          `Queued offline GPS: ${coordinates.lat.toFixed(4)}, ${coordinates.lng.toFixed(4)}`,
        );
        return;
      }

      await env.driverClient.publishTelemetry(session.id, payload);
      appendLog(`Sent GPS: ${coordinates.lat.toFixed(4)}, ${coordinates.lng.toFixed(4)}`);
    },
    [env, session, queue, refreshQueue, appendLog],
  );

  useEffect(() => {
    if (!watchingGps || !session) return;
    return locationProvider.watchPosition((point) => {
      void sendOrQueueTelemetry(point);
    });
  }, [watchingGps, session, locationProvider, sendOrQueueTelemetry]);

  const capturedMinor =
    typeof session?.context.capturedAmountMinor === 'number'
      ? session.context.capturedAmountMinor
      : null;
  const cancellationFeeMinor =
    typeof session?.context.cancellationFeeMinor === 'number'
      ? session.context.cancellationFeeMinor
      : 0;
  const currency = String(session?.context.currency ?? 'USD');

  const handleTokenChange = (nextToken: string) => {
    setAuthToken(nextToken);
    saveStoredOperatorToken(nextToken);
  };

  return (
    <KinetikTargetProvider target="mobile" theme="light">
      {env ? (
        <KinetikProvider client={env.driverClient} tenantId={METRORIDE_TENANT_ID}>
          <OperatorLiveStream
            enabled={mode === 'live' && online && env.mode === 'live'}
            onRefresh={() => void refreshDispatchQueue(env.driverClient)}
          />
        </KinetikProvider>
      ) : null}
      <main className="op-shell">
        <header className="op-header">
          <div className="op-brand">
            <img
              src="/logo-mark.png"
              alt="Kinetik logo"
              className="brand-logo"
              width={36}
              height={36}
            />
            <div>
              <h1>Kinetik Operator</h1>
              <small style={{ color: '#94a3b8' }}>Driver {OPERATOR_ID} · MetroRide Dispatch</small>
            </div>
          </div>
          <div className="btn-row" style={{ marginTop: 0 }}>
            <div className="mode-switch">
              <button
                type="button"
                className={mode === 'demo' ? 'active' : undefined}
                onClick={() => setMode('demo')}
              >
                Demo Mode
              </button>
              <button
                type="button"
                className={mode === 'live' ? 'active' : undefined}
                onClick={() => setMode('live')}
              >
                Live Server
              </button>
            </div>
            <span
              className={`status-pill ${online ? 'online' : 'offline'}`}
              data-testid="network-status"
            >
              {online ? 'ONLINE' : 'OFFLINE (TUNNEL)'}
            </span>
            <button
              type="button"
              className={online ? 'warning' : 'success'}
              onClick={() => setOnline((prev) => !prev)}
            >
              {online ? 'Simulate Offline (Tunnel)' : 'Go Online'}
            </button>
          </div>
        </header>

        {mode === 'live' ? (
          <section className="card" data-testid="live-connection-panel">
            <div className="section-header">
              <h2>Live Server Connection</h2>
              <div className="btn-row" style={{ marginTop: 0 }}>
                <button type="button" onClick={() => setServerUrl(DEFAULT_LIVE_SERVER_URL)}>
                  Production (api.kinetik.build)
                </button>
                <button type="button" onClick={() => setServerUrl(LOCAL_SERVER_URL)}>
                  Localhost (4000)
                </button>
              </div>
            </div>
            <div className="live-grid">
              <label htmlFor="op-server-url">
                Server URL
                <input
                  id="op-server-url"
                  type="url"
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                />
              </label>
              <label htmlFor="op-auth-token">
                Operator Bearer Token
                <input
                  id="op-auth-token"
                  type="text"
                  value={authToken}
                  onChange={(e) => handleTokenChange(e.target.value)}
                />
              </label>
            </div>
            <div className="btn-row">
              <button
                type="button"
                disabled={!env || queueLoading}
                onClick={() => env && void refreshDispatchQueue(env.driverClient)}
              >
                {queueLoading ? 'Refreshing...' : 'Refresh Queue'}
              </button>
            </div>
          </section>
        ) : null}

        {error ? <p role="alert">{error}</p> : null}

        <section className="card" data-testid="dispatch-queue-panel">
          <div className="section-header">
            <h2>Dispatch Queue ({pendingOffers.length})</h2>
            <div className="btn-row" style={{ marginTop: 0 }}>
              <button
                type="button"
                disabled={!env || queueLoading}
                onClick={() => env && void refreshDispatchQueue(env.driverClient)}
              >
                Refresh Queue
              </button>
              {env?.riderClient ? (
                <button type="button" onClick={() => void spawnOffer(env)}>
                  Spawn Ride Offer
                </button>
              ) : null}
            </div>
          </div>

          <h3>Incoming Offers (PreAuthHold)</h3>
          {pendingOffers.length === 0 ? (
            <p style={{ color: '#94a3b8', fontSize: '0.85rem', margin: '0.25rem 0 0' }}>
              No incoming ride offers waiting for dispatch.
            </p>
          ) : (
            <ul className="dispatch-list">
              {pendingOffers.map((offer) => {
                const isSelected = session?.id === offer.id;
                return (
                  <li
                    key={offer.id}
                    className={`dispatch-item${isSelected ? ' selected' : ''}`}
                    data-testid={`offer-${offer.id}`}
                  >
                    <div>
                      <code>{offer.id}</code>
                      <div style={{ color: '#94a3b8', fontSize: '0.8rem' }}>
                        {offer.currentState} · Hold{' '}
                        {formatMinorUnits(
                          Number(offer.context.authorizedAmountMinor ?? 0),
                          String(offer.context.currency ?? 'USD'),
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={isSelected ? 'primary' : undefined}
                      onClick={() => {
                        setSession(offer);
                        setLastCoords(null);
                        appendLog(`Selected offer (${offer.id})`);
                      }}
                    >
                      {isSelected ? 'Selected' : 'Select Offer'}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {assignedTrips.length > 0 ? (
            <div style={{ marginTop: '1rem' }}>
              <h3>My Active Trips ({OPERATOR_ID})</h3>
              <ul className="dispatch-list">
                {assignedTrips.map((trip) => {
                  const isSelected = session?.id === trip.id;
                  return (
                    <li key={trip.id} className={`dispatch-item${isSelected ? ' selected' : ''}`}>
                      <div>
                        <code>{trip.id}</code>
                        <div style={{ color: '#94a3b8', fontSize: '0.8rem' }}>
                          {trip.currentState}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={isSelected ? 'primary' : undefined}
                        onClick={() => {
                          setSession(trip);
                          appendLog(`Resumed trip (${trip.id})`);
                        }}
                      >
                        {isSelected ? 'Active' : 'Resume Trip'}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </section>

        <section className="card" data-testid="dispatch-card">
          <h2>Active Fulfillment</h2>
          {!session ? (
            <p style={{ color: '#94a3b8', fontSize: '0.9rem' }}>
              {mode === 'live'
                ? 'Select an incoming offer from the Dispatch Queue or resume an active trip.'
                : 'Loading dispatch offer...'}
            </p>
          ) : (
            <>
              <p>
                Session: <code>{session.id}</code>
              </p>
              <p>
                State: <strong data-testid="operator-state">{session.currentState}</strong>
              </p>
              {session.context.authorizedAmountMinor !== undefined ? (
                <p>
                  Authorized Hold:{' '}
                  {formatMinorUnits(Number(session.context.authorizedAmountMinor), currency)}
                </p>
              ) : null}
              {capturedMinor !== null && session.currentState !== 'Cancelled' ? (
                <p data-testid="operator-captured">
                  Final Captured: {formatMinorUnits(capturedMinor, currency)}
                </p>
              ) : null}
              {Number(session.context.paymentShortfallMinor ?? 0) > 0 ? (
                <p data-testid="operator-shortfall" style={{ color: '#fbbf24', fontWeight: 600 }}>
                  Uncollected Shortfall:{' '}
                  {formatMinorUnits(Number(session.context.paymentShortfallMinor), currency)}{' '}
                  (capped at authorized hold)
                </p>
              ) : null}
              {session.currentState === 'Cancelled' ? (
                <p data-testid="operator-cancelled">
                  Cancellation Fee: {formatMinorUnits(cancellationFeeMinor, currency)}{' '}
                  {cancellationFeeMinor === 0 ? '(Hold released)' : '(Fee charged)'}
                </p>
              ) : null}
              {lastCoords ? (
                <p data-testid="operator-coords">
                  Last GPS: {lastCoords.lat.toFixed(4)}, {lastCoords.lng.toFixed(4)}
                </p>
              ) : null}

              <div className="btn-row">
                {session.currentState === 'PreAuthHold' ? (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void sendOrQueueTransition('OPERATOR_ASSIGNED')}
                  >
                    Accept Dispatch
                  </button>
                ) : null}

                {session.currentState === 'DispatchMatch' ? (
                  <>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void sendOrQueueTransition('TRIP_STARTED')}
                    >
                      Start Trip
                    </button>
                    <button
                      type="button"
                      className="warning"
                      disabled={busy}
                      onClick={() => void sendOrQueueTransition('CANCEL')}
                    >
                      Cancel Dispatch
                    </button>
                  </>
                ) : null}

                {session.currentState === 'DispatchMatch' ||
                session.currentState === 'InProgressMetering' ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void sendOrQueueTelemetry({ lat: 37.7812, lng: -122.4112 })}
                    >
                      Send GPS Ping
                    </button>
                    <button type="button" onClick={() => setWatchingGps((prev) => !prev)}>
                      {watchingGps ? 'Stop GPS Watch' : 'Start GPS Watch'}
                    </button>
                  </>
                ) : null}

                {session.status === 'completed' && env?.riderClient ? (
                  <button type="button" onClick={() => void spawnOffer(env)}>
                    Spawn New Ride Offer
                  </button>
                ) : null}
              </div>

              {session.currentState === 'InProgressMetering' ? (
                <div>
                  <div className="meter-grid">
                    <label>
                      Actual Distance (mi)
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        value={actualDistanceMiles}
                        onChange={(e) => setActualDistanceMiles(Number(e.target.value))}
                      />
                    </label>
                    <label>
                      Actual Duration (min)
                      <input
                        type="number"
                        step="1"
                        min="0"
                        value={actualDurationMinutes}
                        onChange={(e) => setActualDurationMinutes(Number(e.target.value))}
                      />
                    </label>
                    <label>
                      Tip (cents)
                      <input
                        type="number"
                        step="50"
                        min="0"
                        value={tipMinor}
                        onChange={(e) => setTipMinor(Number(e.target.value))}
                      />
                    </label>
                  </div>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="success"
                      disabled={busy}
                      onClick={() =>
                        void sendOrQueueTransition('TRIP_COMPLETED', {
                          actualDistanceMiles,
                          actualDurationMinutes,
                          tipMinor,
                        })
                      }
                    >
                      Complete Trip
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </section>

        <section className="card" data-testid="offline-queue-panel">
          <h3>
            Offline Command Queue (<span data-testid="queue-count">{pendingQueue.length}</span>)
          </h3>
          {pendingQueue.length === 0 ? (
            <p style={{ color: '#94a3b8', fontSize: '0.85rem', margin: 0 }}>
              Queue empty — all commands synced.
            </p>
          ) : (
            <ul className="queue-list">
              {pendingQueue.map((cmd) => (
                <li key={cmd.idempotencyKey}>
                  <code>{cmd.kind === 'transition' ? cmd.event : 'TELEMETRY'}</code> ·{' '}
                  {cmd.idempotencyKey.slice(0, 8)}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card">
          <h3>Activity Log</h3>
          <ul className="event-log">
            {eventLog.map((entry, idx) => (
              <li key={`${idx}-${entry}`}>{entry}</li>
            ))}
          </ul>
        </section>
      </main>
    </KinetikTargetProvider>
  );
}
