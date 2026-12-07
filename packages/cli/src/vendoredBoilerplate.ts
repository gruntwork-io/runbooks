import path from "node:path"
import type { BoilerplateWasm } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import type { BoilerplateCli } from "@runbooks/platform-node/layers/WasmBoilerplate"
import { isCompiled, type Runbooks } from "./runbooksBinary.ts"

/**
 * The vendored boilerplate CLI for `runbooks`: beside a
 * compiled `runbooks`, as resources/bin holds both, or `repository`'s
 * resources/bin when Bun runs main.ts. Never a `boilerplate` on PATH. A
 * person with a compiled `runbooks` has no checkout to fetch it into.
 */
export function vendoredBoilerplate(
  runbooks: Runbooks,
  platform: NodeJS.Platform,
  repository: string,
): BoilerplateCli {
  const name = platform === "win32" ? "boilerplate.exe" : "boilerplate"
  return !isCompiled(runbooks)
    ? {
        path: path.join(repository, "resources", "bin", name),
        whenMissing: "Run `just fetch-boilerplate` in the repository, which puts it there.",
      }
    : {
        path: path.join(path.dirname(runbooks.execPath), name),
        whenMissing:
          "Runbooks is installed with it beside runbooks: reinstall Runbooks, or put the boilerplate CLI there.",
      }
}

/**
 * The boilerplate WASM's worker module, by its path from the repository's
 * root. A compiled `runbooks` embeds it at the same path from the root of
 * its embedded files (scripts/cli/compile.ts compiles it as a second entry
 * point, with `--root` the repository's).
 */
export const WASM_WORKER = "packages/platform-node/src/layers/wasmWorker.ts"

/**
 * The vendored boilerplate WASM for `runbooks`, from the
 * CLI's release: the wasm folder beside the bin folder a compiled `runbooks`
 * is in, as resources/ holds both, or `repository`'s resources/wasm when Bun
 * runs main.ts. Its worker is `WASM_WORKER` in the compiled `runbooks`'s
 * embedded files, beside its entry module, or in `repository`.
 */
export function vendoredWasm(runbooks: Runbooks, repository: string): BoilerplateWasm {
  return !isCompiled(runbooks)
    ? {
        folder: path.join(repository, "resources", "wasm"),
        whenMissing: "Run `just fetch-boilerplate` in the repository, which puts it there.",
        worker: path.join(repository, WASM_WORKER),
      }
    : {
        folder: path.join(path.dirname(runbooks.execPath), "..", "wasm"),
        whenMissing:
          "Runbooks is installed with it in the wasm folder beside runbooks' own: reinstall Runbooks.",
        worker: path.join(path.dirname(runbooks.main), WASM_WORKER),
      }
}
