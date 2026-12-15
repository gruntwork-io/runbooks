import { describe, it, expect } from "bun:test"
import { scriptExtension } from "./script.ts"

describe("scriptExtension", () => {
  it("gives PowerShell a .ps1 file, which pwsh -File and powershell -File require", () => {
    expect(scriptExtension("pwsh")).toBe(".ps1")
    expect(scriptExtension("powershell")).toBe(".ps1")
    expect(scriptExtension("pwsh.exe")).toBe(".ps1")
    expect(scriptExtension("C:/Program Files/PowerShell/7/pwsh.exe")).toBe(".ps1")
    expect(scriptExtension("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe(".ps1")
    expect(scriptExtension("PWSH.EXE")).toBe(".ps1")
  })

  it("leaves other interpreters' script files without an extension", () => {
    expect(scriptExtension("bash")).toBe("")
    expect(scriptExtension("python3")).toBe("")
  })
})
