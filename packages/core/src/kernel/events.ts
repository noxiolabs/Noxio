/**
 * @file events.ts
 * @description The core event bus. Core modules publish status here instead of
 * talking to a window, so any client (the Electron app, a headless server, a
 * plugin) can listen. The Electron app forwards every event to the renderer.
 *
 * Per-request output (chat tokens, install progress) does not go on the bus:
 * those functions take an {@link Emit} callback owned by the caller, so two
 * clients streaming at once never see each other's tokens.
 */

/** Payloads of the events the core publishes on the bus. */
export interface CoreEventMap {
  'service-status': { service: string; status: string; pid?: number | null; [extra: string]: unknown };
  'vram-update': { [field: string]: unknown };
  'mode-ready': string;
}

export type CoreEventName = keyof CoreEventMap;

/** A per-request output channel, e.g. `emit('stream-token', text)`. */
export type Emit = (channel: string, ...args: unknown[]) => void;

/** An Emit that drops everything, for callers that don't need output. */
export const noopEmit: Emit = () => {};

type Listener<P> = (payload: P) => void;
type AnyListener = (channel: string, payload: unknown) => void;

export class EventBus {
  private listeners = new Map<string, Set<Listener<any>>>();
  private anyListeners = new Set<AnyListener>();

  /** Publishes an event. A listener that throws never breaks the publisher. */
  emit<K extends CoreEventName>(channel: K, payload: CoreEventMap[K]): void {
    for (const fn of this.listeners.get(channel) ?? []) safeCall(() => fn(payload), channel);
    for (const fn of this.anyListeners) safeCall(() => fn(channel, payload), channel);
  }

  /** Listens to one event. Returns a function that removes the listener. */
  on<K extends CoreEventName>(channel: K, fn: Listener<CoreEventMap[K]>): () => void {
    let set = this.listeners.get(channel);
    if (!set) this.listeners.set(channel, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  /** Listens to every event. Returns a function that removes the listener. */
  onAny(fn: AnyListener): () => void {
    this.anyListeners.add(fn);
    return () => this.anyListeners.delete(fn);
  }
}

function safeCall(fn: () => void, channel: string): void {
  try {
    fn();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[events] listener for '${channel}' threw:`, err);
  }
}

/** The process-wide bus. */
export const events = new EventBus();
