import { beforeAll, describe, expect, it } from "bun:test"
import path from "node:path"
import { PreloadConfigFactory } from "electron-vite"
import { build, type Rollup } from "vite"
import config from "../electron.vite.app.config.ts"

const ROOT = path.resolve(import.meta.dirname, "..")

let chunks: ReadonlyArray<Rollup.OutputChunk>

beforeAll(async () => {
  const preload = config.preload
  if (preload === undefined) throw new Error("electron.vite.app.config.ts has no preload")
  const resolved = await new PreloadConfigFactory(preload, {}, { root: ROOT }).build()
  const result = await build({
    ...resolved,
    configFile: false,
    logLevel: "silent",
    build: { ...resolved.build, write: false },
  })
  chunks = (Array.isArray(result) ? result : [result])
    .flatMap((each) => ("output" in each ? each.output : []))
    .filter((output): output is Rollup.OutputChunk => output.type === "chunk")
}, 60_000)

const loadedBy = (chunk: Rollup.OutputChunk): ReadonlyArray<string> => [
  ...new Set([
    ...chunk.imports,
    ...chunk.dynamicImports,
    ...Array.from(
      chunk.code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
      ([, name]) => name,
    ).filter((name): name is string => name !== undefined),
  ]),
]

describe("the preloads in the app's build", () => {
  it("are the window's and a local embed's, each a CommonJS file", () => {
    expect(chunks.map(({ fileName }) => fileName).sort()).toEqual(["embed.cjs", "index.cjs"])
  })

  it("require only electron, as a sandboxed preload may", () => {
    expect(chunks.map((chunk) => [chunk.fileName, loadedBy(chunk)])).toEqual(
      chunks.map((chunk) => [chunk.fileName, ["electron"]]),
    )
  })
})
