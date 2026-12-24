import { drainMicrotasks } from "bun:jsc"
import { jest } from "bun:test"

const EVERYTHING = { subtree: true, childList: true, characterData: true, attributes: true }
const MOST_QUEUED = 10_000
const ASKS_OUTSIDE = ["WebSocket", "Worker", "XMLHttpRequest", "fetch"]

const NOT_WAITED_FOR =
  "The page's clock waits for no answer from outside, so the page can be read before it shows one. Give the page a fake that answers at once."
const REACHED_FROM_OUTSIDE =
  "Something other than a timer or queued work reached the page, such as a file's answer, or React if it loaded before the page's clock started."

export interface PageClock {
  readonly during: <A>(page: () => Promise<A>) => Promise<A>
  readonly stop: () => void
}

export function startPageClock(): PageClock {
  const { setImmediate: ownImmediate } = globalThis
  const queued = new Map<object, () => void>()
  const outside = new Set<string>()
  let current: object | undefined
  let asked = 0
  let changed = 0

  const own = new Map<string, unknown>()
  const replace = (name: string, by: unknown) => {
    own.set(name, Reflect.get(globalThis, name))
    Reflect.set(globalThis, name, by)
  }
  replace("setImmediate", (run: (...args: unknown[]) => void, ...args: unknown[]) => {
    const handle = {}
    queued.set(handle, () => run(...args))
    asked++
    return handle
  })
  replace("clearImmediate", (handle: object) => queued.delete(handle))
  for (const name of ASKS_OUTSIDE)
    replace(name, function () {
      const used = `The page used ${name}.`
      outside.add(used)
      throw new Error(`${used} ${NOT_WAITED_FOR}`)
    })
  jest.useFakeTimers()
  const changes = new MutationObserver(() => void changed++)
  changes.observe(globalThis.document, EVERYTHING)

  const doneSoFar = () => `${asked} ${changed} ${jest.getTimerCount()}`
  const runQueued = () => {
    let ran = 0
    drainMicrotasks()
    for (const [handle, run] of queued) {
      if (++ran > MOST_QUEUED) throw new Error("The page queues work without end.")
      queued.delete(handle)
      run()
      drainMicrotasks()
    }
  }
  return {
    during: (page) => {
      const mine = {}
      let atRest: string | undefined
      const turn = () => {
        if (current !== mine) return
        ownImmediate(turn)
        if (atRest !== undefined && atRest !== doneSoFar()) outside.add(REACHED_FROM_OUTSIDE)
        if (queued.size === 0) jest.advanceTimersToNextTimer()
        runQueued()
        if (current === mine) atRest = doneSoFar()
      }
      current = mine
      outside.clear()
      ownImmediate(turn)
      return page().finally(() => {
        if (current === mine) current = undefined
        if (outside.size > 0) throw new Error([...outside, NOT_WAITED_FOR].join(" "))
      })
    },
    stop: () => {
      current = undefined
      changes.disconnect()
      jest.useRealTimers()
      for (const [name, was] of own) Reflect.set(globalThis, name, was)
    },
  }
}
