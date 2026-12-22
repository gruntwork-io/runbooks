#!/usr/bin/env bun
import { rmSync, writeSync } from "node:fs"
import { constants, tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import * as registry from "@runbooks/blocks"
import { gitCliClient } from "@runbooks/core/domain/git/gitCliClient"
import {
  ChildProcessSpawnerLive,
  killUnfinished,
} from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitHubHttpClientLive } from "@runbooks/platform-node/layers/GitHubHttpClient"
import { GitLabHttpClientLive } from "@runbooks/platform-node/layers/GitLabHttpClient"
import { NodeCliEnvironmentLive } from "@runbooks/platform-node/layers/NodeCliEnvironment"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { nodeWasmRuntime } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import { wasmBoilerplate } from "@runbooks/platform-node/layers/WasmBoilerplate"
import { appVersion } from "./appVersion.ts" with { type: "macro" }
import { type AtOnce, recordingFolders } from "./atOnce.ts"
import { runCli } from "./cli.ts"
import {
  cliCredentialProviders,
  FAKE_CREDENTIALS,
  fakeCredentialsOn,
  vendoredPlugins,
} from "./credentialProviders.ts"
import type { Runbooks } from "./runbooksBinary.ts"
import { vendoredBoilerplate, vendoredWasm } from "./vendoredBoilerplate.ts"

const env: Record<string, string> = {}
for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value

const RUNBOOKS: Runbooks = { execPath: process.execPath, main: Bun.main }

const BOILERPLATE = vendoredBoilerplate(
  RUNBOOKS,
  process.platform,
  path.resolve(import.meta.dir, "../../.."),
)

const HOST_CLIENTS = Layer.mergeAll(GitHubHttpClientLive, GitLabHttpClientLive)

if (fakeCredentialsOn(RUNBOOKS, env))
  writeSync(
    2,
    `${FAKE_CREDENTIALS}=1: credential blocks sign in against the fake providers, not AWS or any other.\n`,
  )

const atOnce: AtOnce = { command: undefined, folders: new Set() }

const FILES = recordingFolders(atOnce.folders).pipe(Layer.provide(NodeFileSystemLive))

const PROVIDERS = cliCredentialProviders({
  runbooks: RUNBOOKS,
  environment: env,
  plugins: vendoredPlugins(RUNBOOKS, path.resolve(import.meta.dir, "../../..")),
  runDir: tmpdir(),
  runFolders: atOnce.folders,
  caller: `runbooks/${appVersion()}`,
  host: { platform: process.platform, arch: process.arch },
})
const CREDENTIAL_PROVIDERS = {
  test: PROVIDERS.test,
  mcp: PROVIDERS.mcp.pipe(
    Layer.provide(Layer.mergeAll(HOST_CLIENTS, ChildProcessSpawnerLive, ProcessEnvironmentLive)),
  ),
}

const BOILERPLATE_WASM = vendoredWasm(RUNBOOKS, path.resolve(import.meta.dir, "../../.."))

let onStop: (() => void) | undefined

const interrupted = Effect.callback<void>((resume) => {
  onStop = () => resume(Effect.void)
  return Effect.sync(() => {
    onStop = undefined
  })
})

const stoppedAtOnce = (command: AtOnce["command"]): string =>
  command === "test" || command === "mcp"
    ? "Stopped at once: any script still running was killed.\n"
    : "Stopped at once.\n"

const onSignal = (signal: "SIGINT" | "SIGTERM") => {
  const stop = onStop
  onStop = undefined
  if (stop !== undefined) return stop()
  killUnfinished()
  try {
    writeSync(2, stoppedAtOnce(atOnce.command))
  } catch {}
  for (const folder of atOnce.folders) {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // A folder that can't be removed doesn't hold up the exit.
    }
  }
  process.exit(
    typeof process.exitCode === "number" ? process.exitCode : 128 + constants.signals[signal],
  )
}
process.on("SIGINT", () => onSignal("SIGINT"))
process.on("SIGTERM", () => onSignal("SIGTERM"))

process.exitCode = await Effect.runPromise(
  runCli(process.argv.slice(2), {
    registry,
    appVersion: appVersion(),
    cwd: process.cwd(),
    credentialProviders: CREDENTIAL_PROVIDERS,
    env,
    interrupted,
    atOnce,
    stdio: { input: process.stdin, output: process.stdout },
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeCliEnvironmentLive,
        FILES,
        ChildProcessSpawnerLive,
        gitCliClient.pipe(
          Layer.provide(Layer.mergeAll(FILES, ProcessEnvironmentLive, ChildProcessSpawnerLive)),
        ),
        HOST_CLIENTS,
        wasmBoilerplate(BOILERPLATE).pipe(
          Layer.provide(
            Layer.mergeAll(FILES, ChildProcessSpawnerLive, nodeWasmRuntime(BOILERPLATE_WASM)),
          ),
        ),
      ),
    ),
  ),
)
