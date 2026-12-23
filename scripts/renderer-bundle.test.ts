import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { build, type Rollup } from "vite"

const ROOT = path.resolve(import.meta.dir, "..")
const PROTOCOL = path.join(ROOT, "packages/core/src/engine/protocol.ts")
const CLIENT = path.join(ROOT, "packages/app-renderer/src/engine.ts")
const ENTRY_ID = "renderer-bundle-entry"

/** A bundle keeps every top-level schema of a module it loads unless it is marked `@__PURE__`, used or not. */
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

  it("imports effect and the core's protocol only, and loads only modules of effect and the core", () => {
    const specifiers = [
      ...readFileSync(CLIENT, "utf8").matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gmu),
    ].map(([, specifier]) => specifier!)
    expect(specifiers.length).toBeGreaterThan(0)
    expect(
      specifiers.filter(
        (specifier) =>
          specifier !== "effect" &&
          !specifier.startsWith("effect/") &&
          specifier !== "@runbooks/core/protocol",
      ),
    ).toEqual([])
    const homes = ["node_modules/effect/", "blocks/core/", "packages/core/src/"].map((home) =>
      path.join(ROOT, home),
    )
    expect(
      chunk.moduleIds.filter(
        (id) =>
          id !== path.join(ROOT, "packages/app-renderer/src/engine.ts") &&
          !id.startsWith("\0") &&
          !homes.some((home) => id.startsWith(home)),
      ),
    ).toEqual([])
  })

  it("imports nothing, from Node or anywhere else", () => {
    expect(chunk.imports).toEqual([])
    expect(chunk.dynamicImports).toEqual([])
    // Vite stands an empty module in for each Node module a browser bundle imports, so one shows here.
    expect(chunk.moduleIds.filter((id) => id.includes("__vite-browser-external"))).toEqual([])
  })

  it("has no eval or Function call in its source", () => {
    expect(chunk.code).not.toMatch(/(?<![\w$.])eval\(/)
    expect(chunk.code).not.toMatch(/(?<![\w$.])Function\(/)
  })

  it("runs, and decodes an event as the window will, with eval and Function trapped", async () => {
    // `eval` is swapped through Reflect: the test never calls it, and no-eval flags any reference by name.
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
        session: "00000000-0000-7000-8000-000000000001",
        sequence: 7,
        at: "2026-11-24T12:00:00.000Z",
        event: { _tag: "OutputsWithdrawn", block: "greet" },
      })
      expect([event.sequence, event.event._tag]).toEqual([7, "OutputsWithdrawn"])
      expect(() =>
        decodeEvent({
          session: "00000000-0000-7000-8000-000000000001",
          sequence: -1,
          at: "x",
          event: {},
        }),
      ).toThrow(/sequence/)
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

  // Each loads far more than the window reads, and the size budget alone would absorb either.
  it("loads neither document/document.ts nor engine/env.ts", () => {
    const loaded = chunk.moduleIds.filter((id) =>
      /document\/document\.ts$|engine\/env\.ts$/.test(id),
    )
    expect(loaded).toEqual([])
  })
})
