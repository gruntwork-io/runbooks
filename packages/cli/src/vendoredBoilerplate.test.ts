import { describe, expect, it } from "bun:test"
import { vendoredBoilerplate, vendoredWasm } from "./vendoredBoilerplate.ts"

describe("the boilerplate CLI runbooks renders with", () => {
  it("is beside a compiled runbooks, and if it is missing the person reinstalls Runbooks", () => {
    const cli = vendoredBoilerplate("/opt/runbooks/bin/runbooks", "darwin", "/src/runbooks")
    expect(cli.path).toBe("/opt/runbooks/bin/boilerplate")
    expect(cli.whenMissing).toContain("reinstall Runbooks")
    expect(cli.whenMissing).not.toContain("just")
  })

  it("is boilerplate.exe beside a compiled runbooks.exe", () => {
    expect(vendoredBoilerplate("/opt/runbooks/runbooks.exe", "win32", "/src/runbooks").path).toBe(
      "/opt/runbooks/boilerplate.exe",
    )
  })

  it("is the repository's resources/bin when Bun runs main.ts, and if it is missing the developer fetches it", () => {
    const cli = vendoredBoilerplate("/usr/local/bin/bun", "linux", "/src/runbooks")
    expect(cli.path).toBe("/src/runbooks/resources/bin/boilerplate")
    expect(cli.whenMissing).toContain("just fetch-boilerplate")
  })
})

describe("the boilerplate WASM runbooks previews with", () => {
  it("is the wasm folder beside the bin folder a compiled runbooks is in, and if it is missing the person reinstalls Runbooks", () => {
    const wasm = vendoredWasm("/opt/runbooks/resources/bin/runbooks", "/src/runbooks", "/w.ts")
    expect(wasm.folder).toBe("/opt/runbooks/resources/wasm")
    expect(wasm.whenMissing).toContain("reinstall Runbooks")
    expect(wasm.whenMissing).not.toContain("just")
  })

  it("is the repository's resources/wasm when Bun runs main.ts, and if it is missing the developer fetches it", () => {
    const wasm = vendoredWasm("/usr/local/bin/bun", "/src/runbooks", "/w.ts")
    expect(wasm.folder).toBe("/src/runbooks/resources/wasm")
    expect(wasm.whenMissing).toContain("just fetch-boilerplate")
  })
})
