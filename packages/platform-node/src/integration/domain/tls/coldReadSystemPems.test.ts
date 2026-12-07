/**
 * The cold read of the OS trust store with a real child, pipe and spawner:
 * coldReadSystemPems' own script, run by this test's Bun, which runs an
 * `-e` script as the app's binary does with ELECTRON_RUN_AS_NODE. The store
 * is the one stand-in: a preload (BUN_OPTIONS) makes the child's
 * getCACertificates("system") answer with a synthetic one.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { coldReadSystemPems } from "@runbooks/core/domain/tls/system-ca"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"

let folder: string
beforeEach(() => {
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-cold-read-")))
})
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }))

/** What a cold read of a child whose store is `store` gives. */
const readOf = (store: ReadonlyArray<string>) => {
  const storeFile = path.join(folder, "store.json")
  const preload = path.join(folder, "fake-system-store.cjs")
  fs.writeFileSync(storeFile, JSON.stringify(store))
  fs.writeFileSync(
    preload,
    [
      `const tls = require("node:tls")`,
      `const fake = JSON.parse(require("node:fs").readFileSync(process.env.RUNBOOKS_FAKE_SYSTEM_STORE, "utf8"))`,
      `const real = tls.getCACertificates`,
      `tls.getCACertificates = (type) => (type === "system" ? fake : real(type))`,
    ].join("\n"),
  )
  const environment = makeTestEnvironment({
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: process.env["HOME"] ?? folder,
    BUN_OPTIONS: `--preload ${preload}`,
    RUNBOOKS_FAKE_SYSTEM_STORE: storeFile,
  })
  return Effect.runPromise(
    coldReadSystemPems(process.execPath, {}).pipe(
      Effect.provide(Layer.merge(ChildProcessSpawnerLive, environment)),
    ),
  )
}

describe("coldReadSystemPems, with a real child", () => {
  it("reads a store far larger than a pipe buffer whole: the script writes and lets the child exit", async () => {
    // A real store serializes to up to about 1 MB; a pipe buffer holds 64 KiB.
    const store = Array.from({ length: 600 }, (_, index) => {
      const der = Buffer.alloc(1200, index % 251)
      der.writeUInt32BE(index, 0)
      const body = der.toString("base64").replace(/.{64}/g, "$&\n").trimEnd()
      return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`
    })
    expect(JSON.stringify(store).length).toBeGreaterThan(8 * 64 * 1024)
    expect(await readOf(store)).toEqual(store)
  })

  it("reads an empty store as none", async () => {
    expect(await readOf([])).toEqual([])
  })
})
