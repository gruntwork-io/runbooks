/**
 * Builds the rebuilt app, packages/app-main (main, the window's preload and a local embed's)
 * and packages/app-renderer, into app-out/. The old app builds from electron.vite.config.ts into dist/, and
 * neither build reads the other's files. `just app-build` and `just app-dev`
 * run this config.
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "electron-vite"
import type { Plugin } from "vite"
import { DEV_SERVER_NONCE } from "./packages/app-main/src/devServerNonce.ts"
import { reactWithCompiler } from "./scripts/vite-react.ts"

const ROOT = import.meta.dirname
const OUT = path.join(ROOT, "app-out")

/**
 * The repository's version, which main and the page are built with:
 * unpackaged, Electron reports its own.
 */
function appVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
  const version =
    typeof manifest === "object" && manifest !== null && "version" in manifest
      ? manifest.version
      : undefined
  if (typeof version !== "string") throw new Error("package.json has no version.")
  return version
}

/**
 * On the dev server only, Vite tags the scripts and styles it puts in the
 * page with the nonce main's dev CSP allows (contentSecurityPolicy.ts). A
 * build's page needs none: its scripts and stylesheet are files.
 */
const devServerNonce: Plugin = {
  name: "runbooks:dev-server-nonce",
  apply: "serve",
  config: () => ({ html: { cspNonce: DEV_SERVER_NONCE } }),
}

export default defineConfig({
  main: {
    define: { __RUNBOOKS_VERSION__: JSON.stringify(appVersion()) },
    build: {
      outDir: path.join(OUT, "main"),
      rolldownOptions: {
        input: {
          index: path.join(ROOT, "packages/app-main/src/main.ts"),
          // The boilerplate WASM's worker thread, which main starts by this
          // file's name beside its own (BoilerplateWasm.worker).
          wasmWorker: path.join(ROOT, "packages/platform-node/src/layers/wasmWorker.ts"),
        },
        // Bundles the templates of the installed `runbooks` launchers
        // (packages/app-main/src/system/cli-launcher/), which main imports
        // `with { type: "text" }`, as strings, as Bun does natively for
        // `bun test`. Rolldown ignores the import attribute itself.
        moduleTypes: { ".sh": "text", ".cmd": "text" },
      },
    },
  },
  preload: {
    build: {
      outDir: path.join(OUT, "preload"),
      rolldownOptions: {
        input: {
          index: path.join(ROOT, "packages/app-main/src/preload.ts"),
          embed: path.join(ROOT, "packages/app-main/src/embedPreload.ts"),
        },
        // A sandboxed preload is a script that may require only electron:
        // CommonJS, with what it imports bundled in.
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
          // Rolldown only keeps the sources' own "use strict" directives, and
          // these ES module sources have none, so ask for it as Rollup did.
          strict: true,
        },
      },
    },
  },
  renderer: {
    root: path.join(ROOT, "packages/app-renderer"),
    base: "./",
    // The renderer imports @runbooks/* by its tsconfig's paths. Rolldown
    // resolves those in a build by itself; Vite's dev server only with this.
    resolve: { tsconfigPaths: true },
    plugins: [reactWithCompiler(), tailwindcss(), devServerNonce],
    // The palette's version row (packages/app-renderer/src/main.tsx).
    define: { __RUNBOOKS_VERSION__: JSON.stringify(appVersion()) },
    build: {
      outDir: path.join(OUT, "renderer"),
      rolldownOptions: {
        input: { index: path.join(ROOT, "packages/app-renderer/index.html") },
      },
    },
  },
})
