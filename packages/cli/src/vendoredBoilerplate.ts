import path from "node:path"
import type { BoilerplateWasm } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import type { BoilerplateCli } from "@runbooks/platform-node/layers/WasmBoilerplate"

/**
 * The vendored boilerplate CLI for a `runbooks` run as `execPath`: beside a
 * compiled `runbooks`, as resources/bin holds both, or `repository`'s
 * resources/bin when Bun runs main.ts. Never a `boilerplate` on PATH. A
 * person with a compiled `runbooks` has no checkout to fetch it into.
 */
export function vendoredBoilerplate(
  execPath: string,
  platform: NodeJS.Platform,
  repository: string,
): BoilerplateCli {
  const name = platform === "win32" ? "boilerplate.exe" : "boilerplate"
  return path.basename(execPath, ".exe") === "bun"
    ? {
        path: path.join(repository, "resources", "bin", name),
        whenMissing: "Run `just fetch-boilerplate` in the repository, which puts it there.",
      }
    : {
        path: path.join(path.dirname(execPath), name),
        whenMissing:
          "Runbooks is installed with it beside runbooks: reinstall Runbooks, or put the boilerplate CLI there.",
      }
}

/**
 * The vendored boilerplate WASM for a `runbooks` run as `execPath`, from the
 * CLI's release: the wasm folder beside the bin folder a compiled `runbooks`
 * is in, as resources/ holds both, or `repository`'s resources/wasm when Bun
 * runs main.ts. Its worker's script (`worker`) is main.ts's to name.
 */
export function vendoredWasm(
  execPath: string,
  repository: string,
  worker: string,
): BoilerplateWasm {
  return path.basename(execPath, ".exe") === "bun"
    ? {
        folder: path.join(repository, "resources", "wasm"),
        whenMissing: "Run `just fetch-boilerplate` in the repository, which puts it there.",
        worker,
      }
    : {
        folder: path.join(path.dirname(execPath), "..", "wasm"),
        whenMissing:
          "Runbooks is installed with it in the wasm folder beside runbooks' own: reinstall Runbooks.",
        worker,
      }
}
