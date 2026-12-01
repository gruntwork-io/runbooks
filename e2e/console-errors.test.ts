import { describe, expect, it } from "bun:test"
import { createRequire } from "node:module"
import { CONSOLE_ERRORS_OPTION, type LoggedError, namedIn, verdictOf } from "./console-errors.ts"
import type { test as e2e } from "./fixtures.ts"

/** Chromium's console error for an inline script the policy refuses, from Electron 45's pieces of it. */
const refused: LoggedError = {
  kind: "console",
  text: "Executing inline script violates the following Content Security Policy directive 'script-src 'self''. Either the 'unsafe-inline' keyword, a hash ('sha256-...'), or a nonce ('nonce-...') is required to enable inline execution. Note that 'script-src-elem' was not explicitly set, so 'script-src' is used as a fallback. The action has been blocked.",
  url: "runbooks-app://window/index.html",
  page: "runbooks-app://window/index.html",
}
const thrown: LoggedError = {
  kind: "uncaught",
  text: "TypeError: Cannot read properties of undefined (reading 'session')",
  url: "runbooks-app://window/assets/index.js",
  page: "runbooks-app://window/index.html",
}
/** What a `<webview>` guest's page, a site's, logged. */
const guests: LoggedError = {
  kind: "console",
  text: "Failed to load resource: the server responded with a status of 404 ()",
  url: "https://runbooks.gruntwork.io/favicon.ico",
  page: "https://runbooks.gruntwork.io/authoring/blocks/command/",
}

describe("verdictOf", () => {
  it("passes a window that logged nothing, when nothing is expected", () => {
    expect(verdictOf([], [])).toEqual({ unexpected: [], unmatched: [] })
  })

  it("names each error no pattern matches, the console's and an uncaught one's alike", () => {
    expect(verdictOf([refused, thrown], [])).toEqual({
      unexpected: [refused, thrown],
      unmatched: [],
    })
    expect(verdictOf([refused, thrown], [/^Executing inline script/])).toEqual({
      unexpected: [thrown],
      unmatched: [],
    })
  })

  it("names each expected pattern no error matched", () => {
    const missing = /Failed to load resource/
    expect(verdictOf([refused], [/^Executing inline script/, missing])).toEqual({
      unexpected: [],
      unmatched: [missing],
    })
  })

  it("takes one pattern as matching every error it matches", () => {
    const again = { ...refused, url: "runbooks-app://window/assets/index.js" }
    expect(verdictOf([refused, again], [/Content Security Policy/])).toEqual({
      unexpected: [],
      unmatched: [],
    })
  })

  it("matches with a /g pattern every time, not from where its last match left off", () => {
    expect(verdictOf([refused, refused, thrown], [/inline script/g, /TypeError/g])).toEqual({
      unexpected: [],
      unmatched: [],
    })
  })

  it("tries a pattern on the error's text, not on where it came from", () => {
    expect(verdictOf([thrown], [/index\.js/])).toEqual({
      unexpected: [thrown],
      unmatched: [/index\.js/],
    })
  })

  it("counts only what the app's own page logged: a guest's error is neither unexpected nor a match", () => {
    expect(verdictOf([guests, refused], [])).toEqual({ unexpected: [refused], unmatched: [] })
    expect(verdictOf([guests], [/Failed to load resource/])).toEqual({
      unexpected: [],
      unmatched: [/Failed to load resource/],
    })
    expect(verdictOf([{ ...refused, page: "" }], [])).toEqual({ unexpected: [], unmatched: [] })
  })

  it("takes a page for the app's by its URL's start, the app's host whole, not by a look-alike", () => {
    const lookalikes = [
      "https://example.invalid/?from=runbooks-app://window/index.html",
      "runbooks-app://window.example.invalid/index.html",
    ].map((page) => ({ ...refused, page }))
    expect(verdictOf(lookalikes, [])).toEqual({ unexpected: [], unmatched: [] })
  })
})

/** Where a fixture list comes from, as Playwright's loader gives it. */
interface Location {
  readonly file: string
  readonly line: number
  readonly column: number
}

/** A fixture as Playwright's pool registers it: `fn` is a value's own value. */
interface Registration {
  readonly fn: unknown
}

/**
 * The part of Playwright's fixture pool the tests below use, from
 * `playwright/lib/common` (in its package's exports, with no types). Its
 * loader builds one pool from test.extend's fixtures, with a project's
 * `use` from the config as `overrides`, then one for each describe's
 * test.use, on the pool above it.
 */
interface FixturePools {
  readonly fixtures: {
    readonly FixturePool: new (
      lists: ReadonlyArray<{
        readonly fixtures: Readonly<Record<string, unknown>>
        readonly location: Location
      }>,
      onLoadError: (error: unknown) => void,
      parent?: { readonly resolve: (name: string) => Registration | undefined },
      inDescribe?: boolean,
      configured?: {
        readonly overrides: Readonly<Record<string, unknown>>
        readonly location: Location
      },
    ) => { readonly resolve: (name: string) => Registration | undefined }
  }
}

describe("consoleErrors, as Playwright reads it", () => {
  const { fixtures }: FixturePools = createRequire(import.meta.url)("playwright/lib/common")
  const location = { file: import.meta.path, line: 1, column: 1 }
  const loadErrors: unknown[] = []
  const declared = new fixtures.FixturePool(
    [{ fixtures: { consoleErrors: CONSOLE_ERRORS_OPTION }, location }],
    (error) => loadErrors.push(error),
  )
  /** What the fixture gets in a describe that does `test.use(set)`. */
  const used = (set: Readonly<Record<string, unknown>>) =>
    new fixtures.FixturePool(
      [{ fixtures: set, location }],
      (error) => loadErrors.push(error),
      declared,
      true,
    ).resolve("consoleErrors")?.fn

  it("names none until a test sets it", () => {
    expect(declared.resolve("consoleErrors")?.fn).toEqual({ named: [] })
    expect(loadErrors).toEqual([])
  })

  it("is an option: a project's use in the config sets it, where a fixture that isn't one is refused", () => {
    const configErrors: unknown[] = []
    const set = { named: [/^first/] }
    const configured = new fixtures.FixturePool(
      [{ fixtures: { consoleErrors: CONSOLE_ERRORS_OPTION }, location }],
      (error) => configErrors.push(error),
      undefined,
      undefined,
      { overrides: { consoleErrors: set }, location },
    )
    expect(configErrors).toEqual([])
    expect(configured.resolve("consoleErrors")?.fn).toBe(set)
  })

  it("hands the fixture two patterns a test names as two, and any other number as many", () => {
    const first = /^first/
    const second = /^second/
    const two = { named: [first, second] }
    expect(used({ consoleErrors: two })).toBe(two)
    expect(namedIn(used({ consoleErrors: two }))).toEqual([first, second])
    for (const named of [[first], [first, second, /^third/]]) {
      const set = { named }
      expect(used({ consoleErrors: set })).toBe(set)
      expect(namedIn(used({ consoleErrors: set }))).toBe(named)
    }
    expect(loadErrors).toEqual([])
  })

  it("can't be set to a bare list, which Playwright reads as [value, options], and the fixture refuses what reaches it", () => {
    const first = /^first/
    // @ts-expect-error: test.use's type refuses a list for consoleErrors.
    const two: Parameters<typeof e2e.use>[0] = { consoleErrors: [first, /^second/] }
    // @ts-expect-error: a list of one too.
    const one: Parameters<typeof e2e.use>[0] = { consoleErrors: [first] }
    // Two: the first pattern alone, the second taken for the options. One: the list.
    expect(used(two)).toBe(first)
    expect(used(one)).toEqual([first])
    expect(loadErrors).toEqual([])
    // And a cast past the type of a `named` that isn't a list.
    for (const reached of [used(two), used(one), { named: first }])
      expect(() => namedIn(reached)).toThrow("consoleErrors takes { named: [...] }, not a list")
  })
})
