import path from "node:path"
import type { BoilerplateWasm } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import type { BoilerplateCli } from "@runbooks/platform-node/layers/WasmBoilerplate"

/** The vendored boilerplate: its CLI and its WASM, of one release, so a preview renders as a run does. */
export interface VendoredBoilerplate {
  readonly cli: BoilerplateCli
  readonly wasm: BoilerplateWasm
}

/**
 * The app's vendored boilerplate, in `resources`: the CLI in bin, the WASM
 * in wasm. A packaged app's is beside app.asar (`process.resourcesPath`),
 * where electron-builder's extraResources puts resources/bin and
 * resources/wasm; else the repository's resources/ (`just fetch-boilerplate`).
 * Never a `boilerplate` on PATH, which could be any version.
 */
export function appBoilerplate(
  resources: string,
  platform: NodeJS.Platform,
  packaged: boolean,
  /** The WASM's worker script, which the main build writes beside main (`BoilerplateWasm.worker`). */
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
