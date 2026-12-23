import { type ExecFileException, execFile } from "node:child_process"
import * as path from "node:path"
import script from "./cli-launcher/windows-path.ps1" with { type: "text" }

const LIMITED_BY_POLICY = 3
const COULD_NOT_START = "PowerShell could not start"

/** Adds `folder` to, or takes it out of, the Path value of the key under HKEY_CURRENT_USER. */
export function editWindowsPath(
  action: "add" | "remove",
  folder: string,
  env: NodeJS.ProcessEnv,
  key = "Environment",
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
        },
        (error, _stdout, stderr) => {
          if (error === null) return resolve()
          // execFile's own message holds the whole script, so only the reason goes on.
          reject(new Error(reasonOf(error.code, stderr)))
        },
      )
      // Windows PowerShell can wait on a stdin pipe that stays open.
      child.stdin?.end()
    } catch (cause) {
      reject(new Error(COULD_NOT_START, { cause }))
    }
  })
}

function reasonOf(code: ExecFileException["code"], stderr: string): string {
  if (code === LIMITED_BY_POLICY) return "A policy on this computer limits PowerShell"
  const reason =
    stderr.trim() ||
    (typeof code === "number" ? `PowerShell ended with exit code ${code}` : COULD_NOT_START)
  return reason.replace(/\.$/, "")
}
