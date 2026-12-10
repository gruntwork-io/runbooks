/** Playwright's call can lose its result to garbage collection after launch: https://github.com/microsoft/playwright/issues/33737 */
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

/**
 * Read a value from the main process, retrying when the result is lost.
 * Only for callbacks that change nothing, since a retry runs them again.
 */
export async function readFromMain<R, Arg>(
  app: ElectronApplication,
  fn: Parameters<typeof app.evaluate<R, Arg>>[0],
  arg: Arg,
): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await app.evaluate(fn, arg)
    } catch (err) {
      if (!isLostResult(err) || attempt === MAX_READ_ATTEMPTS) throw err
    }
  }
}

function isLostResult(err: unknown): boolean {
  return err instanceof Error && err.message.includes("Resulting promise was garbage collected")
}
