import { getCACertificates } from "node:tls"
import { readFromMain } from "./main-process.ts"
import { expect, test } from "./fixtures.ts"

test("trusts Node's own roots and the OS trust store from start, and finds certificates in the store where this machine's Node does", async ({
  launch,
}) => {
  const found = getCACertificates("system").length
  // On CI the ubuntu runner's store holds certificates: none found would make the assertions below say nothing.
  if (process.env.CI) expect(found, "the certificates Node finds in CI's store").toBeGreaterThan(0)
  const { app } = await launch()
  const main = await readFromMain(
    app,
    () => {
      const tls = process.getBuiltinModule("node:tls")
      const { X509Certificate } = process.getBuiltinModule("node:crypto")
      // Node encodes a certificate it installs anew, so each is known by its fingerprint.
      const fingerprint = (pem: string) => new X509Certificate(pem).fingerprint256
      const trusted = new Set(tls.getCACertificates("default").map(fingerprint))
      const untrusted = (pems: string[]) => pems.filter((pem) => !trusted.has(fingerprint(pem)))
      const system = tls.getCACertificates("system")
      return {
        system: system.length,
        untrusted: {
          system: untrusted(system).length,
          bundled: untrusted(tls.getCACertificates("bundled")).length,
        },
      }
    },
    undefined,
  )
  expect(main.system).toBeGreaterThanOrEqual(Math.min(found, 1))
  expect(main.untrusted).toEqual({ system: 0, bundled: 0 })
})
