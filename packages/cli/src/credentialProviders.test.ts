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
  isCompiled,
  vendoredPlugins,
} from "./credentialProviders.ts"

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

let root = ""
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-cli-providers-")))
  mkdirSync(path.join(root, "bin"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Each command's providers, the fakes if `fakeCredentials`, over the test's empty bin folder. */
const providersOf = (fakeCredentials: boolean) => {
  const { test, mcp } = cliCredentialProviders({
    fakeCredentials,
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
    expect(fakeCredentialsOn(false, ON)).toBe(true)
    expect(fakeCredentialsOn(true, ON)).toBe(false)
    expect(fakeCredentialsOn(false, {})).toBe(false)
    expect(fakeCredentialsOn(false, { RUNBOOKS_FAKE_CREDENTIALS: "true" })).toBe(false)
    expect(isCompiled("/usr/local/bin/bun")).toBe(false)
    expect(isCompiled("C:/bun/bun.exe")).toBe(false)
    expect(isCompiled("/opt/runbooks/bin/runbooks")).toBe(true)
  })

  for (const command of ["test", "mcp"] as const)
    it(`are the plugins for runbooks ${command}: a compiled one runs the aws plugin from its bin folder, pinned by the lock`, async () => {
      const providers = providersOf(fakeCredentialsOn(true, ON))[command]
      const binary = path.join(root, "bin", binaryName("credential", "aws", PLATFORM))
      expect(await describeAws(providers)).toMatchObject({
        _tag: "Failure",
        failure: {
          kind: "providerFailed",
          message: `The aws credential plugin is not installed for ${PLATFORM} at "${binary}". ${WHEN_MISSING}`,
        },
      })
    })

  for (const command of ["test", "mcp"] as const)
    it(`are the fakes for runbooks ${command} from source with RUNBOOKS_FAKE_CREDENTIALS=1`, async () => {
      const described = await describeAws(providersOf(fakeCredentialsOn(false, ON))[command])
      expect(
        described._tag === "Success" ? described.success.methods.map(({ name }) => name) : [],
      ).toEqual(fakeScripts["aws"]?.methods.map(({ name }) => name) ?? ["the aws fake"])
    })
})

describe("the credential plugins runbooks runs", () => {
  it("are beside a compiled runbooks, with the lock beside its bin folder, and if one is missing the person reinstalls Runbooks", () => {
    const plugins = vendoredPlugins("/opt/runbooks/resources/bin/runbooks", "/src/runbooks")
    expect(plugins.binDir).toBe("/opt/runbooks/resources/bin")
    expect(plugins.lockFile).toBe("/opt/runbooks/resources/plugins.lock")
    expect(plugins.whenMissing).toContain("reinstall Runbooks")
    expect(plugins.whenMissing).not.toContain("just")
  })

  it("are the repository's resources/bin and resources/plugins.lock when Bun runs main.ts, and if one is missing the developer fetches it", () => {
    const plugins = vendoredPlugins("/usr/local/bin/bun", "/src/runbooks")
    expect(plugins.binDir).toBe("/src/runbooks/resources/bin")
    expect(plugins.lockFile).toBe("/src/runbooks/resources/plugins.lock")
    expect(plugins.whenMissing).toContain("just fetch-plugins")
  })
})
