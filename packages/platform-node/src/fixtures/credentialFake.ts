#!/usr/bin/env -S bun --no-env-file
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { Effect, Fiber } from "effect"
import { FAKE_SCRIPT, type FakeScript, fakeCredentialPlugin } from "@runbooks/core/credential/fake"
import { NodeFileSystemLive } from "../layers/NodeFileSystem.ts"

const environment = Object.fromEntries(
  Object.entries(process.env).flatMap(([name, value]) =>
    value === undefined ? [] : [[name, value] as const],
  ),
)
if (environment["FAKE_STARTS"] !== undefined)
  appendFileSync(environment["FAKE_STARTS"], `${process.pid}\n`)

const plugin = Effect.runSync(
  fakeCredentialPlugin((settings) =>
    settings["fakeScript"] === undefined
      ? FAKE_SCRIPT
      : (JSON.parse(settings["fakeScript"]) as FakeScript),
  )(environment).pipe(Effect.provide(NodeFileSystemLive)),
)

const write = (message: unknown) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
const unreadable = (code: number, message: string) =>
  write({ jsonrpc: "2.0", id: null, error: { code, message, data: { kind: "invalidParams" } } })

const running = new Set<Fiber.Fiber<void>>()

const lines = createInterface({ input: process.stdin })
lines.on("line", (line) => {
  let request: { readonly id?: unknown; readonly method?: unknown; readonly params?: unknown }
  try {
    request = JSON.parse(line)
  } catch {
    return unreadable(-32700, "The line is not JSON.")
  }
  const { id, method, params } = request
  if (typeof method !== "string" || (typeof id !== "number" && typeof id !== "string"))
    return unreadable(-32600, "The line is not a request.")
  const fiber = Effect.runFork(
    plugin
      .answer(method, params ?? {}, (name, notification) =>
        Effect.sync(() =>
          write({ jsonrpc: "2.0", method: name, params: { ...notification, request: id } }),
        ),
      )
      .pipe(
        Effect.match({
          onSuccess: (result) => write({ jsonrpc: "2.0", id, result }),
          onFailure: (refusal) =>
            write({
              jsonrpc: "2.0",
              id,
              error: {
                code: refusal.kind === "invalidParams" ? -32602 : -32000,
                message: refusal.message,
                data: { ...refusal.data, kind: refusal.kind },
              },
            }),
        }),
        Effect.provide(NodeFileSystemLive),
      ),
  )
  running.add(fiber)
  fiber.addObserver(() => running.delete(fiber))
})
lines.on("close", () => {
  void Effect.runPromise(
    Effect.forEach(Array.from(running), Fiber.interrupt, { discard: true }),
  ).then(() => process.exit(0))
})
