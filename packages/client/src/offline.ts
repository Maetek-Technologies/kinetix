import type { KinetikClient } from './client';
import { KinetikClientError } from './errors';
import type { PublishTelemetryRequest } from './types';

export type QueuedCommandKind = 'transition' | 'telemetry';

export interface QueuedOperatorCommand {
  idempotencyKey: string;
  sessionId: string;
  kind: QueuedCommandKind;
  event?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
  lastError?: string;
}

export interface OfflineQueueBridge {
  enqueue(command: QueuedOperatorCommand): Promise<QueuedOperatorCommand>;
  list(): Promise<QueuedOperatorCommand[]>;
  ack(idempotencyKey: string): Promise<boolean>;
  recordAttempt(idempotencyKey: string, lastError?: string): Promise<QueuedOperatorCommand | null>;
  clear(): Promise<number>;
}

export interface OfflineCommandQueue extends OfflineQueueBridge {}

export type TauriInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface QueueRecoveryNotice {
  recoveredAtMs: number;
  backupPath: string | null;
  reason: string;
}

export interface QueueStatus {
  persistent: boolean;
  recoveryNotice: QueueRecoveryNotice | null;
}

export interface TauriOfflineQueueBridge extends OfflineQueueBridge {
  getQueueStatus(): Promise<QueueStatus>;
}

export function isTauriRuntime(): boolean {
  return typeof window === 'object' && window !== null && '__TAURI_INTERNALS__' in window;
}

export function createTauriOfflineQueueBridge(invoke: TauriInvokeFn): TauriOfflineQueueBridge {
  return {
    enqueue: (command) =>
      invoke<QueuedOperatorCommand>('plugin:kinetik|enqueue_command', { command }),
    list: () => invoke<QueuedOperatorCommand[]>('plugin:kinetik|list_commands'),
    ack: (idempotencyKey) => invoke<boolean>('plugin:kinetik|ack_command', { idempotencyKey }),
    recordAttempt: (idempotencyKey, lastError) =>
      invoke<QueuedOperatorCommand | null>('plugin:kinetik|record_command_attempt', {
        idempotencyKey,
        lastError: lastError ?? null,
      }),
    clear: () => invoke<number>('plugin:kinetik|clear_commands'),
    getQueueStatus: () => invoke<QueueStatus>('plugin:kinetik|get_queue_status'),
  };
}

export interface DroppedOfflineCommand {
  command: QueuedOperatorCommand;
  code: string;
  message: string;
}

export interface FlushResult {
  flushed: number;
  flushedCommands: QueuedOperatorCommand[];
  remaining: number;
  dropped: DroppedOfflineCommand[];
  error?: string;
}

export interface FlushOfflineQueueOptions {
  dropSessionOnPermanentError?: boolean;
}

export type OfflineSyncErrorKind = 'permanent' | 'transient';

const PERMANENT_HTTP_STATUSES = new Set([400, 403, 404, 422]);
const TRANSIENT_CONFLICT_CODES = new Set([
  'TRANSITION_IN_PROGRESS',
  'REQUEST_IN_PROGRESS',
  'SESSION_CONFLICT',
]);
const NON_KINETIK_ERROR_CODES = new Set(['INVALID_RESPONSE', 'REQUEST_FAILED']);

export function isWaitNotElapsedError(error: unknown): error is KinetikClientError {
  return (
    error instanceof KinetikClientError &&
    error.status === 422 &&
    error.code === 'NO_SHOW_WAIT_NOT_ELAPSED'
  );
}

export function classifyOfflineSyncError(error: unknown): OfflineSyncErrorKind {
  if (!(error instanceof KinetikClientError)) {
    return 'transient';
  }

  if (NON_KINETIK_ERROR_CODES.has(error.code)) {
    return 'transient';
  }

  if (PERMANENT_HTTP_STATUSES.has(error.status)) {
    return 'permanent';
  }

  if (error.status === 409) {
    return TRANSIENT_CONFLICT_CODES.has(error.code) ? 'transient' : 'permanent';
  }

  return 'transient';
}

export function generateIdempotencyKey(): string {
  const globalCrypto = globalThis.crypto;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return globalCrypto.randomUUID();
  }
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function cloneCommand(command: QueuedOperatorCommand): QueuedOperatorCommand {
  return {
    ...command,
    payload: { ...command.payload },
  };
}

export function createOfflineCommandQueue(bridge?: OfflineQueueBridge): OfflineCommandQueue {
  if (bridge) {
    return {
      enqueue: (command) => bridge.enqueue(command),
      list: () => bridge.list(),
      ack: (idempotencyKey) => bridge.ack(idempotencyKey),
      recordAttempt: (idempotencyKey, lastError) => bridge.recordAttempt(idempotencyKey, lastError),
      clear: () => bridge.clear(),
    };
  }

  let items: QueuedOperatorCommand[] = [];

  return {
    enqueue: async (command) => {
      const existing = items.find((entry) => entry.idempotencyKey === command.idempotencyKey);
      if (existing) {
        return cloneCommand(existing);
      }
      const copy = cloneCommand(command);
      items = [...items, copy];
      return cloneCommand(copy);
    },
    list: async () => items.map(cloneCommand),
    ack: async (idempotencyKey) => {
      const before = items.length;
      items = items.filter((entry) => entry.idempotencyKey !== idempotencyKey);
      return items.length !== before;
    },
    recordAttempt: async (idempotencyKey, lastError) => {
      let updated: QueuedOperatorCommand | null = null;
      items = items.map((entry) => {
        if (entry.idempotencyKey !== idempotencyKey) {
          return entry;
        }
        const { lastError: _prev, ...base } = entry;
        const next: QueuedOperatorCommand = {
          ...base,
          payload: { ...entry.payload },
          attempts: entry.attempts + 1,
          ...(lastError !== undefined ? { lastError } : {}),
        };
        updated = cloneCommand(next);
        return next;
      });
      return updated;
    },
    clear: async () => {
      const count = items.length;
      items = [];
      return count;
    },
  };
}

export async function flushOfflineQueue(
  queue: OfflineCommandQueue,
  client: KinetikClient,
  options?: FlushOfflineQueueOptions,
): Promise<FlushResult> {
  const dropSessionOnPermanentError = options?.dropSessionOnPermanentError ?? true;
  const pending = await queue.list();
  const flushedCommands: QueuedOperatorCommand[] = [];
  const dropped: DroppedOfflineCommand[] = [];
  const droppedSessions = new Map<string, { code: string; message: string }>();
  let flushed = 0;

  for (const command of pending) {
    const sessionDropReason = droppedSessions.get(command.sessionId);
    if (sessionDropReason) {
      await queue.ack(command.idempotencyKey);
      dropped.push({
        command,
        code: sessionDropReason.code,
        message: sessionDropReason.message,
      });
      continue;
    }

    try {
      if (command.kind === 'transition') {
        if (!command.event) {
          await queue.ack(command.idempotencyKey);
          dropped.push({
            command,
            code: 'MISSING_EVENT',
            message: 'Queued transition command is missing event name',
          });
          continue;
        }
        await client.dispatchEvent(
          command.sessionId,
          {
            event: command.event,
            payload: command.payload,
            clientTimestamp: command.createdAt,
          },
          { idempotencyKey: command.idempotencyKey },
        );
      } else {
        await client.publishTelemetry(
          command.sessionId,
          {
            ...(command.payload as unknown as PublishTelemetryRequest),
            clientTimestamp: command.createdAt,
          },
          { idempotencyKey: command.idempotencyKey },
        );
      }
      await queue.ack(command.idempotencyKey);
      flushed += 1;
      flushedCommands.push(cloneCommand(command));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      if (isWaitNotElapsedError(err)) {
        // A refused no-show is never retried automatically: re-sending it on a
        // later sync would fire it minutes after the operator was told "no" and
        // charge a customer who has since turned up. Drop this one step and
        // report it; later transitions and telemetry of the session still flow.
        await queue.ack(command.idempotencyKey);
        dropped.push({ command, code: err.code, message });
        continue;
      }

      const classification = classifyOfflineSyncError(err);

      if (classification === 'permanent') {
        const code = err instanceof KinetikClientError ? err.code : 'PERMANENT_ERROR';
        await queue.ack(command.idempotencyKey);
        dropped.push({ command, code, message });
        if (dropSessionOnPermanentError && command.kind === 'transition') {
          droppedSessions.set(command.sessionId, { code, message });
        }
        continue;
      }

      if (typeof queue.recordAttempt === 'function') {
        await queue.recordAttempt(command.idempotencyKey, message);
      }
      const remaining = (await queue.list()).length;
      return {
        flushed,
        flushedCommands,
        remaining,
        dropped,
        error: message,
      };
    }
  }

  return {
    flushed,
    flushedCommands,
    remaining: (await queue.list()).length,
    dropped,
  };
}
