import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import type { CredentialError } from "@runbooks/blocks-core/contract"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { type CredentialProvider, CredentialProviders } from "@runbooks/core/credential/provider"
import { prepareStateDir } from "@runbooks/core/credential/stateDir"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { Platform } from "@runbooks/core/plugin/transport"
import { makeTestGitHubClient } from "@runbooks/core/test-utils/TestLayer"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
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

const REPOSITORY = path.resolve(import.meta.dirname, "../../..")
const LOCK = path.join(REPOSITORY, "resources", "plugins.lock")
const PLATFORM = Schema.decodeUnknownSync(Platform)(
  `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
)
const WHEN_MISSING = "Fetch the test's plugins."
const ON = { RUNBOOKS_FAKE_CREDENTIALS: "1" }
const COMPILED: Runbooks = { execPath: "/opt/runbooks/bin/runbooks", main: "/$bunfs/root/runbooks" }
const COMPILED_AS_BUN: Runbooks = {
  execPath: "/opt/runbooks/bin/bun",
  main: "/$bunfs/root/runbooks",
}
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

const providersOf = (runbooks: Runbooks, asked: Array<string> = []) => {
  const { test, mcp } = cliCredentialProviders({
    runbooks,
    environment: ON,
    plugins: { binDir: path.join(root, "bin"), lockFile: LOCK, whenMissing: WHEN_MISSING },
    runDir: path.join(root, "run"),
    runFolders: new Set(),
    caller: "runbooks/test",
    host: { platform: process.platform, arch: process.arch },
  })
  return {
    test,
    mcp: mcp.pipe(
      Layer.provide(
        Layer.mergeAll(
          makeTestGitHubClient({
            validateToken: (token) =>
              Effect.sync(() => {
                asked.push(token)
                return { user: { login: "octocat" } }
              }),
          }),
          GitLabHttpClientLive,
          ChildProcessSpawnerLive,
          ProcessEnvironmentLive,
        ),
      ),
    ),
  }
}

const withProvider = <A>(
  providers: Layer.Layer<CredentialProviders, never, FileSystem>,
  name: string,
  use: (provider: CredentialProvider) => Effect.Effect<A, CredentialError>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const state = path.join(root, "state")
        yield* prepareStateDir(state)
        const opened = yield* (yield* CredentialProviders).open(name, {
          stateDir: state,
          environment: new Map(),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: {},
        })
        return yield* use(opened)
      }),
    ).pipe(Effect.result, Effect.provide(providers.pipe(Layer.provideMerge(NodeFileSystemLive)))),
  )

const describeAws = (providers: Layer.Layer<CredentialProviders, never, FileSystem>) =>
  withProvider(providers, "aws", ({ describe: described }) => described)

const TOKEN = "fake-github-token-0001"
const signInToGitHub = (providers: Layer.Layer<CredentialProviders, never, FileSystem>) =>
  withProvider(providers, "git", (provider) =>
    Stream.runDrain(
      provider.signIn(
        "pat",
        { token: Redacted.make(TOKEN) },
        { pins: { provider: "github" }, requirements: [] },
      ),
    ),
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

  it.each([
    ["test", "from source with the fakes", FROM_SOURCE, []],
    ["mcp", "from source with the fakes", FROM_SOURCE, []],
    ["test", "compiled", COMPILED, []],
    ["mcp", "compiled", COMPILED, [TOKEN]],
  ] as const)(
    "ask GitHub about a token for runbooks %s, %s, only as the app would",
    async (command, _how, runbooks, asks) => {
      const asked: string[] = []
      const signedIn = await signInToGitHub(providersOf(runbooks, asked)[command])
      expect(signedIn._tag).toBe("Success")
      expect(asked).toEqual([...asks])
    },
  )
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
