import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Fiber, Option, Stream } from "effect"
import type { LoginPathState } from "@runbooks/core/protocol"
import {
  appendPathEntries,
  isTerminalLaunch,
  makeLivePath,
  parseEnvDump,
  populateShellEnv,
  readLoginShellPath,
} from "./shellEnvironment.ts"

// Ported from the old app's electron/main/shell-env.test.ts. Each test gives
// its own environment object for process.env, so none changes this one.

const MARKER = "__RUNBOOKS_SHELL_ENV_MARKER__"

describe("isTerminalLaunch", () => {
  it("treats TERM alone as a terminal launch (GNOME Terminal, Konsole, xterm, ssh)", () => {
    expect(isTerminalLaunch({ TERM: "xterm-256color" })).toBe(true)
  })

  it("still honors TERM_PROGRAM, which the e2e suite sets to skip the capture", () => {
    expect(isTerminalLaunch({ TERM_PROGRAM: "runbooks-e2e" })).toBe(true)
  })

  it("still honors ITERM_SESSION_ID", () => {
    expect(isTerminalLaunch({ ITERM_SESSION_ID: "w0t0p0:1234" })).toBe(true)
  })

  it("treats a launchd / desktop-entry env as a GUI launch", () => {
    expect(isTerminalLaunch({ PATH: "/usr/bin:/bin", HOME: "/Users/me", SHELL: "/bin/zsh" })).toBe(
      false,
    )
  })

  it("treats TERM=linux as a GUI launch from a desktop session started on a TTY", () => {
    expect(isTerminalLaunch({ TERM: "linux", SHELL: "/bin/zsh" })).toBe(false)
    expect(isTerminalLaunch({ TERM: "linux", TERM_PROGRAM: "runbooks-e2e" })).toBe(true)
  })
})

describe("parseEnvDump", () => {
  it("skips rc-file noise printed before the marker", () => {
    const stdout = `Last login: Mon\n\u001b[1mwelcome\u001b[0m\n${MARKER}\0A=1\0B=two\0`
    expect(parseEnvDump(stdout)).toEqual([
      ["A", "1"],
      ["B", "two"],
    ])
  })

  it("keeps '=' and newlines inside values, and empty values", () => {
    const pem = "-----BEGIN KEY-----\nabc=\n-----END KEY-----"
    const stdout = `${MARKER}\0OPTS=--flag=value\0KEY=${pem}\0EMPTY=\0`
    expect(parseEnvDump(stdout)).toEqual([
      ["OPTS", "--flag=value"],
      ["KEY", pem],
      ["EMPTY", ""],
    ])
  })

  it("skips entries without '='", () => {
    expect(parseEnvDump(`${MARKER}\0garbage\0A=1\0`)).toEqual([["A", "1"]])
  })

  it("returns [] when the marker is missing", () => {
    expect(parseEnvDump("A=1\0B=2\0")).toEqual([])
  })
})

/** What `promise` rejects with. It fails the test when it does not reject. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error("It did not reject.")
}

/** Waits until `holds`, or fails after two seconds. */
const until = async (holds: () => boolean) => {
  for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
  if (!holds()) throw new Error("It did not happen within two seconds.")
}

let tmpDir = ""
/** Where a stuck shell writes its pid and its child's (`stuck`). */
let pidsFile = ""
beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-shell-env-")))
  pidsFile = nodePath.join(tmpDir, "pids")
})
afterEach(() => {
  // A test that failed may leave a stuck shell's group: it goes too.
  const [shellPid, childPid] = stuckPids()
  for (const target of [shellPid === undefined ? undefined : -shellPid, childPid])
    if (target !== undefined)
      try {
        process.kill(target, "SIGKILL")
      } catch {
        /* gone already */
      }
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

/**
 * Profile lines that hang like an interactive shell's: SIGTERM ignored, as
 * `-i` makes bash and zsh do, and so by the children too, a child in the
 * background, the shell's pid and that child's written to `pidsFile`, then
 * a wait longer than any test's.
 */
const stuck = (): string[] => [
  "trap '' TERM",
  "sleep 30 &",
  `echo "$$ $!" > '${pidsFile}'`,
  "sleep 30",
]

/** The stuck shell's pid and its child's, once it has written them. */
function stuckPids(): number[] {
  if (pidsFile === "" || !fs.existsSync(pidsFile)) return []
  return fs.readFileSync(pidsFile, "utf8").trim().split(" ").map(Number)
}

/** Whether `pid`, or the process group `-pid` names, is gone. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

/**
 * Whether no process of the stuck shell's group is alive: the shell, its
 * child, and the group (which `detached` gives the shell's pid), checked by
 * pid. False until the shell has written them.
 */
function stuckGroupGone(): boolean {
  const [shellPid, childPid] = stuckPids()
  if (shellPid === undefined || childPid === undefined) return false
  return gone(shellPid) && gone(childPid) && gone(-shellPid)
}

/** How much later than its bound a stopped read may return, on a busy machine. */
const MARGIN_MS = 2_000

/** Lines that print `bytes` bytes, as a profile that prints without end does. */
const loud = (bytes: number): string => `head -c ${bytes} /dev/zero | tr '\\0' x`

/** A stand-in for the user's $SHELL: runs `rcLines`, as an rc file would, then the capture script ("$2", after -ilc). */
function fakeShell(rcLines: string[]): string {
  const shell = nodePath.join(tmpDir, "fake-shell")
  fs.writeFileSync(shell, ["#!/bin/sh", ...rcLines, 'exec /bin/sh -c "$2"', ""].join("\n"), {
    mode: 0o755,
  })
  return shell
}

describe.skipIf(process.platform === "win32")("populateShellEnv", () => {
  const rc = ["echo 'rc-file noise'", "export GITLAB_HOST=gitlab.from-rc", "export SHLVL=99"]

  it("keeps the env inherited from a terminal that sets only TERM", () => {
    const env = {
      PATH: "/usr/bin:/bin",
      SHELL: fakeShell(rc),
      TERM: "xterm-256color",
      GITLAB_HOST: "gitlab.corp",
    }
    populateShellEnv({ platform: "linux", env, log: () => {} })
    expect(env.GITLAB_HOST).toBe("gitlab.corp")
  })

  it("on a GUI launch, lets login-shell values win except for protected keys", () => {
    const logged: string[] = []
    const shell = fakeShell(rc)
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      SHELL: shell,
      SHLVL: "7",
      GITLAB_HOST: "gitlab.session",
    }
    populateShellEnv({ platform: "linux", env, log: (line) => logged.push(line) })
    expect(env.GITLAB_HOST).toBe("gitlab.from-rc")
    expect(env.SHLVL).toBe("7")
    expect(logged).toEqual([
      expect.stringMatching(
        new RegExp(`^shell-env: Populated process.env from ${shell} \\(\\d+ vars\\)$`),
      ),
    ])
  })

  it("kills, at its bound, a login shell that ignores SIGTERM, and what its profile started", async () => {
    const logged: string[] = []
    const env = { PATH: "/usr/bin:/bin", SHELL: fakeShell(stuck()) }
    const start = Date.now()
    populateShellEnv({ platform: "linux", env, log: (line) => logged.push(line), timeoutMs: 500 })
    expect(Date.now() - start).toBeLessThan(500 + MARGIN_MS)
    expect(logged).toEqual(["shell-env: Login shell's output didn't end within 0.5 seconds"])
    expect(env).toEqual({ PATH: "/usr/bin:/bin", SHELL: env.SHELL })
    await until(stuckGroupGone)
  })

  it("kills a login shell that prints more than its cap, and says what the cap is", async () => {
    const logged: string[] = []
    const shell = fakeShell([...stuck().slice(0, 3), loud(5_000), "sleep 30"])
    const env = { PATH: "/usr/bin:/bin", SHELL: shell }
    const start = Date.now()
    populateShellEnv({
      platform: "linux",
      env,
      log: (line) => logged.push(line),
      timeoutMs: 20_000,
      outputCapBytes: 1_000,
    })
    expect(Date.now() - start).toBeLessThan(MARGIN_MS)
    expect(logged).toEqual([
      "shell-env: Login shell printed more than 1000 bytes, the most the capture takes",
    ])
    expect(env).toEqual({ PATH: "/usr/bin:/bin", SHELL: shell })
    await until(stuckGroupGone)
  })

  it("does nothing on Windows, and says why when there is no shell to run", () => {
    const windows = { SHELL: fakeShell(rc), GITLAB_HOST: "gitlab.session" }
    populateShellEnv({ platform: "win32", env: windows, log: () => {} })
    expect(windows.GITLAB_HOST).toBe("gitlab.session")
    const logged: string[] = []
    const none: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" }
    populateShellEnv({ platform: "darwin", env: none, log: (line) => logged.push(line) })
    expect(none).toEqual({ PATH: "/usr/bin:/bin" })
    expect(logged).toEqual(["shell-env: SHELL is not set; cannot capture user shell environment"])
  })
})

describe.skipIf(process.platform === "win32")("readLoginShellPath", () => {
  it("reads the PATH the login shell's rc files set, even on a terminal launch", async () => {
    const shell = fakeShell(["echo 'rc-file noise'", 'export PATH="/from/rc:$PATH"'])
    const env = { PATH: "/usr/bin:/bin", SHELL: shell, TERM: "xterm-256color" }
    const { shell: used, path } = await readLoginShellPath({ platform: "linux", env })
    expect(used).toBe(shell)
    expect(path.split(":")[0]).toBe("/from/rc")
  })

  it("leaves the environment alone", async () => {
    const shell = fakeShell(['export PATH="/from/rc:$PATH"', "export GITLAB_HOST=gitlab.from-rc"])
    const env = { PATH: "/usr/bin:/bin", SHELL: shell }
    const before = { ...env }
    await readLoginShellPath({ platform: "linux", env })
    expect(env).toEqual(before)
  })

  it("returns soon after the shell exits, though a background job holds its stdout open", async () => {
    const shell = fakeShell(["(sleep 5) &", 'export PATH="/from/rc:$PATH"'])
    const start = Date.now()
    const { path } = await readLoginShellPath({
      platform: "linux",
      env: { PATH: "/usr/bin:/bin", SHELL: shell },
    })
    expect(path.startsWith("/from/rc:")).toBe(true)
    expect(Date.now() - start).toBeLessThan(4000)
  })

  it("rejects at its bound, and kills a login shell that ignores SIGTERM and what its profile started", async () => {
    const shell = fakeShell(stuck())
    const start = Date.now()
    const error = await rejection(
      readLoginShellPath({ platform: "linux", env: { SHELL: shell }, timeoutMs: 500 }),
    )
    expect(Date.now() - start).toBeLessThan(500 + MARGIN_MS)
    expect(error.message).toBe(`${shell} didn't finish within 0.5 seconds.`)
    await until(stuckGroupGone)
  }, 10_000)

  it("rejects once the shell prints more than its cap, saying what the cap is, and kills it", async () => {
    const shell = fakeShell([...stuck().slice(0, 3), loud(5_000), "sleep 30"])
    const start = Date.now()
    const error = await rejection(
      readLoginShellPath({
        platform: "linux",
        env: { SHELL: shell },
        timeoutMs: 20_000,
        outputCapBytes: 1_000,
      }),
    )
    expect(Date.now() - start).toBeLessThan(MARGIN_MS)
    expect(error.message).toBe(
      `${shell} printed more than 1000 bytes, the most a read of PATH takes.`,
    )
    await until(stuckGroupGone)
  }, 10_000)

  it("rejects, saying why, when SHELL isn't set or the shell prints no env, and on Windows", async () => {
    expect((await rejection(readLoginShellPath({ platform: "linux", env: {} }))).message).toBe(
      "SHELL isn't set, so there's no login shell to read PATH from.",
    )
    const missing = nodePath.join(tmpDir, "no-such-shell")
    expect(
      (await rejection(readLoginShellPath({ platform: "linux", env: { SHELL: missing } }))).message,
    ).toMatch(/^Couldn't run .*no-such-shell/)
    const quiet = nodePath.join(tmpDir, "quiet-shell")
    fs.writeFileSync(quiet, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    expect(
      (await rejection(readLoginShellPath({ platform: "linux", env: { SHELL: quiet } }))).message,
    ).toBe(`${quiet} printed no PATH.`)
    expect(
      (await rejection(readLoginShellPath({ platform: "win32", env: { SHELL: quiet } }))).message,
    ).toBe(
      "Runbooks can't read PATH again on Windows yet. Restart Runbooks to pick up a changed PATH.",
    )
  })
})

describe("appendPathEntries", () => {
  it("adds the entries it doesn't have to the end, in order, once each, and keeps the rest in place", () => {
    expect(appendPathEntries("/a:/b", ["/c", "/a", "", "/d", "/c"], ":")).toEqual({
      path: "/a:/b:/c:/d",
      added: ["/c", "/d"],
    })
    expect(appendPathEntries("", ["/a"], ":")).toEqual({ path: "/a", added: ["/a"] })
    expect(appendPathEntries("/a", ["/a"], ":")).toEqual({ path: "/a", added: [] })
  })
})

describe("the live PATH", () => {
  it("gives runs no PATH until a read adds to it, then the PATH with the new folders on the end", async () => {
    const logged: string[] = []
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" }
    let login = "/usr/bin:/bin"
    const live = makeLivePath({
      platform: "darwin",
      env,
      log: (line) => logged.push(line),
      read: () => Promise.resolve({ shell: "/bin/zsh", path: login }),
    })
    live.refresh()
    await Bun.sleep(5)
    expect(await Effect.runPromise(live.runEnvironment)).toEqual({})
    login = "/opt/homebrew/bin:/usr/bin:/bin"
    live.refresh()
    await until(() => env.PATH !== "/usr/bin:/bin")
    expect(env.PATH).toBe("/usr/bin:/bin:/opt/homebrew/bin")
    expect(await Effect.runPromise(live.runEnvironment)).toEqual({
      PATH: "/usr/bin:/bin:/opt/homebrew/bin",
    })
    expect(logged).toEqual(["shell-env: Added to PATH from /bin/zsh: /opt/homebrew/bin"])
  })

  /**
   * A reader whose reads end when the test says: each waits until it calls
   * `finish` with the PATH the login shell gives, or `fail` with why it
   * gives none.
   */
  function heldReads() {
    const reads: Array<{ finish: (path: string) => void; fail: (why: string) => void }> = []
    const read = () =>
      new Promise<{ shell: string; path: string }>((resolve, reject) => {
        reads.push({
          finish: (path) => resolve({ shell: "/bin/zsh", path }),
          fail: (why) => reject(new Error(why)),
        })
      })
    /** The `at`th read the reader was asked for, from 0. */
    const nth = (at: number) => {
      const held = reads[at]
      if (held === undefined) throw new Error(`There was no read ${at}.`)
      return held
    }
    return { reads, read, nth }
  }

  /** A check's wait for a read (`freshPath`), and its answer once it has one. */
  function check(live: ReturnType<typeof makeLivePath>) {
    const seen: { done: boolean; answer?: Option.Option<{ readonly message: string }> } = {
      done: false,
    }
    void Effect.runPromise(live.freshPath).then((answer) => {
      seen.done = true
      seen.answer = answer
    })
    return seen
  }

  it("runs one read at a time: the switches and checks that ask during it share one more", async () => {
    const held = heldReads()
    const live = makeLivePath({
      platform: "linux",
      env: { PATH: "/usr/bin", SHELL: "/bin/zsh" },
      log: () => {},
      read: held.read,
    })
    live.refresh()
    live.refresh()
    live.refresh()
    const checks = [check(live), check(live)]
    await Bun.sleep(10)
    expect(held.reads).toHaveLength(1)
    held.nth(0).finish("/usr/bin")
    await until(() => held.reads.length === 2)
    await Bun.sleep(10)
    expect(held.reads).toHaveLength(2)
    held.nth(1).finish("/usr/bin")
    await until(() => checks.every(({ done }) => done))
    await Bun.sleep(10)
    expect(held.reads).toHaveLength(2)
  })

  it("has a check wait for a read that starts after it asks: the one queued after the read running, or else one it starts", async () => {
    const held = heldReads()
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", SHELL: "/bin/zsh" }
    const live = makeLivePath({ platform: "linux", env, log: () => {}, read: held.read })
    live.refresh()
    const queued = check(live)
    // A switch during the read joins the check's.
    live.refresh()
    held.nth(0).finish("/usr/bin:/opt/one")
    await until(() => held.reads.length === 2)
    // The read that ended started before the check asked.
    expect(queued.done).toBe(false)
    expect(env.PATH).toBe("/usr/bin:/opt/one")
    held.nth(1).finish("/usr/bin:/opt/two")
    await until(() => queued.done)
    expect(queued.answer).toEqual(Option.none())
    expect(env.PATH).toBe("/usr/bin:/opt/one:/opt/two")
    expect(held.reads).toHaveLength(2)

    const started = check(live)
    await until(() => held.reads.length === 3)
    await Bun.sleep(10)
    expect(started.done).toBe(false)
    held.nth(2).finish("/usr/bin:/opt/three")
    await until(() => started.done)
    expect(env.PATH).toBe("/usr/bin:/opt/one:/opt/two:/opt/three")
  })

  it("keeps PATH as it was when a read fails, and says why in main's log and to each check that waited for it", async () => {
    const held = heldReads()
    const logged: string[] = []
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", SHELL: "/bin/zsh" }
    const live = makeLivePath({
      platform: "linux",
      env,
      log: (line) => logged.push(line),
      read: held.read,
    })
    live.refresh()
    held.nth(0).finish("/usr/bin:/opt/homebrew/bin")
    await until(() => env.PATH !== "/usr/bin")
    live.refresh()
    const checks = [check(live), check(live)]
    held.nth(1).finish("/usr/bin")
    await until(() => held.reads.length === 3)
    held.nth(2).fail("/bin/zsh printed no PATH.")
    await until(() => checks.every(({ done }) => done))
    const why = Option.some({
      message: "Runbooks couldn't read PATH again from your login shell: /bin/zsh printed no PATH.",
    })
    expect(checks.map(({ answer }) => answer)).toEqual([why, why])
    expect(env.PATH).toBe("/usr/bin:/opt/homebrew/bin")
    expect(await Effect.runPromise(live.runEnvironment)).toEqual({
      PATH: "/usr/bin:/opt/homebrew/bin",
    })
    expect(logged).toEqual([
      "shell-env: Added to PATH from /bin/zsh: /opt/homebrew/bin",
      "shell-env: PATH was not read again: /bin/zsh printed no PATH.",
    ])
  })

  it("reads again at each switch, however soon after the last read ended: there is no rate limit", async () => {
    let reads = 0
    const live = makeLivePath({
      platform: "linux",
      env: { PATH: "/usr/bin", SHELL: "/bin/zsh" },
      log: () => {},
      read: () => {
        reads++
        return Promise.resolve({ shell: "/bin/zsh", path: "/usr/bin" })
      },
    })
    expect(await Effect.runPromise(live.freshPath)).toEqual(Option.none())
    expect(reads).toBe(1)
    live.refresh()
    await until(() => reads === 2)
    await Bun.sleep(10)
    live.refresh()
    await until(() => reads === 3)
    expect(await Effect.runPromise(live.freshPath)).toEqual(Option.none())
    expect(reads).toBe(4)
  })

  /** What `live.reads` says, each in turn, from now: until `stop` is called. */
  function following(live: ReturnType<typeof makeLivePath>) {
    const said: LoginPathState[] = []
    const fiber = Effect.runFork(
      Stream.runForEach(live.reads, (state) => Effect.sync(() => said.push(state))),
    )
    return { said, stop: () => Effect.runPromise(Fiber.interrupt(fiber)) }
  }

  it("says the reads fail once for each failure: from a read that fails until one ends well, whoever asked", async () => {
    const held = heldReads()
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", SHELL: "/bin/zsh" }
    const live = makeLivePath({ platform: "linux", env, log: () => {}, read: held.read })
    const reads = following(live)
    await until(() => reads.said.length === 1)
    const noPath =
      "Runbooks couldn't read PATH again from your login shell: /bin/zsh printed no PATH."
    const slow =
      "Runbooks couldn't read PATH again from your login shell: /bin/zsh didn't finish within 10 seconds."
    const failure = (n: number, message: string): LoginPathState => ({
      _tag: "NotRead",
      failure: n,
      message,
    })
    /** Asks for the `n`th read, from 0, as a switch does, or a check when `checked`, and ends it with `end`. */
    const read = async (
      n: number,
      end: (pending: ReturnType<typeof held.nth>) => void,
      checked = false,
    ) => {
      const asked = checked ? check(live) : undefined
      if (!checked) live.refresh()
      await until(() => held.reads.length === n + 1)
      end(held.nth(n))
      if (asked !== undefined) await until(() => asked.done)
      await Bun.sleep(10)
    }

    // A read that ends well, before any fails, says nothing new.
    await read(0, (r) => r.finish("/usr/bin"))
    expect(reads.said).toEqual([{ _tag: "Read" }])
    // The first that fails starts failure 1.
    await read(1, (r) => r.fail("/bin/zsh printed no PATH."))
    expect(reads.said).toEqual([{ _tag: "Read" }, failure(1, noPath)])
    // Failing again the same way, at a switch or a check, says nothing new.
    await read(2, (r) => r.fail("/bin/zsh printed no PATH."))
    await read(3, (r) => r.fail("/bin/zsh printed no PATH."), true)
    expect(reads.said).toEqual([{ _tag: "Read" }, failure(1, noPath)])
    // Failing another way is the same failure, with its why.
    await read(4, (r) => r.fail("/bin/zsh didn't finish within 10 seconds."))
    expect(reads.said).toEqual([{ _tag: "Read" }, failure(1, noPath), failure(1, slow)])
    // A read that ends well ends it, and the next that fails starts failure 2.
    await read(5, (r) => r.finish("/usr/bin"), true)
    await read(6, (r) => r.finish("/usr/bin"))
    await read(7, (r) => r.fail("/bin/zsh printed no PATH."), true)
    expect(reads.said).toEqual([
      { _tag: "Read" },
      failure(1, noPath),
      failure(1, slow),
      { _tag: "Read" },
      failure(2, noPath),
    ])
    // A watch that starts now hears the failure at once.
    const later = following(live)
    await until(() => later.said.length === 1)
    expect(later.said).toEqual([failure(2, noPath)])
    await reads.stop()
    await later.stop()
  })

  it("reads nothing on Windows, and gives a check none at once", async () => {
    let reads = 0
    const windows = makeLivePath({
      platform: "win32",
      env: {},
      log: () => {},
      read: () => {
        reads++
        return Promise.resolve({ shell: "cmd", path: "C:\\x" })
      },
    })
    const said = following(windows)
    windows.refresh()
    expect(await Effect.runPromise(windows.freshPath)).toEqual(Option.none())
    expect(reads).toBe(0)
    await Bun.sleep(10)
    expect(said.said).toEqual([{ _tag: "Read" }])
    await said.stop()
  })
})

describe.skipIf(process.platform === "win32")(
  "the live PATH, with a login shell that hangs",
  () => {
    it("stops a read the shell doesn't finish within its time limit, keeps PATH, and tells the check why", async () => {
      const shell = fakeShell(stuck())
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: shell }
      const live = makeLivePath({
        platform: "linux",
        env,
        log: () => {},
        read: (host) => readLoginShellPath({ ...host, timeoutMs: 500 }),
      })
      const start = Date.now()
      const notRead = await Effect.runPromise(live.freshPath)
      expect(Date.now() - start).toBeLessThan(500 + MARGIN_MS)
      expect(Option.map(notRead, ({ message }) => message)).toEqual(
        Option.some(
          `Runbooks couldn't read PATH again from your login shell: ${shell} didn't finish within 0.5 seconds.`,
        ),
      )
      expect(env.PATH).toBe("/usr/bin:/bin")
      await until(stuckGroupGone)
    }, 10_000)
  },
)
