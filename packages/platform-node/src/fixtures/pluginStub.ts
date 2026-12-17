#!/usr/bin/env -S bun --no-env-file
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

if (process.env.STUB_STARTED !== undefined)
  writeFileSync(process.env.STUB_STARTED, String(process.pid))

type Params = { readonly [key: string]: unknown }

const speaks = process.env.STUB_SPEAKS ?? "1"
let configured = false
let limits: Params = {}
let release: ((id: number) => void) | undefined

const PLUGIN_TEXT = "plugin-text-4242"

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`)
const answer = (id: unknown, result: unknown) => write({ jsonrpc: "2.0", id, result })
const refuse = (id: unknown, kind: string, message: string, data: Params = {}) =>
  write({ jsonrpc: "2.0", id, error: { code: -32000, message, data: { ...data, kind } } })
const exit = (code: number, stderr: string) =>
  process.stderr.write(stderr, () => process.exit(code))

const methods: Record<string, (id: number, params: Params) => void> = {
  configure: (id, params) => {
    if (process.env.STUB_CONFIGURE === "hang") return
    if (params.protocolVersion !== speaks) {
      refuse(id, "unsupportedProtocolVersion", `this plugin speaks ${speaks}`)
      return
    }
    configured = true
    const given = params.callTimeoutsMillis
    limits = typeof given === "object" && given !== null ? { ...given } : {}
    answer(id, {
      protocolVersion: process.env.STUB_ANSWERS ?? speaks,
      driverVersion: "0.0.0",
      received: { ...params },
      pid: process.pid,
    })
  },
  echo: (id, params) => answer(id, { ...params }),
  later: (id, params) => setTimeout(() => answer(id, { word: params.word }), Number(params.millis)),
  env: (id) => answer(id, { ...process.env }),
  count: (id, params) => {
    const n = Number(params.n)
    for (let i = 1; i <= n; i++)
      write({ jsonrpc: "2.0", method: "count.tick", params: { request: id, i } })
    answer(id, { n })
  },
  sized: (id, params) => {
    const groups = [...(params.groups as ReadonlyArray<ReadonlyArray<number>>)]
    const char = typeof params.char === "string" ? params.char : "x"
    const width = Buffer.byteLength(char)
    let i = 0
    const tick = (bytes: number) => {
      i++
      const line = (pad: string) =>
        JSON.stringify({ jsonrpc: "2.0", method: "sized.tick", params: { request: id, i, pad } })
      const room = bytes - Buffer.byteLength(line(""))
      const chars = Math.floor(room / width)
      process.stdout.write(`${line(char.repeat(chars) + "x".repeat(room - chars * width))}\n`)
    }
    const next = (released?: number) => {
      for (const bytes of groups.shift() ?? []) tick(bytes)
      if (released !== undefined) answer(released, {})
      if (groups.length > 0) return void (release = next)
      release = undefined
      answer(id, { n: i })
    }
    next()
  },
  release: (id) =>
    release === undefined ? refuse(id, "invalidParams", "no sized stream waits") : release(id),
  line: (id, params) => {
    const empty = JSON.stringify({ jsonrpc: "2.0", id, result: { pad: "" } }).length
    answer(id, { pad: "x".repeat(Number(params.bytes) - empty) })
  },
  hang: () => {},
  budget: (id) =>
    setTimeout(
      () => refuse(id, "timedOut", "the stub ran out of time"),
      Number(limits.budget) - 1_000,
    ),
  exit: (_id, params) => exit(Number(params.code), String(params.stderr)),
  flood: (_id, params) => {
    const tail = String(params.tail)
    process.stderr.write("e".repeat(Number(params.bytes) - tail.length))
    exit(1, tail)
  },
  unknownId: () => answer(PLUGIN_TEXT, {}),
  notJson: () => process.stdout.write("this is not json\n"),
  idAndMethod: (id) => write({ jsonrpc: "2.0", id, method: "echo", params: {} }),
  nullId: () =>
    write({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32700,
        message: `cannot read near ${PLUGIN_TEXT}`,
        data: { kind: "invalidParams" },
      },
    }),
  notifyUnknown: () =>
    write({ jsonrpc: "2.0", method: PLUGIN_TEXT, params: { request: PLUGIN_TEXT, i: 1 } }),
  notifyCall: (id) => {
    write({ jsonrpc: "2.0", method: PLUGIN_TEXT, params: { request: id, i: 1 } })
    answer(id, {})
  },
  notifyWrong: (id) => {
    write({ jsonrpc: "2.0", method: PLUGIN_TEXT, params: { request: id, i: 1 } })
    answer(id, { n: 1 })
  },
  remoteError: (id, params) =>
    refuse(id, String(params.kind), "the stub refused", { detail: params.detail ?? null }),
  child: (id) => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" })
    answer(id, { pid: child.pid ?? 0 })
  },
}

const lines = createInterface({ input: process.stdin })
lines.on("line", (line) => {
  const request = JSON.parse(line) as { id: number; method: string; params?: Params }
  const run = methods[request.method]
  if (run === undefined) {
    refuse(request.id, "invalidParams", `no method ${request.method}`)
  } else if (!configured && request.method !== "configure") {
    refuse(request.id, "notConfigured", `${request.method} was called before configure`)
  } else {
    run(request.id, request.params ?? {})
  }
})
lines.on("close", () => {
  if (process.env.STUB_IGNORES_STDIN === "1") setInterval(() => {}, 60_000)
  else process.exit(0)
})
