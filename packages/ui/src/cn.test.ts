import { describe, expect, it } from "bun:test"
import { cn } from "./cn.ts"

describe("cn", () => {
  it.each([
    ["animate-out", "animate-none"],
    ["animate-none", "animate-out"],
    ["animate-in", "animate-none"],
    ["animate-none", "animate-in"],
    ["animate-in", "animate-out"],
    ["animate-out", "animate-in"],
    ["animate-spin", "animate-out"],
    ["animate-out", "animate-spin"],
    ["data-[state=closed]:animate-out", "data-[state=closed]:animate-none"],
  ])("takes the later of %s and %s", (kit, caller) => {
    expect(cn(kit, caller)).toBe(caller)
  })

  it.each([
    "animate-in data-[state=closed]:animate-out",
    "data-[state=open]:animate-in data-[state=closed]:animate-out",
  ])("keeps two animations that apply at different times: %s", (both) => {
    expect(cn(both)).toBe(both)
  })
})
