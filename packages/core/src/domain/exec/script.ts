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

const isPowerShell = (interpreter: string): boolean =>
  ["pwsh", "powershell"].includes(programName(interpreter))

export const scriptExtension = (interpreter: string): string =>
  isPowerShell(interpreter) ? ".ps1" : ""

const isFileOrCommandOption = (arg: string): boolean => {
  const option = /^(?:[-\u2013-\u2015]{1,2}|\/)([a-z]+)$/i.exec(arg)?.[1]?.toLowerCase()
  if (option === undefined) return false
  return (
    ["file", "command"].some((name) => name.startsWith(option)) ||
    ["cwa", "commandwithargs"].includes(option)
  )
}

/** Windows PowerShell runs a bare path as -Command, which loses the script's exit code and splits the path at a space. */
const powerShellArgs = (args: string[]): string[] =>
  args.some(isFileOrCommandOption) ? args : [...args, "-File"]

/** A bash or sh script runs under bash, with xpg_echo on for sh, as sh's echo behaves on macOS, Debian and Ubuntu. */
export function resolveScriptRunner(
  content: string,
  language: string,
): { interpreter: string; args: string[]; wrap: boolean } {
  const [detected, args] = detectInterpreter(content, language)
  const wrap = isBashInterpreter(detected)
  if (!wrap)
    return {
      interpreter: detected,
      args: isPowerShell(detected) ? powerShellArgs(args) : args,
      wrap,
    }
  const isSh = fileNameOf(detected) === "sh"
  return { interpreter: "bash", args: isSh ? ["-O", "xpg_echo", ...args] : args, wrap }
}
