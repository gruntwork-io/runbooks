/**
 * Installs or uninstalls the `runbooks` command and says how it went in the
 * OS's dialogs, as today's app does (electron/main/cli-install-dialogs.ts).
 * The menu's items and the window's app commands (`installCli`,
 * `uninstallCli`: the command palette's rows) run these, so each reports
 * the same way. The welcome screen's Install command line tool
 * (`InstallCli`) installs the same way and says a success in the same
 * dialog, but answers why it couldn't, for the window to say, as today's
 * button did (web/src/components/layout/WelcomeScreen.tsx).
 *
 * Only `import type` from electron, so bun tests it with stand-ins.
 */
import type { Dialog, MessageBoxOptions } from "electron"
import { Effect } from "effect"
import { CliInstaller } from "@runbooks/core/domain/system/cliInstaller"
import { CliInstallError } from "@runbooks/core/errors"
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

/**
 * Why `error` kept the command from being installed or uninstalled, or
 * undefined when the person cancelled the administrator prompt, which is
 * not a failure to report.
 */
function failureOf(error: unknown): string | undefined {
  const reason = errorMessage(error)
  // osascript says "User canceled. (-128)", pkexec "Request dismissed".
  return reason.includes("User canceled") || reason.includes("dismissed") ? undefined : reason
}

/** Shows a CLI error dialog that gives `reason`, if there is one. */
function showCliError(
  { dialog }: CliInstallDialogs,
  reason: string | undefined,
  title: string,
  message: string,
): void {
  if (reason !== undefined) dialog.showErrorBox(title, `${message}\n\n${reason}`)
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

/**
 * Installs the command unless it already is, and says either in an
 * informational dialog. Resolves with why it couldn't (`failureOf`).
 */
async function installReporting(dialogs: CliInstallDialogs): Promise<string | undefined> {
  const { host, checkCliInstall = checkInstall, installCli = install } = dialogs
  try {
    const status = await checkCliInstall(host)
    if (status.installed) {
      showInfo(dialogs, {
        title: "CLI Already Installed",
        message: `The 'runbooks' command is already installed at ${status.symlinkPath}.`,
      })
      return undefined
    }
    const result = await installCli(host)
    showInfo(dialogs, {
      title: "CLI Installed",
      message: `The 'runbooks' command was installed successfully.`,
      detail: `You can now run 'runbooks' from any terminal.\nInstalled at: ${result.symlinkPath}`,
    })
    return undefined
  } catch (error: unknown) {
    return failureOf(error)
  }
}

/** Installs the command unless it already is, and reports either way. */
export async function installCliWithDialog(dialogs: CliInstallDialogs): Promise<void> {
  showCliError(
    dialogs,
    await installReporting(dialogs),
    "CLI Installation Failed",
    "Could not install the 'runbooks' command:",
  )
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
      failureOf(error),
      "CLI Uninstall Failed",
      "Could not uninstall the 'runbooks' command:",
    )
  }
}

/** What the menu and the app commands run: installing and uninstalling. */
export interface CliActions {
  readonly installCli: () => void
  readonly uninstallCli: () => void
}

type CliAction = keyof CliActions

/** What main is doing, as the window says it is busy. */
const DOING: { readonly [A in CliAction]: string } = {
  installCli: "installing",
  uninstallCli: "uninstalling",
}

/**
 * The CLI actions the menu's items and the window's app commands run, and
 * the welcome screen's install (`installer`, which serves `InstallCli`).
 * One runs at a time, so the person sees one administrator prompt, as
 * today's button was disabled while it installed: an action asked for
 * while one runs is logged and dropped, and an install the window asks for
 * fails saying what main is doing. The window's install holds the others
 * off until it settles, even once the window stops waiting for it.
 */
export function cliActions(dialogs: CliInstallDialogs): {
  readonly actions: CliActions
  readonly installer: CliInstaller["Service"]
} {
  let running: CliAction | undefined
  /** Runs `run` as `action`, and lets the next one run once it settles. */
  const runAs = <A>(action: CliAction, run: () => Promise<A>): Promise<A> => {
    running = action
    return run().finally(() => {
      running = undefined
    })
  }
  const oneAtATime =
    (action: CliAction, run: (dialogs: CliInstallDialogs) => Promise<void>) => (): void => {
      if (running !== undefined) {
        dialogs.log(`Main is already running ${running}, so ${action} was not run.`)
        return
      }
      void runAs(action, () => run(dialogs))
    }
  return {
    actions: {
      installCli: oneAtATime("installCli", installCliWithDialog),
      uninstallCli: oneAtATime("uninstallCli", uninstallCliWithDialog),
    },
    installer: CliInstaller.of({
      install: Effect.suspend(() => {
        if (running !== undefined)
          return Effect.fail(
            new CliInstallError({
              message: `Runbooks is already ${DOING[running]} the 'runbooks' command. Try again once it has finished.`,
            }),
          )
        const installing = runAs("installCli", () => installReporting(dialogs))
        return Effect.flatMap(
          Effect.promise(() => installing),
          (reason) =>
            reason === undefined
              ? Effect.void
              : Effect.fail(new CliInstallError({ message: reason })),
        )
      }),
    }),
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
