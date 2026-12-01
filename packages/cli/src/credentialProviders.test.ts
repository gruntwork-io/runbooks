import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer, Option, Schema } from "effect"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { prepareStateDir } from "@runbooks/core/credential/stateDir"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { Platform } from "@runbooks/core/plugin/transport"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitHubHttpClientLive } from "@runbooks/platform-node/layers/GitHubHttpClient"
import { GitLabHttpClientLive } from "@runbooks/platform-node/layers/GitLabHttpClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { binaryName } from "@runbooks/platform-node/layers/NodePluginProcess"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import {
  cliCredentialProviders,
  fakeCredentialsOn,
  vendoredPlugins,
} from "./credentialProviders.ts"
import { isCompiled, type Runbooks } from "./runbooksBinary.ts"

// What `runbooks test` and `runbooks mcp` sign an AwsAuth in with, over
// the checked-in lock and a bin folder of the test's own, through the
// real transport owner.

const REPOSITORY = path.resolve(import.meta.dirname, "../../..")
const LOCK = path.join(REPOSITORY, "resources", "plugins.lock")
/** This host's platform, as the lock names it. */
const PLATFORM = Schema.decodeUnknownSync(Platform)(
  `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
)
const WHEN_MISSING = "Fetch the test's plugins."
const ON = { RUNBOOKS_FAKE_CREDENTIALS: "1" }
/** A compiled `runbooks`, as `bun build --compile` makes one: its modules are in Bun's embedded file system. */
const COMPILED: Runbooks = { execPath: "/opt/runbooks/bin/runbooks", main: "/$bunfs/root/runbooks" }
/** The same, with its executable named `bun`. */
const COMPILED_AS_BUN: Runbooks = {
  execPath: "/opt/runbooks/bin/bun",
  main: "/$bunfs/root/runbooks",
}
/** `runbooks` from source: Bun runs main.ts. */
const FROM_SOURCE: Runbooks = {
  execPath: "/usr/local/bin/bun",
  main: "/src/runbooks/packages/cli/src/main.ts",
}

let root = ""
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-cli-providers-")))
  mkdirSync(path.join(root, "bin"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Each command's providers, the fakes if `fakeCredentials`, over the test's empty bin folder. */
/** Each command's providers for `runbooks`, with RUNBOOKS_FAKE_CREDENTIALS=1 in its environment. */
const providersOf = (runbooks: Runbooks) => {
  const { test, mcp } = cliCredentialProviders({
    runbooks,
    environment: ON,
    plugins: { binDir: path.join(root, "bin"), lockFile: LOCK, whenMissing: WHEN_MISSING },
    runDir: path.join(root, "run"),
    caller: "runbooks/test",
    host: { platform: process.platform, arch: process.arch },
  })
  return {
    test,
    mcp: mcp.pipe(
      Layer.provide(
        Layer.mergeAll(
          GitHubHttpClientLive,
          GitLabHttpClientLive,
          ChildProcessSpawnerLive,
          ProcessEnvironmentLive,
        ),
      ),
    ),
  }
}

/** The aws provider's description, as the engine asks for it first, or why it failed. */
const describeAws = (providers: Layer.Layer<CredentialProviders, never, FileSystem>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const state = path.join(root, "state")
        yield* prepareStateDir(state)
        const opened = yield* (yield* CredentialProviders).open("aws", {
          stateDir: state,
          environment: new Map(),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: {},
        })
        return yield* opened.describe
      }),
    ).pipe(Effect.result, Effect.provide(providers.pipe(Layer.provideMerge(NodeFileSystemLive)))),
  )

describe("the credential providers runbooks signs in with", () => {
  it("are the fakes only from source, when RUNBOOKS_FAKE_CREDENTIALS=1 asks", () => {
    expect(fakeCredentialsOn(FROM_SOURCE, ON)).toBe(true)
    expect(fakeCredentialsOn(COMPILED, ON)).toBe(false)
    expect(fakeCredentialsOn(COMPILED_AS_BUN, ON)).toBe(false)
    expect(fakeCredentialsOn(FROM_SOURCE, {})).toBe(false)
    expect(fakeCredentialsOn(FROM_SOURCE, { RUNBOOKS_FAKE_CREDENTIALS: "true" })).toBe(false)
  })

  it("count runbooks as compiled unless Bun runs a .ts entry from outside its embedded file system", () => {
    expect(isCompiled(FROM_SOURCE)).toBe(false)
    expect(isCompiled({ execPath: "C:/bun/bun.exe", main: "C:/src/runbooks/main.ts" })).toBe(false)
    expect(isCompiled(COMPILED)).toBe(true)
    expect(isCompiled(COMPILED_AS_BUN)).toBe(true)
    expect(isCompiled({ execPath: "/opt/bun", main: "/$bunfs/root/main.ts" })).toBe(true)
    expect(isCompiled({ execPath: "B:/runbooks.exe", main: "B:/~BUN/root/runbooks.exe" })).toBe(
      true,
    )
  })

  it("are the plugins for a compiled runbooks asked for the fakes, one named bun too: it runs the aws plugin from its bin folder, pinned by the lock", async () => {
    const binary = path.join(root, "bin", binaryName("credential", "aws", PLATFORM))
    for (const runbooks of [COMPILED, COMPILED_AS_BUN])
      for (const command of ["test", "mcp"] as const)
        expect(await describeAws(providersOf(runbooks)[command])).toMatchObject({
          _tag: "Failure",
          failure: {
            kind: "providerFailed",
            message: `The aws credential plugin is not installed for ${PLATFORM} at "${binary}". ${WHEN_MISSING}`,
          },
        })
  })

  for (const command of ["test", "mcp"] as const)
    it(`are the fakes for runbooks ${command} from source with RUNBOOKS_FAKE_CREDENTIALS=1`, async () => {
      const described = await describeAws(providersOf(FROM_SOURCE)[command])
      expect(
        described._tag === "Success" ? described.success.methods.map(({ name }) => name) : [],
      ).toEqual(fakeScripts["aws"]?.methods.map(({ name }) => name) ?? ["the aws fake"])
    })
})

describe("the credential plugins runbooks runs", () => {
  it("are beside a compiled runbooks, with the lock beside its bin folder, and if one is missing the person reinstalls Runbooks", () => {
    const plugins = vendoredPlugins(
      { ...COMPILED, execPath: "/opt/runbooks/resources/bin/runbooks" },
      "/src/runbooks",
    )
    expect(plugins.binDir).toBe("/opt/runbooks/resources/bin")
    expect(plugins.lockFile).toBe("/opt/runbooks/resources/plugins.lock")
    expect(plugins.whenMissing).toContain("reinstall Runbooks")
    expect(plugins.whenMissing).not.toContain("just")
  })

  it("are the repository's resources/bin and resources/plugins.lock when Bun runs main.ts, and if one is missing the developer fetches it", () => {
    const plugins = vendoredPlugins(FROM_SOURCE, "/src/runbooks")
    expect(plugins.binDir).toBe("/src/runbooks/resources/bin")
    expect(plugins.lockFile).toBe("/src/runbooks/resources/plugins.lock")
    expect(plugins.whenMissing).toContain("just fetch-plugins")
  })
})
