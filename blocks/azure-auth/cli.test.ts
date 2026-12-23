import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-azure-auth-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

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

const RUNBOOK = nodeFs.readFileSync(
  nodePath.join(import.meta.dirname, "testdata/tenants/runbook.mdx"),
  "utf8",
)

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
  const fixture = (file: string) =>
    nodeFs.readFileSync(
      nodePath.join(import.meta.dirname, "testdata/service-principal-tenants", file),
      "utf8",
    )

  it("runs a step for a tenant the service principal can't reach, which a user's login would be blocked for", () => {
    const { code, out } = runbooksTest("service-principal", {
      "runbook.mdx": fixture("runbook.mdx"),
      "runbook_test.yml": `version: 1
settings:
  use_temp_working_dir: true
  timeout: 1m
tests:
  - name: a service principal's tenants are not checked
    env:
      ARM_CLIENT_ID: 00000000-0000-0000-0000-0000000a9901
      ARM_TENANT_ID: 00000000-0000-0000-0000-0000000c0501
      ARM_CLIENT_SECRET: fake-azure-secret-0001
    steps:
      - block: azure
        expect: success
      - block: billing_step
        expect: success
`,
    })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  const LATER = RUNBOOK.replace('detectCredentials={["cli"]}', 'detectCredentials={["env"]}')

  it.each([
    [
      "holds a step for a tenant whose ID an earlier step gives until that step has run",
      LATER,
      "success",
    ],
    [
      "holds a step for a tenant whose ID is none",
      LATER.replace(/BillingTenantId=[0-9a-f-]+/, "BillingTenantId=not a tenant"),
      "blocked",
    ],
  ])("%s", (title, runbook, then) => {
    const { code, out } = runbooksTest(title.replaceAll(" ", "-"), {
      "runbook.mdx": runbook,
      "runbook_test.yml": TEST_FILE(then).replace(
        "    steps:",
        "    env:\n      ARM_CLIENT_ID: 00000000-0000-0000-0000-0000000a9901\n      ARM_TENANT_ID: 00000000-0000-0000-0000-0000000c0501\n      ARM_CLIENT_SECRET: fake-azure-secret-0001\n    steps:",
      ),
    })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it.each([
    ["for another tenant, whose own ID is known", LATER, ["landing"]],
    [
      "for an optional tenant, once its ID is given empty",
      LATER.replace(/BillingTenantId=[0-9a-f-]+/, "BillingTenantId=").replace(
        "= 00000000-0000-0000-0000-0000000fab01",
        '= ""',
      ),
      ["pick", "billing_step"],
    ],
  ])("doesn't hold a step %s", (title, runbook, blocks) => {
    const steps = ["azure", ...blocks].map((block) => `      - block: ${block}\n`).join("")
    const { code, out } = runbooksTest(title.replaceAll(/[ ,]+/g, "-"), {
      "runbook.mdx": runbook,
      "runbook_test.yml": `version: 1
settings:
  timeout: 1m
tests:
  - name: not held
    env:
      ARM_CLIENT_ID: 00000000-0000-0000-0000-0000000a9901
      ARM_TENANT_ID: 00000000-0000-0000-0000-0000000c0501
      ARM_CLIENT_SECRET: fake-azure-secret-0001
    steps:
${steps}`,
    })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })
})
