import { describe, expect, it } from "bun:test"
import type { Runbooks } from "./runbooksBinary.ts"
import { vendoredBoilerplate, vendoredWasm } from "./vendoredBoilerplate.ts"

/** A compiled `runbooks` at `execPath`: its entry module is in Bun's embedded file system. */
const compiled = (execPath: string): Runbooks => ({ execPath, main: "/$bunfs/root/runbooks" })
/** `runbooks` from source: Bun runs main.ts. */
const FROM_SOURCE: Runbooks = {
  execPath: "/usr/local/bin/bun",
  main: "/src/runbooks/packages/cli/src/main.ts",
}

describe("the boilerplate CLI runbooks renders with", () => {
  it("is beside a compiled runbooks, and if it is missing the person reinstalls Runbooks", () => {
    const cli = vendoredBoilerplate(
      compiled("/opt/runbooks/bin/runbooks"),
      "darwin",
      "/src/runbooks",
    )
    expect(cli.path).toBe("/opt/runbooks/bin/boilerplate")
    expect(cli.whenMissing).toContain("reinstall Runbooks")
    expect(cli.whenMissing).not.toContain("just")
  })

  it("is boilerplate.exe beside a compiled runbooks.exe", () => {
    expect(
      vendoredBoilerplate(compiled("/opt/runbooks/runbooks.exe"), "win32", "/src/runbooks").path,
    ).toBe("/opt/runbooks/boilerplate.exe")
  })

  it("is beside a compiled runbooks named bun, not the repository's", () => {
    expect(
      vendoredBoilerplate(compiled("/opt/runbooks/bin/bun"), "linux", "/src/runbooks").path,
    ).toBe("/opt/runbooks/bin/boilerplate")
  })

  it("is the repository's resources/bin when Bun runs main.ts, and if it is missing the developer fetches it", () => {
    const cli = vendoredBoilerplate(FROM_SOURCE, "linux", "/src/runbooks")
    expect(cli.path).toBe("/src/runbooks/resources/bin/boilerplate")
    expect(cli.whenMissing).toContain("just fetch-boilerplate")
  })
})

describe("the boilerplate WASM runbooks previews with", () => {
  it("is the wasm folder beside the bin folder a compiled runbooks is in, and if it is missing the person reinstalls Runbooks", () => {
    const wasm = vendoredWasm(compiled("/opt/runbooks/resources/bin/runbooks"), "/src/runbooks")
    expect(wasm.folder).toBe("/opt/runbooks/resources/wasm")
    expect(wasm.whenMissing).toContain("reinstall Runbooks")
    expect(wasm.whenMissing).not.toContain("just")
  })

  it("is the repository's resources/wasm when Bun runs main.ts, and if it is missing the developer fetches it", () => {
    const wasm = vendoredWasm(FROM_SOURCE, "/src/runbooks")
    expect(wasm.folder).toBe("/src/runbooks/resources/wasm")
    expect(wasm.whenMissing).toContain("just fetch-boilerplate")
  })

  it("starts the worker a compiled runbooks embeds, beside its entry module, not the repository's", () => {
    expect(
      vendoredWasm(compiled("/opt/runbooks/resources/bin/runbooks"), "/src/runbooks").worker,
    ).toBe("/$bunfs/root/packages/platform-node/src/layers/wasmWorker.ts")
  })

  it("starts the repository's worker when Bun runs main.ts", () => {
    expect(vendoredWasm(FROM_SOURCE, "/src/runbooks").worker).toBe(
      "/src/runbooks/packages/platform-node/src/layers/wasmWorker.ts",
    )
  })
})
