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

export interface Store<A> {
  readonly get: () => A
  readonly subscribe: (listener: () => void) => () => void
}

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
