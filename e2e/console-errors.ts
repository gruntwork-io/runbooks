/**
 * The errors a test's window logs, against the ones the test expects
 * (`consoleErrors` in fixtures.ts). Apart from fixtures.ts, so a unit test
 * runs it without Playwright or Electron.
 */

/** An error the window's page logged: a console message of type "error", or an exception nothing caught. */
export interface LoggedError {
  readonly kind: "console" | "uncaught"
  readonly text: string
  /** The script or resource it came from, as Playwright gives it. */
  readonly url: string
}

/** Each logged error no expected pattern matches, and each expected pattern no logged error matched. */
export interface ConsoleVerdict {
  readonly unexpected: ReadonlyArray<LoggedError>
  readonly unmatched: ReadonlyArray<RegExp>
}

/** `logged` against `expected`, each pattern tried on an error's text. */
export function verdictOf(
  logged: ReadonlyArray<LoggedError>,
  expected: ReadonlyArray<RegExp>,
): ConsoleVerdict {
  // `search` starts at 0 whatever a /g pattern's lastIndex is.
  const matches = (pattern: RegExp, error: LoggedError) => error.text.search(pattern) !== -1
  return {
    unexpected: logged.filter((error) => !expected.some((pattern) => matches(pattern, error))),
    unmatched: expected.filter((pattern) => !logged.some((error) => matches(pattern, error))),
  }
}
