import { type ExecFileException, execFile } from "node:child_process"
import * as path from "node:path"
import script from "./cli-launcher/windows-path.ps1" with { type: "text" }

const SCRIPT_FAILED = 1
const LIMITED_BY_POLICY = 3
const TIME_LIMIT_MS = 30_000
const COULD_NOT_START = "PowerShell could not start"

export class PathNotEdited extends Error {
  readonly pathUnchanged: boolean

  constructor(reason: string, pathUnchanged: boolean, options?: ErrorOptions) {
    super(reason, options)
    this.pathUnchanged = pathUnchanged
  }
}

/** Adds `folder` to, or takes it out of, the Path value of the key under HKEY_CURRENT_USER. */
export function editWindowsPath(
  action: "add" | "remove",
  folder: string,
  env: NodeJS.ProcessEnv,
  key = "Environment",
  timeLimit = TIME_LIMIT_MS,
): Promise<void> {
  const powershell = path.win32.join(
    env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  return new Promise((resolve, reject) => {
    // execFile throws on some failures to start, rather than calling back.
    try {
      const child = execFile(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: {
            ...env,
            RUNBOOKS_PATH_ACTION: action,
            RUNBOOKS_PATH_FOLDER: folder,
            RUNBOOKS_PATH_KEY: key,
          },
          windowsHide: true,
          timeout: timeLimit,
          killSignal: "SIGKILL",
        },
        (error, _stdout, stderr) => {
          if (error === null) return resolve()
          // execFile's own message holds the whole script, so only the reason goes on.
          // Only a process that was never made has no pid.
          if (child.pid === undefined) reject(new PathNotEdited(COULD_NOT_START, true))
          else reject(failureOf(error, stderr, timeLimit))
        },
      )
      // Windows PowerShell can wait on a stdin pipe that stays open.
      child.stdin?.end()
    } catch (cause) {
      reject(new PathNotEdited(COULD_NOT_START, true, { cause }))
    }
  })
}

function failureOf(error: ExecFileException, stderr: string, timeLimit: number): PathNotEdited {
  if (error.killed) {
    const seconds = timeLimit / 1000
    return new PathNotEdited(
      `PowerShell didn't finish within ${seconds} seconds, so Runbooks stopped it`,
      false,
    )
  }
  // A signal leaves no code, and the output limit gives a code that is text.
  if (typeof error.code !== "number") {
    return new PathNotEdited("PowerShell was stopped before it finished", false)
  }
  if (error.code === LIMITED_BY_POLICY) {
    return new PathNotEdited("A policy on this computer limits PowerShell", true)
  }
  const written = stderr.trim().replace(/\.$/, "")
  // The script writes its reason only where it has not written the Path.
  return new PathNotEdited(
    written || `PowerShell ended with exit code ${error.code}`,
    error.code === SCRIPT_FAILED && written !== "",
  )
}
