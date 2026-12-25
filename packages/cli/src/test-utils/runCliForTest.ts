import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import {
  Clock,
  Console,
  Effect,
  FileSystem,
  Layer,
  Path,
  Record as Rec,
  Stdio,
  Terminal,
} from "effect"
import { TerminalCapabilities } from "effect/cli"
import { ChildProcessSpawner } from "effect/process"
import * as inProcessProviders from "@runbooks/blocks/inProcess"
import type { Registry } from "@runbooks/blocks-core/registry"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import { FileSystem as RunbooksFileSystem } from "@runbooks/core/services/FileSystem"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { type ExitCode, runCli } from "../cli.ts"
import { NoCredentialProviders } from "../testIsolation.ts"

export interface CliRun {
  readonly code: ExitCode
  readonly stdout: string
  readonly stderr: string
}

const unused = Effect.die("unused")

const parserLayer = Layer.mergeAll(
  Path.layer,
  Stdio.layerTest({}),
  FileSystem.layerNoop({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(100),
      rows: Effect.succeed(24),
      size: unused,
      readInput: unused,
      readLine: unused,
      display: () => Effect.void,
    }),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => unused),
  ),
)

export interface RunOptions {
  readonly registry: Registry
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly fileSystem?: Layer.Layer<RunbooksFileSystem>
  readonly interrupted?: Effect.Effect<void>
  readonly credentialProviders?: Layer.Layer<CredentialProviders, never, RunbooksFileSystem>
  readonly clock?: Clock.Clock
}

export async function runCliForTest(
  argv: ReadonlyArray<string>,
  options: RunOptions,
): Promise<CliRun> {
  const stdout: string[] = []
  const stderr: string[] = []
  const console: Console.Console = {
    ...globalThis.console,
    log: (...args: ReadonlyArray<unknown>) => {
      stdout.push(args.join(" "))
    },
    error: (...args: ReadonlyArray<unknown>) => {
      stderr.push(args.join(" "))
    },
  }
  const run = runCli(argv, {
    registry: options.registry,
    appVersion: "0.31.0",
    cwd: options.cwd,
    env: options.env ?? {},
    interrupted: options.interrupted ?? Effect.never,
    atOnce: { command: undefined, folders: new Set(), mcpFolder: undefined },
    credentialProviders: {
      test: withInProcess(
        Rec.map(inProcessProviders, ({ faceValue }) => faceValue),
        options.credentialProviders ?? NoCredentialProviders,
      ),
      mcp: options.credentialProviders ?? NoCredentialProviders,
    },
    stdio: {
      input: Readable.from([]),
      output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    },
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        parserLayer,
        options.fileSystem ?? NodeFileSystemLive,
        makeTestBoilerplate(),
        makeTestGitClient(),
      ),
    ),
    Effect.provideService(Console.Console, console),
    // Else help takes its colour from the terminal the tests run in.
    Effect.provideService(TerminalCapabilities.TerminalCapabilities, {
      canColor: false,
      canAnimate: false,
      canPrompt: false,
    }),
  )
  const code = await Effect.runPromise(
    options.clock === undefined ? run : Effect.provideService(run, Clock.Clock, options.clock),
  )
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") }
}

export function tempFolder(): { readonly path: string; readonly remove: () => void } {
  const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-cli-test-"))
  return { path: folder, remove: () => rmSync(folder, { recursive: true, force: true }) }
}
