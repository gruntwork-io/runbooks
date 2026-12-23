#!/usr/bin/env bun
import { writeSync } from "node:fs"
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
import { nodeWasmRuntime } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import {
  ProcessEnvironmentLive,
  scriptEnvironment,
} from "@runbooks/platform-node/layers/ProcessEnvironment"
import { wasmBoilerplate } from "@runbooks/platform-node/layers/WasmBoilerplate"
import { appVersion } from "./appVersion.ts" with { type: "macro" }
import { type AtOnce, recordingNodeFiles, removeAtOnce, removeIfUnused } from "./atOnce.ts"
import { runCli } from "./cli.ts"
import {
  cliCredentialProviders,
  FAKE_CREDENTIALS,
  fakeCredentialsOn,
  vendoredPlugins,
} from "./credentialProviders.ts"
import { endsWithTerminal } from "./hangup.ts"
import type { Runbooks } from "./runbooksBinary.ts"
import { vendoredBoilerplate, vendoredWasm } from "./vendoredBoilerplate.ts"

const env = scriptEnvironment(process.platform, process.env)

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

const atOnce: AtOnce = { command: undefined, folders: new Set(), mcpFolder: undefined }

const FILES = recordingNodeFiles(atOnce.folders)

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
let ending = false

const interrupted = Effect.callback<void>((resume) => {
  onStop = () => resume(Effect.void)
  return Effect.sync(() => {
    onStop = undefined
    ending = true
  })
})

const stoppedAtOnce = (command: AtOnce["command"]): string =>
  command === "test" || command === "mcp"
    ? "Stopped at once: any script still running was killed.\n"
    : "Stopped at once.\n"

const REMOVING_MILLIS = 1_000

const onSignal = (signal: "SIGINT" | "SIGTERM" | "SIGHUP") => {
  // A closed terminal can send several, and closes stdin, which ends mcp: only a person asks for a stop at once.
  if (signal === "SIGHUP" && ending) return
  ending = true
  const stop = onStop
  onStop = undefined
  if (stop !== undefined) return stop()
  killUnfinished()
  try {
    writeSync(2, stoppedAtOnce(atOnce.command))
  } catch {}
  removeAtOnce(atOnce.folders, REMOVING_MILLIS)
  if (atOnce.mcpFolder !== undefined) removeIfUnused(atOnce.mcpFolder)
  process.exit(
    typeof process.exitCode === "number" ? process.exitCode : 128 + constants.signals[signal],
  )
}
process.on("SIGINT", () => onSignal("SIGINT"))
process.on("SIGTERM", () => onSignal("SIGTERM"))
if (endsWithTerminal(process.platform)) process.on("SIGHUP", () => onSignal("SIGHUP"))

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
