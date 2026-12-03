import { describe, it, expect } from "vitest"
import { instructionCommands } from "../TerragruntApplyInstruction"

describe("instructionCommands", () => {
  it("plans and applies a unit in its folder", () => {
    expect(instructionCommands({ path: "{{ .outputs.group.CODE_PATH }}" })).toEqual([
      "cd {{ .outputs.group.CODE_PATH }}",
      "terragrunt plan",
      "terragrunt apply",
    ])
  })

  it("generates a stack, then runs one of its units where Terragrunt put it", () => {
    expect(instructionCommands({ stack: "stacks/platform", unit: "account/budget" })).toEqual([
      "cd stacks/platform",
      "terragrunt stack generate",
      "cd .terragrunt-stack/account/.terragrunt-stack/budget",
      "terragrunt plan",
      "terragrunt apply",
    ])
  })

  it("runs every unit of a stack", () => {
    expect(instructionCommands({ stack: "stacks/platform" })).toEqual([
      "cd stacks/platform",
      "terragrunt stack run plan",
      "terragrunt stack run apply",
    ])
  })
})
