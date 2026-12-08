import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  BASE_ENV,
  type Clock,
  enabledInTime,
  privateTextOf,
  refuseLines,
  removeScratch,
  requireTool,
  scratchFolder,
} from "../../.claude/skills/release/capture-checks.ts"

/**
 * The release skill's capture script, .claude/skills/release/capture.ts,
 * and the parts of it that run without the app, capture-checks.ts, which
 * run here. capture.ts launches Electron, which a unit test can't, so its
 * launch is pinned in its source: what keeps the app off the person's
 * screen, keychain, user data and home folder; and so are the calls it
 * makes to the checks here.
 */
const SKILL = path.join(import.meta.dir, "../../.claude/skills/release")
const SOURCE = readFileSync(path.join(SKILL, "capture.ts"), "utf8")

/** The body of the function capture.ts declares as `name`, as written: up to its closing brace. */
function bodyOf(name: string): string {
  const start = SOURCE.search(new RegExp(`^(export )?(async )?function ${name}\\(`, "mu"))
  if (start === -1) throw new Error(`capture.ts declares no function ${name}`)
  return SOURCE.slice(start, SOURCE.indexOf("\n}\n", start))
}

describe("capture.ts's launch", () => {
  const source = readFileSync(path.join(SKILL, "capture.ts"), "utf8")
  /** The options capture.ts passes to electron.launch, as written. */
  const launch = /electron\.launch\(\{([\s\S]*?)\n\s*\}\)/u.exec(source)?.[1] ?? ""

  it("launches Electron once, with options this test can read", () => {
    expect(source.match(/electron\.launch\(/gu)).toHaveLength(1)
    expect(launch).toContain("args:")
  })

  it("never opens the person's keychain", () => {
    expect(launch).toContain('"--use-mock-keychain"')
  })

  it("keeps the app's user data and home folder in a folder of its own under /tmp", () => {
    expect(source).toContain('const root = scratchFolder("/tmp/runbooks-capture-")')
    expect(source).toContain('const userData = path.join(root, "user-data")')
    expect(source).toContain('const home = path.join(root, "home")')
    expect(launch).toContain("`--user-data-dir=${userData}`")
  })

  it("gives the app that home folder, unless the caller names another", () => {
    expect(launch).toMatch(/env: \{ HOME: home, \.\.\.BASE_ENV, \.\.\.options\.env \}/u)
    expect(source).not.toMatch(/HOME: os\.homedir\(\)/u)
  })

  it("signs in against the fakes, never a real account", () => {
    expect(BASE_ENV.RUNBOOKS_FAKE_CREDENTIALS).toBe("1")
  })

  it("commits as a made-up person, whom a picture of a commit may show", () => {
    // The home folder holds no git identity, and git would make one from the account's full name.
    expect(BASE_ENV).toMatchObject({
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
    })
  })

  it("ends the app and removes its folder on a stop from before the launch until it is closed", () => {
    const folder = source.indexOf('const root = scratchFolder("/tmp/runbooks-capture-")')
    const handlers = source.indexOf("const unhandleStop = endOnStop(root)")
    expect(folder).toBeGreaterThan(-1)
    expect(handlers).toBeGreaterThan(folder)
    expect(source.indexOf("electron.launch(")).toBeGreaterThan(handlers)
    expect(bodyOf("openHidden")).toMatch(/removeScratch\(root\)\n\s+unhandleStop\(\)/u)
  })

  it("never shows the window, before the app is let start", () => {
    const hide = source.indexOf("BrowserWindow.prototype.show = () => {}")
    expect(hide).toBeGreaterThan(-1)
    expect(source).toContain("BrowserWindow.prototype.showInactive = () => {}")
    expect(source.indexOf("start()", hide)).toBeGreaterThan(hide)
  })
})

describe("the private text a picture is refused for", () => {
  // A made-up machine's, not this one's.
  const refused = privateTextOf({ home: "/Users/grace", user: "grace", host: "grace-mbp.local" })
  /** The refusal of `lines`, or "" when they may be shown. */
  const refusalOf = (lines: ReadonlyArray<string>): string => {
    try {
      refuseLines(lines, refused)
      return ""
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  it("is the home folder, anywhere in a line, masked in the refusal", () => {
    expect(refusalOf(["cd /Users/grace/project"])).toContain(
      "your home folder: cd <home folder>/project",
    )
  })

  it("is the user name and the host's short name as words, in any case", () => {
    expect(refusalOf(["running as Grace"])).toContain("your user name: running as <user name>")
    expect(refusalOf(["ssh grace-mbp"])).toContain("your host name: ssh <host name>")
    expect(refusalOf(["gracefully done"])).toBe("")
  })

  it("leaves out a user or host name shorter than three letters, which words hold by chance", () => {
    const short = privateTextOf({ home: "/home/al", user: "al", host: "ab.local" })
    expect(short.map(({ what }) => what)).toEqual(["home folder"])
  })

  it("passes lines that hold none of it", () => {
    expect(refusalOf(["author: Ada <ada@example.com>", "/tmp/runbooks-capture-x/home"])).toBe("")
  })
})

describe("requireTool", () => {
  let bin = ""
  const path0 = process.env.PATH
  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "require-tool-"))
  })
  afterEach(() => {
    process.env.PATH = path0
    rmSync(bin, { recursive: true, force: true })
  })

  it("fails, naming the tool and the picture made with it, when the tool isn't on PATH", () => {
    process.env.PATH = bin
    expect(() => requireTool("ffmpeg", "a recording")).toThrow(
      'ffmpeg doesn\'t run, and a recording is made with it: install it (media.md, "Before taking any") and run again.',
    )
  })

  it("passes when the tool runs", () => {
    writeFileSync(path.join(bin, "cwebp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    process.env.PATH = bin
    expect(() => requireTool("cwebp", "a WebP still")).not.toThrow()
  })

  it("is called for the tool a picture needs before capture.ts launches the app", () => {
    const main = bodyOf("main")
    const launch = main.indexOf("openHidden(")
    for (const call of [
      'requireTool("ffmpeg", "a recording")',
      'requireTool("cwebp", "a WebP still")',
    ]) {
      expect(main).toContain(call)
      expect(main.indexOf(call)).toBeLessThan(launch)
    }
  })

  it("is called again by record and stillOf, which a script of its own calls", () => {
    expect(bodyOf("record")).toMatch(
      /\): Promise<Written> \{\n\s*requireTool\("ffmpeg", "a recording"\)\n/u,
    )
    expect(bodyOf("stillOf")).toMatch(
      /\): Promise<Written> \{\n\s*if \(picture\.format === "webp"\) requireTool\("cwebp", "a WebP still"\)\n/u,
    )
  })
})

describe("a recording's watch for private text", () => {
  it("runs watchPage and stopPageWatch, which watch.test.ts tests, in the page", () => {
    const watch = bodyOf("watchText")
    expect(watch).toMatch(/await page\.evaluate\(\s*watchPage,/u)
    expect(watch).toContain("await page.evaluate(stopPageWatch)")
  })

  it("starts before the first frame, and refuses what it saw before ffmpeg writes the file", () => {
    const record = bodyOf("record")
    const watch = record.indexOf("const stopWatch = await watchText(page, refused)")
    const refuse = record.indexOf("refuseLines(await stopWatch(), refused)")
    expect(watch).toBeGreaterThan(-1)
    expect(watch).toBeLessThan(record.indexOf('"Page.startScreencast"'))
    expect(refuse).toBeGreaterThan(record.indexOf('"Page.stopScreencast"'))
    expect(refuse).toBeLessThan(record.indexOf('execFileSync("ffmpeg"'))
  })
})

describe("the wait for a block's run button", () => {
  /**
   * A clock whose waits end at once, and how long it has waited. Its waits
   * yield only to promises, so a wait that never gives up would never let
   * bun's timeout run: past a minute of its time, it fails the wait.
   */
  const fakeClock = () => {
    let now = 0
    const clock: Clock = {
      now: () => now,
      sleep: async (ms) => {
        now += ms
        if (now > 60_000)
          throw new Error("enabledInTime still waits after 60 s of the clock's time")
      },
    }
    return { clock, waited: () => now }
  }

  it("gives up on a button that stays disabled after 5 to 30 s, so the capture fails soon, saying why", async () => {
    const { clock, waited } = fakeClock()
    expect(await enabledInTime(async () => false, clock)).toBe(false)
    expect(waited()).toBeGreaterThanOrEqual(5_000)
    expect(waited()).toBeLessThanOrEqual(30_000)
  })

  it("ends once the button is enabled", async () => {
    const { clock, waited } = fakeClock()
    let asked = 0
    expect(await enabledInTime(async () => ++asked > 3, clock)).toBe(true)
    expect(waited()).toBe(300)
  })

  it("is the one runButtonOf waits for", () => {
    expect(bodyOf("runButtonOf")).toContain("await enabledInTime(() => button.isEnabled())")
  })
})

describe("a capture's scratch folders", () => {
  let parent = ""
  beforeEach(() => {
    parent = realpathSync(mkdtempSync(path.join(tmpdir(), "scratch-folders-")))
  })
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true })
  })

  it("are removed by process.exit, which runs no finally block, as on a stop", () => {
    const script = [
      `import { scratchFolder } from ${JSON.stringify(path.join(SKILL, "capture-checks.ts"))}`,
      `console.log(scratchFolder(${JSON.stringify(path.join(parent, "kept-"))}))`,
      "process.exit(130)",
    ].join("\n")
    const run = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
    const folder = run.stdout.toString().trim()
    expect(run.exitCode).toBe(130)
    expect(folder.startsWith(path.join(parent, "kept-"))).toBe(true)
    expect(existsSync(folder)).toBe(false)
  })

  it("is removed at once by removeScratch", () => {
    const folder = scratchFolder(path.join(parent, "now-"))
    writeFileSync(path.join(folder, "frame.jpg"), "")
    removeScratch(folder)
    expect(existsSync(folder)).toBe(false)
  })
})

describe("a capture stopped by a signal", () => {
  let parent = ""
  /** A file beside the scratch folders, which no stop may remove. */
  let sentinel = ""
  beforeEach(() => {
    parent = realpathSync(mkdtempSync(path.join(tmpdir(), "stop-")))
    sentinel = path.join(parent, "sentinel")
    writeFileSync(sentinel, "")
  })
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true })
  })

  const CHECKS = JSON.stringify(path.join(SKILL, "capture-checks.ts"))

  interface Stop {
    /** The scratch folders the script makes, each ended on a stop (`endOnStop`). */
    readonly captures: number
    /** Whether the script removes its first folder with removeScratch, and keeps its stop. */
    readonly dropFirst?: boolean
    /** Whether each folder it holds has an app: a stand-in process that names it. */
    readonly apps?: boolean
    /** The environment the script runs with. */
    readonly env?: Record<string, string | undefined>
    /** Whether to wait for the apps to end before reading what the stop left. */
    readonly appsEnd?: boolean
  }

  /**
   * A script that, as openHidden does, makes scratch folders in `parent`
   * and ends on a stop for each, then starts a stand-in for a process of
   * each folder's app, which names the folder on its command line as
   * Electron does with --user-data-dir, and one that names another folder.
   * Each stand-in ignores SIGTERM. It says the folders it holds and the
   * process ids, and waits.
   */
  const stopScript = ({ captures, dropFirst = false, apps = true }: Stop) =>
    [
      `import { endOnStop, removeScratch, scratchFolder } from ${CHECKS}`,
      `const made = Array.from({ length: ${captures} }, () => scratchFolder(${JSON.stringify(path.join(parent, "capture-"))}))`,
      "for (const folder of made) endOnStop(folder)",
      dropFirst ? "removeScratch(made[0])" : "",
      `const standIn = (named) => Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", named], { stdio: ["ignore", "ignore", "ignore"] }).pid`,
      `console.log(JSON.stringify({ made, apps: ${apps ? 'made.map((folder) => standIn(folder + "/user-data"))' : "[]"}, bystander: standIn(${JSON.stringify(path.join(parent, "another-capture"))}) }))`,
      "setInterval(() => {}, 1000)",
    ].join("\n")

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const until = async (done: () => boolean): Promise<boolean> => {
    for (let waited = 0; waited < 5_000; waited += 50) {
      if (done()) return true
      await Bun.sleep(50)
    }
    return done()
  }

  /** Runs `stopScript(stop)`, stops it with `signal`, and gives what it left. */
  const stopped = async (signal: NodeJS.Signals, stop: Stop) => {
    const run = Bun.spawn([process.execPath, "-e", stopScript(stop)], {
      stdout: "pipe",
      stderr: "pipe",
      env: stop.env ?? process.env,
    })
    const said = new TextDecoder().decode((await run.stdout.getReader().read()).value)
    const { made, apps, bystander } = JSON.parse(said) as {
      made: ReadonlyArray<string>
      apps: ReadonlyArray<number>
      bystander: number
    }
    try {
      expect(apps.every(alive)).toBe(true)
      run.kill(signal)
      const exit = await run.exited
      if (stop.appsEnd ?? true) await until(() => !apps.some(alive))
      return {
        exit,
        stderr: await new Response(run.stderr).text(),
        made,
        appsAlive: apps.filter(alive).length,
        foldersLeft: made.filter((folder) => existsSync(folder)).length,
        bystanderAlive: alive(bystander),
        sentinelLeft: existsSync(sentinel),
      }
    } finally {
      // A script whose stop didn't exit, and its stand-ins, which ignore SIGTERM, are ended here.
      run.kill("SIGKILL")
      for (const pid of [...apps, bystander]) if (alive(pid)) process.kill(pid, "SIGKILL")
    }
  }

  /** What a stop that did its work leaves, with `exit`. */
  const clean = (exit: number) => ({
    exit,
    appsAlive: 0,
    foldersLeft: 0,
    bystanderAlive: true,
    sentinelLeft: true,
  })

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "on a %s ends the processes that name its folder and no other, removes the folder and nothing beside it, and exits %d",
    async (signal, code) => {
      expect(await stopped(signal, { captures: 1 })).toMatchObject(clean(code))
    },
  )

  it("ends the app of each capture the script holds open, not the first only", async () => {
    expect(await stopped("SIGTERM", { captures: 2 })).toMatchObject(clean(143))
  })

  it("ends the app of each capture still open, one whose folder the script removed itself too", async () => {
    expect(await stopped("SIGTERM", { captures: 2, dropFirst: true })).toMatchObject(clean(143))
  })

  it("says nothing on a stop before any app has started", async () => {
    expect(await stopped("SIGTERM", { captures: 1, apps: false })).toMatchObject({
      ...clean(143),
      stderr: "",
    })
  })

  it("says, when pkill doesn't run, that the app's processes are left and how to end them", async () => {
    const seen = await stopped("SIGTERM", {
      captures: 1,
      env: { ...process.env, PATH: path.join(parent, "no-tools") },
      appsEnd: false,
    })
    expect(seen).toMatchObject({ exit: 143, appsAlive: 1, foldersLeft: 0, sentinelLeft: true })
    expect(seen.stderr).toContain(`pkill didn't end the app's processes in ${seen.made[0]}`)
    expect(seen.stderr).toContain("End them by hand: pkill -KILL -f")
  })

  it("gives up on a pkill that doesn't end within 2 seconds, says so, and exits", async () => {
    const tools = path.join(parent, "tools")
    mkdirSync(tools)
    writeFileSync(path.join(tools, "pkill"), "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o755 })
    const started = Date.now()
    const seen = await stopped("SIGTERM", {
      captures: 1,
      env: { ...process.env, PATH: tools },
      appsEnd: false,
    })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(seen).toMatchObject({ exit: 143, foldersLeft: 0, sentinelLeft: true })
    expect(seen.stderr).toContain("pkill didn't end the app's processes")
  }, 20_000)

  it("refuses to end the processes of, or stop for, a folder it didn't make, before pkill runs: not /, nor the empty path, nor a folder of its own", () => {
    // A pkill that only notes it ran: were the refusal gone, no real process is ended.
    const tools = path.join(parent, "tools")
    mkdirSync(tools)
    const ran = path.join(parent, "pkill-ran")
    writeFileSync(path.join(tools, "pkill"), `#!/bin/sh\necho "$@" >> '${ran}'\n`, { mode: 0o755 })
    const script = [
      `import { endOnStop, endProcessesIn } from ${CHECKS}`,
      `for (const folder of ["/", "", ${JSON.stringify(tmpdir())}, ${JSON.stringify(parent)}])`,
      "  for (const call of [endProcessesIn, endOnStop])",
      "    try { call(folder); console.log('ran') } catch { console.log('refused') }",
    ].join("\n")
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: tools },
    })
    expect(run.stdout.toString().trim().split("\n")).toEqual(Array(8).fill("refused"))
    expect(existsSync(ran)).toBe(false)
  })

  it("stops ending the processes once each function it gave is called, not when a folder is removed, and starts again for a capture after", () => {
    const only = [
      `import { endOnStop, removeScratch, scratchFolder } from ${CHECKS}`,
      `const folder = () => scratchFolder(${JSON.stringify(path.join(parent, "nothing-"))})`,
      "const stops = [1, 2].map(() => endOnStop(folder()))",
      "const count = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM'), process.listenerCount('SIGHUP')].join(' ')",
      "console.log(count())",
      "stops[0]()",
      "console.log(count())",
      "stops[1]()",
      "console.log(count())",
      "const again = folder()",
      "const stopAgain = endOnStop(again)",
      "console.log(count())",
      "removeScratch(again)",
      "console.log(count())",
      "stopAgain()",
      "console.log(count())",
    ].join("\n")
    const run = Bun.spawnSync([process.execPath, "-e", only], { stdout: "pipe", stderr: "pipe" })
    expect(run.stdout.toString().trim().split("\n")).toEqual([
      "1 1 1",
      "1 1 1",
      "0 0 0",
      "1 1 1",
      "1 1 1",
      "0 0 0",
    ])
  })
})
