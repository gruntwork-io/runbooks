/**
 * Can the renderer carry Effect Schema? The window talks to the engine
 * through its client (packages/app-renderer/src/engine.ts), which makes an
 * `RpcClient` of the whole engine protocol, and decodes every event with
 * the protocol's schemas. This bundles exactly that for the browser with
 * Vite and checks that the result needs nothing from Node, never evaluates
 * code (so the app's CSP can drop 'unsafe-eval'), runs, and stays within a
 * size budget.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { build, type Rollup } from "vite"

const ROOT = path.resolve(import.meta.dir, "..")
const PROTOCOL = path.join(ROOT, "packages/core/src/engine/protocol.ts")
/** The window's client of the engine, which reaches every command, answer and error of the protocol. */
const CLIENT = path.join(ROOT, "packages/app-renderer/src/engine.ts")
/** What the window imports: its client of the engine, the protocol's events, and Schema to decode them with. */
const ENTRY_ID = "renderer-bundle-entry"

/**
 * Gzipped bytes the bundle may reach, minified, so a change that pulls in
 * much more of Effect fails here: Stream adds about 25 KB. The window's own
 * build doesn't minify, and ships these modules in about 3.6 times the
 * bytes (223,591 unminified), so this measures their share of the window,
 * not what it loads. Measured at 62,046 on 2026-12-07 with Effect 4.1.5 and
 * Vite 8.3.8, with the window's client of the engine in it, and set 5,538
 * bytes above that: the room the event decoder alone had under 48 KiB when
 * it measured 43,627 on 2026-12-01. A bundle keeps every top-level
 * schema of a module it loads, used or not, unless it is marked
 * `@__PURE__`: the protocol imports modules that hold only what the window
 * reads (document/tree.ts, not document/document.ts), and
 * scripts/plugin-types.ts marks each generated schema.
 */
const MAX_GZIP_BYTES = 66 * 1024

let dir: string
let chunk: Rollup.OutputChunk

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "renderer-bundle-"))
  const entry = [
    `import { Schema } from "effect"`,
    `import { EventEnvelope } from ${JSON.stringify(PROTOCOL)}`,
    `export * from ${JSON.stringify(CLIENT)}`,
    `export const decodeEvent = Schema.decodeUnknownSync(Schema.toCodecJson(EventEnvelope))`,
  ].join("\n")
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root: ROOT,
    plugins: [
      {
        name: "renderer-bundle-entry",
        resolveId: (id) => (id === ENTRY_ID ? `\0${ENTRY_ID}` : undefined),
        load: (id) => (id === `\0${ENTRY_ID}` ? entry : undefined),
      },
    ],
    build: {
      write: false,
      minify: true,
      target: "es2022",
      rollupOptions: {
        input: ENTRY_ID,
        preserveEntrySignatures: "strict",
        output: { format: "es" },
      },
    },
  })
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) =>
    "output" in r ? r.output : [],
  )
  const chunks = outputs.filter((o): o is Rollup.OutputChunk => o.type === "chunk")
  expect(chunks).toHaveLength(1)
  chunk = chunks[0]!
  writeFileSync(path.join(dir, "bundle.mjs"), chunk.code)
}, 60_000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("the renderer bundle of the window's client of the engine and its event decoder", () => {
  it("holds the window's client of the engine", () => {
    expect(chunk.moduleIds).toContain(path.join(ROOT, "packages/app-renderer/src/engine.ts"))
  })

  it("imports nothing, from Node or anywhere else", () => {
    expect(chunk.imports).toEqual([])
    expect(chunk.dynamicImports).toEqual([])
    // Vite stands an empty module in for each of Node's that a browser
    // bundle imports, so a Node import shows here, not in `imports`.
    expect(chunk.moduleIds.filter((id) => id.includes("__vite-browser-external"))).toEqual([])
  })

  it("has no eval or Function call in its source", () => {
    expect(chunk.code).not.toMatch(/(?<![\w$.])eval\(/)
    expect(chunk.code).not.toMatch(/(?<![\w$.])Function\(/)
  })

  it("runs, and decodes an event as the window will, with eval and Function trapped", async () => {
    // What a CSP without 'unsafe-eval' does: any attempt to evaluate a string
    // throws. `eval` is swapped through Reflect because the test replaces it,
    // never calls it, and no-eval flags any reference to the name.
    const realEval: unknown = Reflect.get(globalThis, "eval")
    const realFunction = globalThis.Function
    const refuse = () => {
      throw new EvalError("refused by the test's CSP stand-in")
    }
    Reflect.set(globalThis, "eval", refuse)
    globalThis.Function = new Proxy(realFunction, { apply: refuse, construct: refuse })
    try {
      const { decodeEvent } = (await import(path.join(dir, "bundle.mjs"))) as {
        decodeEvent: (input: unknown) => { sequence: number; event: { _tag: string } }
      }
      const event = decodeEvent({
        session: "s1",
        sequence: 7,
        at: "2026-11-24T12:00:00.000Z",
        event: { _tag: "OutputsWithdrawn", block: "greet" },
      })
      expect([event.sequence, event.event._tag]).toEqual([7, "OutputsWithdrawn"])
      expect(() => decodeEvent({ session: "s1", sequence: -1, at: "x", event: {} })).toThrow(
        /sequence/,
      )
    } finally {
      Reflect.set(globalThis, "eval", realEval)
      globalThis.Function = realFunction
    }
  })

  it(`stays under ${MAX_GZIP_BYTES} gzipped bytes`, () => {
    const gzipped = gzipSync(chunk.code).length
    const largest = Object.entries(chunk.modules)
      .sort(([, a], [, b]) => b.renderedLength - a.renderedLength)
      .slice(0, 15)
      .map(([id, module]) => `  ${module.renderedLength}  ${path.relative(ROOT, id)}`)
    expect(
      gzipped,
      [`The largest modules, in rendered bytes before minifying:`, ...largest].join("\n"),
    ).toBeLessThan(MAX_GZIP_BYTES)
  })

  // The protocol reads a few things from these two, from the small modules
  // beside them. Each loads far more than the window reads (every parse
  // schema, buildRunEnv), and the budget alone would absorb either.
  it("loads neither document/document.ts nor engine/env.ts", () => {
    const loaded = chunk.moduleIds.filter((id) =>
      /document\/document\.ts$|engine\/env\.ts$/.test(id),
    )
    expect(loaded).toEqual([])
  })
})
