import {
  type DispatchEventResponse,
  type GetSessionResponse,
  KinetikClientError,
  type PendingPayment,
  type RequestOptions,
  type SessionQuoteSummary,
  type StreamConnectionState,
} from '@maetek/kinetik-client';
import type {
  CheckoutSession,
  KinetikStreamEvent,
  UiStep,
  WorkflowTransition,
} from '@maetek/kinetik-core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useKinetikClient } from './context';

export interface UseCheckoutSessionOptions {
  stream?: boolean;
  onEvent?: (event: KinetikStreamEvent) => void;
}

export interface UseCheckoutSessionResult {
  session: CheckoutSession | null;
  currentStep: UiStep | null;
  availableTransitions: WorkflowTransition[];
  /** Set while a payment waits for the customer to authenticate. */
  pendingPayment: PendingPayment | null;
  quoteSummary: SessionQuoteSummary | null;
  latestTelemetry: KinetikStreamEvent | null;
  streamEvents: KinetikStreamEvent[];
  connectionState: StreamConnectionState;
  isLoading: boolean;
  isTransitioning: boolean;
  error: Error | null;
  dispatchEvent: (
    event: string,
    payload?: Record<string, unknown>,
    options?: RequestOptions,
  ) => Promise<DispatchEventResponse>;
  /** Finishes the pending payment once the payment provider's SDK has returned. */
  confirmPayment: (options?: RequestOptions) => Promise<GetSessionResponse>;
  refetch: () => Promise<void>;
  reconnect: () => void;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function telemetryEventFromSession(
  incomingSession: CheckoutSession,
  snapshotEventId?: string,
): KinetikStreamEvent | null {
  const persisted = incomingSession.latestTelemetry;
  if (!persisted) {
    return null;
  }
  return {
    id: snapshotEventId ?? `telemetry_${incomingSession.id}_${persisted.timestamp}`,
    type: 'session.telemetry',
    tenantId: incomingSession.tenantId,
    sessionId: incomingSession.id,
    timestamp: persisted.timestamp,
    data: persisted.data,
  };
}

function mergeHydratedTelemetry(
  prev: KinetikStreamEvent | null,
  incomingSession: CheckoutSession,
  snapshotEventId?: string,
): KinetikStreamEvent | null {
  const hydrated = telemetryEventFromSession(incomingSession, snapshotEventId);
  if (prev && prev.sessionId !== incomingSession.id) {
    return hydrated;
  }
  if (!hydrated) {
    return prev;
  }
  if (!prev) {
    return hydrated;
  }
  const prevMs = Date.parse(prev.timestamp);
  const nextMs = Date.parse(hydrated.timestamp);
  if (Number.isFinite(prevMs) && Number.isFinite(nextMs)) {
    return nextMs > prevMs ? hydrated : prev;
  }
  return hydrated.timestamp > prev.timestamp ? hydrated : prev;
}

function isSnapshotNewerThanLoaded(
  snapshot: { state: string; revision: number | undefined },
  loaded: { state: string; revision: number | undefined },
): boolean {
  if (typeof snapshot.revision === 'number' && typeof loaded.revision === 'number') {
    if (snapshot.revision > loaded.revision) {
      return true;
    }
    if (snapshot.revision < loaded.revision) {
      return false;
    }
    return snapshot.state !== loaded.state;
  }
  return snapshot.state !== loaded.state || snapshot.revision !== loaded.revision;
}

export function useCheckoutSession(
  sessionId: string | null | undefined,
  options: UseCheckoutSessionOptions = {},
): UseCheckoutSessionResult {
  const { stream = true, onEvent } = options;
  const client = useKinetikClient();
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const [session, setSession] = useState<CheckoutSession | null>(null);
  const [currentStep, setCurrentStep] = useState<UiStep | null>(null);
  const [availableTransitions, setAvailableTransitions] = useState<WorkflowTransition[]>([]);
  const [pendingPayment, setPendingPayment] = useState<PendingPayment | null>(null);
  const [quoteSummary, setQuoteSummary] = useState<SessionQuoteSummary | null>(null);
  const [latestTelemetry, setLatestTelemetry] = useState<KinetikStreamEvent | null>(null);
  const [streamEvents, setStreamEvents] = useState<KinetikStreamEvent[]>([]);
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('closed');
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(sessionId));
  const [isTransitioning, setIsTransitioning] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const lastLoadedRef = useRef<{ state: string; revision: number | undefined } | null>(null);
  const currentStepRef = useRef<UiStep | null>(null);
  const streamErrorRef = useRef<boolean>(false);
  const actionErrorRef = useRef<boolean>(false);
  const connectionStateRef = useRef<StreamConnectionState>('closed');
  const loadSeqRef = useRef(0);
  const inFlightLoadRef = useRef<number | null>(null);
  const pendingSnapshotRef = useRef<{ state: string; revision: number | undefined } | null>(null);
  const activeSessionIdRef = useRef<string | null | undefined>(sessionId);

  const loadSession = useCallback(
    async (
      signal?: AbortSignal,
      loadOptions?: { preserveActionError?: boolean },
    ): Promise<boolean> => {
      const seq = ++loadSeqRef.current;

      if (!sessionId) {
        inFlightLoadRef.current = null;
        lastLoadedRef.current = null;
        currentStepRef.current = null;
        pendingSnapshotRef.current = null;
        streamErrorRef.current = false;
        actionErrorRef.current = false;
        setSession(null);
        setCurrentStep(null);
        setAvailableTransitions([]);
        setPendingPayment(null);
        setQuoteSummary(null);
        setLatestTelemetry(null);
        setStreamEvents([]);
        setError(null);
        setIsLoading(false);
        return false;
      }

      const preserveActionError = Boolean(loadOptions?.preserveActionError);
      inFlightLoadRef.current = seq;
      setIsLoading(true);
      if (!preserveActionError || !actionErrorRef.current) {
        streamErrorRef.current = false;
        actionErrorRef.current = false;
        setError(null);
      }

      let shouldReloadForSnapshot = false;
      let succeeded = false;

      try {
        const res = await client.getSession(sessionId, { signal });
        if (!signal?.aborted && seq === loadSeqRef.current) {
          succeeded = true;
          const loaded = {
            state: res.session.currentState,
            revision: res.session.revision,
          };
          lastLoadedRef.current = loaded;
          currentStepRef.current = res.currentStep;
          setSession(res.session);
          setCurrentStep(res.currentStep);
          setAvailableTransitions(res.availableTransitions);
          setPendingPayment(res.pendingPayment);
          setQuoteSummary(res.quoteSummary ?? null);
          setLatestTelemetry((prev) => mergeHydratedTelemetry(prev, res.session));

          const pending = pendingSnapshotRef.current;
          pendingSnapshotRef.current = null;
          if (pending && isSnapshotNewerThanLoaded(pending, loaded)) {
            shouldReloadForSnapshot = true;
          }
        }
      } catch (err) {
        if (!signal?.aborted && !isAbortError(err) && seq === loadSeqRef.current) {
          streamErrorRef.current = false;
          actionErrorRef.current = false;
          setError(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        if (inFlightLoadRef.current === seq) {
          inFlightLoadRef.current = null;
        }
        if (!signal?.aborted && seq === loadSeqRef.current) {
          setIsLoading(false);
        }
      }

      if (shouldReloadForSnapshot && !signal?.aborted) {
        return loadSession(signal, loadOptions);
      }

      return succeeded;
    },
    [client, sessionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadSession(controller.signal);

    return () => {
      controller.abort();
    };
  }, [loadSession]);

  useEffect(() => {
    void reconnectSeq;

    if (activeSessionIdRef.current !== sessionId) {
      activeSessionIdRef.current = sessionId;
      lastLoadedRef.current = null;
      currentStepRef.current = null;
      pendingSnapshotRef.current = null;
      streamErrorRef.current = false;
      actionErrorRef.current = false;
      connectionStateRef.current = 'closed';
    }

    if (!sessionId || !stream) {
      connectionStateRef.current = 'closed';
      setConnectionState('closed');
      return;
    }

    const controller = new AbortController();

    const subscription = client.subscribeSession(sessionId, {
      signal: controller.signal,
      onStateChange: (state) => {
        if (controller.signal.aborted) {
          return;
        }
        connectionStateRef.current = state;
        setConnectionState(state);
        if (state === 'open' && streamErrorRef.current) {
          streamErrorRef.current = false;
          setError(null);
        }
      },
      onEvent: (event) => {
        if (controller.signal.aborted) {
          return;
        }
        setStreamEvents((prev) => [...prev, event]);
        if (event.type === 'session.snapshot' && event.data.session) {
          const snapshotSession = event.data.session as CheckoutSession;
          setSession(snapshotSession);
          if (snapshotSession.quoteSummary !== undefined) {
            setQuoteSummary(snapshotSession.quoteSummary);
          }
          setLatestTelemetry((prev) => mergeHydratedTelemetry(prev, snapshotSession, event.id));

          const incoming = {
            state: snapshotSession.currentState,
            revision: snapshotSession.revision,
          };
          if (inFlightLoadRef.current !== null) {
            pendingSnapshotRef.current = incoming;
          } else if (
            incoming.state !== lastLoadedRef.current?.state ||
            incoming.revision !== lastLoadedRef.current?.revision ||
            !currentStepRef.current
          ) {
            void loadSession(controller.signal, { preserveActionError: true });
          }
        } else if (event.type === 'session.telemetry') {
          setLatestTelemetry(event);
        } else if (
          event.type === 'session.transitioned' ||
          // A back-office tag changed `session.metadata` and the revision; read both again.
          event.type === 'session.metadata_updated' ||
          (event.type === 'payment.updated' &&
            (event.data.status === 'requires_action' || event.data.status === 'failed'))
        ) {
          void loadSession(controller.signal, { preserveActionError: true });
        }
        onEventRef.current?.(event);
      },
      onError: (err) => {
        if (!controller.signal.aborted) {
          streamErrorRef.current = true;
          actionErrorRef.current = false;
          setError(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });

    return () => {
      subscription.close();
      controller.abort();
    };
  }, [client, sessionId, stream, loadSession, reconnectSeq]);

  const dispatchEvent = useCallback(
    async (
      event: string,
      payload?: Record<string, unknown>,
      reqOptions?: RequestOptions,
    ): Promise<DispatchEventResponse> => {
      if (!sessionId) {
        throw new Error('Cannot dispatch event without an active sessionId.');
      }

      setIsTransitioning(true);
      streamErrorRef.current = false;
      actionErrorRef.current = false;
      setError(null);

      try {
        const res = await client.dispatchEvent(sessionId, { event, payload }, reqOptions);
        lastLoadedRef.current = {
          state: res.session.currentState,
          revision: res.session.revision,
        };
        currentStepRef.current = res.currentStep;
        setSession(res.session);
        setCurrentStep(res.currentStep);
        setAvailableTransitions(res.availableTransitions);
        setPendingPayment(null);
        return res;
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        await loadSession();
        if (
          !(normalized instanceof KinetikClientError) ||
          normalized.code !== 'PAYMENT_ACTION_REQUIRED'
        ) {
          streamErrorRef.current = false;
          actionErrorRef.current = true;
          setError(normalized);
        }
        throw normalized;
      } finally {
        setIsTransitioning(false);
      }
    },
    [client, sessionId, loadSession],
  );

  const confirmPayment = useCallback(
    async (reqOptions?: RequestOptions): Promise<GetSessionResponse> => {
      if (!sessionId) {
        throw new Error('Cannot confirm a payment without an active sessionId.');
      }

      setIsTransitioning(true);
      streamErrorRef.current = false;
      actionErrorRef.current = false;
      setError(null);

      try {
        const res = await client.confirmPayment(sessionId, reqOptions);
        lastLoadedRef.current = {
          state: res.session.currentState,
          revision: res.session.revision,
        };
        currentStepRef.current = res.currentStep;
        setSession(res.session);
        setCurrentStep(res.currentStep);
        setAvailableTransitions(res.availableTransitions);
        setPendingPayment(res.pendingPayment);
        setQuoteSummary(res.quoteSummary ?? null);
        setLatestTelemetry((prev) => mergeHydratedTelemetry(prev, res.session));
        return res;
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        await loadSession();
        streamErrorRef.current = false;
        actionErrorRef.current = true;
        setError(normalized);
        throw normalized;
      } finally {
        setIsTransitioning(false);
      }
    },
    [client, sessionId, loadSession],
  );

  const refetch = useCallback(async () => {
    const ok = await loadSession();
    if (ok && stream && sessionId && connectionStateRef.current === 'closed') {
      setReconnectSeq((prev) => prev + 1);
    }
  }, [loadSession, sessionId, stream]);

  const reconnect = useCallback(() => {
    setReconnectSeq((prev) => prev + 1);
  }, []);

  return {
    session,
    currentStep,
    availableTransitions,
    pendingPayment,
    quoteSummary,
    latestTelemetry,
    streamEvents,
    connectionState,
    isLoading,
    isTransitioning,
    error,
    dispatchEvent,
    confirmPayment,
    refetch,
    reconnect,
  };
}
