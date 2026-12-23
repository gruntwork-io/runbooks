import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { EnvPrefix, trimLikeRust } from "./given.ts"

const RUST_WHITE_SPACE = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
  0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]

describe("trimLikeRust", () => {
  it("lists the code points of Unicode's White_Space property, which Rust's trim removes", () => {
    const unicode = Array.from({ length: 0x10000 }, (_, code) => code).filter((code) =>
      /\p{White_Space}/u.test(String.fromCharCode(code)),
    )
    expect(RUST_WHITE_SPACE).toEqual(unicode)
  })

  it("removes from each end exactly the code points Rust's trim removes, of every one up to U+FFFF", () => {
    const trimmed: Array<number> = []
    for (let code = 0; code <= 0xffff; code++) {
      const c = String.fromCharCode(code)
      if (trimLikeRust(`${c}${c}x${c}`) === "x") trimmed.push(code)
    }
    expect(trimmed).toEqual(RUST_WHITE_SPACE)
  })

  it("keeps what JavaScript's trim removes and Rust's doesn't, and what neither removes", () => {
    for (const kept of [0xfeff, 0x200b, 0x180e, 0x200d].map((code) => String.fromCodePoint(code))) {
      expect(trimLikeRust(`${kept}x${kept}`)).toBe(`${kept}x${kept}`)
    }
  })

  it("keeps white space inside the value", () => {
    const ideographicSpace = String.fromCodePoint(0x3000)
    expect(trimLikeRust(` \u0085a b${ideographicSpace}c\t`)).toBe(`a b${ideographicSpace}c`)
  })
})

describe("EnvPrefix", () => {
  it("takes upper-case letters, digits and _, from a letter to a _, and nothing else", () => {
    const takes = Schema.is(EnvPrefix)
    const tried = ["MYAPP_", "CI_BUILD2_", "MYAPP", "myapp_", "1APP_", "A B_", ""]
    expect<ReadonlyArray<string>>(tried.filter((prefix) => takes(prefix))).toEqual([
      "MYAPP_",
      "CI_BUILD2_",
    ])
  })
})
