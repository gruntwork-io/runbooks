import { describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

const TLS = path.resolve(import.meta.dir, "../../testdata/test-fixtures/tls")
const FIFTY_YEARS_MS = 50 * 365 * 24 * 60 * 60 * 1000

describe("the committed TLS fixture certificates", () => {
  const certificates = readdirSync(TLS).filter(
    (name) => name.endsWith("cert.pem") || name === "ca.pem",
  )

  it("are found", () => {
    expect(certificates.sort()).toEqual(["ca.pem", "localhost-cert.pem"])
  })

  it.each(certificates)(
    "%s expires more than 50 years from now, so it never rots in CI",
    (name) => {
      const { validToDate } = new X509Certificate(readFileSync(path.join(TLS, name)))
      expect(validToDate.getTime() - Date.now()).toBeGreaterThan(FIFTY_YEARS_MS)
    },
  )
})
