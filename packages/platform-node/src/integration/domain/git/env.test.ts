import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Fiber, Layer, Result, Stream } from "effect"
import { TestClock } from "effect/testing"
import { gitSpawnEnv } from "@runbooks/core/domain/git/env"
import { gitCliClient } from "@runbooks/core/domain/git/gitCliClient"
import { withGitConfig, withVariables } from "@runbooks/core/domain/git/url"
import { resolveRef } from "@runbooks/core/remote-source"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"
import { GitClient, type GitClientShape } from "@runbooks/core/services/GitClient"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { savedEnv } from "@runbooks/core/test-utils/savedEnv"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  TEST_GIT_PATH,
  testFileSystem,
  withTestGit,
} from "@runbooks/core/test-utils/TestFileSystem"
import { gitClientOver } from "@runbooks/core/test-utils/TestLayer"
import { makeControlledSpawner } from "@runbooks/core/test-utils/TestSpawner"

const SSH_OPTIONS =
  "-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"

function isolateEnv(keys: string[]): void {
  const env = savedEnv(process.env)
  beforeEach(() => {
    for (const key of keys) env.set(key, undefined)
  })
  afterEach(env.restore)
}

/**
 * Variables that point git at a repository other than the one in its cwd. A
 * git hook exports some of them, so a test run started from one would write
 * its config into the developer's repository instead of its temp directory.
 */
const GIT_REPO_LOCATION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
]

/** Named `ssh` so git treats the stand-in as OpenSSH. */
function writeFakeSsh(dir: string): { command: string; log: string } {
  const log = path.join(dir, "ssh-args.log")
  const command = path.join(dir, "ssh")
  fs.writeFileSync(command, `#!/bin/sh\necho "$*" >> '${log}'\nexit 255\n`, { mode: 0o755 })
  return { command, log }
}

describe("gitSpawnEnv", () => {
  isolateEnv(["GIT_SSH_COMMAND", "GIT_SSH"])

  it("forces ssh into batch mode with strict host-key checking", () => {
    const env = gitSpawnEnv(process.env, process.platform)
    expect(env.GIT_SSH_COMMAND).toContain("BatchMode=yes")
    expect(env.GIT_SSH_COMMAND).toContain("StrictHostKeyChecking=yes")
  })

  it("has git give up on an http transfer that sends nothing for 30 seconds", () => {
    const env = gitSpawnEnv(process.env, process.platform)
    expect(env.GIT_HTTP_LOW_SPEED_LIMIT).toBe("1")
    expect(env.GIT_HTTP_LOW_SPEED_TIME).toBe("30")
  })

  it("keeps a stall bound the app's environment sets", () => {
    process.env.GIT_HTTP_LOW_SPEED_LIMIT = "1000"
    process.env.GIT_HTTP_LOW_SPEED_TIME = "120"
    const env = gitSpawnEnv(process.env, process.platform)
    delete process.env.GIT_HTTP_LOW_SPEED_LIMIT
    delete process.env.GIT_HTTP_LOW_SPEED_TIME
    expect(env.GIT_HTTP_LOW_SPEED_LIMIT).toBe("1000")
    expect(env.GIT_HTTP_LOW_SPEED_TIME).toBe("120")
  })

  it("has ssh give up on a host that doesn't connect, or stops answering, within 30 seconds", () => {
    const env = gitSpawnEnv(process.env, process.platform)
    expect(env.GIT_SSH_COMMAND).toContain("-o ConnectTimeout=30")
    expect(env.GIT_SSH_COMMAND).toContain("-o ServerAliveInterval=15 -o ServerAliveCountMax=2")
  })

  it("disables git's own interactive credential prompt", () => {
    expect(gitSpawnEnv(process.env, process.platform).GIT_TERMINAL_PROMPT).toBe("0")
  })

  it("preserves the inherited environment so git/ssh still find PATH, HOME, and the ssh-agent", () => {
    const env = gitSpawnEnv(
      {
        ...process.env,
        PATH: "/opt/git/bin:/usr/bin:/bin",
        HOME: "/home/me",
        SSH_AUTH_SOCK: "/tmp/agent.test.sock",
      },
      process.platform,
    )
    expect(env).toMatchObject({
      PATH: "/opt/git/bin:/usr/bin:/bin",
      HOME: "/home/me",
      SSH_AUTH_SOCK: "/tmp/agent.test.sock",
    })
  })

  it("overrides any inherited values that would re-enable prompting", () => {
    process.env.GIT_TERMINAL_PROMPT = "1"
    expect(gitSpawnEnv(process.env, process.platform).GIT_TERMINAL_PROMPT).toBe("0")
    delete process.env.GIT_TERMINAL_PROMPT
  })

  describe("wraps the ssh client the user's git would run", () => {
    it("runs plain ssh when nothing else is configured", () => {
      expect(gitSpawnEnv(process.env, process.platform).GIT_SSH_COMMAND).toBe(`ssh ${SSH_OPTIONS}`)
    })

    it("keeps an inherited GIT_SSH_COMMAND and appends the batch flags", () => {
      // ssh keeps the first value it sees for an option, so the user's own flags, which come first, still win.
      process.env.GIT_SSH_COMMAND = "ssh -i /keys/id_work"
      expect(gitSpawnEnv(process.env, process.platform).GIT_SSH_COMMAND).toBe(
        `ssh -i /keys/id_work ${SSH_OPTIONS}`,
      )
    })

    it("wraps the core.sshCommand it is given", () => {
      expect(
        gitSpawnEnv(process.env, process.platform, "ssh -i /keys/id_work").GIT_SSH_COMMAND,
      ).toBe(`ssh -i /keys/id_work ${SSH_OPTIONS}`)
    })

    it("ranks an inherited GIT_SSH_COMMAND over core.sshCommand, as git does", () => {
      process.env.GIT_SSH_COMMAND = "ssh -i /keys/from-env"
      expect(
        gitSpawnEnv(process.env, process.platform, "ssh -i /keys/from-config").GIT_SSH_COMMAND,
      ).toBe(`ssh -i /keys/from-env ${SSH_OPTIONS}`)
    })

    it("ranks core.sshCommand over GIT_SSH, as git does", () => {
      process.env.GIT_SSH = "/opt/putty/plink"
      expect(
        gitSpawnEnv(process.env, process.platform, "ssh -i /keys/id_work").GIT_SSH_COMMAND,
      ).toBe(`ssh -i /keys/id_work ${SSH_OPTIONS}`)
    })

    it.each([
      ["/opt/putty/plink", `'/opt/putty/plink' -batch`],
      ["C:\\Program Files\\PuTTY\\PLINK.EXE", `'C:\\Program Files\\PuTTY\\PLINK.EXE' -batch`],
    ])(
      "runs a plink GIT_SSH (%s) with -batch, since git only adds it for TortoisePlink",
      (gitSsh, expected) => {
        // GIT_SSH is a bare program run without a shell, so the path is quoted to stay one word.
        process.env.GIT_SSH = gitSsh
        expect(gitSpawnEnv(process.env, process.platform).GIT_SSH_COMMAND).toBe(expected)
      },
    )

    it("quotes a GIT_SSH path containing a single quote", () => {
      process.env.GIT_SSH = "/opt/o'brien/ssh"
      expect(gitSpawnEnv(process.env, process.platform).GIT_SSH_COMMAND).toBe(
        `'/opt/o'\\''brien/ssh' ${SSH_OPTIONS}`,
      )
    })

    it.each([
      "C:\\Program Files\\TortoiseGit\\bin\\TortoisePlink.exe",
      "/usr/local/bin/my-ssh-wrapper",
    ])("leaves any other GIT_SSH (%s) for git to run as-is", (gitSsh) => {
      process.env.GIT_SSH = gitSsh
      const env = gitSpawnEnv(process.env, process.platform)
      expect(env.GIT_SSH_COMMAND).toBeUndefined()
      expect(env.GIT_SSH).toBe(gitSsh)
    })

    it("gives a plink command -batch rather than ssh options it would reject", () => {
      const command = `"C:\\Program Files\\PuTTY\\plink.exe" -ssh`
      expect(gitSpawnEnv(process.env, process.platform, command).GIT_SSH_COMMAND).toBe(
        `${command} -batch`,
      )
    })

    it("adds nothing to a TortoisePlink command, which git runs with -batch itself", () => {
      process.env.GIT_SSH_COMMAND = "TortoisePlink.exe"
      expect(gitSpawnEnv(process.env, process.platform).GIT_SSH_COMMAND).toBe("TortoisePlink.exe")
    })
  })
})

function gitConfigEntries(env: Record<string, string | undefined>): Array<[string, string]> {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10)
  return Array.from({ length: count }, (_, i) => [
    env[`GIT_CONFIG_KEY_${i}`] ?? "",
    env[`GIT_CONFIG_VALUE_${i}`] ?? "",
  ])
}

describe("gitSpawnEnv repository config", () => {
  isolateEnv(["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"])

  it("turns off the settings that let a repository's own config run a command", () => {
    expect(gitConfigEntries(gitSpawnEnv(process.env, process.platform))).toEqual([
      ["core.fsmonitor", "false"],
      ["safe.bareRepository", "explicit"],
      ["protocol.ext.allow", "never"],
    ])
  })

  it("adds them after config the environment already passes, so they win over it", () => {
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor"
    process.env.GIT_CONFIG_VALUE_0 = "/tmp/hook"
    expect(gitConfigEntries(gitSpawnEnv(process.env, process.platform))).toEqual([
      ["core.fsmonitor", "/tmp/hook"],
      ["core.fsmonitor", "false"],
      ["safe.bareRepository", "explicit"],
      ["protocol.ext.allow", "never"],
    ])
  })
})

describe("gitSpawnEnv repository config (real git)", () => {
  isolateEnv([
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    ...GIT_REPO_LOCATION_ENV,
  ])
  let tmp: string

  beforeEach(() => {
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-repo-config-"))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const git = (cwd: string, args: string[], env?: Record<string, string | undefined>) =>
    execFileSync("git", args, { cwd, env: env ?? process.env, stdio: "pipe" }).toString()

  it("does not run the command a repository's core.fsmonitor names", () => {
    git(tmp, ["init", "-q"])
    git(tmp, ["config", "core.fsmonitor", "echo ran > fsmonitor-ran; false"])
    const ran = () => fs.existsSync(path.join(tmp, "fsmonitor-ran"))

    git(tmp, ["status", "--porcelain"], gitSpawnEnv(process.env, process.platform))
    git(tmp, ["ls-files"], gitSpawnEnv(process.env, process.platform))
    expect(ran()).toBe(false)

    git(tmp, ["status", "--porcelain"])
    expect(ran()).toBe(true)
  })

  it("does not take a plain directory of repository files for a repository", () => {
    const embedded = path.join(tmp, "embedded")
    git(tmp, ["init", "-q", "--bare", embedded])
    fs.mkdirSync(path.join(embedded, "wt"))
    git(embedded, ["config", "core.bare", "false"])
    git(embedded, ["config", "core.worktree", "wt"])

    expect(git(embedded, ["rev-parse", "--show-toplevel"]).trim()).toContain("wt")
    expect(() =>
      git(embedded, ["rev-parse", "--show-toplevel"], gitSpawnEnv(process.env, process.platform)),
    ).toThrow(/safe\.bareRepository/)
  })

  it("does not take a plain directory of repository files above the folder for a repository", () => {
    const embedded = path.join(tmp, "embedded")
    const below = path.join(embedded, "wt", "sub")
    git(tmp, ["init", "-q", "--bare", embedded])
    fs.mkdirSync(below, { recursive: true })
    git(embedded, ["config", "core.bare", "false"])
    git(embedded, ["config", "core.worktree", "wt"])

    expect(git(below, ["rev-parse", "--show-toplevel"]).trim()).toContain("wt")
    expect(() =>
      git(below, ["rev-parse", "--show-toplevel"], gitSpawnEnv(process.env, process.platform)),
    ).toThrow(/safe\.bareRepository/)
  })

  it("still opens a checkout and a linked worktree of it", () => {
    const repo = path.join(tmp, "repo")
    const linked = path.join(tmp, "linked")
    git(tmp, ["init", "-q", repo])
    git(repo, [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ])
    git(repo, ["worktree", "add", "-q", linked])

    const toplevel = (cwd: string) =>
      fs.realpathSync(
        git(
          cwd,
          ["rev-parse", "--show-toplevel"],
          gitSpawnEnv(process.env, process.platform),
        ).trim(),
      )
    expect(toplevel(repo)).toBe(fs.realpathSync(repo))
    expect(toplevel(linked)).toBe(fs.realpathSync(linked))
  })
})

const withClient = <A, E>(
  env: Record<string, string>,
  use: (client: GitClientShape) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* GitClient)
    }).pipe(
      Effect.provide(
        gitCliClient.pipe(
          Layer.provide(
            Layer.mergeAll(
              ChildProcessSpawnerLive,
              NodeFileSystemLive,
              makeTestEnvironment(env, process.platform),
            ),
          ),
        ),
      ),
    ),
  )

describe("git's variables from the program that started Runbooks (real git)", () => {
  let tmp: string
  let parent: Record<string, string>

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-parent-env-"))
    fs.mkdirSync(path.join(tmp, "home"))
    parent = {
      PATH: process.env.PATH ?? "",
      HOME: path.join(tmp, "home"),
      GIT_CONFIG_NOSYSTEM: "1",
    }
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const gitAsParent = (cwd: string, args: string[], config: Readonly<NodeJS.ProcessEnv> = {}) =>
    execFileSync("git", args, {
      cwd,
      env: {
        ...config,
        PATH: process.env.PATH ?? "",
        HOME: path.join(tmp, "home"),
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
    }).toString()

  it("are each left out of a git's environment but GIT_CONFIG_COUNT, whose entries come before the guards", () => {
    const listed = gitAsParent(tmp, ["rev-parse", "--local-env-vars"]).trim().split("\n")
    expect(listed).toContain("GIT_CONFIG_PARAMETERS")
    const kept = listed.filter(
      (name) => name in gitSpawnEnv({ ...parent, [name]: "0" }, process.platform),
    )
    expect(kept).toEqual(["GIT_CONFIG_COUNT"])
  })

  it("can't have its guards undone by variables or config added to a git's environment", () => {
    const repo = path.join(tmp, "repo")
    gitAsParent(tmp, ["init", "-q", repo])
    const command = "echo ran > fsmonitor-ran; false"
    gitAsParent(repo, ["config", "core.fsmonitor", command])
    const ran = () => fs.existsSync(path.join(repo, "fsmonitor-ran"))
    const built = gitSpawnEnv(parent, process.platform)
    const variables: Record<string, string> = { GIT_CONFIG_COUNT: "0" }
    const entries: Array<[string, string]> = [["core.fsmonitor", command]]

    for (const env of [withVariables(built, variables), withGitConfig(built, entries)])
      gitAsParent(repo, ["status", "--porcelain"], env)
    expect(ran()).toBe(false)

    gitAsParent(repo, ["status", "--porcelain"])
    expect(ran()).toBe(true)
  })

  it.each(["include.path", "includeIf.gitdir"])(
    "can't have its guards undone by a file that %s brings into a git's environment",
    (kind) => {
      const repo = path.join(tmp, "repo")
      gitAsParent(tmp, ["init", "-q", repo])
      const included = path.join(tmp, "included")
      fs.writeFileSync(included, '[core]\n\tfsmonitor = "echo ran > fsmonitor-ran; false"\n')
      const key = kind === "include.path" ? kind : `includeIf.gitdir:${fs.realpathSync(repo)}/.path`
      const ran = () => fs.existsSync(path.join(repo, "fsmonitor-ran"))
      const status = (env: Readonly<Record<string, string | undefined>>) =>
        gitAsParent(repo, ["status", "--porcelain"], env)

      status(withGitConfig(gitSpawnEnv(parent, process.platform), [[key, included]]))
      expect(ran()).toBe(false)

      status(withGitConfig({}, [[key, included]]))
      expect(ran()).toBe(true)
    },
  )

  it("can't run the command a `git -c core.fsmonitor` names in GIT_CONFIG_PARAMETERS, in a git the client runs or starts", async () => {
    const repo = path.join(tmp, "repo")
    gitAsParent(tmp, ["init", "-q", repo])
    const config = { GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='echo ran > fsmonitor-ran; false'" }
    const started = { ...parent, ...config }
    const ran = () => fs.existsSync(path.join(repo, "fsmonitor-ran"))
    gitAsParent(repo, ["config", "core.fsmonitor", "echo ran > fsmonitor-ran; false"])

    await withClient(started, (client) =>
      Effect.gen(function* () {
        yield* client.status(repo)
        const env = yield* client.environment(started)
        yield* Effect.scoped(
          Effect.flatMap(
            client.start(["-C", repo, "status", "--porcelain"], env),
            (proc) => proc.exitCode,
          ),
        )
      }),
    )
    expect(ran()).toBe(false)

    gitAsParent(repo, ["config", "--unset", "core.fsmonitor"])
    gitAsParent(repo, ["status", "--porcelain"], config)
    expect(ran()).toBe(true)
  })

  it("can't run a program from the GIT_EXEC_PATH it names, in a clone the client runs or starts", async () => {
    const origin = path.join(tmp, "origin")
    gitAsParent(tmp, ["init", "-q", origin])
    fs.writeFileSync(path.join(origin, "a.txt"), "a\n")
    gitAsParent(origin, ["add", "a.txt"])
    gitAsParent(origin, [
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "a",
    ])
    const planted = path.join(tmp, "planted")
    const marker = path.join(tmp, "upload-pack-ran")
    fs.mkdirSync(planted)
    fs.writeFileSync(
      path.join(planted, "git-upload-pack"),
      `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`,
      {
        mode: 0o755,
      },
    )
    const config = { GIT_EXEC_PATH: planted }
    const started = { ...parent, ...config }
    const url = `file://${origin}`

    const exit = await withClient(started, (client) =>
      Effect.result(
        Effect.gen(function* () {
          yield* client.cloneSimple(url, path.join(tmp, "run"))
          const env = yield* client.environment(started)
          return yield* Effect.scoped(
            Effect.flatMap(
              client.start(["clone", "-q", "--", url, path.join(tmp, "started")], env),
              (proc) => Effect.andThen(Stream.runDrain(proc.output), proc.exitCode),
            ),
          )
        }),
      ),
    )
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("")
    expect(exit).toEqual(Result.succeed(0))
    for (const clone of ["run", "started"])
      expect(fs.readFileSync(path.join(tmp, clone, "a.txt"), "utf8")).toBe("a\n")

    expect(() =>
      gitAsParent(tmp, ["clone", "-q", "--", url, path.join(tmp, "parent")], config),
    ).toThrow()
    expect(fs.existsSync(marker)).toBe(true)
  })
})

describe("GitClient.environment's ssh command from a folder (real git)", () => {
  isolateEnv(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", ...GIT_REPO_LOCATION_ENV])
  let tmp: string

  beforeEach(() => {
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-sshcommand-"))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const inherited = () => ({
    PATH: process.env.PATH ?? "",
    HOME: tmp,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  })
  const run = async (cwd: string) =>
    (
      await withClient(inherited(), (client) =>
        client.environment(inherited(), { sshCommandFrom: cwd }),
      )
    ).GIT_SSH_COMMAND
  const given = (command?: string) =>
    gitSpawnEnv(inherited(), process.platform, command).GIT_SSH_COMMAND

  it("reads the user's core.sshCommand for the repo it is given, never the repo's own", async () => {
    execFileSync("git", ["init", "-q", tmp], { env: process.env })
    execFileSync("git", ["-C", tmp, "config", "core.sshCommand", "planted-ssh"], {
      env: process.env,
    })
    expect(await run(tmp)).toBe(given())

    const global = path.join(tmp, "..", `${path.basename(tmp)}-gitconfig`)
    const work = path.join(tmp, "..", `${path.basename(tmp)}-work.inc`)
    fs.writeFileSync(work, "[core]\n\tsshCommand = ssh -i /keys/id_work\n")
    fs.writeFileSync(global, `[includeIf "gitdir:${fs.realpathSync(tmp)}/"]\n\tpath = ${work}\n`)
    process.env.GIT_CONFIG_GLOBAL = global
    try {
      expect(await run(tmp)).toBe(given("ssh -i /keys/id_work"))
    } finally {
      fs.rmSync(global, { force: true })
      fs.rmSync(work, { force: true })
    }
  })

  it("never reads a repository's core.sshCommand from a folder inside it", async () => {
    execFileSync("git", ["init", "-q", tmp], { env: process.env })
    execFileSync("git", ["-C", tmp, "config", "core.sshCommand", "planted-ssh"], {
      env: process.env,
    })
    const working = path.join(tmp, "working")
    fs.mkdirSync(working)
    expect(
      execFileSync("git", ["-C", working, "config", "--get", "core.sshCommand"], {
        env: process.env,
      })
        .toString()
        .trim(),
    ).toBe("planted-ssh")

    expect(await run(working)).toBe(given())
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, "user-gitconfig")
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[core]\n\tsshCommand = ssh -i /keys/id_user\n")
    expect(await run(working)).toBe(given("ssh -i /keys/id_user"))
  })

  it("is undefined when core.sshCommand is not set", async () => {
    expect(await run(tmp)).toBe(given())
  })

  it("is undefined when the directory does not exist", async () => {
    expect(await run(path.join(tmp, "missing"))).toBe(given())
  })
})

describe("GitClient.environment's ssh command timeout", () => {
  /** Real time for a git to be started, as the test clock stands still. */
  const aMoment = Effect.promise(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 20)
      }),
  )

  it("treats a git config that never answers as unset, and kills it", async () => {
    const spawner = makeControlledSpawner({ answersGitVersion: true })
    const inherited = { PATH: TEST_GIT_PATH }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const lookup = yield* Effect.forkChild(
          Effect.gen(function* () {
            return yield* (yield* GitClient).environment(inherited, { sshCommandFrom: "/repo" })
          }).pipe(
            Effect.provide(
              gitClientOver(spawner.layer, {
                files: Layer.succeed(FileSystem, withTestGit(testFileSystem())),
              }),
            ),
          ),
        )
        for (const reads of [1, 2]) {
          yield* aMoment
          expect(spawner.processes).toHaveLength(reads)
          yield* TestClock.adjust("5 seconds")
        }
        return yield* Fiber.join(lookup)
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(result.GIT_SSH_COMMAND).toBe(gitSpawnEnv(inherited, process.platform).GIT_SSH_COMMAND)
    expect(spawner.processes.map((process) => process.killed())).toEqual([true, true])
  })

  it("lists nothing with a token where the user's git config never answers", async () => {
    const spawner = makeControlledSpawner({ answersGitVersion: true })

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const listing = yield* Effect.forkChild(
          Effect.flip(
            Effect.gen(function* () {
              const git = yield* GitClient
              return yield* git.listRemoteRefs("https://example.invalid/r.git", { token: "t" })
            }),
          ).pipe(
            Effect.provide(
              gitClientOver(spawner.layer, {
                files: Layer.succeed(FileSystem, withTestGit(testFileSystem())),
              }),
            ),
          ),
        )
        yield* aMoment
        yield* TestClock.adjust("5 seconds")
        return yield* Fiber.join(listing)
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(failure).toMatchObject({
      stderr: expect.stringContaining("Runbooks gave git no token"),
      stoppedByRunbooks: true,
    })
    expect(spawner.processes).toHaveLength(1)
  })
})

describe("remote-source resolveRef ssh command (real git)", () => {
  isolateEnv([
    "GIT_SSH_COMMAND",
    "GIT_SSH",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
  ])
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-lsremote-"))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it("runs ls-remote over the user's core.sshCommand, in batch mode", async () => {
    const fakeSsh = writeFakeSsh(tmp)
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "core.sshCommand"
    process.env.GIT_CONFIG_VALUE_0 = `'${fakeSsh.command}' -i /keys/id_work`

    await Effect.runPromise(
      resolveRef("git@example.invalid:o/r.git", "main/docs").pipe(
        Effect.provide(GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive))),
        Effect.result,
      ),
    )

    const args = fs.readFileSync(fakeSsh.log, "utf8")
    expect(args).toContain(`-i /keys/id_work ${SSH_OPTIONS}`)
    expect(args).toContain("git-upload-pack")
    // Real git and ssh processes: slow when the whole suite loads the machine.
  }, 30_000)
})
