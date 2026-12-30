import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { MessageBoxOptions } from "electron"
import { Effect, Exit, Fiber } from "effect"
import { CliInstallError } from "@runbooks/core/errors"
import {
  checkCliInstall,
  classifyLauncher,
  type CliHost,
  currentLauncherContent,
  installCli,
  installUnixLauncher,
  LAUNCHER_MARKER,
  probeLauncher,
  readCliState,
  resolveLaunchTarget,
  uninstallCli,
} from "./cliInstall.ts"
import {
  cliActions,
  type CliInstallDialogs,
  cliMenu,
  INSTALL_CLI,
  installCliWithDialog,
  UNINSTALL_CLI,
  uninstallCliWithDialog,
} from "./cliInstallDialogs.ts"
import { untilInRealTime } from "../test-utils/untilInRealTime.ts"
import { PathNotEdited } from "./windowsPath.ts"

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

function showing(given: Partial<CliInstallDialogs> = {}) {
  const shown: string[] = []
  const logged: string[] = []
  const dialogs: CliInstallDialogs = {
    host: PACKAGED,
    dialog: {
      showErrorBox: (title, content) => void shown.push(`error: ${title}\n${content}`),
      showMessageBox: ((...args: unknown[]) => {
        const options = args.at(-1) as MessageBoxOptions
        shown.push(
          `${options.type}: ${[options.title, options.message, options.detail].join("\n")}`,
        )
        return Promise.resolve({ response: 0, checkboxChecked: false })
      }) as never,
    },
    log: (line) => logged.push(line),
    window: {} as never,
    hasCliToUninstall: () => false,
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
    const { shown, dialogs } = showing({ host: UNPACKAGED })
    await installCliWithDialog(dialogs)
    expect(shown).toEqual([
      "error: The runbooks command wasn't installed.\nThe 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build.",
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
      "info: The runbooks command is already installed.\nThe runbooks command is already installed.\nInstalled at: /usr/local/bin/runbooks",
    ])
  })

  it("installs it and says where", async () => {
    const { shown, dialogs } = showing({
      checkCliInstall: notInstalled,
      installCli: () => Promise.resolve({ ok: true, symlinkPath: "/usr/local/bin/runbooks" }),
    })
    await installCliWithDialog(dialogs)
    expect(shown).toEqual([
      "info: The runbooks command is installed.\nThe runbooks command is installed.\nYou can now run runbooks from any new terminal.\nInstalled at: /usr/local/bin/runbooks",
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

describe("installing over the command an earlier version installed", () => {
  const olderUnix = (app: string) =>
    [
      "#!/bin/sh",
      `# ${LAUNCHER_MARKER}`,
      `app='${app}'`,
      `if [ ! -x "$app" ]; then`,
      `  printf "runbooks: Runbooks was not found at %s. If you moved or reinstalled it, open Runbooks and install the 'runbooks' command again.\\n" "$app" >&2`,
      "  exit 127",
      "fi",
      `for arg in "$@"; do`,
      `  if [ "$arg" = --verbose ]; then exec "$app" "$@"; fi`,
      "done",
      "trap '' HUP",
      "if command -v setsid >/dev/null 2>&1; then",
      `  setsid "$app" "$@" </dev/null >/dev/null 2>&1 &`,
      "else",
      `  if [ -n "\${BASH_VERSION-}" ]; then set -m; fi`,
      `  "$app" "$@" </dev/null >/dev/null 2>&1 &`,
      "fi",
      "",
    ].join("\n")

  const APP = "/Applications/Runbooks.app/Contents/MacOS/Runbooks"
  const IMAGE = "/home/dev/Apps/Runbooks.AppImage"

  it.skipIf(process.platform === "win32").each<[string, CliHost, string]>([
    ["macOS", PACKAGED, APP],
    [
      "Linux",
      { ...PACKAGED, platform: "linux", execPath: "/opt/Runbooks/runbooks" },
      "/opt/Runbooks/runbooks",
    ],
    [
      "an AppImage",
      {
        platform: "linux",
        execPath: "/tmp/.mount_R/runbooks",
        isPackaged: true,
        env: { APPIMAGE: IMAGE, APPDIR: "/tmp/.mount_R" },
      },
      IMAGE,
    ],
  ])("replaces it on %s and says it installed", async (_, host, app) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-older-launcher-"))
    try {
      const file = path.join(tmp, "runbooks")
      fs.writeFileSync(file, olderUnix(app), { mode: 0o755 })
      const current = currentLauncherContent(host, resolveLaunchTarget(host))
      expect(classifyLauncher(probeLauncher(file), current)).toBe("stale")
      const commands: string[] = []
      const { shown, dialogs } = showing({
        host,
        checkCliInstall: (at) => checkCliInstall(at, file),
        installCli: async () => {
          await installUnixLauncher(file, current, async (command) => {
            commands.push(command)
            expect(spawnSync("/bin/sh", ["-c", command]).status).toBe(0)
          })
          return { ok: true, symlinkPath: file }
        },
      })
      await installCliWithDialog(dialogs)
      expect(shown).toEqual([
        `info: The runbooks command is installed.\nThe runbooks command is installed.\nYou can now run runbooks from any new terminal.\nInstalled at: ${file}`,
      ])
      expect(fs.readFileSync(file, "utf8")).toBe(current)
      expect(commands).toHaveLength(1)
      expect(commands[0]).not.toContain("rm ")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("replaces it on Windows and says it installed", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-older-launcher-"))
    try {
      const folder = path.join(tmp, "Runbooks", "bin")
      const file = path.join(folder, "runbooks.cmd")
      const exe = "C:\\Program Files\\Runbooks\\Runbooks.exe"
      const older = [
        "@echo off",
        `rem ${LAUNCHER_MARKER}`,
        "setlocal",
        ":scan",
        'if "%~1"=="" goto detach',
        'if /i "%~1"=="--verbose" goto verbose',
        "shift",
        "goto scan",
        ":verbose",
        `"${exe}" %*`,
        "exit /b %ERRORLEVEL%",
        ":detach",
        'set "ELECTRON_NO_ATTACH_CONSOLE=1"',
        `start "" "${exe}" %*`,
        "",
      ].join("\r\n")
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(file, older)
      const host: CliHost = {
        platform: "win32",
        execPath: exe,
        isPackaged: true,
        env: { LOCALAPPDATA: tmp, PATH: folder },
      }
      const current = currentLauncherContent(host, exe)
      expect(classifyLauncher(probeLauncher(file), current)).toBe("stale")
      expect((await checkCliInstall(host)).installed).toBe(false)
      const { shown, dialogs } = showing({
        host,
        installCli: (given) => installCli(given, () => Promise.resolve()),
      })
      await installCliWithDialog(dialogs)
      expect(shown).toEqual([
        `info: The runbooks command is installed.\nThe runbooks command is installed.\nYou can now run runbooks from any new terminal.\nInstalled at: ${file}`,
      ])
      expect(fs.readFileSync(file, "utf8")).toBe(current)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("uninstalling the runbooks command", () => {
  it("says when it is not installed, and when it is removed", async () => {
    const absent = showing({ uninstallCli: () => Promise.resolve({ ok: true, removed: false }) })
    await uninstallCliWithDialog(absent.dialogs)
    expect(absent.shown).toEqual([
      "info: The runbooks command isn't installed, so there is nothing to uninstall.\nThe runbooks command isn't installed, so there is nothing to uninstall.\n",
    ])
    const removed = showing({ uninstallCli: () => Promise.resolve({ ok: true, removed: true }) })
    await uninstallCliWithDialog(removed.dialogs)
    expect(removed.shown).toEqual([
      "info: The runbooks command is uninstalled.\nThe runbooks command is uninstalled.\n",
    ])
  })

  it("says why it could not, in an error box", async () => {
    const { shown, dialogs } = showing({
      uninstallCli: () => Promise.reject(new Error("left in place")),
    })
    await uninstallCliWithDialog(dialogs)
    expect(shown).toEqual(["error: The runbooks command wasn't uninstalled.\nleft in place"])
  })
})

describe("a failed PATH edit on Windows", () => {
  const AS_IT_WAS = true
  const UNKNOWN = false
  const THERE = true
  const NOT_THERE = false

  async function boxAfter(action: "install" | "uninstall", pathUnchanged: boolean, there: boolean) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-path-edit-"))
    try {
      if (there) {
        const folder = path.join(tmp, "Runbooks", "bin")
        fs.mkdirSync(folder, { recursive: true })
        fs.writeFileSync(path.join(folder, "runbooks.cmd"), "")
      }
      const failing = () => Promise.reject(new PathNotEdited("No reason", pathUnchanged))
      const { shown, dialogs } = showing({
        host: { ...PACKAGED, platform: "win32", env: { LOCALAPPDATA: tmp } },
        installCli: (host) => installCli(host, failing),
        uninstallCli: (host) => uninstallCli(host, failing),
      })
      const run = action === "install" ? installCliWithDialog : uninstallCliWithDialog
      await run(dialogs)
      return shown.map((box) => box.replaceAll(path.join(tmp, "Runbooks", "bin"), "<folder>"))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  const EDIT = 'open "Edit environment variables for your account" from the Start menu'

  it.each([
    [
      "install",
      AS_IT_WAS,
      NOT_THERE,
      "The runbooks command wasn't installed.",
      `runbooks.cmd was written to <folder>, but that folder could not be added to your user PATH: No reason. Nothing in your PATH was changed. To add it yourself, ${EDIT}, add <folder> to Path, and open a new terminal.`,
    ],
    [
      "install",
      UNKNOWN,
      NOT_THERE,
      "The runbooks command may not be installed.",
      `runbooks.cmd was written to <folder>, but Runbooks can't tell whether that folder was added to your user PATH: No reason. Try again, or look yourself: ${EDIT}, and add <folder> to Path if it isn't there. Then open a new terminal.`,
    ],
    [
      "uninstall",
      AS_IT_WAS,
      THERE,
      "The runbooks command is removed, but your PATH wasn't changed.",
      `The 'runbooks' command is removed, but <folder> could not be taken out of your user PATH: No reason. Nothing in your PATH was changed. If it is there, you can take it out yourself: ${EDIT}.`,
    ],
    [
      "uninstall",
      UNKNOWN,
      THERE,
      "The runbooks command is removed, but its folder may still be on your PATH.",
      `The 'runbooks' command is removed, but Runbooks can't tell whether <folder> was taken out of your user PATH: No reason. Look yourself: ${EDIT}, and take <folder> out of Path if it is there.`,
    ],
    [
      "uninstall",
      AS_IT_WAS,
      NOT_THERE,
      "The runbooks command isn't installed, and your PATH wasn't changed.",
      `There was no 'runbooks' command to remove, and <folder> could not be taken out of your user PATH: No reason. Nothing in your PATH was changed. If it is there, you can take it out yourself: ${EDIT}.`,
    ],
    [
      "uninstall",
      UNKNOWN,
      NOT_THERE,
      "The runbooks command isn't installed, but its folder may still be on your PATH.",
      `There was no 'runbooks' command to remove, and Runbooks can't tell whether <folder> was taken out of your user PATH: No reason. Look yourself: ${EDIT}, and take <folder> out of Path if it is there.`,
    ],
  ] as const)(
    "titles the %s box for what is known (PATH as it was: %p, command there: %p)",
    async (action, pathUnchanged, there, title, text) => {
      expect(await boxAfter(action, pathUnchanged, there)).toEqual([`error: ${title}\n${text}`])
    },
  )
})

const QUESTION = {
  type: "warning",
  title: "Uninstall the runbooks command?",
  message: "Uninstall the runbooks command?",
  detail:
    "Terminals and AI agents that use the runbooks command can't until you install it again. This app, your runbooks and your sessions stay as they are.",
  buttons: ["Cancel", "Uninstall"],
  defaultId: 0,
  cancelId: 0,
}

function asking(answer: () => Promise<{ readonly response: number }>) {
  const window = { name: "the app's window" } as never
  const boxes: unknown[][] = []
  const removedFrom: CliHost[] = []
  const { shown, logged, dialogs } = showing({
    window,
    hasCliToUninstall: () => true,
    uninstallCli: (host) => {
      removedFrom.push(host)
      return Promise.resolve({ ok: true, removed: true })
    },
  })
  const asked = {
    ...dialogs,
    dialog: {
      ...dialogs.dialog,
      showMessageBox: ((...args: unknown[]) => {
        boxes.push(args)
        return args.length === 2 ? answer() : Promise.resolve({ response: 0 })
      }) as never,
    },
  }
  return { window, boxes, removedFrom, errors: shown, logged, dialogs: asked }
}

describe("the question before the runbooks command is uninstalled", () => {
  it("belongs to the app's window and has Cancel as its default, which removes nothing and shows nothing more", async () => {
    const { window, boxes, removedFrom, errors, logged, dialogs } = asking(() =>
      Promise.resolve({ response: 0 }),
    )
    await uninstallCliWithDialog(dialogs)
    expect(boxes).toEqual([[window, QUESTION]])
    expect([removedFrom, errors, logged]).toEqual([[], [], []])
  })

  it("removes the command once on Uninstall, then says so", async () => {
    const { window, boxes, removedFrom, dialogs } = asking(() => Promise.resolve({ response: 1 }))
    await uninstallCliWithDialog(dialogs)
    expect(removedFrom).toEqual([PACKAGED])
    expect(boxes).toEqual([
      [window, QUESTION],
      [
        {
          type: "info",
          title: "The runbooks command is uninstalled.",
          message: "The runbooks command is uninstalled.",
        },
      ],
    ])
  })

  it("is logged when it can't be shown, and nothing is removed or shown, and the next choice asks again", async () => {
    const failures: ReadonlyArray<readonly [string, () => Promise<never>]> = [
      ["no display", () => Promise.reject(new Error("no display"))],
      [
        "Object has been destroyed",
        () => {
          throw new TypeError("Object has been destroyed")
        },
      ],
    ]
    for (const [reason, failure] of failures) {
      const { boxes, removedFrom, errors, logged, dialogs } = asking(failure)
      const { actions } = cliActions(dialogs)
      actions.uninstallCli()
      await Bun.sleep(0)
      const line = `The CLI uninstall's question could not be shown: ${reason}`
      expect(logged).toEqual([line])
      actions.uninstallCli()
      await Bun.sleep(0)
      expect(logged).toEqual([line, line])
      expect(boxes).toHaveLength(2)
      expect([removedFrom, errors]).toEqual([[], []])
    }
  })

  it("holds off another choice while it is open, and while the command is being removed", async () => {
    let answer: (given: { readonly response: number }) => void = () => {}
    let removed: () => void = () => {}
    let removals = 0
    const { boxes, logged, dialogs } = asking(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const { actions } = cliActions({
      ...dialogs,
      uninstallCli: () => {
        removals++
        return new Promise((resolve) => {
          removed = () => resolve({ ok: true, removed: true })
        })
      },
    })
    const BUSY = "Main is already running uninstallCli, so uninstallCli was not run."
    actions.uninstallCli()
    await Bun.sleep(0)
    actions.uninstallCli()
    await Bun.sleep(0)
    expect([boxes.length, removals, logged]).toEqual([1, 0, [BUSY]])

    answer({ response: 1 })
    await Bun.sleep(0)
    actions.uninstallCli()
    await Bun.sleep(0)
    expect([boxes.length, removals, logged]).toEqual([1, 1, [BUSY, BUSY]])

    removed()
    await Bun.sleep(0)
    actions.uninstallCli()
    await Bun.sleep(0)
    expect(boxes.map((args) => args.length)).toEqual([2, 1, 2])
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
      "info: The runbooks command is installed.\nThe runbooks command is installed.\nYou can now run runbooks from any new terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
    actions.uninstallCli()
    await Bun.sleep(0)
    expect([installs, uninstalls]).toEqual([1, 1])
  })
})

describe.skipIf(process.platform === "win32")("after PowerShell fails on Windows", () => {
  const TIME_LIMIT_MS = 30_000
  const NEVER_ENDS = "exec sleep 60"
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it.each([
    ["never ends", NEVER_ENDS, "PowerShell didn't finish within 30 seconds", 2],
    ["is killed", "kill -KILL $$", "PowerShell was stopped before it finished", 2],
    ["isn't there", undefined, "PowerShell could not start", 0],
  ])(
    "starts a second install and a second uninstall when it %s",
    async (_, body, reason, runsEach) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-failing-powershell-"))
      try {
        if (body !== undefined) {
          fs.writeFileSync(
            path.join(tmp, "C:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
            `#!/bin/sh\necho "$RUNBOOKS_PATH_ACTION" >> "$OUT/asked"\n${body}\n`,
            { mode: 0o755 },
          )
        }
        const { shown, logged, dialogs } = showing({
          host: {
            platform: "win32",
            execPath: "C:\\Program Files\\Runbooks\\Runbooks.exe",
            isPackaged: true,
            env: {
              LOCALAPPDATA: path.join(tmp, "local"),
              SystemRoot: "C:\\Win",
              PATH: `${tmp}:/usr/bin:/bin`,
              OUT: tmp,
            },
          },
          installCli,
          uninstallCli,
        })
        const { actions } = cliActions(dialogs)

        const asked = path.join(tmp, "asked")
        const askedFor = () => (fs.existsSync(asked) ? fs.readFileSync(asked, "utf8") : "")
        const chosen = ["installCli", "installCli", "uninstallCli", "uninstallCli"] as const
        for (const [index, action] of chosen.entries()) {
          actions[action]()
          if (body === NEVER_ENDS) {
            await untilInRealTime(() => askedFor().split("\n").length > index + 1)
            jest.advanceTimersByTime(TIME_LIMIT_MS)
          }
          await untilInRealTime(() => shown.length + logged.length > index)
        }

        expect(logged).toEqual([])
        expect(shown.map((box) => box.includes(reason))).toEqual([true, true, true, true])
        expect(askedFor()).toBe("add\n".repeat(runsEach) + "remove\n".repeat(runsEach))
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    },
    30_000,
  )
})

const DEVELOPMENT_BUILD =
  "The 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build."

describe("the welcome screen's install (InstallCli)", () => {
  it("fails with why a development build can't, and shows no error box, where the menu's item shows one", async () => {
    const { shown, dialogs } = showing({ host: UNPACKAGED })
    const { actions, installer } = cliActions(dialogs)
    expect(await Effect.runPromise(Effect.flip(installer.install))).toEqual(
      new CliInstallError({ message: DEVELOPMENT_BUILD }),
    )
    expect(shown).toEqual([])
    actions.installCli()
    await Bun.sleep(0)
    expect(shown).toEqual([`error: The runbooks command wasn't installed.\n${DEVELOPMENT_BUILD}`])
  })

  it("installs it, or finds it installed, and says so in main's dialog, as the menu's item does", async () => {
    const fresh = showing({
      checkCliInstall: notInstalled,
      installCli: () => Promise.resolve({ ok: true, symlinkPath: "/usr/local/bin/runbooks" }),
    })
    await Effect.runPromise(cliActions(fresh.dialogs).installer.install)
    expect(fresh.shown).toEqual([
      "info: The runbooks command is installed.\nThe runbooks command is installed.\nYou can now run runbooks from any new terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
    const already = showing({ checkCliInstall: installed() })
    await Effect.runPromise(cliActions(already.dialogs).installer.install)
    expect(already.shown).toEqual([
      "info: The runbooks command is already installed.\nThe runbooks command is already installed.\nInstalled at: /usr/local/bin/runbooks",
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
      "info: The runbooks command is uninstalled.\nThe runbooks command is uninstalled.\n",
      "info: The runbooks command is installed.\nThe runbooks command is installed.\nYou can now run runbooks from any new terminal.\nInstalled at: /usr/local/bin/runbooks",
    ])
    actions.uninstallCli()
    expect(uninstalls).toBe(2)
  })
})

describe("whether the runbooks command is installed, on Windows after an install in this run", () => {
  let tmp = ""
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-cli-state-"))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const added = () => Promise.resolve()

  function onWindows(editPath: () => Promise<void> = added) {
    const { dialogs, shown } = showing({
      host: { ...PACKAGED, platform: "win32", env: { LOCALAPPDATA: tmp, Path: "" } },
      installCli: (host) => installCli(host, editPath),
      uninstallCli: (host) => uninstallCli(host, added),
      readCliState: (host, paths) =>
        readCliState(host, {
          ...paths,
          launcherPath: path.join(tmp, "Runbooks", "bin", "runbooks.cmd"),
          packagedLauncherPath: path.join(tmp, "usr-bin-runbooks"),
        }),
    })
    return { ...cliActions(dialogs), shown }
  }

  it.each(["the dialog's install", "the menu's item"])(
    "is installed after %s, and not after an uninstall",
    async (by) => {
      const { actions, installer, shown } = onWindows()
      const state = () => Effect.runPromise(installer.state)
      expect(await state()).toBe("notInstalled")
      if (by === "the menu's item") actions.installCli()
      else await Effect.runPromise(installer.install)
      await untilInRealTime(() => shown.length === 1)
      expect(await state()).toBe("installed")

      actions.uninstallCli()
      await untilInRealTime(() => shown.length === 2)
      fs.writeFileSync(
        path.join(tmp, "Runbooks", "bin", "runbooks.cmd"),
        currentLauncherContent(
          { ...PACKAGED, platform: "win32", env: { LOCALAPPDATA: tmp } },
          PACKAGED.execPath,
        ),
      )
      expect(await state()).toBe("notInstalled")
    },
  )

  it.each([
    ["a failed PATH step", new PathNotEdited("No reason", true)],
    ["a cancelled install", new Error("User canceled. (-128)")],
  ])("is not installed after %s, though the launcher is written", async (_, error) => {
    const { installer } = onWindows(() => Promise.reject(error))
    await Effect.runPromiseExit(installer.install)
    expect(await Effect.runPromise(installer.state)).toBe("notInstalled")
  })

  it("is unknown, with a line in the log, when the read fails", async () => {
    const { dialogs, logged } = showing({
      readCliState: () => {
        throw new Error("No reading")
      },
    })
    expect(await Effect.runPromise(cliActions(dialogs).installer.state)).toBe("unknown")
    expect(logged).toHaveLength(1)
  })
})

describe("the CLI menu items", () => {
  it.each(["darwin", "linux", "win32"] as const)("are named for what they do on %s", (platform) => {
    const actions = { installCli: () => {}, uninstallCli: () => {} }
    expect(cliMenu(platform, actions).map(({ item }) => item.label)).toEqual([
      "Install 'runbooks' Command in PATH",
      "Uninstall 'runbooks' Command from PATH…",
    ])
  })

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
