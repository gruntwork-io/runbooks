import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer, Option } from "effect"
import { FAKE_SCRIPT } from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { prepareStateDir } from "@runbooks/core/credential/stateDir"
import { installFake } from "../integration/credential/pluginBin.ts"
import {
  nodeCredentialProviders,
  type NodeCredentialProvidersConfig,
} from "./NodeCredentialProviders.ts"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"

// The vendored plugins' providers over a bin folder and a lock file of the
// test's own, through the real transport owner.

let root = ""
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-node-providers-")))
  mkdirSync(path.join(root, "bin"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const HOST = { platform: process.platform, arch: process.arch }

const config = (
  overrides: Partial<NodeCredentialProvidersConfig> = {},
): NodeCredentialProvidersConfig => ({
  plugins: {
    binDir: path.join(root, "bin"),
    lockFile: path.join(root, "plugins.lock"),
    whenMissing: "Install the test's plugins again.",
  },
  runDir: path.join(root, "run"),
  caller: "runbooks/test",
  host: HOST,
  ...overrides,
})

/** `provider`'s description, as the engine asks for it first, or why it failed. */
const describeWith = (provider: string, options: NodeCredentialProvidersConfig) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const state = path.join(root, "state", provider)
        yield* prepareStateDir(state)
        const providers = yield* CredentialProviders
        const opened = yield* providers.open(provider, {
          stateDir: state,
          environment: new Map(),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: {},
        })
        return yield* opened.describe
      }),
    ).pipe(
      Effect.result,
      Effect.provide(nodeCredentialProviders(options).pipe(Layer.provideMerge(NodeFileSystemLive))),
    ),
  )

describe("the vendored plugins' providers", () => {
  it("open each provider as the plugin of its name, which the lock pins, copied into runDir to run", async () => {
    const entry = installFake(path.join(root, "bin"))
    writeFileSync(path.join(root, "plugins.lock"), JSON.stringify({ plugins: [entry] }))
    const described = await describeWith("fake", config())
    // The fake plugin's own script describes it: two levels, account and role.
    expect(
      described._tag === "Success" ? described.success.levels.map(({ name }) => name) : [],
    ).toEqual(FAKE_SCRIPT.levels.map(({ name }) => name))
    expect(readdirSync(path.join(root, "run"))).toEqual([])
  })

  it("fail each provider, naming the lock file and its problem, when the lock can't be read", async () => {
    const described = await describeWith("aws", config())
    expect(described).toMatchObject({ _tag: "Failure", failure: { kind: "providerFailed" } })
    expect(described._tag === "Failure" ? described.failure.message : "").toContain(
      `The aws credential plugin can't run: Runbooks could not read the lock file that pins it, ${path.join(root, "plugins.lock")}: no such file.`,
    )
  })

  it("take each host a plugin is built for by Node's names for it, and only those", async () => {
    const hosts = [
      ["darwin", "arm64"],
      ["darwin", "x64"],
      ["linux", "arm64"],
      ["linux", "x64"],
      ["win32", "x64"],
      ["win32", "arm64"],
      ["linux", "ia32"],
    ] as const
    const messages = await Promise.all(
      hosts.map(async ([platform, arch]) => {
        const described = await describeWith("aws", config({ host: { platform, arch } }))
        return described._tag === "Failure" ? described.failure.message : ""
      }),
    )
    // With no lock, a host plugins are built for gets as far as reading it.
    expect(messages.map((message) => message.includes("could not read the lock file"))).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ])
  })

  it("fail each provider on a host no plugin is built for, naming it", async () => {
    const described = await describeWith(
      "aws",
      config({ host: { platform: "freebsd", arch: "x64" } }),
    )
    expect(described).toMatchObject({
      _tag: "Failure",
      failure: {
        kind: "providerFailed",
        message: "Runbooks has no aws credential plugin for freebsd x64.",
      },
    })
  })
})
