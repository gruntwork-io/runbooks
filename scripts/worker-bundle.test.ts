/**
 * Can the syntax worker start where it runs? A Files card's colours come
 * from a worker thread (packages/app-renderer/src/files/syntaxWorker.ts),
 * which has no `document`. A package it loads that reaches for `document`
 * as it loads stops the worker, and every card stays plain: decode-named-
 * character-reference's browser build does (electron.vite.app.config.ts
 * swaps in its other build for the worker). No unit test starts the built
 * worker, so this builds the renderer with its own config, as
 * `just app-build` does, and runs the worker's bundle in a scope that has
 * no `document`.
 */
import { beforeAll, describe, expect, it } from "bun:test"
import vm from "node:vm"
import { build, type Rollup } from "vite"
import config from "../electron.vite.app.config.ts"

/** The worker's bundle: Vite emits a worker as an asset of the page's build. */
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
    // A `document` read as the worker loads throws here.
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
