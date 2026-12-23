import { describe, expect, it } from "bun:test"
import { Effect, Redacted } from "effect"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { type EnvSession, withEnvSession } from "@runbooks/core/test-utils/envSessions"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { asCredential } from "@runbooks/core/test-utils/views"
import { azureAuth } from "./block.ts"
import { AZURE_FAKE, CLIENT_ID, CONTOSO, SECRET } from "./fake.ts"

const RUNBOOK = "/rb/runbook.mdx"
const TENANT = ["AZURE_TENANT_ID", "ARM_TENANT_ID"] as const

interface SignIn {
  readonly method: string
  readonly fields?: Readonly<Record<string, string>>
}

const AZ: SignIn = { method: "cli" }
const PRINCIPAL: SignIn = {
  method: "service_principal",
  fields: { clientId: CLIENT_ID, tenantId: CONTOSO, clientSecret: SECRET },
}

const ready = (rb: EnvSession, block: string) =>
  Effect.gen(function* () {
    const chosen = new Set<string>()
    for (let tries = 0; tries < 500; tries++) {
      const { credential } = asCredential(yield* rb.view(block))
      if (credential?._tag === "Ready") return
      const first = credential?._tag === "ChoosingTarget" ? credential.options[0] : undefined
      if (
        credential?._tag === "ChoosingTarget" &&
        first !== undefined &&
        !chosen.has(credential.level.name)
      ) {
        chosen.add(credential.level.name)
        yield* rb.act(block, { _tag: "ChooseTarget", level: credential.level.name, id: first.id })
      }
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.die("the block was never Ready")
  })

/** The tenant's two names as each run gets them, signed in as each block of `signIns` says. */
const tenants = (
  signIns: Readonly<Record<string, SignIn>>,
  runs: Readonly<Record<string, string>>,
  printed?: Record<string, Readonly<Record<"before" | "after", ReadonlyArray<string>>>>,
) => {
  const runbook = [
    ...Object.keys(signIns).map(
      (id) => `<AzureAuth id="${id}" title="Sign in" detectCredentials={false} />`,
    ),
    ...Object.entries(runs).map(([id, props]) => `<Run id="${id}" command="${id}" ${props} />`),
  ].join("\n\n")
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: { PATH: "/usr/bin:/bin" },
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers: fakeCredentialProviders({ azure: AZURE_FAKE }),
      blocks: { AzureAuth: azureAuth },
    },
    (rb) =>
      Effect.gen(function* () {
        const exported = () =>
          Effect.forEach(Object.keys(runs), (id) =>
            Effect.map(rb.view(id), (view) => {
              const steps = "instruction" in view ? (view.instruction ?? []) : []
              const code = steps.flatMap((step) => (step.kind === "code" ? [step.code] : []))
              const names = Array.from(code.join("\n").matchAll(/^export (\w+)=/gm), (m) => m[1]!)
              return [id, names] as const
            }),
          )
        const before = printed === undefined ? [] : yield* exported()
        for (const [id, { method, fields = {} }] of Object.entries(signIns)) {
          yield* rb.until(id, "SignedOut")
          yield* rb.act(id, {
            _tag: "SignIn",
            method,
            fields: Object.fromEntries(
              Object.entries(fields).map(([name, text]) => [name, Redacted.make(text)]),
            ),
          })
          yield* ready(rb, id)
        }
        const given: Record<string, ReadonlyArray<string | undefined>> = {}
        for (const id of Object.keys(runs)) {
          expect(yield* rb.run(id)).toEqual({ _tag: "Done", outcome: "success" })
          given[id] = TENANT.map((name) => rb.envOf(id)[name])
        }
        if (printed !== undefined) {
          const after = new Map(yield* exported())
          for (const [id, names] of before) printed[id] = { before: names, after: after.get(id)! }
        }
        return given
      }),
  )
}

const EACH_NAME_SET = {
  alone: 'envFrom={["login"]}',
  ...Object.fromEntries(
    TENANT.map((name) => [name, `envFrom={["login"]} env={{ ${name}: "own" }}`]),
  ),
}

describe("the tenant a run's env sets after a sign-in to Azure", () => {
  it("leaves ARM_TENANT_ID out after an az login, which gives none, and sets both where the env names it", async () => {
    const seen = await tenants({ login: AZ }, EACH_NAME_SET)
    const [alone] = seen["alone"]!
    expect(alone).toBeDefined()
    expect(seen).toEqual({
      alone: [alone, undefined],
      AZURE_TENANT_ID: ["own", undefined],
      ARM_TENANT_ID: ["own", "own"],
    })
  })

  it("sets ARM_TENANT_ID too, after an az login, where a block wrote it and the env or a later block sets AZURE_TENANT_ID", async () => {
    const seen = await tenants(
      { login: AZ },
      {
        writer: 'args={["ARM_TENANT_ID=written"]}',
        later: 'args={["AZURE_TENANT_ID=later"]}',
        env: 'envFrom={["login", "writer"]} env={{ AZURE_TENANT_ID: "own" }}',
        block: 'envFrom={["login", "writer", "later"]}',
      },
    )
    expect([seen["env"], seen["block"]]).toEqual([
      ["own", "own"],
      ["later", "later"],
    ])
  })

  it("sets both names, whichever the env names, after a service principal with a client secret, which gives both", async () => {
    const seen = await tenants({ login: PRINCIPAL }, EACH_NAME_SET)
    expect(seen).toEqual({
      alone: [CONTOSO, CONTOSO],
      AZURE_TENANT_ID: ["own", "own"],
      ARM_TENANT_ID: ["own", "own"],
    })
  })

  it("goes by the later of two sign-ins, so an az login after a service principal gets no ARM_TENANT_ID", async () => {
    const both = 'envFrom={["principal", "login"]}'
    const seen = await tenants(
      { principal: PRINCIPAL, login: AZ },
      { alone: both, own: `${both} env={{ AZURE_TENANT_ID: "own" }}` },
    )
    const [alone] = seen["alone"]!
    expect(alone).toBeDefined()
    expect(seen).toEqual({ alone: [alone, undefined], own: ["own", undefined] })
  })
})

describe("the tenant's names in the commands printed for a run's env", () => {
  const [azure, arm] = TENANT
  const BOTH = [azure, arm]

  it("are both printed before an az login, and after it ARM_TENANT_ID only where the env writes it", async () => {
    const printed: Parameters<typeof tenants>[2] = {}
    await tenants({ login: AZ }, EACH_NAME_SET, printed)
    expect(printed).toEqual({
      alone: { before: [], after: [] },
      AZURE_TENANT_ID: { before: BOTH, after: [azure] },
      ARM_TENANT_ID: { before: [arm, azure], after: [arm, azure] },
    })
  })

  it("are both printed after a service principal's sign-in, whichever the env writes", async () => {
    const printed: Parameters<typeof tenants>[2] = {}
    await tenants({ login: PRINCIPAL }, EACH_NAME_SET, printed)
    expect(printed).toEqual({
      alone: { before: [], after: [] },
      AZURE_TENANT_ID: { before: BOTH, after: BOTH },
      ARM_TENANT_ID: { before: [arm, azure], after: [arm, azure] },
    })
  })

  it("are both printed after an az login once a block in envFrom has written ARM_TENANT_ID", async () => {
    const printed: Parameters<typeof tenants>[2] = {}
    await tenants(
      { login: AZ },
      {
        writer: 'args={["ARM_TENANT_ID=written"]}',
        env: 'envFrom={["login", "writer"]} env={{ AZURE_TENANT_ID: "own" }}',
      },
      printed,
    )
    expect(printed["env"]?.after).toEqual(BOTH)
  })
})
