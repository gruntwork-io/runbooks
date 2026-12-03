import { describe, it, expect } from "bun:test"
import { queryOf } from "./AwsSdkClient.ts"

describe("queryOf", () => {
  it("keeps a + as a plus, as the URL that's sent does", () => {
    expect(queryOf(new URL("https://iam.amazonaws.com/?Marker=a+b%2Bc%20d"))).toEqual({
      Marker: "a+b+c d",
    })
  })
  it("lists a repeated name's values", () => {
    expect(queryOf(new URL("https://x.amazonaws.com/?a=1&a=2&b"))).toEqual({ a: ["1", "2"], b: "" })
  })
})
