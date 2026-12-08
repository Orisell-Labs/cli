import type { ApiClient } from './api.js';
import { ApiError } from './errors.js';

/**
 * The server's event stream (server-sent events). It carries problems that only show up while a page
 * is rendered, and tells the tool when the development theme was removed.
 */

export interface ServerEvent {
  event: string;
  data: string;
}

const MAX_EVENT_BYTES = 256 * 1024;

/** An incremental parser for the text/event-stream format. */
export function eventParser(onEvent: (event: ServerEvent) => void): (chunk: string) => void {
  let buffer = '';
  let name = '';
  let data: string[] = [];
  let size = 0;
  return (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_EVENT_BYTES) buffer = '';
    for (;;) {
      const end = /\r\n|\n|\r(?!$)/.exec(buffer);
      if (!end) return;
      const line = buffer.slice(0, end.index);
      buffer = buffer.slice(end.index + end[0].length);
      if (line === '') {
        if (data.length > 0 || name !== '') onEvent({ event: name || 'message', data: data.join('\n') });
        name = '';
        data = [];
        size = 0;
        continue;
      }
      if (line.startsWith(':')) continue; // heartbeat
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') name = value;
      else if (field === 'data' && size + value.length <= MAX_EVENT_BYTES) {
        data.push(value);
        size += value.length;
      }
    }
  };
}

export interface FollowOptions {
  api: ApiClient;
  store: string;
  signal: AbortSignal;
  onEvent(event: ServerEvent): void;
  /** Called when the stream cannot be used any more and will not be retried. */
  onGiveUp?(error: Error): void;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Silence after which the stream is considered dead. */
  idleMs?: number;
}

const IDLE_MS = 90_000;

/** Reads events until the signal aborts, reconnecting with growing pauses. Never throws. */
export async function followEvents(options: FollowOptions): Promise<void> {
  let pause = 1000;
  while (!options.signal.aborted) {
    const started = Date.now();
    try {
      const response = await options.api.openEvents(options.store, options.signal);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('empty stream');
      // After a while the server asks for a new stream ("reconnect").
      let renew = false;
      const feed = eventParser((event) => {
        if (event.event === 'reconnect') renew = true;
        else options.onEvent(event);
      });
      const decoder = new TextDecoder();
      // A connection can die without a word (sleep, Wi-Fi change). The server sends heartbeats, so
      // a long silence means: connect again.
      let silence: NodeJS.Timeout | undefined;
      const watchSilence = () => {
        clearTimeout(silence);
        silence = setTimeout(() => void reader.cancel().catch(() => {}), options.idleMs ?? IDLE_MS);
        silence.unref();
      };
      try {
        watchSilence();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          watchSilence();
          feed(decoder.decode(value, { stream: true }));
          if (renew) break;
        }
      } finally {
        clearTimeout(silence);
        if (renew) await reader.cancel().catch(() => {});
      }
      if (renew) {
        pause = 1000;
        continue;
      }
    } catch (error) {
      if (options.signal.aborted) return;
      if (error instanceof ApiError && [401, 403, 404, 426].includes(error.status)) {
        options.onGiveUp?.(error);
        return;
      }
      // Anything else: try again. Lost connections are reported by the file sync, not here.
    }
    if (options.signal.aborted) return;
    if (Date.now() - started > 30_000) pause = 1000;
    await options.sleep(pause, options.signal);
    pause = Math.min(pause * 2, 30_000);
  }
}
