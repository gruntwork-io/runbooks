import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Layer, Option, Queue, Result } from "effect"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { UNENCODED_PASSWORD } from "@runbooks/core/domain/git/remote-url"
import { RemoteSourceError } from "@runbooks/core/errors"
import type { WatchMode } from "@runbooks/core/protocol"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import {
  findLaunchRunbook,
  type Launch,
  type LaunchBox,
  launchArgument,
  type LaunchQuestion,
  launchOf,
  laterLaunch,
  makeFileLaunches,
  makeLaterLaunches,
  MAX_WAITING_LAUNCHES,
  oneBoxAtATime,
  openDropped,
  openFromUrl,
  serveLaunch,
  watchModeOf,
} from "./launch.ts"
import { type Failure, makeLaunchNotices } from "./launchNotices.ts"
import { testEngine } from "./test-utils/testEngine.ts"

describe("what a launch opens", () => {
  const context = { defaultApp: false, desktop: { home: "/home/me", appFolder: "/opt/Runbooks" } }

  it("is, for the first launch, the runbook it names, or the session it resumes, from a folder or none", () => {
    expect(launchOf(["Runbooks", "./rb"], "/home/me/project", context)).toEqual({
      argument: "./rb",
      startedIn: "/home/me/project",
      launchedFrom: "/home/me/project",
    })
    expect(
      launchOf(["electron", "app-out/main/index.js"], "/home/me/project", {
        ...context,
        defaultApp: true,
      }),
    ).toEqual({ startedIn: "/home/me/project", launchedFrom: "/home/me/project" })
    expect(launchOf(["Runbooks", "-psn_0_12345"], "/", context)).toEqual({ startedIn: "/" })
    expect(launchOf(["Runbooks"], undefined, context)).toEqual({ startedIn: undefined })
  })

  it("is, for a later launch, the runbook it names, or from a folder the session launched from it", () => {
    expect(laterLaunch(["Runbooks", "./rb"], "/home/me/project", context)).toEqual({
      argument: "./rb",
      startedIn: "/home/me/project",
      launchedFrom: "/home/me/project",
    })
    expect(laterLaunch(["Runbooks"], "/home/me/project", context)).toEqual({
      startedIn: "/home/me/project",
      launchedFrom: "/home/me/project",
    })
    expect(laterLaunch(["Runbooks", "/rb"], "/home/me", context)).toEqual({
      argument: "/rb",
      startedIn: "/home/me",
    })
    expect(laterLaunch(["Runbooks", "./rb"], "project", context)).toEqual({
      argument: "./rb",
      startedIn: undefined,
    })
  })

  it.each([
    ["the dock", "/"],
    ["the home folder", "/home/me"],
    ["the app's own folder", "/opt/Runbooks"],
    ["a relative folder", "project"],
  ])(
    "is nothing for a later launch that names no runbook, from %s: the window shows what it showed",
    (_name, folder) => {
      expect(laterLaunch(["Runbooks"], folder, context)).toBeUndefined()
    },
  )
})

describe("launchArgument", () => {
  const cases: Array<[string, ReadonlyArray<string>, boolean, string | undefined]> = [
    ["a packaged app's first argument", ["/Applications/Runbooks", "./rb"], false, "./rb"],
    [
      "the argument after an unpackaged run's entry",
      ["electron", "app-out/main/index.js", "./rb"],
      true,
      "./rb",
    ],
    [
      "the argument among switches, as Playwright launches the app",
      [
        "electron",
        "--inspect=0",
        "--remote-debugging-port=0",
        "app-out/main/index.js",
        "--user-data-dir=/tmp/x",
        "/abs/rb",
      ],
      true,
      "/abs/rb",
    ],
    ["the first of two", ["Runbooks", "one", "two"], false, "one"],
    ["nothing past macOS's process serial number", ["Runbooks", "-psn_0_12345"], false, undefined],
    [
      "nothing past an unpackaged run's entry",
      ["electron", "app-out/main/index.js"],
      true,
      undefined,
    ],
    ["nothing with no arguments", ["Runbooks"], false, undefined],
    ["the argument after open", ["Runbooks", "open", "./rb"], false, "./rb"],
    ["the argument after open and a flag", ["Runbooks", "open", "--watch", "./rb"], false, "./rb"],
    ["the argument after a flag and open", ["Runbooks", "--watch", "open", "./rb"], false, "./rb"],
    [
      "the argument after an unpackaged run's entry and open",
      ["electron", "app-out/main/index.js", "open", "./rb"],
      true,
      "./rb",
    ],
    ["nothing after open alone", ["Runbooks", "open"], false, undefined],
    ["a folder named open, written ./open", ["Runbooks", "./open"], false, "./open"],
    ["a folder named open, after open", ["Runbooks", "open", "open"], false, "open"],
    ["the source, with an open after it", ["Runbooks", "./rb", "open"], false, "./rb"],
    ["the word after --runbook", ["Runbooks", "--runbook", "./rb"], false, "./rb"],
    ["the word after open and --runbook", ["Runbooks", "open", "--runbook", "./rb"], false, "./rb"],
    [
      "the word after --watch and --runbook",
      ["Runbooks", "--watch", "--runbook", "./rb"],
      false,
      "./rb",
    ],
    ["nothing in --runbook=./rb, one switch", ["Runbooks", "--runbook=./rb"], false, undefined],
    [
      "the word after --log-level, not the source after it",
      ["Runbooks", "--log-level", "debug", "./rb"],
      false,
      "debug",
    ],
  ]
  it.each(cases)("takes %s", (_name, argv, defaultApp, expected) => {
    expect(launchArgument(argv, defaultApp)).toBe(expected)
  })
})

describe("watchModeOf", () => {
  const cases: Array<[string, ReadonlyArray<string>, WatchMode]> = [
    ["notice with no flags", ["Runbooks", "./rb"], "notice"],
    ["runbookAndFiles for --watch", ["Runbooks", "--watch", "./rb"], "runbookAndFiles"],
    [
      "runbook for --watch --disable-live-file-reload",
      ["Runbooks", "--watch", "--disable-live-file-reload", "./rb"],
      "runbook",
    ],
    [
      "runbook for the two the other way round, after the runbook",
      ["Runbooks", "./rb", "--disable-live-file-reload", "--watch"],
      "runbook",
    ],
    [
      "notice for --disable-live-file-reload alone",
      ["Runbooks", "--disable-live-file-reload", "./rb"],
      "notice",
    ],
    [
      "runbookAndFiles among switches, as Playwright launches the app",
      [
        "electron",
        "--inspect=0",
        "--remote-debugging-port=0",
        "app-out/main/index.js",
        "--user-data-dir=/tmp/x",
        "--watch",
        "/abs/rb",
      ],
      "runbookAndFiles",
    ],
    ["runbookAndFiles for --watch twice", ["Runbooks", "--watch", "--watch"], "runbookAndFiles"],
    [
      "notice for a switch that only starts as --watch does, which is not one of the app's",
      ["Runbooks", "--watch=true", "--watcher", "./rb"],
      "notice",
    ],
    ["notice with no arguments", ["Runbooks"], "notice"],
  ]
  it.each(cases)("gives %s", (_name, argv, expected) => {
    expect(watchModeOf(argv)).toBe(expected)
  })
})

describe("findLaunchRunbook", () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-launch-")))
    mkdirSync(path.join(folder, "with"))
    writeFileSync(path.join(folder, "with", "runbook.mdx"), "# A runbook\n")
    mkdirSync(path.join(folder, "without"))
    writeFileSync(path.join(folder, "other.mdx"), "# Another\n")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const find = (argument: string, startedIn: string | undefined) =>
    Effect.runPromise(
      findLaunchRunbook(argument, startedIn).pipe(
        Effect.result,
        Effect.provide(NodeFileSystemLive),
      ),
    )

  it("names a file it is given, relative to the folder the app was started in", async () => {
    expect(await find("other.mdx", folder)).toEqual(Result.succeed(path.join(folder, "other.mdx")))
  })

  it("names the runbook.mdx in a folder it is given", async () => {
    expect(await find(path.join(folder, "with"), "/")).toEqual(
      Result.succeed(path.join(folder, "with", "runbook.mdx")),
    )
  })

  it("finds nothing in a folder with no runbook.mdx", async () => {
    expect(await find("without", folder)).toEqual(
      Result.fail({ _tag: "NoRunbookInFolder", folder: path.join(folder, "without") }),
    )
  })

  it("finds nothing at a path that does not exist", async () => {
    expect(await find("gone", folder)).toEqual(
      Result.fail({ _tag: "Missing", path: path.join(folder, "gone") }),
    )
  })

  // A link to itself can't be followed (ELOOP), for root too.
  it("can't read, saying why, a path that is there but can't be followed", async () => {
    symlinkSync("loop", path.join(folder, "loop"))
    expect(await find("loop/inside", folder)).toEqual(
      Result.fail({
        _tag: "Unreadable",
        path: path.join(folder, "loop", "inside"),
        message: expect.stringMatching(/^ELOOP/),
      }),
    )
    symlinkSync("runbook.mdx", path.join(folder, "without", "runbook.mdx"))
    expect(await find("without", folder)).toEqual(
      Result.fail({
        _tag: "Unreadable",
        path: path.join(folder, "without", "runbook.mdx"),
        message: expect.stringMatching(/^ELOOP/),
      }),
    )
  })

  it("finds nothing at a relative path when the folder it was started in can't be read", async () => {
    expect(await find("with", undefined)).toEqual(
      Result.fail({ _tag: "UnknownFolder", argument: "with" }),
    )
    expect(await find(path.join(folder, "with"), undefined)).toEqual(
      Result.succeed(path.join(folder, "with", "runbook.mdx")),
    )
  })
})

describe("openFromUrl", () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-open-from-url-")))
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const cloned: Array<string> = []
  beforeEach(() => {
    cloned.length = 0
  })
  const git = makeTestGitClient({
    cloneSimple: (url, dest) =>
      Effect.sync(() => {
        cloned.push(url)
        mkdirSync(path.join(dest, "runbooks", "vpc"), { recursive: true })
        writeFileSync(path.join(dest, "runbooks", "vpc", "runbook.mdx"), "# VPC\n")
      }),
  })
  const services = Layer.mergeAll(
    git,
    NodeFileSystemLive,
    ChildProcessSpawnerLive,
    makeTestEnvironment({}),
  )

  const open = (source: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const later = yield* makeLaterLaunches()
        const lines: Array<string> = []
        const result = yield* Effect.result(
          openFromUrl(source, {
            later,
            clones: path.join(folder, "clones"),
            log: (line) => lines.push(line),
          }),
        )
        const waiting: ReadonlyArray<Launch> = yield* Queue.clear(later)
        return { result, waiting, lines }
      }).pipe(Effect.provide(services)),
    )

  it("clones the source's repository and has the runbook it names wait to open, in place of the shown one, as a remote runbook", async () => {
    const { result, waiting, lines } = await open(
      "git::ssh://git@git.example.com/org/repo.git//runbooks/vpc",
    )
    expect(result).toEqual(Result.succeed(undefined))
    expect(cloned).toEqual(["ssh://git@git.example.com/org/repo.git"])
    expect(waiting).toHaveLength(1)
    const [launch] = waiting
    expect(launch).toMatchObject({
      startedIn: undefined,
      inPlace: true,
      remote: "git::ssh://git@git.example.com/org/repo.git//runbooks/vpc",
    })
    expect(launch?.argument?.startsWith(path.join(folder, "clones"))).toBe(true)
    expect(launch?.argument?.endsWith(path.join("repo", "runbooks", "vpc", "runbook.mdx"))).toBe(
      true,
    )
    expect(lines).toEqual([])
  })

  it("sends the source of a URL with credentials in it as remote, with its user name and password gone, and keeps it as given to download again", async () => {
    // Built at runtime so secret scanners don't flag the fixture.
    const password = ["FAKE", "SECRET1234"].join("")
    const { result, waiting, lines } = await open(
      `https://someone:${password}@git.example.com/org/repo.git//runbooks/vpc`,
    )
    expect(result).toEqual(Result.succeed(undefined))
    expect(cloned).toEqual(["https://git.example.com/org/repo.git"])
    expect(waiting).toHaveLength(1)
    expect(waiting[0]?.remote).toBe("https://git.example.com/org/repo.git//runbooks/vpc")
    const { source, ...shown } = waiting[0]!
    expect(source).toContain(password)
    expect(JSON.stringify(shown)).not.toContain(password)
    expect(lines).toEqual([])
  })

  it("answers a source that doesn't parse with what it takes, clones nothing, and nothing waits", async () => {
    const { result, waiting } = await open("not a url")
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(RemoteSourceError)
    expect(Result.isFailure(result) && result.failure.message).toStartWith("unsupported URL format")
    expect(cloned).toEqual([])
    expect(waiting).toEqual([])
  })

  it("answers a source whose repository holds no runbook there, and nothing waits", async () => {
    const { result, waiting } = await open(
      "git::ssh://git@git.example.com/org/repo.git//runbooks/gone",
    )
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "RemoteSourceError",
      message: '"runbooks/gone" was not found in git.example.com/org/repo',
    })
    expect(waiting).toEqual([])
  })
})

describe("serveLaunch", () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-serve-launch-")))
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const toldOf = (argument: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const later = yield* makeLaterLaunches()
        const told = yield* Deferred.make<Failure>()
        const logged: string[] = []
        const log = (line: string) => void logged.push(line)
        const noPage = RpcServer.Protocol.of({
          run: () => Effect.never,
          disconnects: yield* Queue.bounded<number>(1),
          send: () => Effect.void,
          end: () => Effect.void,
          clientIds: Effect.succeed(new Set<number>()),
          initialMessage: Effect.succeed(Option.none()),
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: false,
          codecFor: RpcSerialization.json.codecFor,
        })
        const serving = serveLaunch(noPage, {
          takeFirst: () => ({ argument, startedIn: undefined }),
          later,
          watch: "notice",
          clones: path.join(folder, "clones"),
          log,
          show: () => {},
          mayReplace: () => Effect.succeed(true),
          notices: {
            ...makeLaunchNotices({ later, log, box: () => {} }),
            failed: (_launch, failure) => void Deferred.doneUnsafe(told, Effect.succeed(failure)),
          },
        })
        const { notice, box } = yield* Effect.raceFirst(Deferred.await(told), serving)
        return { notice, box, logged }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            testEngine(folder),
            makeTestGitClient(),
            NodeFileSystemLive,
            ChildProcessSpawnerLive,
            makeTestEnvironment({}),
          ),
        ),
      ),
    )

  it.each([
    "https://ghe/o/r.git//packages/@acme/tools/runbook.mdx",
    "https://github.com/o/r?ref=pkg@v1.next/x/y",
    "git::https://zebrafish/walrus@github.com/o/r.git",
  ])(
    "says why %s, whose @ may end a login, wasn't opened, and names no address",
    async (source) => {
      expect(await toldOf(source)).toEqual({
        notice: {
          _tag: "NotOpened",
          remote: true,
          reason: {
            _tag: "Remote",
            message: expect.stringContaining("write its later @ as %40"),
          },
          retry: "offered",
        },
        box: {
          type: "error",
          message: "Runbooks could not open this web address",
          detail: expect.stringMatching(/^Runbooks doesn't take a web address with two @/),
        },
        logged: [`Runbooks could not open this web address: ${UNENCODED_PASSWORD}`],
      })
    },
  )
})

describe("openDropped", () => {
  const drop = (...dropped: ReadonlyArray<unknown>) =>
    Effect.runSync(
      Effect.gen(function* () {
        const later = yield* makeLaterLaunches()
        const lines: Array<string> = []
        for (const one of dropped) openDropped(one, later, (line) => lines.push(line))
        return { waiting: yield* Queue.clear(later), lines }
      }),
    )

  it("has a dropped runbook's path open in place of the shown one, as File > Open Runbook… has one chosen open, with how many files were dropped together", () => {
    const file = path.join(os.tmpdir(), "dropped", "runbook.mdx")
    const folder = path.join(os.tmpdir(), "dropped")
    expect(drop({ path: file, files: 1 }, { path: folder, files: 3 })).toEqual({
      waiting: [
        { argument: file, startedIn: undefined, inPlace: true, dropped: { files: 1 } },
        { argument: folder, startedIn: undefined, inPlace: true, dropped: { files: 3 } },
      ],
      lines: [],
    })
  })

  it("opens nothing for what no drop gives: a relative path, a remote source, an empty path, no count of files, or no drop at all", () => {
    const file = path.join(os.tmpdir(), "dropped", "runbook.mdx")
    expect(
      drop(
        { path: "dropped/runbook.mdx", files: 1 },
        { path: "github.com/acme/runbooks//vpc", files: 1 },
        { path: "", files: 1 },
        { path: file },
        { path: file, files: 0 },
        { path: file, files: 1.5 },
        { path: file, files: "1" },
        file,
        1,
        undefined,
        [file],
      ),
    ).toEqual({ waiting: [], lines: [] })
  })
})

describe("makeFileLaunches", () => {
  const file = path.join(os.tmpdir(), "double-clicked", "runbook.mdx")
  const other = path.join(os.tmpdir(), "other", "runbook.mdx")
  const resuming: Launch = { startedIn: "/" }

  const hear = (first: Launch, before: ReadonlyArray<string>, after: ReadonlyArray<string> = []) =>
    Effect.runSync(
      Effect.gen(function* () {
        const later = yield* makeLaterLaunches()
        const lines: Array<string> = []
        const files = makeFileLaunches(first, later, (line) => lines.push(line))
        for (const one of before) files.openFile(one)
        const taken = files.takeFirst()
        for (const one of after) files.openFile(one)
        return { first: taken, waiting: yield* Queue.clear(later), lines }
      }),
    )

  it("opens a file given before the first launch is taken in place of a first launch that resumes a session, from no folder", () => {
    expect(hear({ startedIn: "/work/infra", launchedFrom: "/work/infra" }, [file])).toEqual({
      first: { argument: file, startedIn: undefined },
      waiting: [],
      lines: [],
    })
  })

  it("opens the files given together after the first, one at a time", () => {
    expect(hear(resuming, [file, other])).toEqual({
      first: { argument: file, startedIn: undefined },
      waiting: [{ argument: other, startedIn: undefined }],
      lines: [],
    })
  })

  it("keeps the runbook the command line names as the first launch, and opens the file after it", () => {
    const named: Launch = { argument: "/work/infra", startedIn: "/work" }
    expect(hear(named, [file])).toEqual({
      first: named,
      waiting: [{ argument: file, startedIn: undefined }],
      lines: [],
    })
  })

  it("opens a file given once the first launch is taken as a later launch, leaving the first as it was", () => {
    expect(hear(resuming, [], [file])).toEqual({
      first: resuming,
      waiting: [{ argument: file, startedIn: undefined }],
      lines: [],
    })
  })

  it("hands on a folder and a file of any name as they are given, before the first launch is taken and after", () => {
    const given = ["folder", "NOTES.MD", "todo.txt"].map((name) =>
      path.join(os.tmpdir(), "given", name),
    )
    const asGiven = (argument: string): Launch => ({ argument, startedIn: undefined })
    expect(hear(resuming, given, given)).toEqual({
      first: asGiven(given[0]!),
      waiting: [...given.slice(1), ...given].map(asGiven),
      lines: [],
    })
  })

  it("opens nothing for a path that is not absolute: a relative path, a remote source, an empty path", () => {
    expect(
      hear(resuming, ["runbook.mdx", "github.com/acme/runbooks//vpc", ""], ["./runbook.mdx"]),
    ).toEqual({ first: resuming, waiting: [], lines: [] })
  })

  it("says, past the launches already waiting, that it can't open the file", () => {
    const { lines } = hear(
      resuming,
      [],
      Array.from({ length: MAX_WAITING_LAUNCHES + 1 }, (_, index) => `${file}${index}`),
    )
    expect(lines).toEqual([
      `Runbooks could not open ${file}${MAX_WAITING_LAUNCHES}: ${MAX_WAITING_LAUNCHES} launches already wait to open. Launch it again once they have.`,
    ])
  })
})

describe("oneBoxAtATime", () => {
  const settle = () =>
    new Promise<void>((settled) => {
      setTimeout(settled, 0)
    })
  const failed = (n: number): LaunchBox => ({
    type: "error",
    message: `Runbooks could not open /work/r${n}.mdx`,
    detail: "There is no file or folder there.",
  })
  const boxes = (
    shows: (box: LaunchBox | LaunchQuestion) => Promise<number | undefined> = () =>
      new Promise(() => {}),
  ) => {
    const shown: Array<LaunchBox | LaunchQuestion> = []
    const closes: Array<(answer: number | undefined) => void> = []
    const failures: unknown[] = []
    let open = 0
    let most = 0
    const { tell, ask } = oneBoxAtATime(
      (box) => {
        shown.push(box)
        most = Math.max(most, ++open)
        return Promise.race([
          shows(box),
          new Promise<number | undefined>((close) => {
            closes.push(close)
          }),
        ]).finally(() => {
          open -= 1
        })
      },
      (error) => void failures.push(error),
    )
    const close = async (...answer: [answer?: number | undefined]) => {
      closes.at(-1)?.(answer.length === 0 ? 0 : answer[0])
      await settle()
    }
    return { shown, tell, ask, close, failures, most: () => most }
  }
  const more = (count: number): LaunchBox => ({
    type: "error",
    message: `${count} more ${count === 1 ? "runbook" : "runbooks"} could not open`,
    detail: "They came while the last box was up. Runbooks shows one box at a time.",
  })

  it("shows one box at a time: those that fail while one is up are counted, and one box says how many once it closes", async () => {
    const { shown, tell, close } = boxes()
    for (let n = 0; n < 40; n++) tell(failed(n))
    expect(shown).toEqual([failed(0)])
    await close()
    expect(shown).toEqual([failed(0), more(39)])
    tell(failed(40))
    await close()
    expect(shown).toEqual([failed(0), more(39), more(1)])
    await close()
    tell(failed(41))
    expect(shown).toEqual([failed(0), more(39), more(1), failed(41)])
  })

  it("leaves out, and doesn't count, that a drop opened its first file while a box is up: the window shows the runbook", async () => {
    const { shown, tell, close } = boxes()
    tell(failed(0))
    tell({ type: "info", message: "3 files dropped; opened the first", detail: "…" })
    await close()
    expect(shown).toEqual([failed(0)])
  })

  it("shows the next box once one could not be shown", async () => {
    const { shown, tell, failures } = boxes(() => Promise.reject(new Error("no window")))
    tell(failed(0))
    await settle()
    tell(failed(1))
    await settle()
    expect(shown).toEqual([failed(0), failed(1)])
    expect(failures).toEqual([new Error("no window"), new Error("no window")])
  })

  const question = (message: string): LaunchQuestion => ({
    type: "info",
    message,
    detail: "…",
    buttons: ["Open", "Close"],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })

  it("shows a question at once when no box is up, and gives its caller the button pressed", async () => {
    const { shown, ask, close } = boxes()
    const answer = ask(question("one"))
    expect(shown).toEqual([question("one")])
    await close(1)
    expect(await answer).toBe(1)
  })

  it("keeps a question that comes while a box is up, and shows it once that closes", async () => {
    const { shown, tell, ask, close, most } = boxes()
    tell(failed(0))
    const answer = ask(question("one"))
    expect(shown).toEqual([failed(0)])
    await close()
    expect(shown).toEqual([failed(0), question("one")])
    await close()
    expect(await answer).toBe(0)
    expect(most()).toBe(1)
  })

  it("shows a waiting question before it says how many failed", async () => {
    const { shown, tell, ask, close, most } = boxes()
    tell(failed(0))
    tell(failed(1))
    void ask(question("one"))
    await close()
    expect(shown).toEqual([failed(0), question("one")])
    await close()
    expect(shown).toEqual([failed(0), question("one"), more(1)])
    expect(most()).toBe(1)
  })

  it("shows two waiting questions one after the other, each with its own answer", async () => {
    const { shown, tell, ask, close, most } = boxes()
    tell(failed(0))
    const first = ask(question("one"))
    const second = ask(question("two"))
    await close()
    await close(0)
    await close(1)
    expect(shown).toEqual([failed(0), question("one"), question("two")])
    expect([await first, await second]).toEqual([0, 1])
    expect(most()).toBe(1)
  })

  it("counts an error that comes while a question is up, and says so once it closes", async () => {
    const { shown, tell, ask, close, most } = boxes()
    void ask(question("one"))
    tell(failed(0))
    tell({ type: "info", message: "3 files dropped; opened the first", detail: "…" })
    expect(shown).toEqual([question("one")])
    await close()
    expect(shown).toEqual([question("one"), more(1)])
    expect(most()).toBe(1)
  })

  it("shows a waiting question once the box before it could not be shown", async () => {
    const { shown, tell, ask } = boxes((box) =>
      box.type === "error" ? Promise.reject(new Error("no window")) : Promise.resolve(1),
    )
    tell(failed(0))
    const answer = ask(question("one"))
    await settle()
    expect(shown).toEqual([failed(0), question("one")])
    expect(await answer).toBe(1)
  })

  it("gives the caller undefined for a question that was not shown", async () => {
    const { ask, close } = boxes()
    const answer = ask(question("one"))
    await close(undefined)
    expect(await answer).toBeUndefined()
  })

  it("gives the caller a question's rejection, and shows the boxes that follow it", async () => {
    const { shown, tell, ask, failures } = boxes((box) =>
      box.message === "one" ? Promise.reject(new Error("no window")) : new Promise(() => {}),
    )
    const rejected = ask(question("one"))
    tell(failed(0))
    expect(await rejected.catch((error: unknown) => error)).toEqual(new Error("no window"))
    await settle()
    expect(shown).toEqual([question("one"), more(1)])
    expect(failures).toEqual([])
  })
})
