/**
 * The errors a test's window logs, against the ones the test expects
 * (`consoleErrors` in fixtures.ts). Apart from fixtures.ts, so a unit test
 * runs it without Playwright or Electron.
 */

/**
 * Where the app's own page comes from (packages/app-main/src/pageScheme.ts).
 * Playwright hears a `<webview>` guest as a page too, but a guest shows a
 * site's page or a runbook author's, which logs what it likes.
 */
export const APP_PAGES = "runbooks-app://window/"

/** An error a page logged: a console message of type "error", or an exception nothing caught. */
export interface LoggedError {
  readonly kind: "console" | "uncaught"
  readonly text: string
  /** The script or resource it came from, as Playwright gives it. */
  readonly url: string
  /** The URL of the page that logged it, when it was logged: "" for none. */
  readonly page: string
}

/**
 * The errors a test names as ones its window logs on purpose
 * (`consoleErrors` in fixtures.ts): patterns an error's text matches.
 *
 * An object, not a list. Playwright reads a fixture value that is a list
 * whose second item is an object as `[value, options]` (`isFixtureTuple`,
 * @playwright/test 1.65), so `test.use({ consoleErrors: [/a/, /b/] })`
 * would hand the fixture `/a/` alone, and take `/b/` for its options.
 */
export interface NamedErrors {
  readonly named: ReadonlyArray<RegExp>
}

/** How fixtures.ts declares `consoleErrors`: an option, naming none until a test sets it. */
export const CONSOLE_ERRORS_OPTION: [NamedErrors, { option: true }] = [
  { named: [] },
  { option: true },
]

/**
 * The patterns `option`, the fixture's `consoleErrors`, names. A bare list
 * gets past the option's type only by a cast, and then reaches the fixture
 * as its first pattern, or as a list of one: either throws here, plainly,
 * before the test runs, not as a TypeError in its teardown. So does a
 * `named` that isn't a list.
 */
export function namedIn(option: unknown): ReadonlyArray<RegExp> {
  if (
    typeof option === "object" &&
    option !== null &&
    "named" in option &&
    Array.isArray(option.named)
  )
    return option.named
  throw new Error("consoleErrors takes { named: [...] }, not a list")
}

/** Each logged error no expected pattern matches, and each expected pattern no logged error matched. */
export interface ConsoleVerdict {
  readonly unexpected: ReadonlyArray<LoggedError>
  readonly unmatched: ReadonlyArray<RegExp>
}

/** What of `logged` the app's own page logged (`APP_PAGES`): the errors the check counts. */
export const ofTheApp = (logged: ReadonlyArray<LoggedError>): ReadonlyArray<LoggedError> =>
  logged.filter((error) => error.page.startsWith(APP_PAGES))

/** `logged` against `expected`, each pattern tried on an error's text, of what the app's page logged. */
export function verdictOf(
  logged: ReadonlyArray<LoggedError>,
  expected: ReadonlyArray<RegExp>,
): ConsoleVerdict {
  const apps = ofTheApp(logged)
  // `search` starts at 0 whatever a /g pattern's lastIndex is.
  const matches = (pattern: RegExp, error: LoggedError) => error.text.search(pattern) !== -1
  return {
    unexpected: apps.filter((error) => !expected.some((pattern) => matches(pattern, error))),
    unmatched: expected.filter((pattern) => !apps.some((error) => matches(pattern, error))),
  }
}
