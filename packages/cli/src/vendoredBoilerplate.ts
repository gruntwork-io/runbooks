import path from "node:path"
import type { BoilerplateWasm } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import type { BoilerplateCli } from "@runbooks/platform-node/layers/WasmBoilerplate"
import { isCompiled, type Runbooks } from "./runbooksBinary.ts"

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

export const WASM_WORKER = "packages/platform-node/src/layers/wasmWorker.ts"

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
