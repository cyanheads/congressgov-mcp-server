/**
 * @fileoverview The abort reasons a caller's signal can carry, and a `fetch`
 * that honors its signal the way the platform's does. A service must treat a
 * signal that aborted for any of these reasons as a cancelled call.
 * @module tests/helpers/abort-reasons
 */

/** What `fetch` takes as its first argument. */
export type FetchInput = Parameters<typeof fetch>[0];

/** A `TypeError` subclass, as a library's own cancellation error can be. */
class CancelledTypeError extends TypeError {
  override name = 'CancelledTypeError';
}

/**
 * Each reason a signal can abort with: `throwIfAborted()` rethrows the reason
 * itself, so a `TypeError` (or subclass) reason is indistinguishable from the
 * `TypeError` a non-signal receiver raises.
 */
export const ABORT_REASONS = [
  ['a TypeError', () => new TypeError('boom')],
  ['a TypeError subclass', () => new CancelledTypeError('boom')],
  ['a DOMException', () => new DOMException('The caller went away.', 'AbortError')],
  ['a string', () => 'stop'],
  ['no reason', () => undefined],
] as const satisfies ReadonlyArray<readonly [string, () => unknown]>;

/** Signals that have not aborted, in the forms a caller's can take: a call under any of them answers. */
export const LIVE_SIGNALS: ReadonlyArray<readonly [string, () => AbortSignal]> = [
  ['a signal that has not aborted', () => new AbortController().signal],
  ['an unfired AbortSignal.timeout()', () => AbortSignal.timeout(60_000)],
  [
    'an unaborted AbortSignal.any()',
    () => AbortSignal.any([new AbortController().signal, AbortSignal.timeout(60_000)]),
  ],
];

/** A native signal already aborted with `reason` (`undefined` aborts with the default `AbortError`). */
export function abortedWith(reason: unknown): AbortSignal {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
}

/**
 * Wrap a responder so a request sent under an already-aborted signal settles
 * as the platform `fetch` settles it: rejected with the signal's reason, the
 * responder never asked.
 */
export function signalAwareFetch<T, U = FetchInput>(
  respond: (url: U, init?: RequestInit) => T | Promise<T>,
) {
  return (url: U, init?: RequestInit): Promise<T> => {
    const signal = init?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return Promise.resolve(respond(url, init));
  };
}
