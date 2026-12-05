import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// AzureAuth's tenants through the `runbooks test` entry point, as an author
// runs it from source: the real registry, the fake Azure provider
// (RUNBOOKS_FAKE_CREDENTIALS=1), a real bash and the real file system. Only
// PATH comes from this process's environment, with a home and temporary
// folder of its own.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-azure-auth-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

/** `runbooks test` on a runbook folder holding `files`. */
const runbooksTest = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" RUNBOOKS_FAKE_CREDENTIALS=1 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
      "-",
      home,
      MAIN,
      runbook,
      tmp,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr }
}

/** The runbook of the tenants fixture, which the test files below run. */
const RUNBOOK = nodeFs.readFileSync(
  nodePath.join(import.meta.dirname, "testdata/tenants/runbook.mdx"),
  "utf8",
)

/** A test case that expects the last step, billing's, to end as `expectBilling`. */
const TEST_FILE = (expectBilling: string) => `version: 1
settings:
  timeout: 1m
tests:
  - name: tenants
    steps:
      - block: azure
        expect: success
      - block: billing_step
        expect: blocked
      - block: pick
        expect: success
      - block: billing_step
        expect: ${expectBilling}
`

describe("runbooks test, on a runbook that lists tenants", () => {
  it("runs a step for the tenant the sign-in reaches, and ends one for a tenant that wants MFA as blocked, once the step that gives its id has run", () => {
    const { code, out } = runbooksTest("blocked", {
      "runbook.mdx": RUNBOOK,
      "runbook_test.yml": TEST_FILE("blocked"),
    })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it("says which tenant it could not reach, and why, in the step's message", () => {
    const { code, out } = runbooksTest("says-why", {
      "runbook.mdx": RUNBOOK,
      "runbook_test.yml": TEST_FILE("success"),
    })
    expect(code).not.toBe(0)
    expect(out).toContain("azure to reach the billing tenant, which needs MFA")
    expect(out).toContain("sign in to it")
  })
})

describe("runbooks test, on a runbook whose sign-in is a service principal", () => {
  // A service principal has no user to sign in again, so its tenants are not checked, as today's runner left them.
  const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"
  const RUNBOOK = [
    '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="00000000-0000-0000-0000-0000000c0501" subscriptionId="00000000-0000-0000-0000-00000000a001" tenants={[{ role: "landing zone" }, { role: "billing", id: "' +
      FABRIKAM +
      '" }]} />',
    `<Command id="billing_step" envFrom={["azure"]} azureTenants={["billing"]} command='test "$AZURE_TENANT_BILLING" = ${FABRIKAM}' />`,
  ].join("\n\n")
  const TEST_FILE = `version: 1
settings:
  timeout: 1m
tests:
  - name: service principal
    env:
      ARM_CLIENT_SECRET: fake-azure-secret-0001
    steps:
      - block: azure
        expect: success
      - block: billing_step
        expect: success
`

  it("runs a step for a tenant the service principal can't reach, which a user's login would be blocked for", () => {
    const { code, out } = runbooksTest("service-principal", {
      "runbook.mdx": RUNBOOK,
      "runbook_test.yml": TEST_FILE,
    })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })
})
