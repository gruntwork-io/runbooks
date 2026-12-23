export interface Listeners<A = void> {
  readonly add: (listener: (told: A) => void) => () => void
  readonly notify: (told: A) => void
}

export function makeListeners<A = void>(): Listeners<A> {
  const listeners = new Set<(told: A) => void>()
  return {
    add: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify: (told) => {
      for (const listener of listeners) listener(told)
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
