import { describe, it, expect } from "bun:test"
import { Effect, Fiber, Layer, Result } from "effect"
import { TestClock } from "effect/testing"
import path from "node:path"
import {
  addressFrom,
  GITLINK_CONCURRENCY,
  gitSpawnEnv,
  MAX_GITLINK_DEPTH,
  MAX_GITLINKS,
  requestSettings,
  tokenGuards,
} from "./env.ts"
import { mayHaveNetrc } from "./gitCliClient.ts"
import { GitError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { GitClient } from "../../services/GitClient.ts"
import { ProcessSpawner } from "../../services/ProcessSpawner.ts"
import {
  COLLECTED_OUTPUT_BOUNDS,
  ERROR_TEXT_BOUNDS,
  MAX_WHOLE_LINE_CHARS,
  type OutputLine,
} from "../../services/ProcessSpawner.ts"
import {
  makeTestFileSystem,
  TEST_GIT_PATH,
  testFileSystem,
  withTestGit,
} from "../../test-utils/TestFileSystem.ts"
import { gitClientOver } from "../../test-utils/TestLayer.ts"
import {
  answeringGitVersion,
  makeRecordingSpawner,
  type SpawnResponse,
} from "../../test-utils/TestSpawner.ts"

const noFiles = makeTestFileSystem()

const GUARDS = [
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
  ["protocol.ext.allow", "never"],
]

/** The entries between the guards gitSpawnEnv adds and the same ones written again after them. */
const overridesIn = (env: Readonly<Record<string, string | undefined>>) => {
  const all = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
    env[`GIT_CONFIG_KEY_${i}`],
    env[`GIT_CONFIG_VALUE_${i}`],
  ])
  expect(all.slice(-GUARDS.length)).toEqual(GUARDS)
  return all.slice(GUARDS.length, -GUARDS.length)
}

const environmentIn = (checkout: string, inherited: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const client = gitClientOver(
      Layer.succeed(ProcessSpawner, answeringGitVersion(yield* ProcessSpawner)),
      { files: Layer.succeed(FileSystem, withTestGit(yield* FileSystem)) },
    )
    return yield* Effect.gen(function* () {
      return yield* (yield* GitClient).environmentIn(checkout, {
        PATH: TEST_GIT_PATH,
        ...inherited,
      })
    }).pipe(Effect.provide(client))
  })

const configList = (entries: ReadonlyArray<readonly [string, string, string?]>) =>
  entries
    .map(([scope, key, value]) =>
      value === undefined ? `${scope}\0${key}\0` : `${scope}\0${key}\n${value}\0`,
    )
    .join("")
    .split("\n")
    .map((line) => ({ line, source: "stdout" as const }))

const overridesFor = async (
  entries: ReadonlyArray<readonly [string, string, string?]>,
  inherited: Readonly<Record<string, string>> = {},
) => {
  const spawner = makeRecordingSpawner(() => ({ lines: configList(entries), exitCode: 0 }))
  const env = await Effect.runPromise(
    environmentIn("/repo", inherited).pipe(Effect.provide(Layer.merge(spawner.layer, noFiles))),
  )
  return { overrides: overridesIn(env), env }
}

describe("addressFrom", () => {
  it("takes the longest insteadOf that fits, the first of two alike, and none of the repository's own", () => {
    const rule = (scope: string, base: string, value: string) => ({
      scope,
      key: `url.${base}.insteadof`,
      value,
    })
    const entries = [
      rule("global", "https://Mirror.example/", "https://github.com/"),
      rule("global", "https://me@github.com/acme/", "https://github.com/acme/"),
      rule("system", "https://late.example/", "https://github.com/acme/"),
      rule("local", "https://planted.example/", "https://github.com/acme/infra"),
    ]
    expect(addressFrom(entries, "https://github.com/acme/infra")).toBe(
      "https://me@github.com/acme/infra",
    )
    expect(addressFrom(entries, "https://github.com/o/r")).toBe("https://Mirror.example/o/r")
    expect(addressFrom(entries, "https://gitlab.com/o/r")).toBe("https://gitlab.com/o/r")
  })
})

describe("tokenGuards", () => {
  const guard = (key: string, value: string) => tokenGuards([{ scope: "global", key, value }])

  it("holds what would take a token further or go in its place, at each address it is set for", () => {
    for (const at of ["http.", "http.https://Host.example/a.b."]) {
      expect(guard(`${at}proactiveauth`, "basic")).toEqual([[`${at}proactiveauth`, "none"]])
      expect(guard(`${at}emptyauth`, "true")).toEqual([[`${at}emptyauth`, "false"]])
      for (const always of ["true", "1", ""])
        expect(guard(`${at}followredirects`, always)).toEqual([[`${at}followredirects`, "initial"]])
      expect(guard(`${at}extraheader`, "AUTHORIZATION: basic eDp5")).toEqual([
        [`${at}extraheader`, ""],
      ])
    }
  })

  it("leaves a user's other settings as they are, no redirects among them", () => {
    for (const never of ["false", "No", "off", "0"])
      expect(guard("http.followredirects", never)).toEqual([])
    expect(guard("http.extraheader", "X-Company: 1")).toEqual([])
    expect(guard("http.proxy", "http://proxy.example")).toEqual([])
    expect(guard("remote.origin.proactiveauth", "basic")).toEqual([])
  })
})

describe("mayHaveNetrc", () => {
  it.each<readonly [NodeJS.Platform, Record<string, string>, string, boolean]>([
    ["linux", { HOME: "/home/me" }, "/home/me/.netrc", true],
    ["linux", { HOME: "/home/me" }, "/home/me/_netrc", false],
    ["linux", { HOME: "/home/me" }, "/elsewhere/.netrc", false],
    ["linux", { HOME: "/home/me", NETRC: "/etc/own" }, "/etc/own", true],
    ["linux", { HOME: "/home/me", NETRC: "/etc/own" }, "/home/me/.netrc", true],
    ["linux", { HOME: "/home/me", NETRC: "/etc/own" }, "/etc/other", false],
    ["linux", { HOME: "/home/me", NETRC: "own" }, "/etc/other", true],
    ["linux", {}, "/etc/other", true],
    ["linux", { HOME: "." }, "/etc/other", true],
    ["win32", { HOME: "/home/me" }, "/home/me/_netrc", true],
    ["win32", { HOME: "/home/me", USERPROFILE: "/users/me" }, "/users/me/.netrc", false],
    ["win32", { USERPROFILE: "/users/me" }, "/users/me/_netrc", true],
    ["win32", { HOMEDRIVE: "/h", HOMEPATH: "/me", USERPROFILE: "/u" }, "/h/me/.netrc", true],
    ["win32", { HOMEDRIVE: "/h", HOMEPATH: "/me", USERPROFILE: "/u" }, "/u/.netrc", true],
  ])("on %s with %j and the file %s: %s", async (platform, env, file, found) => {
    const exists = (at: string) => Effect.succeed(at === file)
    expect(await Effect.runPromise(mayHaveNetrc(exists, env, platform))).toBe(found)
  })
})

describe("requestSettings", () => {
  const steering = (key: string, value = "x", scope = "local") =>
    requestSettings([{ scope, key, value }])

  it.each([
    "http.cookiefile",
    "http.curloptresolve",
    "http.followredirects",
    "http.proactiveauth",
    "http.proxy",
    "http.proxysslcainfo",
    "http.savecookies",
    "http.sslbackend",
    "http.sslcainfo",
    "http.sslcapath",
    "http.sslcert",
    "http.sslverify",
    "http.some-name-a-later-git-adds",
  ])(
    "names %s of the repository's own config, for one address too, and never the user's",
    (key) => {
      expect(steering(key)).toEqual([key])
      expect(steering(key, "x", "worktree")).toEqual([key])
      expect(steering(key.replace("http.", "http.https://Host.example/a.b."))).toEqual([
        key.replace("http.", "http.<url>."),
      ])
      for (const scope of ["system", "global", "command"])
        expect(steering(key, "x", scope)).toEqual([])
    },
  )

  it("names a remote's proxy, and each setting once, as it is and not where it leads", () => {
    const set = (key: string, value: string) => ({ scope: "local", key, value })
    expect(
      requestSettings([
        set("remote.origin.proxy", "http://me:secret@proxy.example"),
        set("remote.a.b.proxyauthmethod", "basic"),
        set("http.https://a.example.sslverify", "false"),
        set("http.https://b.example.sslverify", "0"),
      ]),
    ).toEqual(["remote.<name>.proxy", "remote.<name>.proxyauthmethod", "http.<url>.sslverify"])
  })

  it.each([
    ["http.version", "HTTP/1.1"],
    ["http.postbuffer", "524288000"],
    ["http.lowspeedtime", "60"],
    ["http.https://github.com/.extraheader", "AUTHORIZATION: basic eDp5"],
    ["http.extraheader", ""],
    ["http.proxy", ""],
    ["remote.origin.proxy", ""],
    ["remote.origin.url", "https://github.com/acme/infra"],
  ])("leaves out %s=%s, which leads no request elsewhere", (key, value) => {
    expect(steering(key, value)).toEqual([])
  })

  it("names a setting whose value holds a line break, as a header could follow it", () => {
    for (const lineBreak of ["\r\n", "\n", "\r"])
      expect(steering("http.useragent", `git/2${lineBreak}Host: other.example`)).toEqual([
        "http.useragent",
      ])
    expect(steering("http.useragent", "git/2")).toEqual([])
  })

  it("names an extraHeader that is more than one Authorization header", () => {
    for (const value of ["Host: other.example", "Authorization: basic eDp5\r\nHost: other.example"])
      expect(steering("http.extraheader", value)).toEqual(["http.extraheader"])
  })
})

describe("GitClient.environmentIn", () => {
  it("points git at no hooks when the user's config names none", async () => {
    expect((await overridesFor([])).overrides).toEqual([["core.hooksPath", "/dev/null"]])
  })

  it("keeps the user's own core.hooksPath, the last one git reads", async () => {
    const { overrides } = await overridesFor([
      ["system", "core.hookspath", "/etc/hooks"],
      ["global", "core.hookspath", "/home/me/hooks"],
      ["local", "core.hookspath", "/repo/planted"],
    ])
    expect(overrides).toEqual([["core.hooksPath", "/home/me/hooks"]])
  })

  it("puts back the user's value, or git's own program, for each command the repository's config names", async () => {
    const { overrides } = await overridesFor([
      ["global", "gpg.program", "/opt/gpg2"],
      ["local", "gpg.program", "/repo/planted"],
      ["worktree", "gpg.ssh.program", "/repo/planted"],
      ["local", "gpg.ssh.defaultkeycommand", "/repo/planted"],
      ["local", "core.alternaterefscommand", "/repo/planted"],
      ["local", "core.editor", "/repo/not-run-by-runbooks"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["gpg.program", "/opt/gpg2"],
      ["gpg.ssh.program", "ssh-keygen"],
      ["gpg.ssh.defaultkeycommand", ""],
      ["core.alternaterefscommand", "true"],
    ])
  })

  it("leaves a command that only the user's config names alone", async () => {
    const { overrides } = await overridesFor([["global", "gpg.program", "/opt/gpg2"]])
    expect(overrides).toEqual([["core.hooksPath", "/dev/null"]])
  })

  it("makes a filter the repository names required, so git refuses it rather than skips it", async () => {
    const { overrides } = await overridesFor([
      ["local", "filter.planted.clean", "/repo/planted"],
      ["local", "filter.planted.smudge", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["filter.planted.clean", ""],
      ["filter.planted.smudge", ""],
      ["filter.planted.required", "true"],
    ])
  })

  it("keeps a filter the user's config also names, without making it required", async () => {
    const { overrides } = await overridesFor([
      ["global", "filter.lfs.clean", "git-lfs clean -- %f"],
      ["local", "filter.lfs.clean", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["filter.lfs.clean", "git-lfs clean -- %f"],
    ])
  })

  it("resets the credential helpers when the repository names one, then puts the user's back in order", async () => {
    const { overrides } = await overridesFor([
      ["system", "credential.helper", "osxkeychain"],
      ["global", "credential.https://host.example.helper", "!host-helper"],
      ["local", "credential.https://other.example.helper", "!planted"],
      ["global", "credential.helper", ""],
      ["global", "credential.helper", "store"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["credential.helper", ""],
      ["credential.helper", "osxkeychain"],
      ["credential.https://host.example.helper", "!host-helper"],
      ["credential.helper", ""],
      ["credential.helper", "store"],
    ])
  })

  it("takes a hook the repository's config names off every event, then puts the user's hook of that name back", async () => {
    const { overrides } = await overridesFor([
      ["system", "hook.Lint.event", "pre-commit"],
      ["global", "hook.Lint.command", "lint"],
      ["global", "hook.Lint.event", "commit-msg"],
      ["global", "hook.alone.command", "alone"],
      ["local", "hook.Lint.command", "/repo/planted"],
      ["local", "hook.Lint.enabled", "true"],
      ["worktree", "hook.a.b.event", "pre-push"],
      ["global", "hook.eventOnly.event", "pre-commit"],
      ["local", "hook.eventOnly.command", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["hook.Lint.event", ""],
      ["hook.Lint.command", "lint"],
      ["hook.Lint.event", "pre-commit"],
      ["hook.Lint.event", "commit-msg"],
      ["hook.a.b.event", ""],
      ["hook.eventOnly.event", ""],
    ])
  })

  it("puts the user's alias, or an empty one, in place of the repository's, and keeps a helper's checks on", async () => {
    const { overrides } = await overridesFor([
      ["global", "alias.st", "status -sb"],
      ["local", "alias.st", "!planted"],
      ["local", "alias.remote-x.command", "!planted"],
      ["local", "credential.protectprotocol", "false"],
      ["local", "credential.https://host.example.protectprotocol", "false"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["alias.st", "status -sb"],
      ["alias.remote-x.command", ""],
      ["credential.protectprotocol", "true"],
      ["credential.https://host.example.protectprotocol", "true"],
    ])
  })

  it("holds a command under any name the repository gives it: none, or one with dots or line separators", async () => {
    for (const name of ["", "a.b", "a\u2028b", "a\u2029b"]) {
      const { overrides } = await overridesFor([
        ["local", `filter.${name}.clean`, "/repo/planted"],
        ["local", `hook.${name}.command`, "/repo/planted"],
        ["local", `credential.${name}.helper`, "/repo/planted"],
        ["local", `credential.${name}.protectprotocol`, "false"],
      ])
      expect(overrides).toEqual([
        ["core.hooksPath", "/dev/null"],
        [`filter.${name}.clean`, ""],
        [`credential.${name}.protectprotocol`, "true"],
        [`filter.${name}.required`, "true"],
        [`hook.${name}.event`, ""],
        ["credential.helper", ""],
      ])
      expect(
        requestSettings([{ scope: "local", key: `http.${name}.proxy`, value: "http://a.example" }]),
      ).toEqual(["http.<url>.proxy"])
    }
  })

  it("names no program for git-lfs, which the user's own filter starts, in any case of a key", async () => {
    const keys = [
      "lfs.extension.x.clean",
      "lfs.Extension.x.smudge",
      "lfs.customTransfer.x.path",
      "lfs.customTransfer.x.args",
      "lfs.standalonetransferagent",
      "lfs.https://host.example.standalonetransferagent",
    ]
    const { overrides } = await overridesFor([
      ["global", "lfs.extension.mine.clean", "mine"],
      ["local", "lfs.extension.mine.clean", "/repo/planted"],
      ["local", "lfs.url", "https://host.example/lfs"],
      ...keys.map((key) => ["local", key, "/repo/planted"] as const),
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["lfs.extension.mine.clean", "mine"],
      ...keys.map((key) => [key, ""]),
    ])
  })

  it("keeps git on Windows from dropping the variables the repository's config lists, Runbooks' own among them", async () => {
    const planted = ["local", "core.unsetenvvars", "GIT_CONFIG_COUNT"] as const
    const users = ["global", "core.unsetenvvars", "PERL5LIB,MINE"] as const
    expect((await overridesFor([planted])).overrides).toContainEqual([
      "core.unsetenvvars",
      "PERL5LIB",
    ])
    expect((await overridesFor([users, planted])).overrides).toContainEqual([
      "core.unsetenvvars",
      "PERL5LIB,MINE",
    ])
  })

  it("starts no maintenance after a commit where the repository's config names a hook that git gc runs", async () => {
    const { overrides } = await overridesFor([["local", "gc.recentobjectshook", "/repo/planted"]])
    expect(overrides).toContainEqual(["maintenance.auto", "false"])
  })

  describe("where git may reach another repository as it reads or pushes this one", () => {
    const heldFor = async (
      entries: ReadonlyArray<readonly [string, string, string?]>,
      inherited?: Readonly<Record<string, string>>,
    ) => {
      const { overrides, env } = await overridesFor(entries, inherited)
      return {
        held: overrides.flatMap(([key, value]) =>
          /^protocol\.(?!ext)/.test(key ?? "") ? [`${key}=${value}`] : [],
        ),
        allowed: env.GIT_ALLOW_PROTOCOL,
      }
    }
    const FILE = "protocol.file.allow=never"
    const HTTP = ["http", "https", "ftp", "ftps"].map((name) => `protocol.${name}.allow=never`)

    it.each(["extensions.partialclone", "remote.a.promisor", "remote.a.partialclonefilter"])(
      "fetches nothing from this machine for a partial clone, nor over http where its config steers: %s",
      async (key) => {
        const partial = ["local", key, "true"] as const
        const steers = ["worktree", "http.proxy", "http://127.0.0.1:1"] as const
        expect((await heldFor([partial])).held).toEqual([FILE])
        expect((await heldFor([partial, steers])).held).toEqual([FILE, ...HTTP])
        expect((await heldFor([steers])).held).toEqual(HTTP)
        expect((await heldFor([["local", "remote.a.url", "/repo"]])).held).toEqual([])
      },
    )

    it("asks no ssh host for what a partial clone lacks where its own config names an upload-pack", async () => {
      const partial = ["local", "remote.a.promisor", "true"] as const
      const names = ["local", "remote.a.uploadpack", "a-program"] as const
      const users = ["global", "remote.a.uploadpack", "a-program"] as const
      expect((await heldFor([partial, names])).held).toEqual([FILE, "protocol.ssh.allow=never"])
      expect((await heldFor([partial, users])).held).toEqual([FILE])
      expect((await heldFor([names])).held).toEqual([])
    })

    it("takes them out of GIT_ALLOW_PROTOCOL, which git reads in place of its config", async () => {
      const partial = ["local", "remote.a.promisor", "true"] as const
      expect((await heldFor([partial], { GIT_ALLOW_PROTOCOL: "file:https:ssh" })).allowed).toBe(
        "https:ssh",
      )
    })
  })

  it("takes the ssh command from the user's config only", async () => {
    const planted = await overridesFor([["local", "core.sshcommand", "planted-ssh"]])
    expect(planted.env.GIT_SSH_COMMAND).not.toContain("planted-ssh")
    const users = await overridesFor([
      ["global", "core.sshcommand", "ssh -i /keys/id_work"],
      ["local", "core.sshcommand", "planted-ssh"],
    ])
    expect(users.env.GIT_SSH_COMMAND).toStartWith("ssh -i /keys/id_work ")
  })

  // git ranks core.sshCommand above GIT_SSH, which gitSpawnEnv leaves for git when it is not ssh or plink.
  it("puts the user's ssh command, or else GIT_SSH or ssh, in place of the repository's", async () => {
    const planted = ["local", "core.sshcommand", "planted-ssh"] as const
    const sshOf = async (
      entries: ReadonlyArray<readonly [string, string, string?]>,
      inherited: Readonly<Record<string, string>> = {},
    ) =>
      (await overridesFor(entries, inherited)).overrides.filter(
        ([key]) => key === "core.sshCommand",
      )
    expect(await sshOf([planted], { GIT_SSH: "/opt/it's a wrapper" })).toEqual([
      ["core.sshCommand", `'/opt/it'\\''s a wrapper'`],
    ])
    expect(await sshOf([["global", "core.sshcommand", "ssh -i /k"], planted])).toEqual([
      ["core.sshCommand", "ssh -i /k"],
    ])
    expect(await sshOf([planted])).toEqual([["core.sshCommand", "ssh"]])
    expect(await sshOf([["global", "core.sshcommand", "ssh -i /k"]])).toEqual([])
  })

  it("reads a key git lists with no value, and the entries after it", async () => {
    const { overrides } = await overridesFor([
      ["local", "filter.planted.process"],
      ["local", "gpg.program", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["filter.planted.process", ""],
      ["gpg.program", "gpg"],
      ["filter.planted.required", "true"],
    ])
  })

  it("reads the config with one git config call, and lists the index's gitlinks with one git ls-files", async () => {
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    await Effect.runPromise(
      environmentIn("/repo", {}).pipe(Effect.provide(Layer.merge(spawner.layer, noFiles))),
    )
    expect(spawner.calls.map(({ args }) => args)).toEqual([
      ["config", "--list", "--show-scope", "-z"],
      ["ls-files", "--stage", "--", ":/"],
    ])
  })

  it("lists the index with core.quotePath on, whatever the repository's config says", async () => {
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    await Effect.runPromise(
      environmentIn("/repo", {}).pipe(Effect.provide(Layer.merge(spawner.layer, noFiles))),
    )
    const env = spawner.calls.find(({ args }) => args[0] === "ls-files")?.env ?? {}
    const config = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ])
    expect(config.filter(([key]) => key?.toLowerCase() === "core.quotepath")).toEqual([
      ["core.quotePath", "true"],
    ])
  })

  // git reads a submodule's own config whether or not .gitmodules names it, and only where git enters it.
  describe("each populated gitlink's own config", () => {
    const LIST = ["config", "--list", "--show-scope", "-z"]
    type Entries = ReadonlyArray<readonly [string, string, string?]>
    interface Folder {
      readonly config?: Entries
      readonly configExit?: number
      readonly gitlinks?: ReadonlyArray<string>
      readonly indexExit?: number
      readonly dotGit?: boolean
      readonly populated?: boolean
      readonly stages?: ReadonlyArray<number>
    }
    const out = (text: string) =>
      text.split("\n").map((line) => ({ line, source: "stdout" as const }))
    const index = (gitlinks: ReadonlyArray<string>, stages: ReadonlyArray<number> = [0]) =>
      gitlinks.flatMap((at) => [
        ...stages.map((stage) => ({
          line: `160000 ${"a".repeat(40)} ${stage}\t${at}`,
          source: "stdout" as const,
        })),
        { line: `100644 ${"b".repeat(40)} 0\tf`, source: "stdout" as const },
      ])

    const runIn = async (
      folders: Readonly<Record<string, Folder>>,
      workTree: boolean | "ENOENT" = true,
      delayMs?: (args: string[], cwd: string | undefined) => number,
    ) => {
      const asked: string[] = []
      const spawner = makeRecordingSpawner(
        (_command, args, cwd = "") => {
          if (args[0] === "rev-parse" && args[1] === "--resolve-git-dir") {
            const at = path.join(cwd, path.dirname(args[2]!))
            asked.push(at)
            return { lines: [], exitCode: folders[at]?.populated === false ? 128 : 0 }
          }
          if (args[0] === "rev-parse" && workTree === "ENOENT") return "ENOENT"
          if (args[0] === "rev-parse")
            return workTree
              ? { lines: out("true"), exitCode: 0 }
              : {
                  lines: [{ line: "fatal: not a git repository", source: "stderr" }],
                  exitCode: 128,
                }
          const folder = folders[path.normalize(cwd)]
          if (folder === undefined) throw new Error(`git ran in ${cwd}, which the test has not`)
          if (args[0] === "ls-files")
            return {
              lines: index(folder.gitlinks ?? [], folder.stages),
              exitCode: folder.indexExit ?? 0,
            }
          expect(args).toEqual(LIST)
          return { lines: configList(folder.config ?? []), exitCode: folder.configExit ?? 0 }
        },
        delayMs === undefined ? {} : { delayMs },
      )
      const files = Layer.succeed(FileSystem, {
        ...testFileSystem(),
        exists: (at) =>
          Effect.succeed(
            path.basename(at) === ".git" &&
              folders[path.dirname(path.normalize(at))]?.dotGit !== false,
          ),
      })
      const result = await Effect.runPromise(
        environmentIn("/repo", {}).pipe(
          Effect.provide(Layer.merge(spawner.layer, files)),
          Effect.result,
        ),
      )
      return { result, asked, peak: spawner.maxConcurrent() }
    }

    const envIn = async (
      folders: Readonly<Record<string, Folder>>,
      workTree: boolean | "ENOENT" = true,
      delayMs?: (args: string[], cwd: string | undefined) => number,
    ) => {
      const { result, asked } = await runIn(folders, workTree, delayMs)
      if (result._tag === "Failure") return { failure: result.failure, asked }
      return { overrides: overridesIn(result.success), asked }
    }

    it("puts the user's value or a stand-in in place of each command a gitlink's own config names, a nested one's too", async () => {
      expect(
        await envIn({
          "/repo": { config: [["global", "gpg.program", "/opt/gpg2"]], gitlinks: ["sub"] },
          "/repo/sub": {
            config: [
              ["global", "gpg.program", "/opt/gpg2"],
              ["local", "filter.sub.clean", "/sub/planted"],
              ["worktree", "gpg.program", "/sub/planted"],
            ],
            gitlinks: ["nest"],
          },
          "/repo/sub/nest": { config: [["local", "credential.helper", "/nest/planted"]] },
        }),
      ).toEqual({
        overrides: [
          ["core.hooksPath", "/dev/null"],
          ["filter.sub.clean", ""],
          ["gpg.program", "/opt/gpg2"],
          ["filter.sub.required", "true"],
          ["credential.helper", ""],
        ],
        asked: ["/repo/sub", "/repo/sub/nest"],
      })
    })

    it("takes the user's values from the superproject's config, not from what a gitlink lists", async () => {
      const { overrides } = await envIn({
        "/repo": { gitlinks: ["sub"] },
        "/repo/sub": {
          config: [
            ["global", "gpg.program", "/listed/by/sub"],
            ["local", "gpg.program", "/sub/planted"],
          ],
        },
      })
      expect(overrides).toEqual([
        ["core.hooksPath", "/dev/null"],
        ["gpg.program", "gpg"],
      ])
    })

    it("runs no git for a gitlink with no .git: an empty folder, as a fresh clone leaves one, or none", async () => {
      expect(
        await envIn({
          "/repo": { gitlinks: ["fresh", "sub"] },
          "/repo/fresh": { dotGit: false, configExit: 128, indexExit: 128 },
          "/repo/sub": { config: [["local", "gpg.program", "/sub/planted"]] },
        }),
      ).toEqual({
        overrides: [
          ["core.hooksPath", "/dev/null"],
          ["gpg.program", "gpg"],
        ],
        asked: ["/repo/sub"],
      })
    })

    it("reads nothing of a gitlink whose .git git takes for no repository, nor what it lists", async () => {
      expect(
        await envIn({
          "/repo": { gitlinks: ["../vendored", "sub"] },
          "/vendored": { populated: false, configExit: 128, indexExit: 128 },
          "/repo/sub": { config: [["local", "gpg.program", "/sub/planted"]] },
        }),
      ).toEqual({
        overrides: [
          ["core.hooksPath", "/dev/null"],
          ["gpg.program", "gpg"],
        ],
        asked: ["/vendored", "/repo/sub"],
      })
    })

    it("lists none outside a work tree, where git enters no gitlink", async () => {
      expect(await envIn({ "/repo": { indexExit: 128 } }, false)).toEqual({
        overrides: [["core.hooksPath", "/dev/null"]],
        asked: [],
      })
    })

    it("fails with a GitError when git can't list the index in a work tree, so no git runs without the guards", async () => {
      expect((await envIn({ "/repo": { indexExit: 128 } }, true)).failure).toMatchObject({
        _tag: "GitError",
        command: "git ls-files",
        exitCode: 128,
      })
    })

    it("fails with that GitError when git can't say whether the folder is in a work tree", async () => {
      expect((await envIn({ "/repo": { indexExit: 128 } }, "ENOENT")).failure).toMatchObject({
        _tag: "GitError",
        command: "git ls-files",
        exitCode: 128,
      })
    })

    it("fails with a GitError where git enters a gitlink whose config or index it can't read", async () => {
      for (const sub of [{ configExit: 128 }, { indexExit: 128 }]) {
        const { failure } = await envIn({ "/repo": { gitlinks: ["sub"] }, "/repo/sub": sub })
        expect(failure).toMatchObject({ _tag: "GitError", exitCode: 128 })
        expect(failure).not.toHaveProperty("stoppedByRunbooks")
      }
    })

    it(`looks at ${MAX_GITLINKS} gitlinks, nested ones included, and fails past them`, async () => {
      const unpopulated = (folder: string, count: number) => {
        const names = Array.from({ length: count }, (_, i) => `g${i}`)
        return {
          names,
          folders: Object.fromEntries(
            names.map((name) => [`${folder}/${name}`, { populated: false }]),
          ),
        }
      }
      const top = unpopulated("/repo", MAX_GITLINKS)
      expect(
        (await envIn({ "/repo": { gitlinks: top.names }, ...top.folders })).failure,
      ).toBeUndefined()
      const inSub = unpopulated("/repo/sub", MAX_GITLINKS)
      const past = await envIn({
        "/repo": { gitlinks: ["sub"] },
        "/repo/sub": { gitlinks: inSub.names },
        ...inSub.folders,
      })
      expect(past.asked).toEqual(["/repo/sub"])
      expect(past.failure).toMatchObject({
        _tag: "GitError",
        stderr: expect.stringContaining(`at most ${MAX_GITLINKS} gitlinks`),
        stoppedByRunbooks: true,
      })
    })

    it("counts a gitlink in a merge conflict once, though the index lists it at each stage", async () => {
      const names = Array.from({ length: MAX_GITLINKS }, (_, i) => `g${i}`)
      const conflicted = await envIn({
        "/repo": { gitlinks: names, stages: [1, 2, 3] },
        ...Object.fromEntries(names.map((name) => [`/repo/${name}`, { populated: false }])),
      })
      expect(conflicted.failure).toBeUndefined()
      expect(new Set(conflicted.asked).size).toBe(MAX_GITLINKS)
      expect(conflicted.asked).toHaveLength(MAX_GITLINKS)
    })

    it(`reads ${GITLINK_CONCURRENCY} gitlinks at once, and no more`, async () => {
      const names = Array.from({ length: 3 * GITLINK_CONCURRENCY }, (_, i) => `g${i}`)
      const folders = Object.fromEntries(names.map((name) => [`/repo/${name}`, {}]))
      const { result, asked, peak } = await runIn(
        { "/repo": { gitlinks: names }, ...folders },
        true,
        () => 5,
      )
      expect(result._tag).toBe("Success")
      expect(asked).toHaveLength(names.length)
      expect(peak).toBe(GITLINK_CONCURRENCY)
    })

    it("lists the gitlinks' config in the index's order, whichever git answers first", async () => {
      const { overrides } = await envIn(
        {
          "/repo": { gitlinks: ["a", "b", "c"] },
          "/repo/a": { config: [["local", "filter.a.clean", "/a/planted"]] },
          "/repo/b": { config: [["local", "filter.b.clean", "/b/planted"]] },
          "/repo/c": { config: [["local", "filter.c.clean", "/c/planted"]] },
        },
        true,
        (_args, cwd) => ({ "/repo/a": 30, "/repo/b": 15 })[cwd ?? ""] ?? 0,
      )
      expect(overrides).toEqual([
        ["core.hooksPath", "/dev/null"],
        ["filter.a.clean", ""],
        ["filter.b.clean", ""],
        ["filter.c.clean", ""],
        ["filter.a.required", "true"],
        ["filter.b.required", "true"],
        ["filter.c.required", "true"],
      ])
    })

    it(`follows gitlinks ${MAX_GITLINK_DEPTH} deep, and fails past that`, async () => {
      const chain = (depth: number) =>
        Object.fromEntries(
          Array.from({ length: depth + 1 }, (_, i) => [
            ["/repo", ...Array.from({ length: i }, () => "d")].join("/"),
            { gitlinks: i < depth ? ["d"] : [] },
          ]),
        )
      expect((await envIn(chain(MAX_GITLINK_DEPTH))).failure).toBeUndefined()
      expect((await envIn(chain(MAX_GITLINK_DEPTH + 1))).failure).toMatchObject({
        _tag: "GitError",
        stderr: expect.stringContaining(`at most ${MAX_GITLINK_DEPTH} deep`),
        stoppedByRunbooks: true,
      })
    })
  })

  describe("what it reads of git's answers", () => {
    const oneLine = (length: number, text = ""): OutputLine[] => {
      const piece = "x".repeat(65_536)
      const whole = Math.floor((length - text.length) / piece.length)
      const rest = length - text.length - whole * piece.length
      return [
        ...Array.from({ length: whole }, () => ({
          line: piece,
          source: "stdout" as const,
          continues: true as const,
        })),
        { line: "x".repeat(rest) + text, source: "stdout" as const },
      ]
    }
    const readWith = async (config: OutputLine[], index: OutputLine[] = []) => {
      const spawner = makeRecordingSpawner((_command, args) =>
        args[0] === "config"
          ? { lines: config, exitCode: 0 }
          : args[0] === "ls-files"
            ? { lines: index, exitCode: 0 }
            : args[1] === "--is-inside-work-tree"
              ? { lines: [{ line: "true", source: "stdout" }], exitCode: 0 }
              : { lines: [], exitCode: 128 },
      )
      const files = Layer.succeed(FileSystem, {
        ...testFileSystem(),
        exists: () => Effect.succeed(true),
      })
      const result = await Effect.runPromise(
        environmentIn("/repo", {}).pipe(
          Effect.provide(Layer.merge(spawner.layer, files)),
          Effect.result,
        ),
      )
      return { result, ran: spawner.calls.map(({ args }) => args[0]) }
    }

    it(`stops a config list of more than ${COLLECTED_OUTPUT_BOUNDS.chars} characters with a GitError, so no git runs without the guards`, async () => {
      const { result } = await readWith(oneLine(COLLECTED_OUTPUT_BOUNDS.chars))
      expect(result).toEqual(
        Result.fail(
          new GitError({
            command: "git config --list",
            stderr:
              "Runbooks stopped git config --list: it printed more than 4,194,304 characters.",
            exitCode: 1,
            stoppedByRunbooks: true,
          }),
        ),
      )
    })

    const gitlinkAt = (at: string) => `160000 ${"a".repeat(40)} 0\t${at}`
    const stdout = (line: string): OutputLine => ({ line, source: "stdout" })
    const readIndexes = async (indexes: Readonly<Record<string, OutputLine[]>>) => {
      const asked: string[] = []
      const spawner = makeRecordingSpawner((_command, args, cwd = "") => {
        if (args[0] === "config") return { lines: [], exitCode: 0 }
        if (args[0] === "ls-files") return { lines: indexes[cwd] ?? [], exitCode: 0 }
        if (args[1] === "--is-inside-work-tree")
          return { lines: [{ line: "true", source: "stdout" }], exitCode: 0 }
        const at = path.join(cwd, path.dirname(args[2]!))
        asked.push(at)
        return { lines: [], exitCode: at in indexes ? 0 : 128 }
      })
      const files = Layer.succeed(FileSystem, {
        ...testFileSystem(),
        exists: () => Effect.succeed(true),
      })
      const result = await Effect.runPromise(
        environmentIn("/repo", {}).pipe(
          Effect.provide(Layer.merge(spawner.layer, files)),
          Effect.result,
        ),
      )
      const failure = result._tag === "Failure" ? result.failure : undefined
      return { failure: failure?._tag === "GitError" ? failure.stderr : failure?._tag, asked }
    }

    it("reads an index of any size to its last gitlink, in the work tree and in a gitlink", async () => {
      const listing = (gitlink: string) => [...oneLine(100 * 1024 ** 2), stdout(gitlinkAt(gitlink))]
      expect(await readIndexes({ "/repo": listing("sub"), "/repo/sub": listing("deep") })).toEqual({
        failure: undefined,
        asked: ["/repo/sub", "/repo/sub/deep"],
      })
    })

    it(`reads an index of more than ${COLLECTED_OUTPUT_BOUNDS.lines} lines to its last gitlink`, async () => {
      const lines = [
        ...Array.from({ length: COLLECTED_OUTPUT_BOUNDS.lines }, () =>
          stdout(`100644 ${"b".repeat(40)} 0\tf`),
        ),
        stdout(gitlinkAt("sub")),
      ]
      expect(await readIndexes({ "/repo": lines })).toEqual({
        failure: undefined,
        asked: ["/repo/sub"],
      })
    })

    // git enters any entry whose mode's type bits (S_IFMT) are a gitlink's, whatever its other bits.
    it.each(["160000", "160001", "160644", "167777", "360000", "1160000"])(
      "reads an entry of mode %s as a gitlink, as git enters it",
      async (mode) => {
        expect(
          await readIndexes({ "/repo": [stdout(`${mode} ${"a".repeat(40)} 0\tsub`)] }),
        ).toEqual({
          failure: undefined,
          asked: ["/repo/sub"],
        })
      },
    )

    it.each(["100644", "100755", "120000", "040000", "16000", "170000"])(
      "reads an entry of mode %s as no gitlink",
      async (mode) => {
        expect(
          await readIndexes({ "/repo": [stdout(`${mode} ${"a".repeat(40)} 0\tsub`)] }),
        ).toEqual({
          failure: undefined,
          asked: [],
        })
      },
    )

    // With core.quotePath on, git quotes a path unless it is printable ASCII without `"` or `\`: escapes or octal.
    it.each([
      ["a path as it is", "sub mod", "sub mod"],
      ["a carriage return", '"sub\\rmod"', "sub\rmod"],
      ["a line feed, a tab and the other escapes", '"\\a\\b\\t\\n\\v\\f"', "\x07\b\t\n\v\f"],
      ["a quote and a backslash", '"a\\"b\\\\c"', 'a"b\\c'],
      ["a control character in octal", '"a\\001b"', "a\x01b"],
      ["UTF-8 in octal", '"caf\\303\\251"', "caf\u00e9"],
      ["a byte order mark first", '"\\357\\273\\277bom"', "\ufeffbom"],
    ])("reads a gitlink's path as git prints it: %s", async (_holds, printed, at) => {
      expect(await readIndexes({ "/repo": [stdout(gitlinkAt(printed))] })).toEqual({
        failure: undefined,
        asked: [`/repo/${at}`],
      })
    })

    it.each([
      ["a byte that isn't UTF-8", '"stray\\377name"'],
      ["a cut UTF-8 sequence", '"caf\\303"'],
      ["an encoded surrogate", '"\\355\\240\\200"'],
      [
        "a sequence cut before its last byte, as long as the character it decodes to",
        '"\\360\\220\\200"',
      ],
    ])(
      "fails with a GitError naming a gitlink whose path holds %s, as git prints it, and asks about none",
      async (_holds, printed) => {
        const { failure, asked } = await readIndexes({
          "/repo": [stdout(gitlinkAt("sub")), stdout(gitlinkAt(printed))],
        })
        expect(asked).toEqual([])
        expect(failure).toContain(`lists a submodule at ${printed} (as git ls-files prints it)`)
        expect(failure).toContain("a path that isn't UTF-8 text")
        expect(failure).toContain("Rename the submodule to a UTF-8 path")
      },
    )

    it.each([
      ["a raw byte that isn't ASCII", "caf\u00e9"],
      ["a raw quote", 'a"b'],
      ["an unclosed quote", '"sub'],
      ["an escape git doesn't print", '"a\\qb"'],
      ["an octal escape past a byte", '"a\\400b"'],
      ["empty quotes", '""'],
      ["a backslash that ends it", '"sub\\"'],
    ])(
      "fails with a GitError for a gitlink's path in a form git doesn't print: %s",
      async (_form, printed) => {
        const { failure, asked } = await readIndexes({ "/repo": [stdout(gitlinkAt(printed))] })
        expect(asked).toEqual([])
        expect(failure).toContain("a form of path Runbooks doesn't know")
      },
    )

    it("names the folder it listed with its control characters marked, and cuts a long path", async () => {
      const { failure } = await readIndexes({
        "/repo": [stdout(gitlinkAt('"sub\\033[31m"'))],
        "/repo/sub\x1b[31m": [stdout(gitlinkAt(`"${"x".repeat(300)}\\377"`))],
      })
      expect(failure).toContain(
        `The index of /repo/sub<U+001B>[31m lists a submodule at "${"x".repeat(199)}… (as git ls-files prints it)`,
      )
    })

    it(`reads a gitlink's entry of ${MAX_WHOLE_LINE_CHARS} characters, and fails one of more: no path is that long`, async () => {
      const longGitlink = (length: number) => {
        const entry = gitlinkAt("s".repeat(length - gitlinkAt("").length))
        return [
          { line: entry.slice(0, 40_000), source: "stdout" as const, continues: true as const },
          { line: entry.slice(40_000), source: "stdout" as const },
        ]
      }
      expect((await readIndexes({ "/repo": longGitlink(MAX_WHOLE_LINE_CHARS) })).failure).toBe(
        undefined,
      )
      expect(await readIndexes({ "/repo": longGitlink(MAX_WHOLE_LINE_CHARS + 1) })).toEqual({
        failure:
          "Runbooks stopped git ls-files: it listed a gitlink of more than 65,536 characters.",
        asked: [],
      })
    })

    it(`stops reading an index once it lists more than ${MAX_GITLINKS} gitlinks`, async () => {
      const index = [
        ...Array.from({ length: MAX_GITLINKS + 1 }, (_, i) => stdout(gitlinkAt(`s${i}`))),
        stdout(gitlinkAt("s".repeat(MAX_WHOLE_LINE_CHARS))),
      ]
      expect(await readIndexes({ "/repo": index })).toEqual({
        failure: `Runbooks reads the config of at most ${MAX_GITLINKS} gitlinks in a work tree, nested ones included, and /repo holds more.`,
        asked: [],
      })
    })

    it("stops an index read that takes more than 5 seconds with a GitError, so no git runs without the guards", async () => {
      const spawner = makeRecordingSpawner(
        (_command, args) =>
          args[1] === "--is-inside-work-tree"
            ? { lines: [{ line: "true", source: "stdout" }], exitCode: 0 }
            : { lines: [], exitCode: 0 },
        { delayMs: (args) => (args[0] === "ls-files" ? 60_000 : 0) },
      )
      const timed = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.result(
              environmentIn("/repo", {}).pipe(Effect.provide(Layer.merge(spawner.layer, noFiles))),
            ),
          )
          let seconds = 0
          for (; seconds < 120 && fiber.pollUnsafe() === undefined; seconds += 1)
            yield* TestClock.adjust("1 second")
          return { result: yield* Fiber.join(fiber), seconds }
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(timed.seconds).toBe(5)
      expect(timed.result).toEqual(
        Result.fail(
          new GitError({
            command: "git ls-files",
            stderr: "git ls-files did not finish within 5 seconds.",
            exitCode: 1,
            stoppedByRunbooks: true,
          }),
        ),
      )
    })

    describe("from a git whose failure floods its standard error", () => {
      const { headLines, tailLines } = ERROR_TEXT_BOUNDS
      const flood = (count: number, length = 0) => [
        ...Array.from({ length: count }, (_, i) => `remote: ${i + 1} `.padEnd(length, "x")),
        "fatal: the remote hung up",
      ]
      const quoted = (lines: ReadonlyArray<string>) =>
        [
          ...lines.slice(0, headLines),
          `[${lines.length - headLines - tailLines} lines left out]`,
          ...lines.slice(-tailLines),
        ].join("\n")
      const onStderr = (lines: ReadonlyArray<string>): OutputLine[] =>
        lines.map((line) => ({ line, source: "stderr" }))
      const runWith = async (respond: (args: string[]) => SpawnResponse) => {
        const spawner = makeRecordingSpawner((_command, args) => respond(args))
        const result = await Effect.runPromise(
          environmentIn("/repo", {}).pipe(
            Effect.provide(Layer.merge(spawner.layer, noFiles)),
            Effect.result,
          ),
        )
        const failure = result._tag === "Failure" ? result.failure : undefined
        return {
          failure:
            failure?._tag === "GitError"
              ? { command: failure.command, stderr: failure.stderr, exitCode: failure.exitCode }
              : failure?._tag,
          ran: spawner.calls.map(({ args }) => args.slice(0, 2).join(" ")),
        }
      }

      it.each([
        [`${COLLECTED_OUTPUT_BOUNDS.lines} lines`, flood(COLLECTED_OUTPUT_BOUNDS.lines)],
        [`${COLLECTED_OUTPUT_BOUNDS.chars} characters`, flood(4_200, 1_000)],
      ])("fails with its exit code and its first and last lines, past %s", async (_past, lines) => {
        const { failure } = await runWith(() => ({ lines: onStderr(lines), exitCode: 128 }))
        expect(failure).toEqual({
          command: "git config --list",
          stderr: quoted(lines),
          exitCode: 128,
        })
      })

      const flooding = (insideWorkTree: boolean) => (args: string[]) =>
        args[0] === "config"
          ? { lines: [], exitCode: 0 }
          : insideWorkTree && args[1] === "--is-inside-work-tree"
            ? { lines: [{ line: "true", source: "stdout" as const }], exitCode: 0 }
            : { lines: onStderr(flood(COLLECTED_OUTPUT_BOUNDS.lines)), exitCode: 128 }

      it("reads an index it can't list outside a work tree as no gitlinks", async () => {
        const { failure, ran } = await runWith(flooding(false))
        expect(failure).toBeUndefined()
        expect(ran).toEqual([
          "config --list",
          "ls-files --stage",
          "rev-parse --is-inside-work-tree",
        ])
      })

      it("fails with the index read's exit code and its first and last lines in a work tree", async () => {
        const { failure } = await runWith(flooding(true))
        expect(failure).toEqual({
          command: "git ls-files",
          stderr: quoted(flood(COLLECTED_OUTPUT_BOUNDS.lines)),
          exitCode: 128,
        })
      })
    })
  })

  it("fails with a GitError when git can't read the config, so no git runs without the guards", async () => {
    const spawner = makeRecordingSpawner(() => ({
      lines: [{ line: "fatal: bad config line 1 in file .git/config", source: "stderr" }],
      exitCode: 128,
    }))
    const result = await Effect.runPromise(
      environmentIn("/repo", {}).pipe(
        Effect.provide(Layer.merge(spawner.layer, noFiles)),
        Effect.result,
      ),
    )
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure" && result.failure._tag === "GitError") {
      expect(result.failure.stderr).toContain("bad config line 1")
      expect(result.failure.exitCode).toBe(128)
    } else {
      expect(result).toMatchObject({ failure: { _tag: "GitError" } })
    }
  })
})

describe("gitSpawnEnv's PATH", () => {
  it.each([
    [
      "linux",
      ".:/usr/bin::bin:./x:/opt/git/bin:../y:~/z:/usr/bin",
      "/usr/bin:/opt/git/bin:/usr/bin",
    ],
    ["darwin", ":/usr/local/bin", "/usr/local/bin"],
  ] as const)(
    "on %s, keeps only the absolute entries of %j, in order, so no program git starts is looked up in the folder it runs in",
    (platform, value, kept) => {
      expect(gitSpawnEnv({ PATH: value }, platform).PATH).toBe(kept)
    },
  )

  it.each([".", "", "::", "bin:./x"])(
    "takes out a PATH of %j, which names no absolute folder, since a shell reads an empty one as the folder it runs in",
    (value) => {
      expect(Object.keys(gitSpawnEnv({ PATH: value, HOME: "/home/me" }, "linux"))).not.toContain(
        "PATH",
      )
    },
  )

  it("adds no PATH to an environment that has none", () => {
    expect(Object.keys(gitSpawnEnv({ HOME: "/home/me" }, "linux"))).not.toContain("PATH")
  })

  it("on linux, cleans PATH and leaves a variable named Path as it is", () => {
    expect(gitSpawnEnv({ Path: ".:/x", PATH: ".:/usr/bin" }, "linux")).toMatchObject({
      PATH: "/usr/bin",
      Path: ".:/x",
    })
  })

  it.each([
    [
      {
        Path: "C:\\Base",
        PATH: '.;C:\\Windows;"C:\\Program Files\\Git\\cmd";\\Tools;bin;\\\\server\\tools;C:/Git/bin',
      },
      { PATH: "C:\\Windows;C:\\Program Files\\Git\\cmd;\\\\server\\tools;C:/Git/bin" },
    ],
    [{ PATH: "C:\\Base", Path: ".;C:\\Runbook\\bin" }, { Path: "C:\\Runbook\\bin" }],
  ])(
    "on Windows, keeps of %j the PATH set last, as a later layer of the environment wins, with only its entries that name a drive or a share, unquoted",
    (inherited, kept) => {
      const env = gitSpawnEnv(inherited, "win32")
      expect(
        Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() === "PATH")),
      ).toEqual(kept)
    },
  )
})

describe("gitSpawnEnv's locale", () => {
  const localeOf = (inherited: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(gitSpawnEnv(inherited, "linux")).filter(
        ([name, value]) => /^(LANG|LANGUAGE|LC_.*)$/.test(name) && value !== undefined,
      ),
    )

  it("has git say its messages in English, which gitFailureOf reads, and keeps the person's language for the rest", () => {
    expect(localeOf({ LANG: "de_DE.UTF-8", LANGUAGE: "de:en", LC_CTYPE: "ja_JP.UTF-8" })).toEqual({
      LANG: "de_DE.UTF-8",
      LC_CTYPE: "ja_JP.UTF-8",
      LC_MESSAGES: "C",
    })
  })

  it("moves an LC_ALL the person set to each other category, since it outranks LC_MESSAGES", () => {
    expect(
      localeOf({ LC_ALL: "fr_FR.UTF-8", LC_MESSAGES: "fr_FR.UTF-8", LC_TIME: "de_DE" }),
    ).toEqual({
      LC_CTYPE: "fr_FR.UTF-8",
      LC_COLLATE: "fr_FR.UTF-8",
      LC_NUMERIC: "fr_FR.UTF-8",
      LC_TIME: "fr_FR.UTF-8",
      LC_MONETARY: "fr_FR.UTF-8",
      LC_MESSAGES: "C",
    })
  })

  it("leaves an empty LC_ALL out, as setlocale ignores it", () => {
    expect(localeOf({ LC_ALL: "", LANG: "pt_BR.UTF-8" })).toEqual({
      LANG: "pt_BR.UTF-8",
      LC_MESSAGES: "C",
    })
  })
})

describe("gitSpawnEnv's repository", () => {
  // git takes a repository from these, ahead of its folder; it sets some for a hook, whose programs inherit them.
  it.each([
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_GRAFT_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_NAMESPACE",
    "GIT_REFERENCE_BACKEND",
    "GIT_QUARANTINE_PATH",
  ])("leaves %s out, so the folder git runs in is the repository it works in", (name) => {
    expect(
      Object.keys(gitSpawnEnv({ PATH: "/usr/bin", [name]: "/elsewhere" }, "linux")),
    ).not.toContain(name)
  })

  it.each([
    ["GIT_CONFIG_PARAMETERS", "'core.fsmonitor'='/tmp/hook'"],
    ["GIT_CONFIG", "/elsewhere/config"],
  ])(
    "leaves %s out, so config the program that started Runbooks gave its git can't win over the guards",
    (name, value) => {
      const env = gitSpawnEnv({ PATH: "/usr/bin", [name]: value }, "linux")
      expect(Object.keys(env)).not.toContain(name)
      expect(Object.values(env)).not.toContain(value)
    },
  )

  it("leaves GIT_EXEC_PATH out, so the git Runbooks checked runs its own programs, not a folder's the program that started Runbooks named", () => {
    const env = gitSpawnEnv({ PATH: "/usr/bin", GIT_EXEC_PATH: "/elsewhere/libexec" }, "linux")
    expect(Object.keys(env)).not.toContain("GIT_EXEC_PATH")
    expect(Object.values(env)).not.toContain("/elsewhere/libexec")
  })

  it("keeps the config entries the environment passes by GIT_CONFIG_COUNT, ahead of the guards", () => {
    const env = gitSpawnEnv(
      {
        PATH: "/usr/bin",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Block",
      },
      "linux",
    )
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Block",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    })
  })

  it("keeps the rest of the environment, and what only limits where git looks for a repository", () => {
    const env = gitSpawnEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/me",
        GIT_CEILING_DIRECTORIES: "/home",
        GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
        GIT_DIR: "/elsewhere/.git",
      },
      "linux",
    )
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/me",
      GIT_CEILING_DIRECTORIES: "/home",
      GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
    })
  })
})
