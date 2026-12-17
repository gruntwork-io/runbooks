import path from "node:path"
import { parseArgs } from "node:util"
import { Option, Schema } from "effect"
import { Platform } from "@runbooks/core/plugin/transport"

const ENTRY_POINTS = [
  "packages/cli/src/main.ts",
  "packages/platform-node/src/layers/wasmWorker.ts",
] as const

const BUN_TARGET: Readonly<Record<Platform, string>> = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-amd64": "bun-darwin-x64",
  "linux-arm64": "bun-linux-arm64",
  "linux-amd64": "bun-linux-x64",
  "windows-amd64": "bun-windows-x64",
}

export const cliFileName = (platform: Platform): string =>
  platform.startsWith("windows-") ? "runbooks-test.exe" : "runbooks-test"

export const EXIT = { ok: 0, failed: 1, usage: 2 } as const

export interface Context {
  readonly root: string
  readonly bun: string
  readonly host: { readonly platform: string; readonly arch: string }
  readonly err: (line: string) => void
}

export function compileCli(context: Context, platform: Platform, outfile: string): number {
  const compiled = Bun.spawnSync(
    [
      context.bun,
      "build",
      "--compile",
      `--target=${BUN_TARGET[platform]}`,
      `--root=${context.root}`,
      `--outfile=${outfile}`,
      // A compiled Bun binary loads the bunfig.toml and .env of the folder it runs in by default.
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
