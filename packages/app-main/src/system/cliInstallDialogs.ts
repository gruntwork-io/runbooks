/**
 * Installs or uninstalls the `runbooks` command and says how it went in the
 * OS's dialogs, as today's app does (electron/main/cli-install-dialogs.ts).
 * The menu's items and the window's app commands (`installCli`,
 * `uninstallCli`: the welcome screen's button) run these, so each reports
 * the same way.
 *
 * Only `import type` from electron, so bun tests it with stand-ins.
 */
import type { Dialog, MessageBoxOptions } from "electron"
import { errorMessage } from "@runbooks/core/errors/message"
import {
  type CliHost,
  checkCliInstall as checkInstall,
  installCli as install,
  uninstallCli as uninstall,
} from "./cliInstall.ts"
import type { MenuEntry } from "./menu.ts"

/** What the dialogs install and uninstall with, and show in. */
export interface CliInstallDialogs {
  readonly host: CliHost
  readonly dialog: Pick<Dialog, "showErrorBox" | "showMessageBox">
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
  /** cliInstall.ts's, unless a test gives its own. */
  readonly checkCliInstall?: typeof checkInstall
  readonly installCli?: typeof install
  readonly uninstallCli?: typeof uninstall
}

/** Shows a CLI error dialog, except for a cancelled administrator prompt. */
function showCliError(
  { dialog }: CliInstallDialogs,
  error: unknown,
  title: string,
  message: string,
): void {
  const detail = errorMessage(error)
  // osascript says "User canceled. (-128)", pkexec "Request dismissed".
  if (detail.includes("User canceled") || detail.includes("dismissed")) return
  dialog.showErrorBox(title, `${message}\n\n${detail}`)
}

/**
 * Shows an informational dialog without waiting for the person to dismiss
 * it. It has no parent window and nothing to report back.
 */
function showInfo({ dialog, log }: CliInstallDialogs, options: Omit<MessageBoxOptions, "type">) {
  dialog.showMessageBox({ type: "info", ...options }).catch((error: unknown) => {
    log(`The CLI install's dialog could not be shown: ${errorMessage(error)}`)
  })
}

/** Installs the command unless it already is, and reports either way. */
export async function installCliWithDialog(dialogs: CliInstallDialogs): Promise<void> {
  const { host, checkCliInstall = checkInstall, installCli = install } = dialogs
  try {
    const status = await checkCliInstall(host)
    if (status.installed) {
      showInfo(dialogs, {
        title: "CLI Already Installed",
        message: `The 'runbooks' command is already installed at ${status.symlinkPath}.`,
      })
      return
    }
    const result = await installCli(host)
    showInfo(dialogs, {
      title: "CLI Installed",
      message: `The 'runbooks' command was installed successfully.`,
      detail: `You can now run 'runbooks' from any terminal.\nInstalled at: ${result.symlinkPath}`,
    })
  } catch (error: unknown) {
    showCliError(
      dialogs,
      error,
      "CLI Installation Failed",
      "Could not install the 'runbooks' command:",
    )
  }
}

/** Removes the command if it is ours, and reports either way. */
export async function uninstallCliWithDialog(dialogs: CliInstallDialogs): Promise<void> {
  const { host, uninstallCli = uninstall } = dialogs
  try {
    // No status check first: uninstallCli decides what is ours, which
    // includes a launcher left by a moved copy of the app that
    // checkCliInstall reports as not installed.
    const { removed } = await uninstallCli(host)
    if (!removed) {
      showInfo(dialogs, {
        title: "CLI Not Installed",
        message: "The 'runbooks' command is not currently installed.",
      })
      return
    }
    showInfo(dialogs, {
      title: "CLI Uninstalled",
      message: "The 'runbooks' command has been removed from your PATH.",
    })
  } catch (error: unknown) {
    showCliError(
      dialogs,
      error,
      "CLI Uninstall Failed",
      "Could not uninstall the 'runbooks' command:",
    )
  }
}

/** What the menu and the window run: installing and uninstalling, one at a time. */
export interface CliActions {
  readonly installCli: () => void
  readonly uninstallCli: () => void
}

/**
 * The CLI actions the menu's items and the window's app commands run. One
 * runs at a time: a request while one runs (a second click, or the welcome
 * screen's button and then the menu) is logged and dropped, so the person
 * sees one administrator prompt, as today's button was disabled while it
 * installed.
 */
export function cliActions(dialogs: CliInstallDialogs): CliActions {
  let running: string | undefined
  const oneAtATime =
    (name: string, run: (dialogs: CliInstallDialogs) => Promise<void>) => (): void => {
      if (running !== undefined) {
        dialogs.log(`Main is already running ${running}, so ${name} was not run.`)
        return
      }
      running = name
      void run(dialogs).finally(() => {
        running = undefined
      })
    }
  return {
    installCli: oneAtATime("installCli", installCliWithDialog),
    uninstallCli: oneAtATime("uninstallCli", uninstallCliWithDialog),
  }
}

/** The menu's label for installing the command, as today's. */
export const INSTALL_CLI = "Install 'runbooks' command in PATH"
/** The menu's label for uninstalling it, as today's. */
export const UNINSTALL_CLI = "Uninstall 'runbooks' command from PATH"

/** The CLI items on `platform`: the app menu's cli section on macOS, Help's elsewhere, as today's. */
export function cliMenu(platform: NodeJS.Platform, actions: CliActions): MenuEntry[] {
  const items = [
    { label: INSTALL_CLI, click: actions.installCli },
    { label: UNINSTALL_CLI, click: actions.uninstallCli },
  ]
  return items.map((item) =>
    platform === "darwin"
      ? { menu: "app", section: "cli", item }
      : { menu: "Help", section: "cli", item },
  )
}
