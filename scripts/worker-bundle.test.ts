/** decode-named-character-reference's browser build reaches for `document` as it loads, which stops the worker. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import vm from "node:vm"
import { build, optimizeDeps, type Rollup, resolveConfig } from "vite"
import config from "../electron.vite.app.config.ts"

let worker: string

beforeAll(async () => {
  const renderer = config.renderer
  if (renderer === undefined) throw new Error("electron.vite.app.config.ts has no renderer")
  const result = await build({
    ...renderer,
    configFile: false,
    logLevel: "silent",
    build: { ...renderer.build, write: false },
  })
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) =>
    "output" in r ? r.output : [],
  )
  const workers = outputs.filter(
    (o): o is Rollup.OutputAsset =>
      o.type === "asset" && /(^|\/)syntaxWorker-[^/]*\.js$/.test(o.fileName),
  )
  expect(workers.map(({ fileName }) => fileName)).toHaveLength(1)
  const { source } = workers[0]!
  worker = typeof source === "string" ? source : new TextDecoder().decode(source)
}, 120_000)

describe("the syntax worker in the renderer's build", () => {
  it("says it started, and colours a text, in a scope with no `document`", () => {
    const posted: unknown[] = []
    const listeners = new Map<string, (event: unknown) => void>()
    const scope = vm.createContext({
      postMessage: (message: unknown) => {
        posted.push(JSON.parse(JSON.stringify(message)))
      },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        listeners.set(type, listener)
      },
    })
    vm.runInContext(worker, scope)
    expect(posted).toEqual([{ _tag: "Started" }])
    const text = 'name = "main"\n'
    listeners.get("message")?.({ data: { id: 1, text, language: "hcl" } })
    expect(posted).toHaveLength(2)
    const reply = posted[1] as { _tag: string; id: number; tokens: Array<[string, string]> }
    expect([reply._tag, reply.id]).toEqual(["Coloured", 1])
    expect(reply.tokens.map(([, run]) => run).join("")).toBe(text)
  })
})

describe("the syntax worker's packages under Vite's dev server", () => {
  let cacheDir: string
  let optimized: ReadonlyArray<string>

  beforeAll(async () => {
    const renderer = config.renderer
    if (renderer === undefined) throw new Error("electron.vite.app.config.ts has no renderer")
    cacheDir = mkdtempSync(path.join(tmpdir(), "runbooks-worker-deps-"))
    const resolved = await resolveConfig(
      { ...renderer, configFile: false, cacheDir, logLevel: "silent" },
      "serve",
    )
    optimized = Object.keys((await optimizeDeps(resolved, true)).optimized)
  }, 120_000)
  afterAll(() => rmSync(cacheDir, { recursive: true, force: true }))

  it("are pre-bundled as the server starts, not when the worker first loads them", () => {
    // A package found only as the worker loads it is pre-bundled then, and files the worker asked for go outdated.
    expect(optimized.filter((name) => name.startsWith("refractor/"))).not.toEqual([])
  })

  it("decode entities from a table, with no element made as they load", () => {
    const deps = path.join(cacheDir, "deps")
    const decoders = readdirSync(deps)
      .filter((name) => name.endsWith(".js"))
      .map((name) => ({ name, source: readFileSync(path.join(deps, name), "utf8") }))
      .filter(({ source }) => source.includes("decodeNamedCharacterReference"))
    expect(decoders).not.toEqual([])
    expect(
      decoders
        .filter(({ source }) => source.includes("document.createElement"))
        .map(({ name }) => name),
    ).toEqual([])
  })
})
