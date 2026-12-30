import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Fiber, Option, Stream } from "effect"
import type { LoginPathState } from "@runbooks/core/protocol"
import { untilInRealTime } from "../test-utils/untilInRealTime.ts"
import {
  appendPathEntries,
  isTerminalLaunch,
  makeLivePath,
  parseEnvDump,
  populateShellEnv,
  readLoginShellPath,
} from "./shellEnvironment.ts"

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

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error("It did not reject.")
}

/** The ceiling costs a passing test nothing and is far above what a loaded machine takes to reap a killed group. */
const until = async (holds: () => boolean) => {
  for (let i = 0; i < UNTIL_MS / 10 && !holds(); i++) await Bun.sleep(10)
  if (!holds()) throw new Error(`It did not happen within ${UNTIL_MS / 1000} seconds.`)
}

let tmpDir = ""
let pidsFile = ""
let startedFile = ""
beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-shell-env-")))
  pidsFile = nodePath.join(tmpDir, "pids")
  startedFile = nodePath.join(tmpDir, "started")
})
afterEach(() => {
  jest.useRealTimers()
  const [shellPid, childPid] = stuckPids()
  for (const target of [shellPid === undefined ? undefined : -shellPid, childPid])
    if (target !== undefined)
      try {
        process.kill(target, "SIGKILL")
      } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// Longer than any test, so a read that waited for the stuck shell fails.
const HANG_S = 90
const hangsOpen = (): string[] => [
  `echo "$$" > '${startedFile}'`,
  "trap '' TERM",
  `sleep ${HANG_S} &`,
  `echo "$$ $!" > '${pidsFile}'`,
]
const stuck = (): string[] => [...hangsOpen(), `exec sleep ${HANG_S}`]

function stuckPids(): number[] {
  const file = [pidsFile, startedFile].find((one) => one !== "" && fs.existsSync(one))
  if (file === undefined) return []
  return fs.readFileSync(file, "utf8").trim().split(" ").map(Number)
}

function sinceShellStarted(): number {
  if (!fs.existsSync(startedFile)) throw new Error("The shell never ran its profile's first line.")
  return Date.now() - fs.statSync(startedFile).mtimeMs
}

/** A busy machine can take longer than a bound to start a shell, so `read` runs again with twice the bound. */
async function stoppedAtBound<T>(
  read: (timeoutMs: number) => T | Promise<T>,
): Promise<{ readonly result: T; readonly bound: number }> {
  for (let bound = BOUND_MS; ; bound *= 2) {
    fs.rmSync(startedFile, { force: true })
    fs.rmSync(pidsFile, { force: true })
    const start = performance.now()
    const result = await read(bound)
    expect(performance.now() - start).toBeGreaterThanOrEqual(bound - TIMER_SLACK_MS)
    if (fs.existsSync(startedFile) || bound >= LAST_BOUND_MS) {
      expect(sinceShellStarted()).toBeLessThan(bound + MARGIN_MS)
      await until(stuckGroupGone)
      return { result, bound }
    }
  }
}

/** What `read` of a shell that hangs gives as its limit passes, on a clock that stands still until then. */
async function stoppedAtItsLimit<T>(read: () => Promise<T>): Promise<T> {
  jest.useFakeTimers()
  let ended = false
  const result = read().finally(() => (ended = true))
  await untilInRealTime(() => stuckPids().length === 2)
  jest.advanceTimersByTime(READ_PATH_TIMEOUT_MS - 1)
  let looks = 0
  await untilInRealTime(() => ++looks === 20)
  expect([ended, stuckGroupGone()]).toEqual([false, false])
  jest.advanceTimersByTime(1)
  await untilInRealTime(() => ended && stuckGroupGone())
  return result
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function stuckGroupGone(): boolean {
  const [shellPid, childPid] = stuckPids()
  if (shellPid === undefined) return false
  return gone(shellPid) && gone(-shellPid) && (childPid === undefined || gone(childPid))
}

/** Long enough for the shell to start on a machine as busy as a full test run (a Mac took 0.6 s, unloaded). */
const BOUND_MS = 2_500
/**
 * How much later than its bound, counted from when the shell started, a
 * stopped read may return: the timer's lateness on a busy event loop.
 */
const MARGIN_MS = 1_000
const TIMER_SLACK_MS = 50
const READ_PATH_TIMEOUT_MS = 10_000
const CAP_MARGIN_MS = 2_000
const LAST_BOUND_MS = BOUND_MS * 4
const UNTIL_MS = 10_000
const CAP_TIMEOUT_MS = 20_000
const STOPPED_TEST_MS = 2 * (2 * LAST_BOUND_MS - BOUND_MS + MARGIN_MS + UNTIL_MS)

describe("the limits of the tests that stop a shell", () => {
  it("keeps the margin under the bound, so a read stopped at twice its bound fails", () => {
    expect(MARGIN_MS).toBeLessThan(BOUND_MS)
  })

  it("hangs the shell for longer than any read is allowed to take", () => {
    expect(HANG_S * 1000).toBeGreaterThan(Math.max(CAP_TIMEOUT_MS, LAST_BOUND_MS + MARGIN_MS))
  })

  it("gives a test time for each bound, the last one's margin and the wait for the group", () => {
    expect(STOPPED_TEST_MS).toBeGreaterThan(
      BOUND_MS + 2 * BOUND_MS + LAST_BOUND_MS + MARGIN_MS + UNTIL_MS,
    )
  })
})

const loud = (bytes: number): string => `head -c ${bytes} /dev/zero | tr '\\0' x`

const loudThenWaits = (): string[] => [...hangsOpen(), loud(5_000), "wait"]

const forksAsKilled = (): string[] => [
  `echo "$$" > '${startedFile}'`,
  "trap '' TERM",
  "i=0",
  `while [ $i -lt 200 ]; do sleep ${HANG_S} & printf '%0100d' 0; i=$((i+1)); done`,
  "wait",
]

function fakeShell(rcLines: string[]): string {
  const shell = nodePath.join(tmpDir, "fake-shell")
  fs.writeFileSync(shell, ["#!/bin/sh", ...rcLines, 'exec /bin/sh -c "$2"', ""].join("\n"), {
    mode: 0o755,
  })
  return shell
}

const home = fs.realpathSync(os.homedir())

function shellThatSaysWhere() {
  const file = nodePath.join(tmpDir, "started-in")
  return {
    shell: fakeShell([`pwd -P > '${file}'`]),
    startedIn: () => fs.readFileSync(file, "utf8").trim(),
  }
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

  it(
    "kills, at its bound, a login shell that ignores SIGTERM, and what its profile started",
    async () => {
      const shell = fakeShell(stuck())
      const { result: captured, bound } = await stoppedAtBound((timeoutMs) => {
        const logged: string[] = []
        const env = { PATH: "/usr/bin:/bin", SHELL: shell }
        populateShellEnv({ platform: "linux", env, log: (line) => logged.push(line), timeoutMs })
        return { logged, env }
      })
      expect(captured.logged).toEqual([
        `shell-env: Login shell's output didn't end within ${bound / 1000} seconds`,
      ])
      expect(captured.env).toEqual({ PATH: "/usr/bin:/bin", SHELL: shell })
    },
    STOPPED_TEST_MS,
  )

  it("kills a login shell that prints more than its cap, and says what the cap is", async () => {
    const logged: string[] = []
    const shell = fakeShell(loudThenWaits())
    const env = { PATH: "/usr/bin:/bin", SHELL: shell }
    populateShellEnv({
      platform: "linux",
      env,
      log: (line) => logged.push(line),
      timeoutMs: CAP_TIMEOUT_MS,
      outputCapBytes: 1_000,
    })
    expect(sinceShellStarted()).toBeLessThan(CAP_MARGIN_MS)
    expect(logged).toEqual([
      "shell-env: Login shell printed more than 1000 bytes, the most the capture takes",
    ])
    expect(env).toEqual({ PATH: "/usr/bin:/bin", SHELL: shell })
    await until(stuckGroupGone)
  })

  it("starts the login shell in the home folder, and keeps the PWD the app was given", () => {
    const { shell, startedIn } = shellThatSaysWhere()
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: shell, PWD: tmpDir }
    populateShellEnv({ platform: "linux", env, log: () => {} })
    expect(startedIn()).toBe(home)
    expect(env.PWD).toBe(tmpDir)
    expect(env.OLDPWD).toBeUndefined()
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

  it("starts the login shell in the home folder", async () => {
    const { shell, startedIn } = shellThatSaysWhere()
    await readLoginShellPath({ platform: "linux", env: { PATH: "/usr/bin:/bin", SHELL: shell } })
    expect(startedIn()).toBe(home)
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
    const error = await stoppedAtItsLimit(() =>
      rejection(readLoginShellPath({ platform: "linux", env: { SHELL: shell } })),
    )
    expect(error.message).toBe(`${shell} didn't finish within 10 seconds.`)
  })

  it("rejects once the shell prints more than its cap, saying what the cap is, and kills it", async () => {
    const shell = fakeShell(loudThenWaits())
    const error = await rejection(
      readLoginShellPath({
        platform: "linux",
        env: { SHELL: shell },
        timeoutMs: CAP_TIMEOUT_MS,
        outputCapBytes: 1_000,
      }),
    )
    expect(sinceShellStarted()).toBeLessThan(CAP_MARGIN_MS)
    expect(error.message).toBe(
      `${shell} printed more than 1000 bytes, the most a read of PATH takes.`,
    )
    await until(stuckGroupGone)
  })

  it("leaves nothing of the shell's group once it stops a read, though the shell forks as the kill comes", async () => {
    const shell = fakeShell(forksAsKilled())
    // A fork as the kill comes misses it most times on macOS, not each time: three reads.
    for (let read = 1; read <= 3; read++) {
      const error = await rejection(
        readLoginShellPath({
          platform: "linux",
          env: { SHELL: shell },
          timeoutMs: CAP_TIMEOUT_MS,
          outputCapBytes: 1_000,
        }),
      )
      expect(error.message).toBe(
        `${shell} printed more than 1000 bytes, the most a read of PATH takes.`,
      )
      await until(stuckGroupGone)
    }
  }, 60_000)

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
  it("gives runs no PATH until a read changes it, then, after a desktop start, the login shell's folders first", async () => {
    const logged: string[] = []
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" }
    let login = "/usr/bin:/bin"
    const live = makeLivePath({
      platform: "darwin",
      env,
      launched: { ...env },
      log: (line) => logged.push(line),
      read: () => Promise.resolve({ shell: "/bin/zsh", path: login }),
    })
    live.refresh()
    await Bun.sleep(5)
    expect(await Effect.runPromise(live.runEnvironment)).toEqual({})
    login = "/opt/homebrew/bin:/usr/bin:/bin"
    live.refresh()
    await until(() => env.PATH !== "/usr/bin:/bin")
    expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin")
    expect(await Effect.runPromise(live.runEnvironment)).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
    })
    expect(logged).toEqual([
      "shell-env: PATH changed by a read from /bin/zsh: /opt/homebrew/bin:/usr/bin:/bin",
    ])
  })

  async function pathsAfterReads(
    launched: NodeJS.ProcessEnv,
    env: NodeJS.ProcessEnv,
    logins: readonly string[],
  ) {
    let login = ""
    const live = makeLivePath({
      platform: "linux",
      env,
      launched,
      log: () => {},
      read: () => Promise.resolve({ shell: "/bin/zsh", path: login }),
    })
    const paths: Array<string | undefined> = []
    for (const next of logins) {
      login = next
      await Effect.runPromise(live.freshPath)
      paths.push((await Effect.runPromise(live.runEnvironment)).PATH)
    }
    return paths
  }

  it("after a terminal start, keeps the terminal's folders in their places and adds new ones at the end", async () => {
    const env = { PATH: "/project/bin:/old:/usr/bin", TERM: "xterm-256color" }
    expect(await pathsAfterReads({ ...env }, env, ["/new:/old:/usr/bin"])).toEqual([
      "/project/bin:/old:/usr/bin:/new",
    ])
  })

  it("after a desktop start, puts the login shell's order first, though no folder is new", async () => {
    const env = { PATH: "/old:/new:/usr/bin" }
    expect(await pathsAfterReads({ ...env }, env, ["/new:/old:/usr/bin"])).toEqual([
      "/new:/old:/usr/bin",
    ])
  })

  it("after a desktop start, keeps at the end the folders it started with that a read lacks, and drops those only an earlier read gave", async () => {
    const env = { PATH: "/app:/usr/bin" }
    const logins = ["/one:/usr/bin", "/two:/usr/bin", "/three:/usr/bin"]
    expect(await pathsAfterReads({ ...env }, env, logins)).toEqual([
      "/one:/usr/bin:/app",
      "/two:/usr/bin:/app",
      "/three:/usr/bin:/app",
    ])
  })

  it.skipIf(process.platform === "win32")(
    "after a desktop start, reads from the environment the app was given, so a shell that keeps a version already on PATH gives the new one",
    async () => {
      const chosen = nodePath.join(tmpDir, "chosen-version")
      const [old, next] = ["1", "2"].map((version) => nodePath.join(tmpDir, "versions", version))
      const shell = fakeShell([
        `case ":$PATH:" in *':${nodePath.join(tmpDir, "versions")}/'*) ;; *) PATH="$(cat '${chosen}'):$PATH" ;; esac`,
        "export PATH TERM=xterm-256color",
      ])
      const launched = { PATH: "/usr/bin:/bin", SHELL: shell }
      const env: NodeJS.ProcessEnv = { ...launched }
      fs.writeFileSync(chosen, `${old}\n`)
      populateShellEnv({ platform: "linux", env, log: () => {} })
      const live = makeLivePath({ platform: "linux", env, launched, log: () => {} })
      fs.writeFileSync(chosen, `${next}\n`)
      expect(await Effect.runPromise(live.freshPath)).toEqual(Option.none())
      expect(env.PATH).toBe(`${next}:/usr/bin:/bin:${old}`)
    },
  )

  it.skipIf(process.platform === "win32")(
    "after a desktop start, reads with the SSH agent the start found, so a profile that starts one only where there is none starts it once",
    async () => {
      const chosen = nodePath.join(tmpDir, "chosen-version")
      const starts = nodePath.join(tmpDir, "agent-starts")
      const seen = nodePath.join(tmpDir, "agent-pids-seen")
      const shell = fakeShell([
        `echo "$SSH_AGENT_PID" >> '${seen}'`,
        `if [ -z "$SSH_AUTH_SOCK" ]; then echo start >> '${starts}'; export SSH_AUTH_SOCK=/fake/agent.sock SSH_AGENT_PID=4242; fi`,
        `export PATH="$(cat '${chosen}'):/usr/bin:/bin"`,
      ])
      const launched = { PATH: "/usr/bin:/bin", SHELL: shell }
      const env: NodeJS.ProcessEnv = { ...launched }
      fs.writeFileSync(chosen, "/one\n")
      populateShellEnv({ platform: "linux", env, log: () => {} })
      const live = makeLivePath({ platform: "linux", env, launched, log: () => {} })
      for (const next of ["/two", "/three"]) {
        fs.writeFileSync(chosen, `${next}\n`)
        expect(await Effect.runPromise(live.freshPath)).toEqual(Option.none())
        expect(env.PATH).toBe(`${next}:/usr/bin:/bin:/one`)
      }
      expect(fs.readFileSync(starts, "utf8")).toBe("start\n")
      expect(fs.readFileSync(seen, "utf8")).toBe("\n4242\n4242\n")
    },
  )

  function heldReads() {
    const reads: Array<{ finish: (path: string) => void; fail: (why: string) => void }> = []
    const read = () =>
      new Promise<{ shell: string; path: string }>((resolve, reject) => {
        reads.push({
          finish: (path) => resolve({ shell: "/bin/zsh", path }),
          fail: (why) => reject(new Error(why)),
        })
      })
    const nth = (at: number) => {
      const held = reads[at]
      if (held === undefined) throw new Error(`There was no read ${at}.`)
      return held
    }
    return { reads, read, nth }
  }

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
      launched: {},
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
    const live = makeLivePath({
      platform: "linux",
      env,
      launched: { ...env },
      log: () => {},
      read: held.read,
    })
    live.refresh()
    const queued = check(live)
    live.refresh()
    held.nth(0).finish("/usr/bin:/opt/one")
    await until(() => held.reads.length === 2)
    expect(queued.done).toBe(false)
    expect(env.PATH).toBe("/usr/bin:/opt/one")
    held.nth(1).finish("/usr/bin:/opt/two")
    await until(() => queued.done)
    expect(queued.answer).toEqual(Option.none())
    expect(env.PATH).toBe("/usr/bin:/opt/two")
    expect(held.reads).toHaveLength(2)

    const started = check(live)
    await until(() => held.reads.length === 3)
    await Bun.sleep(10)
    expect(started.done).toBe(false)
    held.nth(2).finish("/usr/bin:/opt/three")
    await until(() => started.done)
    expect(env.PATH).toBe("/usr/bin:/opt/three")
  })

  it("keeps PATH as it was when a read fails, and says why in main's log and to each check that waited for it", async () => {
    const held = heldReads()
    const logged: string[] = []
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", SHELL: "/bin/zsh" }
    const live = makeLivePath({
      platform: "linux",
      env,
      launched: { ...env },
      log: (line) => logged.push(line),
      read: held.read,
    })
    live.refresh()
    held.nth(0).finish("/usr/bin:/opt/homebrew/bin")
    await until(() => env.PATH !== "/usr/bin")
    live.refresh()
    const checks = [check(live), check(live)]
    held.nth(1).finish("/usr/bin:/opt/homebrew/bin")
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
      "shell-env: PATH changed by a read from /bin/zsh: /usr/bin:/opt/homebrew/bin",
      "shell-env: PATH was not read again: /bin/zsh printed no PATH.",
    ])
  })

  it("reads again at each switch, however soon after the last read ended: there is no rate limit", async () => {
    let reads = 0
    const live = makeLivePath({
      platform: "linux",
      env: { PATH: "/usr/bin", SHELL: "/bin/zsh" },
      launched: {},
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
    const live = makeLivePath({
      platform: "linux",
      env,
      launched: { ...env },
      log: () => {},
      read: held.read,
    })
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

    await read(0, (r) => r.finish("/usr/bin"))
    expect(reads.said).toEqual([{ _tag: "Read" }])
    await read(1, (r) => r.fail("/bin/zsh printed no PATH."))
    expect(reads.said).toEqual([{ _tag: "Read" }, failure(1, noPath)])
    await read(2, (r) => r.fail("/bin/zsh printed no PATH."))
    await read(3, (r) => r.fail("/bin/zsh printed no PATH."), true)
    expect(reads.said).toEqual([{ _tag: "Read" }, failure(1, noPath)])
    await read(4, (r) => r.fail("/bin/zsh didn't finish within 10 seconds."))
    expect(reads.said).toEqual([{ _tag: "Read" }, failure(1, noPath), failure(1, slow)])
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
      launched: {},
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
      const notRead = await stoppedAtItsLimit(() =>
        Effect.runPromise(
          makeLivePath({ platform: "linux", env, launched: env, log: () => {} }).freshPath,
        ),
      )
      expect(Option.map(notRead, ({ message }) => message)).toEqual(
        Option.some(
          `Runbooks couldn't read PATH again from your login shell: ${shell} didn't finish within 10 seconds.`,
        ),
      )
      expect(env.PATH).toBe("/usr/bin:/bin")
    })
  },
)
