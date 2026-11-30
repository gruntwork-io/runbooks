#!/usr/bin/env bun
/**
 * The `runbooks` binary. It reads the process's arguments, environment and
 * working directory, runs the command over the Node layers, and sets the
 * process's exit code. Nothing else here reads the process.
 */
import { writeSync } from "node:fs"
import { constants, tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import * as registry from "@runbooks/blocks"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { GitHubHttpClientLive } from "@runbooks/platform-node/layers/GitHubHttpClient"
import { GitLabHttpClientLive } from "@runbooks/platform-node/layers/GitLabHttpClient"
import { NodeCliEnvironmentLive } from "@runbooks/platform-node/layers/NodeCliEnvironment"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { nodeWasmRuntime } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import { wasmBoilerplate } from "@runbooks/platform-node/layers/WasmBoilerplate"
import { appVersion } from "./appVersion.ts" with { type: "macro" }
import { runCli } from "./cli.ts"
import {
  cliCredentialProviders,
  FAKE_CREDENTIALS,
  fakeCredentialsOn,
  isCompiled,
  vendoredPlugins,
} from "./credentialProviders.ts"
import { vendoredBoilerplate, vendoredWasm } from "./vendoredBoilerplate.ts"

const env: Record<string, string> = {}
for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value

/** The vendored boilerplate CLI: beside a compiled `runbooks`, or this repository's. */
const BOILERPLATE = vendoredBoilerplate(
  process.execPath,
  process.platform,
  path.resolve(import.meta.dir, "../../.."),
)

/**
 * The GitHub and GitLab clients: the engine's tasks get them, and so does
 * GitAuth's provider under `runbooks mcp`, whose engine builds its own.
 */
const HOST_CLIENTS = Layer.mergeAll(GitHubHttpClientLive, GitLabHttpClientLive)

/** Whether credential blocks sign in against the fakes: never in a compiled `runbooks`. */
const FAKE = fakeCredentialsOn(isCompiled(process.execPath), env)
if (FAKE)
  writeSync(
    2,
    `${FAKE_CREDENTIALS}=1: credential blocks sign in against the fake providers, not AWS or any other.\n`,
  )

/**
 * GitAuth's provider in process, and the others the vendored plugins, each
 * start copied into a folder of its own in the temporary folder
 * (`credentialProviders.ts`).
 */
const PROVIDERS = cliCredentialProviders({
  fakeCredentials: FAKE,
  plugins: vendoredPlugins(process.execPath, path.resolve(import.meta.dir, "../../..")),
  runDir: tmpdir(),
  caller: `runbooks/${appVersion()}`,
  host: { platform: process.platform, arch: process.arch },
})
const CREDENTIAL_PROVIDERS = {
  test: PROVIDERS.test,
  mcp: PROVIDERS.mcp.pipe(
    Layer.provide(Layer.mergeAll(HOST_CLIENTS, ChildProcessSpawnerLive, ProcessEnvironmentLive)),
  ),
}

/**
 * The vendored boilerplate WASM, from the CLI's release: beside it, or this
 * repository's. Its worker is the source Bun runs: a compiled `runbooks`
 * would need it as an entry point of its own.
 */
const BOILERPLATE_WASM = vendoredWasm(
  process.execPath,
  path.resolve(import.meta.dir, "../../.."),
  path.resolve(import.meta.dir, "../../platform-node/src/layers/wasmWorker.ts"),
)

/** What the next Ctrl-C or SIGTERM does while `runbooks test` or `mcp` waits for one: stop it. */
let onStop: (() => void) | undefined

/** The first Ctrl-C or SIGTERM while `runbooks test` or `mcp` runs. */
const interrupted = Effect.callback<void>((resume) => {
  onStop = () => resume(Effect.void)
  return Effect.sync(() => {
    onStop = undefined
  })
})

/**
 * Ctrl-C (SIGINT) and SIGTERM. The first, while `runbooks test` or `mcp`
 * runs, stops it, and a stopped script gets the spawner's grace to end. Any other
 * stops the process at once: as it exits, the spawner kills every process
 * group it has not seen end. The exit code is the one the command gave, if
 * it has ended; otherwise 128 plus the signal's number, as a shell reports
 * a process the signal killed.
 */
const onSignal = (signal: "SIGINT" | "SIGTERM") => {
  const stop = onStop
  onStop = undefined
  if (stop !== undefined) return stop()
  writeSync(2, "Stopped at once: any script still running was killed.\n")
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
    stdio: { input: process.stdin, output: process.stdout },
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeCliEnvironmentLive,
        NodeFileSystemLive,
        ChildProcessSpawnerLive,
        GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
        HOST_CLIENTS,
        wasmBoilerplate(BOILERPLATE).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeFileSystemLive,
              ChildProcessSpawnerLive,
              nodeWasmRuntime(BOILERPLATE_WASM),
            ),
          ),
        ),
      ),
    ),
  ),
)
