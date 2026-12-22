import type { BrowserWindow, Dialog, MessageBoxOptions } from "electron"
import { Effect } from "effect"
import { CliInstaller } from "@runbooks/core/domain/system/cliInstaller"
import { CliInstallError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import {
  type CliHost,
  checkCliInstall as checkInstall,
  hasCliToUninstall as hasCli,
  installCli as install,
  uninstallCli as uninstall,
} from "./cliInstall.ts"
import type { MenuEntry } from "./menu.ts"

export interface CliInstallDialogs {
  readonly host: CliHost
  readonly dialog: Pick<Dialog, "showErrorBox" | "showMessageBox">
  readonly window: BrowserWindow
  readonly log: (line: string) => void
  readonly checkCliInstall?: typeof checkInstall
  readonly installCli?: typeof install
  readonly uninstallCli?: typeof uninstall
  readonly hasCliToUninstall?: typeof hasCli
}

function failureOf(error: unknown): string | undefined {
  const reason = errorMessage(error)
  // A cancel: osascript says "User canceled. (-128)", pkexec "Request dismissed".
  return reason.includes("User canceled") || reason.includes("dismissed") ? undefined : reason
}

function showCliError(
  { dialog }: CliInstallDialogs,
  reason: string | undefined,
  title: string,
  message: string,
): void {
  if (reason !== undefined) dialog.showErrorBox(title, `${message}\n\n${reason}`)
}

function showInfo({ dialog, log }: CliInstallDialogs, options: Omit<MessageBoxOptions, "type">) {
  dialog.showMessageBox({ type: "info", ...options }).catch((error: unknown) => {
    log(`The CLI install's dialog could not be shown: ${errorMessage(error)}`)
  })
}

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
      detail: `You can now run 'runbooks' from any new terminal.\nInstalled at: ${result.symlinkPath}`,
    })
    return undefined
  } catch (error: unknown) {
    return failureOf(error)
  }
}

export async function installCliWithDialog(dialogs: CliInstallDialogs): Promise<void> {
  showCliError(
    dialogs,
    await installReporting(dialogs),
    "CLI Installation Failed",
    "Could not install the 'runbooks' command:",
  )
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

export interface CliActions {
  readonly installCli: () => void
  readonly uninstallCli: () => void
}

type CliAction = keyof CliActions

const DOING: { readonly [A in CliAction]: string } = {
  installCli: "installing",
  uninstallCli: "uninstalling",
}

export function cliActions(dialogs: CliInstallDialogs): {
  readonly actions: CliActions
  readonly installer: CliInstaller["Service"]
} {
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

export const INSTALL_CLI = "Install 'runbooks' command in PATH"
export const UNINSTALL_CLI = "Uninstall 'runbooks' command from PATH…"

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
