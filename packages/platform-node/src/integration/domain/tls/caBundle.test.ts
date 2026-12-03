/**
 * The CA bundle the app writes while a custom CA is trusted, as the
 * programs a script runs read it: node through NODE_EXTRA_CA_CERTS, curl
 * through CURL_CA_BUNDLE and git through GIT_SSL_CAINFO. Each meets a
 * stand-in on 127.0.0.1 whose leaf only the committed test CA issued: it
 * refuses the stand-in with the variables unset, and reaches it with them
 * set as the app sets them (`caBundleEnv`) to a bundle of the CA as the
 * setting reads it (`parseCustomCa`, `caBundleText`).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { caBundleEnv, caBundleText, parseCustomCa } from "@runbooks/core/domain/system/customCa"
import { serveForge } from "../../../test-utils/TlsStandIn.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../../../testdata/test-fixtures/tls")

/** Every request is answered 404, so a program that got one trusted the stand-in. */
const standIn = serveForge(() => new Response(null, { status: 404 }))

let folder: string
let bundle: string

beforeAll(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-ca-bundle-"))
  const parsed = parseCustomCa(fs.readFileSync(path.join(FIXTURES, "ca.pem")))
  if (!parsed.ok) throw new Error(parsed.error)
  bundle = path.join(folder, "custom-ca-bundle.pem")
  fs.writeFileSync(bundle, caBundleText(parsed.pems))
})

afterAll(() => {
  void standIn.stop()
  fs.rmSync(folder, { recursive: true, force: true })
})

/**
 * A program's environment: PATH, a home of the test's own, no git config
 * or prompt of the machine's, and the bundle's variables as the app sets
 * them, or unset.
 */
const envFor = (withBundle: boolean): Record<string, string> => {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: folder,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  }
  for (const [name, value] of Object.entries(caBundleEnv(withBundle ? bundle : undefined, {})))
    if (value !== undefined) env[name] = value
  return env
}

/** Runs `command` to its end: its exit code and all it printed. */
const run = async (command: ReadonlyArray<string>, withBundle: boolean) => {
  const found = Bun.which(command[0]!)
  if (found === null) throw new Error(`${command[0]} is not on PATH, which the test needs.`)
  const child = Bun.spawn([found, ...command.slice(1)], {
    env: envFor(withBundle),
    cwd: folder,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, output: `${stdout}${stderr}` }
}

describe("a program a script runs, given the app's CA bundle", () => {
  it("is given the bundle through each of the seven variables the app sets", () => {
    // Named here, not read from CA_BUNDLE_ENV_VARS: a name dropped from the
    // list fails this, where the programs below may read another one.
    expect(caBundleEnv(bundle, {})).toEqual({
      NODE_EXTRA_CA_CERTS: bundle,
      SSL_CERT_FILE: bundle,
      GIT_SSL_CAINFO: bundle,
      CURL_CA_BUNDLE: bundle,
      REQUESTS_CA_BUNDLE: bundle,
      AWS_CA_BUNDLE: bundle,
      CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE: bundle,
    })
  })

  it("node, through NODE_EXTRA_CA_CERTS", async () => {
    const script = `fetch(${JSON.stringify(standIn.origin)}).then((r) => console.log("status", r.status), (e) => { console.log("failed", e.cause?.code); process.exit(1) })`
    const refused = await run(["node", "-e", script], false)
    expect(refused.code).not.toBe(0)
    expect(refused.output).toContain("failed")
    expect(await run(["node", "-e", script], true)).toEqual({ code: 0, output: "status 404\n" })
  })

  it("curl, through CURL_CA_BUNDLE", async () => {
    const args = ["curl", "-sS", "-o", os.devNull, "-w", "%{http_code}", standIn.origin]
    expect((await run(args, false)).code).not.toBe(0)
    expect(await run(args, true)).toEqual({ code: 0, output: "404" })
  })

  it("git over HTTPS, through GIT_SSL_CAINFO", async () => {
    const args = ["git", "ls-remote", `${standIn.origin}/repo.git`]
    // OpenSSL's words, then GnuTLS's (Debian and Ubuntu build git with it):
    // "server certificate verification failed" from older git, "SSL
    // certificate verification failed: certificate signer not trusted" from newer.
    const certificateProblem =
      /SSL certificate problem|certificate verify failed|unable to get local issuer|certificate verification failed/i
    const refused = await run(args, false)
    expect(refused.code).not.toBe(0)
    expect(refused.output).toMatch(certificateProblem)
    // Past TLS: the stand-in has no repository, so git says that instead.
    const trusted = await run(args, true)
    expect(trusted.output).not.toMatch(certificateProblem)
    expect(trusted.output).toMatch(/not found|404/)
  })
})
