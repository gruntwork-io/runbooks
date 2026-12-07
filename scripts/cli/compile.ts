/**
 * `just compile-test-cli`: compiles the `runbooks` CLI (packages/cli/src/main.ts)
 * into one executable that runs without Bun or a checkout.
 *
 *   bun scripts/cli/compile.ts [--os <os>] [--arch <arch>]
 *
 * - It writes resources/bin/runbooks-test, or runbooks-test.exe for
 *   Windows: the name the released app's test runner had, so a script that
 *   ran `resources/bin/runbooks-test test` or `mcp` still runs. Help and
 *   `--version` call it `runbooks`.
 * - electron-builder's extraResources ships resources/bin as the packaged
 *   app's bin folder, where the compiled CLI finds the boilerplate CLI, the
 *   WASM and the plugins (packages/cli/src/vendoredBoilerplate.ts,
 *   packages/cli/src/credentialProviders.ts).
 * - The boilerplate WASM's worker is a second entry point. Bun embeds it at
 *   its path from the repository's root (`--root`), where the compiled CLI
 *   starts it (`WASM_WORKER` in vendoredBoilerplate.ts).
 * - `--os` and `--arch` default to this host's. Another platform's makes Bun
 *   download its runtime for that target, as the release's Intel macOS pass
 *   does on an Apple silicon runner.
 *
 * Exit codes: 0 compiled. 1 `bun build` failed. 2 a usage error.
 */
import path from "node:path"
import { parseArgs } from "node:util"
import { Option, Schema } from "effect"
import { Platform } from "@runbooks/core/plugin/transport"

/** The CLI's entry, and the worker it starts, each from the repository's root. */
const ENTRY_POINTS = [
  "packages/cli/src/main.ts",
  "packages/platform-node/src/layers/wasmWorker.ts",
] as const

/** Bun's runtime for each platform the app is built for. */
const BUN_TARGET: Readonly<Record<Platform, string>> = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-amd64": "bun-darwin-x64",
  "linux-arm64": "bun-linux-arm64",
  "linux-amd64": "bun-linux-x64",
  "windows-amd64": "bun-windows-x64",
}

/** The compiled CLI's file name for `platform`. */
export const cliFileName = (platform: Platform): string =>
  platform.startsWith("windows-") ? "runbooks-test.exe" : "runbooks-test"

export const EXIT = { ok: 0, failed: 1, usage: 2 } as const

/** What a compile needs from outside: the repository, Bun, the host, and where its output goes. */
export interface Context {
  /** The repository's root. */
  readonly root: string
  /** The Bun that compiles: `process.execPath`. */
  readonly bun: string
  readonly host: { readonly platform: string; readonly arch: string }
  readonly err: (line: string) => void
}

/**
 * Compiles the CLI for `platform` into `outfile`. Bun prints its progress
 * and errors on this process's standard output and error.
 */
export function compileCli(context: Context, platform: Platform, outfile: string): number {
  const compiled = Bun.spawnSync(
    [
      context.bun,
      "build",
      "--compile",
      `--target=${BUN_TARGET[platform]}`,
      `--root=${context.root}`,
      `--outfile=${outfile}`,
      // It runs from folders of downloaded runbooks, and Bun's compiled
      // executable would otherwise read a bunfig.toml (whose `preload` runs
      // code) and a .env (whose values reach every block's script) from the
      // folder it starts in. tsconfig.json and package.json are off by
      // default; these keep them off.
      "--no-compile-autoload-bunfig",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-tsconfig",
      "--no-compile-autoload-package-json",
      ...ENTRY_POINTS.map((entry) => path.join(context.root, entry)),
    ],
    { cwd: context.root, stdio: ["ignore", "inherit", "inherit"] },
  )
  if (compiled.exitCode === 0) return EXIT.ok
  context.err(
    `bun build exited with ${compiled.exitCode ?? compiled.signalCode}: ${outfile} is not compiled.`,
  )
  return EXIT.failed
}

const USAGE = `usage: bun scripts/cli/compile.ts [--os <os>] [--arch <arch>]
--os and --arch default to this host's.
platforms: ${Platform.literals.join(", ")}`

const HOST_OS: Readonly<Record<string, string>> = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
}
const HOST_ARCH: Readonly<Record<string, string>> = { arm64: "arm64", x64: "amd64" }

/** The platform `os` and `arch` name, each the host's unless given: one the app is built for, or the name it isn't. */
export function platformOf(
  host: Context["host"],
  os = HOST_OS[host.platform] ?? host.platform,
  arch = HOST_ARCH[host.arch] ?? host.arch,
):
  | { readonly _tag: "Built"; readonly platform: Platform }
  | { readonly _tag: "NotBuilt"; readonly name: string } {
  const name = `${os}-${arch}`
  const platform = Schema.decodeUnknownOption(Platform)(name)
  return Option.isSome(platform)
    ? { _tag: "Built", platform: platform.value }
    : { _tag: "NotBuilt", name }
}

/** Compiles the CLI into resources/bin for the platform `argv` names, or the host's. */
export function main(argv: ReadonlyArray<string>, context: Context): number {
  let values
  try {
    values = parseArgs({
      args: [...argv],
      options: { os: { type: "string" }, arch: { type: "string" } },
    }).values
  } catch (error) {
    context.err(error instanceof Error ? error.message : String(error))
    context.err(USAGE)
    return EXIT.usage
  }
  const found = platformOf(context.host, values.os, values.arch)
  if (found._tag === "NotBuilt") {
    context.err(`${found.name} is no platform the app is built for: pass --os and --arch`)
    context.err(USAGE)
    return EXIT.usage
  }
  const { platform } = found
  return compileCli(
    context,
    platform,
    path.join(context.root, "resources", "bin", cliFileName(platform)),
  )
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), {
    root: path.resolve(import.meta.dirname, "../.."),
    bun: process.execPath,
    host: { platform: process.platform, arch: process.arch },
    err: (line) => process.stderr.write(`${line}\n`),
  })
}
