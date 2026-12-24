const SET_BY_ENV_TEST: ReadonlySet<string> = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"])

export function isGitVariableToForget(name: string): boolean {
  return /^GIT_/iu.test(name) && !SET_BY_ENV_TEST.has(name)
}

export function forgetGitVariables(): void {
  for (const name of Object.keys(process.env))
    if (isGitVariableToForget(name)) delete process.env[name]
}
