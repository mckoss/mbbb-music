// Stopping a build. The build queue runs each job inside `withAbort(signal, fn)`;
// every external tool the pipelines start (MuseScore, Audiveris, LilyPond,
// fluidsynth, lame) gets that signal, so Stop kills the running process, and the
// loops (each part, each AI page) call `throwIfStopped()` between steps. Steps
// that finished before the stop stay in the build cache, so the next build
// picks up from there.

import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

/** Thrown when an admin stops a build. */
export class BuildStopped extends Error {
  constructor() {
    super('Stopped');
    this.name = 'BuildStopped';
  }
}

/**
 * Run fn with this stop signal in effect for everything it awaits.
 *
 * @template T
 * @param {AbortSignal} signal
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withAbort(signal, fn) {
  return store.run(signal, fn);
}

/** The current build's stop signal (undefined outside a build). @returns {AbortSignal | undefined} */
export function abortSignal() {
  return store.getStore();
}

/** True when the current build has been stopped. */
export function stopped() {
  return Boolean(store.getStore()?.aborted);
}

/** Throw BuildStopped when the current build has been stopped. */
export function throwIfStopped() {
  if (stopped()) throw new BuildStopped();
}
