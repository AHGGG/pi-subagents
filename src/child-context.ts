import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marks resource loading/session construction performed for a subagent. This is
 * async-context-local so concurrent top-level extension work is unaffected.
 */
const contextKey = Symbol.for("pi-subagents:child-context:v1");
const shared = globalThis as typeof globalThis & { [contextKey]?: AsyncLocalStorage<boolean> };
const childSessionContext = shared[contextKey] ?? new AsyncLocalStorage<boolean>();
shared[contextKey] = childSessionContext;

export function inChildSessionContext(): boolean {
  return childSessionContext.getStore() === true;
}

export function runInChildSessionContext<T>(fn: () => Promise<T>): Promise<T> {
  return childSessionContext.run(true, fn);
}
