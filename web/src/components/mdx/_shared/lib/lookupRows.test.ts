import { describe, it, expect } from "vitest"
import { hasLiteralValue } from "./lookupRows"

describe("hasLiteralValue", () => {
  it("refuses a row whose value is a template, so it can't read other inputs at Generate", () => {
    expect(hasLiteralValue({ value: "team@example.com" })).toBe(true)
    expect(hasLiteralValue({ value: 42 })).toBe(true)
    expect(hasLiteralValue({ value: "{{ .DbPassword }}" })).toBe(false)
    expect(hasLiteralValue({ value: "x {{.Secret}} y" })).toBe(false)
  })
})
