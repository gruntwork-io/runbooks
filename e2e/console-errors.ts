export const APP_PAGES = "runbooks-app://window/"

export interface LoggedError {
  readonly kind: "console" | "uncaught"
  readonly text: string
  readonly url: string
  readonly page: string
}

export interface NamedErrors {
  readonly named: ReadonlyArray<RegExp>
}

export const CONSOLE_ERRORS_OPTION: [NamedErrors, { option: true }] = [
  { named: [] },
  { option: true },
]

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

export interface ConsoleVerdict {
  readonly unexpected: ReadonlyArray<LoggedError>
  readonly unmatched: ReadonlyArray<RegExp>
}

export const ofTheApp = (logged: ReadonlyArray<LoggedError>): ReadonlyArray<LoggedError> =>
  logged.filter((error) => error.page.startsWith(APP_PAGES))

export function verdictOf(
  logged: ReadonlyArray<LoggedError>,
  expected: ReadonlyArray<RegExp>,
): ConsoleVerdict {
  const apps = ofTheApp(logged)
  const matches = (pattern: RegExp, error: LoggedError) => error.text.search(pattern) !== -1
  return {
    unexpected: apps.filter((error) => !expected.some((pattern) => matches(pattern, error))),
    unmatched: expected.filter((pattern) => !apps.some((error) => matches(pattern, error))),
  }
}
