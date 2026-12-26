import nodeModule from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import base from "../e2e/playwright.config.ts"

const E2E = path.join(import.meta.dirname, "..", "e2e")
const WALK = pathToFileURL(path.join(E2E, "map", "walk.ts")).href
const UNTIL = JSON.stringify(process.env.UNTIL)

/** Three wrong steps, each waiting its 15 seconds out, would take up most of a fault's time. */
const CHANGES: ReadonlyArray<readonly [RegExp, string]> = [
  [/const WITHIN = 15_?000\b/u, "const WITHIN = 6000"],
  [
    /wrongSteps === MOST_WRONG/u,
    `wrongSteps > 0 && at > leg.steps.findIndex(({ id }) => id === ${UNTIL})`,
  ],
]
nodeModule.registerHooks({
  load(url, context, next) {
    const got = next(url, context)
    if (url.split("?")[0] !== WALK) return got
    let source = String(got.source)
    for (const [from, to] of CHANGES) {
      if (source.split(from).length !== 2) throw new Error(`walk.ts has no one ${from}`)
      source = source.replace(from, () => to)
    }
    return { ...got, source }
  },
})

export default {
  ...base,
  testDir: E2E,
  globalSetup: path.join(E2E, "x-server.ts"),
  // e2e's own limit is as long as the longest wait in its specs.
  timeout: 90_000,
  retries: 0,
  reporter: [["list"], ["./reporter.ts"]],
}
