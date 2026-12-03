import { describe, it, expect } from "bun:test"
import { shapeRequest } from "./shape.ts"
import type { HttpRequest } from "../../services/HttpRequest.ts"

const refusalOf = (request: unknown): string => {
  const result = shapeRequest(request as HttpRequest, ["content-type"])
  if (!("refused" in result)) throw new Error(`expected a refusal, got ${JSON.stringify(result)}`)
  return result.refused
}

describe("shapeRequest", () => {
  it("refuses a malformed request from the renderer rather than crash on it", () => {
    expect(refusalOf(null)).toBe("The request has no URL.")
    expect(refusalOf({ method: "GET", headers: {} })).toBe("The request has no URL.")
    expect(refusalOf({ method: "GET", url: "https://a.example/" })).toContain("headers")
    expect(
      refusalOf({ method: "GET", url: "https://a.example/", headers: { "content-type": 1 } }),
    ).toContain("headers")
    expect(
      refusalOf({ method: "POST", url: "https://a.example/", headers: {}, body: { a: 1 } }),
    ).toBe("The request's body must be text.")
  })

  it("lowercases the header names it allows", () => {
    const result = shapeRequest(
      { method: "GET", url: "https://a.example/", headers: { "Content-Type": "text/plain" } },
      ["content-type"],
    )
    expect(result).toMatchObject({ request: { headers: { "content-type": "text/plain" } } })
  })
})
