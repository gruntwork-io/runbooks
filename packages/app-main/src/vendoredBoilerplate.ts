import path from "node:path"
import type { BoilerplateWasm } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import type { BoilerplateCli } from "@runbooks/platform-node/layers/WasmBoilerplate"

export interface VendoredBoilerplate {
  readonly cli: BoilerplateCli
  readonly wasm: BoilerplateWasm
}

export function appBoilerplate(
  resources: string,
  platform: NodeJS.Platform,
  packaged: boolean,
  worker: string,
): VendoredBoilerplate {
  const whenMissing = packaged
    ? "Runbooks is installed with it there: reinstall Runbooks."
    : "Run `just fetch-boilerplate` in the repository, which puts it there."
  return {
    cli: {
      path: path.join(resources, "bin", platform === "win32" ? "boilerplate.exe" : "boilerplate"),
      whenMissing,
    },
    wasm: { folder: path.join(resources, "wasm"), whenMissing, worker },
  }
}
