import { describe, expect, it } from "bun:test"
import { vendoredBoilerplate } from "./vendoredBoilerplate.ts"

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
