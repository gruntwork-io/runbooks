/**
 * Main's trust of the OS trust store: from start, main trusts Node's own
 * roots and the certificates in the store (packages/app-main/src/system/
 * trust.ts), for GitAuth's checks and every other connection main makes.
 *
 * A canary, as the old app's electron/e2e/vcs-auth.spec.ts had: Electron's
 * reader finds certificates in the store wherever this machine's Node
 * does, so an Electron whose reader finds none fails here first. A macOS
 * keychain that holds no certificate of its own reads none in both.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import { getCACertificates } from "node:tls"
import { readFromMain } from "../electron/e2e/main-process.ts"
import { expect, test } from "./fixtures.ts"

test("trusts Node's own roots and the OS trust store from start, and finds certificates in the store where this machine's Node does", async ({
  launch,
}) => {
  // What this machine's Node finds in the store: Playwright runs the test in Node.
  const found = getCACertificates("system").length
  // GitHub Actions sets CI, and its ubuntu runner's store (/etc/ssl/certs) holds certificates:
  // there, none found would make the assertions below say nothing.
  if (process.env.CI) expect(found, "the certificates Node finds in CI's store").toBeGreaterThan(0)
  // This process's environment, so the app looks for the store where Node does.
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
  // Electron's reader finds certificates whenever Node's does.
  expect(main.system).toBeGreaterThanOrEqual(Math.min(found, 1))
  expect(main.untrusted).toEqual({ system: 0, bundled: 0 })
})
