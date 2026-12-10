/** Playwright's call can lose its result to garbage collection after launch: https://github.com/microsoft/playwright/issues/33737 */
import { randomUUID } from "node:crypto"
import type { ElectronApplication } from "@playwright/test"

// Each lost result needs a garbage collection in a sub-millisecond window, so a second in a row is already rare.
const MAX_READ_ATTEMPTS = 5

/** A lost result is ignored: the callback has already run by then and returns nothing. */
export async function runInMain<Arg>(
  app: ElectronApplication,
  fn: Parameters<typeof app.evaluate<void, Arg>>[0],
  arg: Arg,
): Promise<void> {
  try {
    await app.evaluate(fn, arg)
  } catch (err) {
    if (!isLostResult(err)) throw err
  }
}

/** Since Electron 43 a frameless Linux window under Xvfb has a 4px border, so outerWidth reads larger. */
export async function resizeMainWindow(
  app: ElectronApplication,
  width: number,
  height: number,
): Promise<void> {
  await runInMain(
    app,
    ({ BrowserWindow }, size) => {
      const [win] = BrowserWindow.getAllWindows()
      if (!win) throw new Error("no window to resize")
      win.setSize(size.width, size.height)
    },
    { width, height },
  )
}

type Calls = Map<string, Promise<unknown>>

interface Start {
  readonly id: string
  readonly source: string
  readonly arg: unknown
}

let calledSoFar = 0

/**
 * Read a value from the main process. `fn` runs there once, however many times a lost result makes
 * this retry: the first step starts it under the call's id and returns nothing, the second reads its
 * outcome from the store.
 */
export async function readFromMain<R, Arg>(
  app: ElectronApplication,
  fn: Exclude<Parameters<typeof app.evaluate<R, Arg>>[0], string>,
  arg: Arg,
): Promise<R> {
  const id = `${calledSoFar++}-${randomUUID()}`
  await retryLost(() => app.evaluate(startOnce, { id, source: String(fn), arg }))
  return (await retryLost(() => app.evaluate(readOnce, id))) as R
}

// Playwright sends these two to main as source text, so each names nothing outside itself.

/** Starts the call `id` unless the store has it, from the source of the function Playwright would have run. */
export function startOnce(electron: unknown, { id, source, arg }: Start, store?: Calls): void {
  let calls = store ?? (Reflect.get(globalThis, "runbooksE2eCalls") as Calls | undefined)
  if (calls === undefined) {
    calls = new Map()
    Reflect.set(globalThis, "runbooksE2eCalls", calls)
  }
  if (calls.has(id)) return
  const started = Promise.resolve().then(() => {
    const vm = process.getBuiltinModule("node:vm")
    const run = vm.runInThisContext(`(${source})`) as (electron: unknown, arg: unknown) => unknown
    return run(electron, arg)
  })
  started.catch(() => undefined)
  calls.set(id, started)
}

/** What the call `id` returns or throws, as often as it is asked. */
export function readOnce(_electron: unknown, id: string, store?: Calls): Promise<unknown> {
  const calls = store ?? (Reflect.get(globalThis, "runbooksE2eCalls") as Calls | undefined)
  const started = calls?.get(id)
  if (started === undefined) throw new Error(`Main never started the call ${id}.`)
  return started
}

async function retryLost<T>(attempt: () => Promise<T>): Promise<T> {
  for (let attempts = 1; ; attempts++) {
    try {
      return await attempt()
    } catch (err) {
      if (!isLostResult(err) || attempts === MAX_READ_ATTEMPTS) throw err
    }
  }
}

function isLostResult(err: unknown): boolean {
  return err instanceof Error && err.message.includes("Resulting promise was garbage collected")
}
