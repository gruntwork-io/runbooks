import { readFileSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "electron-vite"
import type { Plugin } from "vite"
import { DEV_SERVER_NONCE } from "./packages/app-main/src/devServerNonce.ts"
import { reactWithCompiler } from "./scripts/vite-react.ts"

const ROOT = import.meta.dirname
const OUT = path.join(ROOT, "app-out")

function appVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
  const version =
    typeof manifest === "object" && manifest !== null && "version" in manifest
      ? manifest.version
      : undefined
  if (typeof version !== "string") throw new Error("package.json has no version.")
  return version
}

const devServerNonce: Plugin = {
  name: "runbooks:dev-server-nonce",
  apply: "serve",
  config: () => ({ html: { cspNonce: DEV_SERVER_NONCE } }),
}

/** Workaround: Vite 8 resolves decode-named-character-reference's DOM build in a worker too. */
const workerBuilds = (): Plugin => ({
  name: "runbooks:worker-builds",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (source !== "decode-named-character-reference") return null
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
    return resolved === null
      ? null
      : { ...resolved, id: resolved.id.replace(/index\.dom\.js$/, "index.js") }
  },
})

export default defineConfig({
  main: {
    define: { __RUNBOOKS_VERSION__: JSON.stringify(appVersion()) },
    build: {
      outDir: path.join(OUT, "main"),
      rolldownOptions: {
        input: {
          index: path.join(ROOT, "packages/app-main/src/main.ts"),
          // main starts it by the name wasmWorker.js, beside its own file.
          wasmWorker: path.join(ROOT, "packages/platform-node/src/layers/wasmWorker.ts"),
          // main starts it by the name previewParserWorker.js, beside its own file.
          previewParserWorker: path.join(
            ROOT,
            "packages/platform-node/src/layers/previewParserWorker.ts",
          ),
        },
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
        // Electron runs a sandboxed preload as CommonJS, with a require of only a few modules.
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
          strict: true,
        },
      },
    },
  },
  renderer: {
    root: path.join(ROOT, "packages/app-renderer"),
    base: "./",
    resolve: { tsconfigPaths: true },
    plugins: [reactWithCompiler(), tailwindcss(), devServerNonce],
    define: { __RUNBOOKS_VERSION__: JSON.stringify(appVersion()) },
    worker: { plugins: () => [workerBuilds()] },
    optimizeDeps: {
      entries: ["index.html", "src/files/syntaxWorker.ts"],
      rolldownOptions: { plugins: [workerBuilds()] },
    },
    build: {
      outDir: path.join(OUT, "renderer"),
      rolldownOptions: {
        input: { index: path.join(ROOT, "packages/app-renderer/index.html") },
      },
    },
  },
})
