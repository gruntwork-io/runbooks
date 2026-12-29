import { afterAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { LIMITS } from "@runbooks/core/protocol"

const HARNESS = path.resolve(import.meta.dir, "../../test-utils/wasmLoadUnderNode.ts")
const RENDERS = path.resolve(import.meta.dir, "../../test-utils/wasmRenderUnderNode.ts")
const WORKER = path.resolve(import.meta.dir, "../../layers/wasmWorker.ts")
const VENDORED = path.resolve(import.meta.dir, "../../../../../resources/wasm")

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-wasm-path-"))
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

async function underNode(entrypoints: Array<string>, args: ReadonlyArray<string>) {
  const outdir = fs.mkdtempSync(path.join(root, "built-"))
  const built = await Bun.build({ entrypoints, outdir, target: "node", naming: "[name].mjs" })
  if (!built.success) throw new AggregateError(built.logs, "The harness did not build.")
  const node = Bun.which("node")
  if (node === null) throw new Error("node is not on PATH, which the test needs.")
  const [harness, ...others] = entrypoints.map((entry) =>
    path.join(outdir, `${path.basename(entry, ".ts")}.mjs`),
  )

  const child = Bun.spawn([node, harness!, ...others, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

const rendersUnderNode = (template: string, timeLimitMillis: number) =>
  underNode([RENDERS, WORKER], [VENDORED, template, String(timeLimitMillis)])

describe("the boilerplate WASM loaded under Node, which reads a path it imports as a URL", () => {
  it("loads from a folder whose name holds `%20` and `#`, not the file `a b ` beside it", async () => {
    const folder = path.join(root, "a%20b #1")
    fs.mkdirSync(folder)
    for (const file of ["wasm_exec.js", "boilerplate-full.wasm.br"])
      fs.copyFileSync(path.join(VENDORED, file), path.join(folder, file))
    fs.writeFileSync(path.join(root, "a b "), 'throw new Error("the decoy loaded")\n')
    const { stdout, stderr, code } = await underNode([HARNESS], [folder])

    expect({ stdout, stderr, code }).toEqual({ stdout: "rendered\n", stderr: "", code: 0 })
  }, 90_000)

  it("cuts an endless template, ends its thread, renders the next and exits", async () => {
    const endless = "{{ range until 20000 }}{{ range until 20000 }}x{{ end }}{{ end }}"

    const { stdout, stderr, code } = await rendersUnderNode(endless, LIMITS.previewTimeLimitMillis)

    expect({ lines: stdout.split("\n"), stderr, code }).toEqual({
      lines: [expect.stringContaining('"kind":"tookTooLong"'), '{"text":"still renders"}', ""],
      stderr: "",
      code: 0,
    })
  }, 90_000)

  it("fails a template that runs Go out of memory, with none of Go's words on stdout, and renders the next", async () => {
    const outOfMemory = '{{ len (repeat 1500000000 "x") }}'

    const { stdout, stderr, code } = await rendersUnderNode(outOfMemory, 30_000)

    expect({ lines: stdout.split("\n"), stderr, code }).toEqual({
      lines: [
        expect.stringContaining("as Go does when it runs out of memory"),
        '{"text":"still renders"}',
        "",
      ],
      stderr: "",
      code: 0,
    })
  }, 90_000)
})
