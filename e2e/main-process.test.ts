import { describe, expect, it } from "bun:test"
import vm from "node:vm"
import type { ElectronApplication } from "@playwright/test"
import { readFromMain, readOnce, startOnce } from "./main-process.ts"
import { inGuest } from "./webview-guests.ts"

const LOST = "Resulting promise was garbage collected"

/** Evaluates as Playwright does, from the function's source text, over a copy of the argument, and loses the result of each call `lose` names after the call has run. */
function appThatLoses(electron: unknown, lose: (call: number) => boolean) {
  let calls = 0
  const evaluate = async (fn: (...args: never[]) => unknown, arg: unknown) => {
    const call = ++calls
    const run = vm.runInThisContext(`(${String(fn)})`) as (
      electron: unknown,
      arg: unknown,
    ) => unknown
    const result = structuredClone(await run(electron, structuredClone(arg)))
    if (lose(call)) throw new Error(`electronApplication.evaluate: ${LOST}`)
    return result
  }
  return { app: { evaluate } as unknown as ElectronApplication, calls: () => calls }
}

let keys = 0
const freshKey = () => `mainProcessTest${keys++}`
const failureOf = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "returned",
    (err: unknown) => String(err),
  )
const ran = (key: string) => (Reflect.get(globalThis, key) as number | undefined) ?? 0

const count = (_electron: unknown, key: string) => {
  const runs = ((Reflect.get(globalThis, key) as number | undefined) ?? 0) + 1
  Reflect.set(globalThis, key, runs)
  return runs
}

describe("readFromMain", () => {
  it("runs the callback once when the first step's result is lost twice and the second's twice", async () => {
    const key = freshKey()
    const { app, calls } = appThatLoses({}, (call) => call <= 2 || call === 4 || call === 5)
    expect(await readFromMain(app, count, key)).toBe(1)
    expect({ ran: ran(key), calls: calls() }).toEqual({ ran: 1, calls: 6 })
  })

  it("runs the callback once when every result is lost, and gives up with the lost result", async () => {
    const key = freshKey()
    const { app } = appThatLoses({}, () => true)
    expect(await failureOf(readFromMain(app, count, key))).toContain(LOST)
    expect(ran(key)).toBe(1)
  })

  it("runs the callback once when only the second step's results are lost, and gives up with the lost result", async () => {
    const key = freshKey()
    const { app } = appThatLoses({}, (call) => call > 1)
    expect(await failureOf(readFromMain(app, count, key))).toContain(LOST)
    expect(ran(key)).toBe(1)
  })

  it("throws what the callback throws, with the callback run once", async () => {
    const key = freshKey()
    const { app } = appThatLoses({}, (call) => call === 1)
    const refuses = (_electron: unknown, counted: string) => {
      Reflect.set(globalThis, counted, ((Reflect.get(globalThis, counted) as number) ?? 0) + 1)
      throw new Error("no window")
    }
    expect(await failureOf(readFromMain(app, refuses, key))).toContain("no window")
    expect(ran(key)).toBe(1)
  })

  it("waits for a callback that returns a promise, and gives it main's module and the argument", async () => {
    const { app } = appThatLoses({ name: "electron" }, (call) => call === 2)
    const late = async (electron: unknown, arg: { list: Array<number | undefined> }) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5)
      })
      return { named: (electron as { name: string }).name, list: arg.list }
    }
    expect(await readFromMain(app, late, { list: [1, undefined] })).toEqual({
      named: "electron",
      list: [1, undefined],
    })
  })

  it("keeps the calls of concurrent reads apart", async () => {
    const { app } = appThatLoses({}, (call) => call % 3 === 0)
    const [first, second] = await Promise.all([
      readFromMain(app, (_electron, arg: string) => `read ${arg}`, "first"),
      readFromMain(app, (_electron, arg: string) => `read ${arg}`, "second"),
    ])
    expect([first, second]).toEqual(["read first", "read second"])
  })
})

describe("inGuest", () => {
  it("runs its script in the guest once, whichever of its results are lost", async () => {
    const key = freshKey()
    const guest = {
      getType: () => "webview",
      getURL: () => "http://localhost:1/page",
      executeJavaScript: (code: string) => {
        Reflect.set(globalThis, key, ran(key) + 1)
        return Promise.resolve(`ran ${code}`)
      },
    }
    const lost = new Set([3, 4, 6, 7])
    const { app } = appThatLoses({ webContents: { getAllWebContents: () => [guest] } }, (call) =>
      lost.has(call),
    )
    expect(await inGuest(app, /localhost/, "window.open()")).toBe("ran window.open()")
    expect(ran(key)).toBe(1)
  })
})

describe("startOnce and readOnce", () => {
  type Store = Map<string, Promise<unknown>>
  const call = (id: string, fn: (...args: never[]) => unknown, arg: unknown) => ({
    id,
    source: String(fn),
    arg,
  })
  const startCount = (store: Store, key: string, id = "call") =>
    startOnce({}, call(id, count, key), store)

  it("runs the callback once for two starts of one id", async () => {
    const key = freshKey()
    const store: Store = new Map()
    startCount(store, key)
    startCount(store, key)
    await readOnce({}, "call", store)
    expect(ran(key)).toBe(1)
  })

  it("runs the callback of each id", async () => {
    const key = freshKey()
    const store: Store = new Map()
    startCount(store, key, "first")
    startCount(store, key, "second")
    expect([await readOnce({}, "first", store), await readOnce({}, "second", store)]).toEqual([
      1, 2,
    ])
  })

  it("reads the same value again and again, without running the callback again", async () => {
    const key = freshKey()
    const store: Store = new Map()
    startCount(store, key)
    const reads = [
      await readOnce({}, "call", store),
      await readOnce({}, "call", store),
      await readOnce({}, "call", store),
    ]
    expect({ reads, ran: ran(key) }).toEqual({ reads: [1, 1, 1], ran: 1 })
  })

  it("throws the callback's error at each read, and leaves none unhandled while nobody reads", async () => {
    const store: Store = new Map()
    const unhandled: unknown[] = []
    const hear = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", hear)
    try {
      const refuse = () => {
        throw new Error("no window")
      }
      startOnce({}, call("call", refuse, undefined), store)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      })
      expect(unhandled).toEqual([])
      expect(await failureOf(readOnce({}, "call", store))).toContain("no window")
      expect(await failureOf(readOnce({}, "call", store))).toContain("no window")
    } finally {
      process.off("unhandledRejection", hear)
    }
  })

  it("throws for a call that was never started", () => {
    expect(() => readOnce({}, "call", new Map())).toThrow("never started the call call")
  })
})
