// The auth specs' secret check (e2e/secrets.ts). The e2e specs run only in
// CI's E2E job, and unit tests skip e2e/, so its own tests are here.
import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { filesHolding, secretsIn } from "../../e2e/secrets.ts"

const SECRET = "fake-aws-secret-0001"
/** A secret with every character URL and JSON escape. */
const ODD = 'a/b"c d\\e+f\n'

/** `secret` base64-encoded after `prefix` and before more of a value, as a store keeps it. */
const base64After = (prefix: string, secret: string) =>
  Buffer.from(`${prefix}${secret}"}`, "utf8").toString("base64")

describe("the auth specs' secret check", () => {
  it("finds a secret as typed", () => {
    expect(secretsIn(`token=${SECRET};`, [SECRET])).toHaveLength(1)
  })

  it("finds a secret in base64, wherever in the encoded bytes it starts, with more after it", () => {
    for (const prefix of ["", "x", "xy", "xyz", '{"key":"'])
      expect({
        prefix,
        found: secretsIn(`"${base64After(prefix, SECRET)}"`, [SECRET]).length,
      }).toEqual({
        prefix,
        found: 1,
      })
  })

  it("finds a secret in hex, either case", () => {
    const hex = Buffer.from(SECRET, "utf8").toString("hex")
    expect(secretsIn(`0x${hex}`, [SECRET])).toHaveLength(1)
    expect(secretsIn(hex.toUpperCase(), [SECRET])).toHaveLength(1)
  })

  it("finds a secret URL-escaped or JSON-escaped", () => {
    expect(secretsIn(`?k=${encodeURIComponent(ODD)}&x=1`, [ODD])).toHaveLength(1)
    expect(secretsIn(JSON.stringify({ k: ODD }), [ODD])).toHaveLength(1)
  })

  it("finds nothing in text without the secret, in any of its forms", () => {
    expect(
      secretsIn(
        `${base64After("", "fake-gcp-secret-0001")} ${Buffer.from("other", "utf8").toString("hex")}`,
        [SECRET],
      ),
    ).toEqual([])
  })

  describe("in a folder", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "auth-secrets-"))
    afterAll(() => rmSync(folder, { recursive: true, force: true }))
    const write = (file: string, bytes: Buffer | string) => {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true })
      writeFileSync(path.join(folder, file), bytes)
    }

    it("finds the files that hold a secret in any form, UTF-8 or UTF-16, and only those", () => {
      write("plain.txt", `x${SECRET}x`)
      write("wide.bin", Buffer.from(`x${SECRET}x`, "utf16le"))
      write("store/base64.json", JSON.stringify({ v: base64After("ab", SECRET) }))
      write("store/hex-wide.bin", Buffer.from(Buffer.from(SECRET).toString("hex"), "utf16le"))
      write("store/url.log", `GET /?k=${encodeURIComponent(ODD)}`)
      write("clean.txt", "nothing here")
      expect([...filesHolding(folder, [SECRET, ODD])].sort()).toEqual(
        [
          "plain.txt",
          "wide.bin",
          "store/base64.json",
          "store/hex-wide.bin",
          "store/url.log",
        ].sort(),
      )
    })

    it("throws for a folder with no file, so an empty or wrong folder is not a pass", () => {
      const empty = mkdtempSync(path.join(tmpdir(), "auth-secrets-empty-"))
      try {
        expect(() => filesHolding(empty, [SECRET])).toThrow("holds no file")
      } finally {
        rmSync(empty, { recursive: true, force: true })
      }
    })
  })
})
