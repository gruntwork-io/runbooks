import { Effect, type Scope } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"
import type { FileWriteError } from "../../errors/index.ts"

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

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface ScriptSetup {
  readonly scriptPath: string
  readonly interpreter: string
  readonly args: readonly string[]
  readonly isBashScript: boolean
  readonly envCapturePath: string
  readonly pwdCapturePath: string
}

export function detectInterpreter(script: string, providedLang: string): [string, string[]] {
  if (providedLang) {
    return [providedLang, []]
  }

  const firstLine = script.split("\n", 1)[0]!
  if (firstLine.startsWith("#!")) {
    const shebang = firstLine.slice(2).trim()

    if (shebang.includes("/env ")) {
      const [, interpreter, ...args] = shebang.split(/\s+/)
      if (interpreter !== undefined) {
        return [interpreter, args]
      }
    } else {
      const [interpreterPath, ...args] = shebang.split(/\s+/)
      const interpreter = interpreterPath!.slice(interpreterPath!.lastIndexOf("/") + 1)
      return [interpreter, args]
    }
  }

  return ["bash", []]
}

export function scriptExtension(interpreter: string): string {
  const name = interpreter
    .slice(Math.max(interpreter.lastIndexOf("/"), interpreter.lastIndexOf("\\")) + 1)
    .replace(/\.exe$/i, "")
    .toLowerCase()
  return name === "pwsh" || name === "powershell" ? ".ps1" : ""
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

/** dash can't parse the wrapper's trap() override, and bash as sh lets the builtin trap win. */
export function resolveScriptRunner(
  content: string,
  language: string,
): { interpreter: string; args: string[]; wrap: boolean } {
  const [detected, args] = detectInterpreter(content, language)
  const wrap = isBashInterpreter(detected)
  if (!wrap) return { interpreter: detected, args, wrap }
  const isSh = detected.slice(detected.lastIndexOf("/") + 1) === "sh"
  return { interpreter: "bash", args: isSh ? ["-O", "xpg_echo", ...args] : args, wrap }
}

export function wrapBashScript(
  script: string,
  envCapturePath: string,
  pwdCapturePath: string,
): string {
  return `#!/bin/bash
# =============================================================================
# Runbooks Bash Script Wrapper
# =============================================================================
# This wrapper injects logging functions and captures environment changes
# after the user script runs. It intercepts EXIT traps to ensure both user
# cleanup AND env capture run.
#
# Flow:
#   1. Define our capture function and trap override
#   2. Set our combined EXIT handler (using builtin to bypass override)
#   3. Inject logging functions (log_info, log_warn, log_error, log_debug)
#   4. Execute user script (which may call 'trap ... EXIT')
#   5. On exit: run user's handler first, then capture env
# =============================================================================

__RUNBOOKS_ENV_CAPTURE_PATH=${JSON.stringify(envCapturePath)}
__RUNBOOKS_PWD_CAPTURE_PATH=${JSON.stringify(pwdCapturePath)}

# -----------------------------------------------------------------------------
# Environment capture function
# Called on exit to dump env vars and working directory to temp files
# -----------------------------------------------------------------------------
__runbooks_capture_env() {
    # Use env -0 for NUL-terminated output to handle values with embedded newlines
    # (e.g., RSA keys, JSON, multiline strings)
    env -0 > "$__RUNBOOKS_ENV_CAPTURE_PATH" 2>/dev/null
    pwd > "$__RUNBOOKS_PWD_CAPTURE_PATH" 2>/dev/null
}

# -----------------------------------------------------------------------------
# Trap override mechanism
# -----------------------------------------------------------------------------
# In bash, only one handler can exist per signal. If the user script sets an
# EXIT trap, it would override ours and we'd lose env capture. To solve this,
# we define a function named 'trap' that shadows the builtin.
#
# When user calls: trap "rm -rf $TEMP_DIR" EXIT
# Our function:
#   1. Parses the arguments the way the builtin does: an optional leading '--',
#      then the action and the signal list. A single operand ('trap EXIT') or
#      an all-digit first operand ('trap 0 INT') resets every listed signal,
#      same as 'trap - EXIT INT'.
#   2. Saves the action for EXIT (any case, or 0) to __RUNBOOKS_USER_EXIT_HANDLER
#      without setting the actual trap (ours remains active)
#   3. Passes every other signal in the call to 'builtin trap', so
#      'trap cleanup INT EXIT' still installs the INT handler
#
# Printing forms ('trap', 'trap -p', 'trap -l', 'trap -P') pass straight through.
# So does every call in a subshell or command substitution: bash resets traps
# there, so our EXIT handler isn't installed and a saved handler would never run.
# -----------------------------------------------------------------------------

# Store user's EXIT trap handler (if they set one)
__RUNBOOKS_USER_EXIT_HANDLER=""

# Override the trap builtin to intercept EXIT handlers
trap() {
    # Printing forms, and any call in a subshell, pass straight through to builtin
    if [[ $BASH_SUBSHELL -gt 0 || $# -eq 0 || "$1" == "-p" || "$1" == "-l" || "$1" == "-P" ]]; then
        builtin trap "$@"
        return $?
    fi
    if [[ "$1" == "--" ]]; then
        shift
        # 'trap --' on its own prints, like 'trap'
        if [[ $# -eq 0 ]]; then
            builtin trap
            return $?
        fi
    fi

    local handler
    if [[ $# -eq 1 || "$1" =~ ^[0-9]+$ ]]; then
        # Every operand is a signal to reset
        handler="-"
    else
        handler="$1"
        shift
    fi

    local sig
    local -a others=()
    for sig in "$@"; do
        case "$sig" in
            [Ee][Xx][Ii][Tt]|0)
                if [[ "$handler" == "-" || -z "$handler" ]]; then
                    # trap - EXIT (reset) or trap '' EXIT (ignore): clear user handler
                    __RUNBOOKS_USER_EXIT_HANDLER=""
                else
                    # Save user's handler to call during exit
                    __RUNBOOKS_USER_EXIT_HANDLER="$handler"
                fi
                ;;
            *)
                others+=("$sig")
                ;;
        esac
    done

    # Guarded: "\${others[@]}" on an empty array errors under 'set -u' in bash < 4.4
    if [[ \${#others[@]} -gt 0 ]]; then
        builtin trap -- "$handler" "\${others[@]}"
        return $?
    fi
    return 0
}

# -----------------------------------------------------------------------------
# Combined exit handler
# Runs when script exits to execute user cleanup AND capture environment
# -----------------------------------------------------------------------------
__runbooks_combined_exit() {
    local exit_code=$?

    # Run user's EXIT handler first (if any), so their cleanup happens
    if [[ -n "$__RUNBOOKS_USER_EXIT_HANDLER" ]]; then
        eval "$__RUNBOOKS_USER_EXIT_HANDLER" || true
    fi

    # Then capture environment (after user's changes but before exit)
    __runbooks_capture_env

    # Preserve the original exit code
    exit $exit_code
}

# Set our combined exit handler using 'builtin trap' to bypass our override
builtin trap __runbooks_combined_exit EXIT

# =============================================================================
# Logging Functions
# =============================================================================
${LOGGING_FUNCTIONS}
# =============================================================================
# USER SCRIPT BEGIN
# =============================================================================
${script}
# =============================================================================
# USER SCRIPT END
# =============================================================================
`
}

export const prepareScript = (
  content: string,
  language: string,
): Effect.Effect<ScriptSetup, FileWriteError, FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem

    const { interpreter, args, wrap: isBash } = resolveScriptRunner(content, language)

    let scriptToWrite = content
    let envCapturePath = ""
    let pwdCapturePath = ""

    if (isBash) {
      const envDir = yield* fs.mkdtemp("runbook-env-capture-")
      envCapturePath = `${envDir}/env.txt`
      yield* fs.writeFile(envCapturePath, "")

      const pwdDir = yield* fs.mkdtemp("runbook-pwd-capture-")
      pwdCapturePath = `${pwdDir}/pwd.txt`
      yield* fs.writeFile(pwdCapturePath, "")

      yield* Effect.addFinalizer(() =>
        Effect.all([
          fs.rm(envDir, { recursive: true, force: true }).pipe(Effect.ignore),
          fs.rm(pwdDir, { recursive: true, force: true }).pipe(Effect.ignore),
        ]).pipe(Effect.asVoid),
      )

      scriptToWrite = wrapBashScript(content, envCapturePath, pwdCapturePath)
    }

    const scriptDir = yield* fs.mkdtemp("runbook-script-")
    const scriptPath = `${scriptDir}/script.sh`
    yield* fs.writeFile(scriptPath, scriptToWrite)

    yield* Effect.addFinalizer(() =>
      fs.rm(scriptDir, { recursive: true, force: true }).pipe(Effect.ignore),
    )

    return {
      scriptPath,
      interpreter,
      args,
      isBashScript: isBash,
      envCapturePath,
      pwdCapturePath,
    } satisfies ScriptSetup
  })

export function isValidEnvVarName(name: string): boolean {
  return IDENT_RE.test(name)
}

export function parseEnvCaptureContent(data: string): Record<string, string> | undefined {
  const parsed: Record<string, string> = {}

  if (data.includes("\0")) {
    for (const entry of data.split("\0")) {
      if (entry === "") continue
      const idx = entry.indexOf("=")
      if (idx !== -1) {
        parsed[entry.slice(0, idx)] = entry.slice(idx + 1)
      }
    }
  } else {
    let currentKey = ""
    let valueLines: string[] = []

    for (const line of data.split("\n")) {
      const idx = line.indexOf("=")
      if (idx > 0 && isValidEnvVarName(line.slice(0, idx))) {
        if (currentKey) {
          parsed[currentKey] = valueLines.join("\n")
        }
        currentKey = line.slice(0, idx)
        valueLines = [line.slice(idx + 1)]
      } else if (currentKey && line !== "") {
        valueLines.push(line)
      }
    }
    if (currentKey) {
      parsed[currentKey] = valueLines.join("\n")
    }
  }

  return Object.keys(parsed).length > 0 ? parsed : undefined
}

export const parseEnvCapture = (
  envCapturePath: string,
  pwdCapturePath: string,
): Effect.Effect<{ env: Record<string, string> | undefined; pwd: string }, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem

    let env: Record<string, string> | undefined = undefined
    const envResult = yield* fs.readFile(envCapturePath).pipe(Effect.option)
    if (envResult._tag === "Some") {
      env = parseEnvCaptureContent(envResult.value)
    }

    let pwd = ""
    const pwdResult = yield* fs.readFile(pwdCapturePath).pipe(Effect.option)
    if (pwdResult._tag === "Some") {
      pwd = pwdResult.value.trim()
    }

    return { env, pwd }
  })
