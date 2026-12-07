/**
 * What the window keeps for React to read (`useSyncExternalStore`): a
 * value, and the listeners told of each change to it. Each of the window's
 * stores is one of these.
 */

/** Listeners, each called after each change until the function `add` gave for it is called. */
export interface Listeners {
  readonly add: (listener: () => void) => () => void
  readonly notify: () => void
}

export function makeListeners(): Listeners {
  const listeners = new Set<() => void>()
  return {
    add: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify: () => {
      for (const listener of listeners) listener()
    },
  }
}

/** What the window keeps now, for React to read (`useSyncExternalStore`). */
export interface Store<A> {
  readonly get: () => A
  /** Calls `listener` after each change, until the function it returns is called. */
  readonly subscribe: (listener: () => void) => () => void
}

/** A store of `initial` until `set` is called. */
export function makeStore<A>(initial: A): Store<A> & { readonly set: (next: A) => void } {
  let value = initial
  const listeners = makeListeners()
  return {
    get: () => value,
    subscribe: listeners.add,
    set: (next) => {
      value = next
      listeners.notify()
    },
  }
}
