import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks';
import type { ExportMessage } from './production-sheet';

export type PreparedExportState<Message> = {
  phase: 'idle' | 'preparing' | 'ready' | 'downloading' | 'failed';
  attempt: number;
  message: Message | null;
  progress: Message | null;
  completed: number;
};

export type PreparedExportEvent<Message> =
  | { type: 'invalidated'; attempt: number; message?: Message }
  | { type: 'preparation-started'; attempt: number; label: Message }
  | { type: 'preparation-progress'; attempt: number; label: Message; completed?: number }
  | { type: 'prepared'; attempt: number }
  | { type: 'download-started'; attempt: number; label?: Message }
  | { type: 'download-finished'; attempt: number };

export function initialPreparedExportState<Message>(): PreparedExportState<Message> {
  return { phase: 'idle', attempt: 0, message: null, progress: null, completed: 0 };
}

export function preparedExportReducer<Message>(
  state: PreparedExportState<Message>,
  event: PreparedExportEvent<Message>,
): PreparedExportState<Message> {
  if (event.attempt < state.attempt) return state;
  if (event.type === 'invalidated')
    return {
      ...initialPreparedExportState<Message>(),
      attempt: event.attempt,
      phase: event.message ? 'failed' : 'idle',
      message: event.message ?? null,
    };
  if (event.type === 'preparation-started')
    return {
      ...initialPreparedExportState<Message>(),
      phase: 'preparing',
      attempt: event.attempt,
      progress: event.label,
    };
  if (event.attempt !== state.attempt) return state;
  switch (event.type) {
    case 'preparation-progress':
      if (state.phase !== 'preparing' && state.phase !== 'downloading') return state;
      return { ...state, progress: event.label, completed: event.completed ?? state.completed };
    case 'prepared':
      return state.phase === 'preparing' ? { ...state, phase: 'ready', progress: null } : state;
    case 'download-started':
      return state.phase === 'ready'
        ? { ...state, phase: 'downloading', progress: event.label ?? null, message: null }
        : state;
    case 'download-finished':
      return state.phase === 'downloading' ? { ...state, phase: 'ready', progress: null } : state;
  }
}

type ExportResult = { expiresAt: number; dispose(): void };

type ExportWork = {
  signal: AbortSignal;
  isCurrent(): boolean;
  report(label: ExportMessage, completed?: number): void;
};

export function usePreparedExport<Result extends ExportResult>({
  identity,
  orderChanged,
  expired,
  describeError,
  deny,
}: {
  identity: string;
  orderChanged?(): ExportMessage | undefined;
  expired: ExportMessage;
  describeError(error: unknown): ExportMessage | undefined;
  deny(error: unknown): void;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const [flow, dispatch] = useReducer<
    PreparedExportState<ExportMessage>,
    PreparedExportEvent<ExportMessage>,
    undefined
  >(preparedExportReducer, undefined, () => initialPreparedExportState<ExportMessage>());
  const attempt = useRef(0);
  const busyClaim = useRef(false);
  const request = useRef<AbortController | null>(null);
  const retained = useRef<Result | null>(null);
  const activeIdentity = useRef(identity);
  activeIdentity.current = identity;

  function clear(message?: ExportMessage) {
    request.current?.abort();
    request.current = null;
    retained.current?.dispose();
    retained.current = null;
    setResult(null);
    busyClaim.current = false;
    dispatch({ type: 'invalidated', attempt: ++attempt.current, ...(message ? { message } : {}) });
  }

  useLayoutEffect(() => {
    clear(orderChanged?.());
    return clear;
  }, [identity]);
  useEffect(() => {
    if (!result || !Number.isFinite(result.expiresAt)) return;
    const timer = setTimeout(
      () => {
        if (retained.current === result) clear(expired);
      },
      Math.max(0, Math.min(result.expiresAt - Date.now(), 2_147_483_647)),
    );
    return () => clearTimeout(timer);
  }, [result]);

  async function run(
    controller: AbortController,
    failure: ExportMessage,
    work: (context: ExportWork) => Promise<void>,
  ) {
    busyClaim.current = true;
    const currentAttempt = attempt.current;
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && request.current === controller;
    const report: ExportWork['report'] = (label, completed) => {
      if (isCurrent()) dispatch({ type: 'preparation-progress', attempt: currentAttempt, label, completed });
    };
    try {
      await work({ signal, isCurrent, report });
    } catch (error) {
      if (isCurrent()) {
        clear(describeError(error) ?? failure);
        deny(error);
      }
    } finally {
      if (request.current === controller) {
        busyClaim.current = false;
        dispatch({ type: 'download-finished', attempt: currentAttempt });
      }
    }
  }

  async function prepare(
    label: ExportMessage,
    failure: ExportMessage,
    load: (context: ExportWork) => Promise<Result>,
    validate?: (prepared: Result) => void,
  ) {
    if (busyClaim.current) return;
    clear();
    const controller = new AbortController();
    request.current = controller;
    const currentAttempt = attempt.current;
    dispatch({ type: 'preparation-started', attempt: currentAttempt, label });
    await run(controller, failure, async (context) => {
      const prepared = await load(context);
      if (!context.isCurrent() || identity !== activeIdentity.current) {
        prepared.dispose();
        return;
      }
      try {
        validate?.(prepared);
      } catch (error) {
        prepared.dispose();
        throw error;
      }
      retained.current = prepared;
      setResult(prepared);
      dispatch({ type: 'prepared', attempt: currentAttempt });
    });
  }

  async function download(
    label: ExportMessage,
    failure: ExportMessage,
    save: (prepared: Result, context: ExportWork) => Promise<void>,
  ) {
    const prepared = retained.current;
    const controller = request.current;
    if (!prepared || !controller || busyClaim.current) return;
    dispatch({ type: 'download-started', attempt: attempt.current, label });
    await run(controller, failure, (context) => save(prepared, context));
  }

  const busy = flow.phase === 'preparing' || flow.phase === 'downloading';
  return { result, busy, progress: flow.progress, message: flow.message, clear, prepare, download };
}
