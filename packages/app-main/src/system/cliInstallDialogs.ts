import type { BrowserWindow, Dialog, MessageBoxOptions } from "electron"
import { Effect } from "effect"
import { CliInstaller } from "@runbooks/core/domain/system/cliInstaller"
import { CliInstallError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import type { CliState } from "@runbooks/core/protocol"
import {
  type CliHost,
  checkCliInstall as checkInstall,
  hasCliToUninstall as hasCli,
  installCli as install,
  PathStepFailed,
  readCliState as readState,
  uninstallCli as uninstall,
} from "./cliInstall.ts"
import type { MenuEntry } from "./menu.ts"

export interface CliInstallDialogs {
  readonly host: CliHost
  readonly dialog: Pick<Dialog, "showErrorBox" | "showMessageBox">
  readonly window: BrowserWindow
  readonly log: (line: string) => void
  readonly checkCliInstall?: typeof checkInstall
  readonly readCliState?: typeof readState
  readonly installCli?: typeof install
  readonly uninstallCli?: typeof uninstall
  readonly hasCliToUninstall?: typeof hasCli
}

interface Failure {
  readonly title: string
  readonly reason: string
}

function failureOf(error: unknown, title: string): Failure | undefined {
  const reason = errorMessage(error)
  // A cancel: osascript says "User canceled. (-128)", pkexec "Request dismissed".
  return reason.includes("User canceled") || reason.includes("dismissed")
    ? undefined
    : { title, reason }
}

function installFailureTitle(error: unknown): string {
  return error instanceof PathStepFailed && error.pathMayHaveChanged
    ? "The runbooks command may not be installed."
    : "The runbooks command wasn't installed."
}

function uninstallFailureTitle(error: unknown): string {
  if (!(error instanceof PathStepFailed)) return "The runbooks command wasn't uninstalled."
  if (error.launcher === "absent") {
    return error.pathMayHaveChanged
      ? "The runbooks command isn't installed, but its folder may still be on your PATH."
      : "The runbooks command isn't installed, and your PATH wasn't changed."
  }
  return error.pathMayHaveChanged
    ? "The runbooks command is removed, but its folder may still be on your PATH."
    : "The runbooks command is removed, but your PATH wasn't changed."
}

function showCliError({ dialog }: CliInstallDialogs, failure: Failure | undefined): void {
  if (failure !== undefined) dialog.showErrorBox(failure.title, failure.reason)
}

function showInfo(
  { dialog, log }: CliInstallDialogs,
  { message, detail }: Pick<MessageBoxOptions, "message" | "detail">,
) {
  const options = { type: "info" as const, title: message, message }
  const shown = detail === undefined ? options : { ...options, detail }
  dialog.showMessageBox(shown).catch((error: unknown) => {
    log(`The CLI install's dialog could not be shown: ${errorMessage(error)}`)
  })
}

async function installReporting(dialogs: CliInstallDialogs): Promise<Failure | undefined> {
  const { host, checkCliInstall = checkInstall, installCli = install } = dialogs
  try {
    const status = await checkCliInstall(host)
    if (status.installed) {
      showInfo(dialogs, {
        message: "The runbooks command is already installed.",
        detail: `Installed at: ${status.symlinkPath}`,
      })
      return undefined
    }
    const result = await installCli(host)
    showInfo(dialogs, {
      message: "The runbooks command is installed.",
      detail: `You can now run runbooks from any new terminal.\nInstalled at: ${result.symlinkPath}`,
    })
    return undefined
  } catch (error: unknown) {
    return failureOf(error, installFailureTitle(error))
  }
}

export async function installCliWithDialog(dialogs: CliInstallDialogs): Promise<void> {
  showCliError(dialogs, await installReporting(dialogs))
}

async function confirmsUninstall({ window, dialog, log }: CliInstallDialogs): Promise<boolean> {
  const question = "Uninstall the runbooks command?"
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: "warning",
      title: question,
      message: question,
      detail:
        "Terminals and AI agents that use the runbooks command can't until you install it again. This app, your runbooks and your sessions stay as they are.",
      buttons: ["Cancel", "Uninstall"],
      defaultId: 0,
      cancelId: 0,
    })
    return response === 1
  } catch (error: unknown) {
    log(`The CLI uninstall's question could not be shown: ${errorMessage(error)}`)
    return false
  }
}

export async function uninstallCliWithDialog(dialogs: CliInstallDialogs): Promise<void> {
  const { host, uninstallCli = uninstall, hasCliToUninstall = hasCli } = dialogs
  if (hasCliToUninstall(host) && !(await confirmsUninstall(dialogs))) return
  try {
    const { removed } = await uninstallCli(host)
    if (!removed) {
      showInfo(dialogs, {
        message: "The runbooks command isn't installed, so there is nothing to uninstall.",
      })
      return
    }
    showInfo(dialogs, { message: "The runbooks command is uninstalled." })
  } catch (error: unknown) {
    showCliError(dialogs, failureOf(error, uninstallFailureTitle(error)))
  }
}

export interface CliActions {
  readonly installCli: () => void
  readonly uninstallCli: () => void
}

type CliAction = keyof CliActions

const DOING: { readonly [A in CliAction]: string } = {
  installCli: "installing",
  uninstallCli: "uninstalling",
}

function rememberingInstall(given: CliInstallDialogs) {
  const { installCli = install, uninstallCli = uninstall } = given
  let installedThisRun = false
  const dialogs: CliInstallDialogs = {
    ...given,
    installCli: async (...args) => {
      const result = await installCli(...args)
      installedThisRun = true
      return result
    },
    uninstallCli: async (...args) => {
      const result = await uninstallCli(...args)
      installedThisRun = false
      return result
    },
  }
  return { dialogs, installedThisRun: () => installedThisRun }
}

function cliState(
  { host, log, readCliState = readState }: CliInstallDialogs,
  addedToPath: boolean,
): CliState {
  try {
    return readCliState(host, { addedToPath })
  } catch (error: unknown) {
    log(`Whether the runbooks command is installed could not be read: ${errorMessage(error)}`)
    return "unknown"
  }
}

export function cliActions(given: CliInstallDialogs): {
  readonly actions: CliActions
  readonly installer: CliInstaller["Service"]
} {
  const { dialogs, installedThisRun } = rememberingInstall(given)
  let running: CliAction | undefined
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
      state: Effect.sync(() => cliState(dialogs, installedThisRun())),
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
          (failure) =>
            failure === undefined
              ? Effect.void
              : Effect.fail(new CliInstallError({ message: failure.reason })),
        )
      }),
    }),
  }
}

export const INSTALL_CLI = "Install 'runbooks' Command in PATH"
export const UNINSTALL_CLI = "Uninstall 'runbooks' Command from PATH…"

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
