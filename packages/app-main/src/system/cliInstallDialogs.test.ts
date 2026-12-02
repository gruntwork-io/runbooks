import { describe, expect, it } from "bun:test"
import type { MessageBoxOptions } from "electron"
import { Effect, Exit, Fiber } from "effect"
import { CliInstallError } from "@runbooks/core/errors"
import type { CliHost } from "./cliInstall.ts"
import {
  cliActions,
  type CliInstallDialogs,
  cliMenu,
  INSTALL_CLI,
  installCliWithDialog,
  UNINSTALL_CLI,
  uninstallCliWithDialog,
} from "./cliInstallDialogs.ts"

/** An unpackaged build, as `just app-dev` and the e2e tests run it. */
const UNPACKAGED: CliHost = {
  platform: "darwin",
  execPath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
  isPackaged: false,
  env: {},
}
const PACKAGED: CliHost = {
  ...UNPACKAGED,
  execPath: "/Applications/Runbooks.app/Contents/MacOS/Runbooks",
  isPackaged: true,
}

/** The dialogs over stand-ins: what they showed, as "error" or the box's type, then its text. */
function showing(given: Partial<CliInstallDialogs> = {}) {
  const shown: string[] = []
  const logged: string[] = []
  const dialogs: CliInstallDialogs = {
    host: PACKAGED,
    dialog: {
      showErrorBox: (title, content) => void shown.push(`error: ${title}\n${content}`),
      showMessageBox: ((options: MessageBoxOptions) => {
        shown.push(
          `${options.type}: ${[options.title, options.message, options.detail].join("\n")}`,
        )
        return Promise.resolve({ response: 0, checkboxChecked: false })
      }) as never,
    },
    log: (line) => logged.push(line),
    ...given,
  }
  return { shown, logged, dialogs }
}

const installed =
  (symlinkPath = "/usr/local/bin/runbooks") =>
  () =>
    Promise.resolve({ installed: true, symlinkPath, platform: "darwin" })
const notInstalled = () => Promise.resolve({ installed: false, platform: "darwin" })

describe("installing the runbooks command", () => {
  it("says a development build can't, in an error box", async () => {
    // cliInstall.ts's own check and install: the install refuses before it writes anything.
    const { shown, dialogs } = showing({ host: UNPACKAGED })
    await installCliWithDialog(dialogs)
    expect(shown).toEqual([
      "error: CLI Installation Failed\nCould not install the 'runbooks' command:\n\nThe 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build.",
    ])
  })

  it("says it is already installed, and where, without installing again", async () => {
    let asked = false
    const { shown, dialogs } = showing({
      checkCliInstall: installed(),
      installCli: () => {
        asked = true
        return Promise.reject(new Error("installed twice"))
      },
    })
    await installCliWithDialog(dialogs)
    expect(asked).toBe(false)
    expect(shown).toEqual([
      "info: CLI Already Installed\nThe 'runbooks' command is already installed at /usr/local/bin/runbooks.\n",
    ])
  })

  it("installs it and says where", async () => {
    const { shown, dialogs } = showing({
      checkCliInstall: notInstalled,
      installCli: () => Promise.resolve({ ok: true, symlinkPath: "/usr/local/bin/runbooks" }),
    })
    await installCliWithDialog(dialogs)
    expect(shown).toEqual([
      "info: CLI Installed\nThe 'runbooks' command was installed successfully.\nYou can now run 'runbooks' from any terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
  })

  it("says nothing when the person cancels the administrator prompt", async () => {
    for (const cancelled of ["User canceled. (-128)", "Request dismissed"]) {
      const { shown, dialogs } = showing({
        checkCliInstall: notInstalled,
        installCli: () => Promise.reject(new Error(cancelled)),
      })
      await installCliWithDialog(dialogs)
      expect(shown).toEqual([])
    }
  })
})

describe("uninstalling the runbooks command", () => {
  it("says when it is not installed, and when it is removed", async () => {
    const absent = showing({ uninstallCli: () => Promise.resolve({ ok: true, removed: false }) })
    await uninstallCliWithDialog(absent.dialogs)
    expect(absent.shown).toEqual([
      "info: CLI Not Installed\nThe 'runbooks' command is not currently installed.\n",
    ])
    const removed = showing({ uninstallCli: () => Promise.resolve({ ok: true, removed: true }) })
    await uninstallCliWithDialog(removed.dialogs)
    expect(removed.shown).toEqual([
      "info: CLI Uninstalled\nThe 'runbooks' command has been removed from your PATH.\n",
    ])
  })

  it("says why it could not, in an error box", async () => {
    const { shown, dialogs } = showing({
      uninstallCli: () => Promise.reject(new Error("left in place")),
    })
    await uninstallCliWithDialog(dialogs)
    expect(shown).toEqual([
      "error: CLI Uninstall Failed\nCould not uninstall the 'runbooks' command:\n\nleft in place",
    ])
  })
})

describe("the CLI actions", () => {
  it("run one at a time: a request while one runs is logged and dropped, so one admin prompt shows", async () => {
    let installs = 0
    let uninstalls = 0
    let finish: () => void = () => {}
    const { shown, logged, dialogs } = showing({
      checkCliInstall: notInstalled,
      installCli: () => {
        installs++
        return new Promise((resolve) => {
          finish = () => resolve({ ok: true, symlinkPath: "/usr/local/bin/runbooks" })
        })
      },
      uninstallCli: () => {
        uninstalls++
        return Promise.resolve({ ok: true, removed: true })
      },
    })
    const { actions } = cliActions(dialogs)
    // The palette's row, a second click, then the menu's items.
    actions.installCli()
    await Bun.sleep(0)
    actions.installCli()
    actions.uninstallCli()
    expect([installs, uninstalls]).toEqual([1, 0])
    expect(logged).toEqual([
      "Main is already running installCli, so installCli was not run.",
      "Main is already running installCli, so uninstallCli was not run.",
    ])
    finish()
    await Bun.sleep(0)
    expect(shown).toEqual([
      "info: CLI Installed\nThe 'runbooks' command was installed successfully.\nYou can now run 'runbooks' from any terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
    // Once it has finished, the next request runs.
    actions.uninstallCli()
    await Bun.sleep(0)
    expect([installs, uninstalls]).toEqual([1, 1])
  })
})

/** The development build's reason, cliInstall.ts's own. */
const DEVELOPMENT_BUILD =
  "The 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build."

describe("the welcome screen's install (InstallCli)", () => {
  it("fails with why a development build can't, and shows no error box, where the menu's item shows one", async () => {
    // cliInstall.ts's own check and install: the install refuses before it writes anything.
    const { shown, dialogs } = showing({ host: UNPACKAGED })
    const { actions, installer } = cliActions(dialogs)
    expect(await Effect.runPromise(Effect.flip(installer.install))).toEqual(
      new CliInstallError({ message: DEVELOPMENT_BUILD }),
    )
    expect(shown).toEqual([])
    actions.installCli()
    await Bun.sleep(0)
    expect(shown).toEqual([
      `error: CLI Installation Failed\nCould not install the 'runbooks' command:\n\n${DEVELOPMENT_BUILD}`,
    ])
  })

  it("installs it, or finds it installed, and says so in main's dialog, as the menu's item does", async () => {
    const fresh = showing({
      checkCliInstall: notInstalled,
      installCli: () => Promise.resolve({ ok: true, symlinkPath: "/usr/local/bin/runbooks" }),
    })
    await Effect.runPromise(cliActions(fresh.dialogs).installer.install)
    expect(fresh.shown).toEqual([
      "info: CLI Installed\nThe 'runbooks' command was installed successfully.\nYou can now run 'runbooks' from any terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
    const already = showing({ checkCliInstall: installed() })
    await Effect.runPromise(cliActions(already.dialogs).installer.install)
    expect(already.shown).toEqual([
      "info: CLI Already Installed\nThe 'runbooks' command is already installed at /usr/local/bin/runbooks.\n",
    ])
  })

  it("succeeds, saying nothing, when the person cancels the administrator prompt", async () => {
    const { shown, dialogs } = showing({
      checkCliInstall: notInstalled,
      installCli: () => Promise.reject(new Error("User canceled. (-128)")),
    })
    expect(Exit.isSuccess(await Effect.runPromiseExit(cliActions(dialogs).installer.install))).toBe(
      true,
    )
    expect(shown).toEqual([])
  })

  it("runs one at a time with the menu's: it fails saying what main is doing, and holds the menu's off until it settles, after the window stops waiting too", async () => {
    let installs = 0
    let uninstalls = 0
    /** Settles each install or uninstall started, first started first. */
    const settle: Array<() => void> = []
    const { shown, logged, dialogs } = showing({
      checkCliInstall: notInstalled,
      installCli: () => {
        installs++
        return new Promise((resolve) => {
          settle.push(() => resolve({ ok: true, symlinkPath: "/usr/local/bin/runbooks" }))
        })
      },
      uninstallCli: () => {
        uninstalls++
        return new Promise((resolve) => {
          settle.push(() => resolve({ ok: true, removed: true }))
        })
      },
    })
    const busy = (doing: string) =>
      new CliInstallError({
        message: `Runbooks is already ${doing} the 'runbooks' command. Try again once it has finished.`,
      })
    const { actions, installer } = cliActions(dialogs)
    actions.uninstallCli()
    expect(await Effect.runPromise(Effect.flip(installer.install))).toEqual(busy("uninstalling"))
    settle.shift()?.()
    await Bun.sleep(0)
    // The window asks, then stops waiting, as a reload does: the install runs on.
    const asked = Effect.runFork(installer.install)
    await Bun.sleep(0)
    await Effect.runPromise(Fiber.interrupt(asked))
    actions.uninstallCli()
    expect(await Effect.runPromise(Effect.flip(installer.install))).toEqual(busy("installing"))
    expect([installs, uninstalls]).toEqual([1, 1])
    expect(logged).toEqual(["Main is already running installCli, so uninstallCli was not run."])
    settle.shift()?.()
    await Bun.sleep(0)
    expect(shown).toEqual([
      "info: CLI Uninstalled\nThe 'runbooks' command has been removed from your PATH.\n",
      "info: CLI Installed\nThe 'runbooks' command was installed successfully.\nYou can now run 'runbooks' from any terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
    // Once it has settled, the next runs.
    actions.uninstallCli()
    expect(uninstalls).toBe(2)
  })
})

describe("the CLI menu items", () => {
  it("are in the app menu's cli section on macOS, and Help's elsewhere, running the actions given", () => {
    const ran: string[] = []
    const actions = {
      installCli: () => ran.push("install"),
      uninstallCli: () => ran.push("uninstall"),
    }
    const mac = cliMenu("darwin", actions)
    expect(mac.map(({ menu, section, item }) => [menu, section, item.label])).toEqual([
      ["app", "cli", INSTALL_CLI],
      ["app", "cli", UNINSTALL_CLI],
    ])
    for (const platform of ["linux", "win32"] as const)
      expect(cliMenu(platform, actions).map(({ menu, section }) => [menu, section])).toEqual([
        ["Help", "cli"],
        ["Help", "cli"],
      ])
    for (const { item } of mac)
      if ("click" in item) item.click?.({} as never, undefined, {} as never)
    expect(ran).toEqual(["install", "uninstall"])
  })
})
