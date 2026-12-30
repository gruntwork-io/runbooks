import { saidInCode } from "../boilerplate/said.ts"
import { programName } from "../git/env.ts"

export const LOGGING_FUNCTIONS = `
# --- Runbooks Logging Functions ---
# (auto-injected; see also scripts/logging.sh for local development)
_RUNBOOKS_LOGGING_LOADED=1

_log_timestamp() {
    date -u +"%Y-%m-%dT%H:%M:%SZ"
}

# _log_write TAG MESSAGE...: append a line to $RUNBOOK_LOG, or write it to
# stderr if RUNBOOK_LOG is unset or the append fails
_log_write() {
    local tag="$1"
    shift
    if [ -n "\${RUNBOOK_LOG:-}" ] &&
        { printf '[%s] %s %s\\n' "$(_log_timestamp)" "$tag" "$*" >> "$RUNBOOK_LOG"; } 2>/dev/null; then
        return 0
    fi
    printf '[%s] %s %s\\n' "$(_log_timestamp)" "$tag" "$*" >&2
}

log_info() {
    _log_write "[INFO] " "$@"
}

log_warn() {
    _log_write "[WARN] " "$@"
}

log_error() {
    _log_write "[ERROR]" "$@"
}

log_debug() {
    if [ "\${DEBUG:-}" = "true" ]; then
        _log_write "[DEBUG]" "$@"
    fi
}
# --- End Runbooks Logging Functions ---
`

const fileNameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const ENV_OPTIONS_WITH_ARGUMENT = new Set(["-u", "--unset", "-C", "--chdir", "-P", "-a", "--argv0"])

const SPLIT_STRING = "--split-string="

const interpreterAfterEnv = (tokens: readonly string[]): [string, string[]] | undefined => {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (ENV_OPTIONS_WITH_ARGUMENT.has(token)) i++
    else if (token.startsWith(SPLIT_STRING)) {
      const first = token.slice(SPLIT_STRING.length)
      if (first !== "") return [fileNameOf(first), tokens.slice(i + 1)]
    } else if (!token.startsWith("-") && !token.includes("=")) {
      return [fileNameOf(token), tokens.slice(i + 1)]
    }
  }
  return undefined
}

export function detectInterpreter(script: string, providedLang: string): [string, string[]] {
  if (providedLang) {
    return [providedLang, []]
  }

  const firstLine = script.split("\n", 1)[0]!
  if (firstLine.startsWith("#!")) {
    const [program, ...rest] = firstLine
      .slice(2)
      .split(/\s+/)
      .filter((token) => token !== "")
    if (program !== undefined) {
      const name = fileNameOf(program)
      if (name !== "env") return [name, rest]
      const found = interpreterAfterEnv(rest)
      if (found !== undefined) return found
    }
  }

  return ["bash", []]
}

export function isBashInterpreter(interpreter: string): boolean {
  switch (interpreter) {
    case "bash":
    case "sh":
    case "/bin/bash":
    case "/bin/sh":
    case "/usr/bin/bash":
    case "/usr/bin/sh":
      return true
    default:
      return false
  }
}

export const isPwsh = (interpreter: string): boolean => programName(interpreter) === "pwsh"

export const scriptExtension = (interpreter: string): string =>
  isPwsh(interpreter) || programName(interpreter) === "powershell" ? ".ps1" : ""

const PARAMETER = /^(?:--|[-\u2013\u2014\u2015/])(.+)$/

/** PowerShell takes a parameter's name in any case, shortened to any beginning. */
const begins = (arg: string, ...names: string[]): boolean => {
  const given = PARAMETER.exec(arg)?.[1]?.toLowerCase()
  return given !== undefined && names.some((name) => name.startsWith(given))
}

const isFile = (arg: string) => begins(arg, "file")

const isCode = (arg: string) => begins(arg, "commandwithargs", "cwa", "encodedcommand", "ec")

export function scriptProblem(script: string): string | undefined {
  const [interpreter, args] = detectInterpreter(script, "")
  if (programName(interpreter) === "powershell")
    return "names `powershell`, Windows PowerShell 5.1, which Runbooks doesn't run. Write `#!/usr/bin/env pwsh` as its first line, which runs it with PowerShell 7."
  const code = isPwsh(interpreter) ? args.find(isCode) : undefined
  return code === undefined
    ? undefined
    : `passes \`${saidInCode(code)}\` to pwsh in its first line, so pwsh would run what follows as code, not the script. Take it out: Runbooks runs the script with \`-File\`.`
}

/** A bash or sh script runs under bash, with xpg_echo on for sh, as sh's echo behaves on macOS, Debian and Ubuntu. */
export function resolveScriptRunner(
  content: string,
  language: string,
): { interpreter: string; args: string[]; wrap: boolean } {
  const [detected, args] = detectInterpreter(content, language)
  const wrap = isBashInterpreter(detected)
  if (isPwsh(detected))
    return {
      interpreter: detected,
      args: ["-NoProfile", "-NonInteractive", ...args.filter((arg) => !isFile(arg)), "-File"],
      wrap,
    }
  if (!wrap) return { interpreter: detected, args, wrap }
  const isSh = fileNameOf(detected) === "sh"
  return { interpreter: "bash", args: isSh ? ["-O", "xpg_echo", ...args] : args, wrap }
}
