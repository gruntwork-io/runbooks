import { appendFileSync, readFileSync } from "node:fs"
import path from "node:path"
import { defineConfig, loadConfigFromFile } from "electron-vite"

const { SWAPS = "", SERVED = "" } = process.env
const swaps = new Map<string, { file: string; contents: string }>(
  JSON.parse(readFileSync(SWAPS, "utf8")),
)
const swap = () => ({
  name: "swap",
  enforce: "pre" as const,
  load(id: string) {
    const found = swaps.get(id)
    if (found === undefined) return null
    appendFileSync(SERVED, `${found.file}\n`)
    return found.contents
  },
})

// An import would be bundled into this file, and the app's config finds the root by its own import.meta.dirname.
const { config: app } = await loadConfigFromFile(
  { command: "build", mode: "production" },
  path.resolve("electron.vite.app.config.ts"),
  process.cwd(),
)
const { main, preload, renderer } = app
const { worker } = renderer

export default defineConfig({
  main: { ...main, plugins: [swap(), main.plugins] },
  preload: { ...preload, plugins: [swap(), preload.plugins] },
  renderer: {
    ...renderer,
    plugins: [swap(), renderer.plugins],
    worker: { ...worker, plugins: () => [swap(), ...worker.plugins()] },
    build: { ...renderer.build, emptyOutDir: true },
  },
})
