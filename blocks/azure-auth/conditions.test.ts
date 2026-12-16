import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { ReachRow } from "@runbooks/core/credential/lifecycle"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { serveEngine } from "@runbooks/core/handlers"
import type { EngineClient } from "@runbooks/core/protocol"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { once, openTrusted, type TrustedSession } from "@runbooks/core/test-utils/credentialSession"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { azureTenantsNeeds, azureTenantsProp } from "@runbooks/core/domain/exec/scriptTask"
import { asCredential, asTask, viewWhen } from "@runbooks/core/test-utils/views"
import { azureAuth } from "./block.ts"
import { AZURE_FAKE, CONTOSO, FABRIKAM } from "./fake.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const pick = defineTask({
  name: "Pick",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ value: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ Id: { sensitive: false } }),
  run: (p) => Stream.make({ _tag: "Output", key: "Id", value: p.value } as const),
  instruction: () => [],
})

const needy = defineTask({
  name: "Needy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ ...azureTenantsProp }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
  reaches: azureTenantsNeeds,
})

const trusted = <A>(
  runbook: string,
  use: (s: TrustedSession) => Effect.Effect<A, unknown>,
  boilerplate: Layer.Layer<BoilerplateRenderer> = makeTestBoilerplate(),
  formValues: "live" | "afterSubmit" = "afterSubmit",
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* use(yield* openTrusted(RUNBOOK))
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, AzureAuth: azureAuth, Pick: pick, Needy: needy },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
            formValues,
          }),
        ),
        Effect.provide(fakeCredentialProviders({ azure: AZURE_FAKE })),
        Effect.provide(testSettingsStore()),
        Effect.provide(boilerplate),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])),
        ),
      ),
    ),
  )

const act = (s: TrustedSession, action: Parameters<EngineClient["ActOnCredential"]>[0]["action"]) =>
  s.client.ActOnCredential({ session: s.session, block: blockId("azure"), action })

const choose = (s: TrustedSession, level: string, id: string | null) =>
  Effect.gen(function* () {
    yield* viewWhen(
      s,
      "azure",
      asCredential,
      (view) => view.credential?._tag === "ChoosingTarget" && view.credential.level.name === level,
    )
    yield* act(s, { _tag: "ChooseTarget", level, id })
  })

const signedInAtContoso = (s: TrustedSession) =>
  Effect.gen(function* () {
    yield* once(s, "azure", "SignedOut")
    yield* act(s, { _tag: "SignIn", method: "cli", fields: {} })
    yield* choose(s, "tenant", CONTOSO)
    yield* choose(s, "subscription", null)
    yield* once(s, "azure", "Ready")
  })

const rowsWhen = (s: TrustedSession, until: (rows: ReadonlyArray<ReachRow>) => boolean) =>
  Effect.map(
    viewWhen(
      s,
      "azure",
      asCredential,
      (view) =>
        view.credential?._tag === "Ready" &&
        view.credential.reach !== undefined &&
        until(view.credential.reach),
    ),
    (view) => (view.credential?._tag === "Ready" ? (view.credential.reach ?? []) : []),
  )

describe("AzureAuth's tenant role ids that read a map field's key", () => {
  const FALLBACK = `{{ if .inputs.tags.tenant }}{{ .inputs.tags.tenant }}{{ else }}${FABRIKAM}{{ end }}`
  const runbook = [
    '<Form id="cfg">\n```yaml\n- name: tags\n  type: map\n  default: {}\n```\n</Form>',
    `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} inputsId="cfg" tenants={[{ role: "billing", id: ${JSON.stringify(FALLBACK)} }, { role: "plain", id: "{{ .inputs.tags.tenant }}", optional: true }]} />`,
  ].join("\n\n")

  it("reaches the fallback for a key the field lacks, where a plain read of it still waits, and reads the key once it is set", async () => {
    const seen = await trusted(runbook, (s) =>
      Effect.gen(function* () {
        yield* signedInAtContoso(s)
        const before = yield* rowsWhen(s, (rows) => rows[0]?.status === "needsMfa")
        yield* s.client.SetValues({
          session: s.session,
          block: blockId("cfg"),
          values: { tags: { tenant: CONTOSO } },
        })
        yield* s.client.RunBlock({ session: s.session, block: blockId("cfg") })
        const after = yield* rowsWhen(
          s,
          (rows) => rows[0]?.id === CONTOSO && rows[1]?.id === CONTOSO,
        )
        return { before, after }
      }),
    )
    expect(seen.before.map((row) => [row.role, row.id, row.status])).toEqual([
      ["billing", FABRIKAM, "needsMfa"],
      ["plain", undefined, "pending"],
    ])
    expect(seen.before[1]?.pendingOn).toBeUndefined()
    expect(seen.after.map((row) => [row.role, row.id])).toEqual([
      ["billing", CONTOSO],
      ["plain", CONTOSO],
    ])
  })
})

describe("AzureAuth's tenant role id that reads a key of a sensitive map field", () => {
  const FALLBACK = `{{ if .inputs.secrets.tenant }}{{ .inputs.secrets.tenant }}{{ else }}${FABRIKAM}{{ end }}`
  const runbook = [
    '<Form id="cfg">\n```yaml\n- name: secrets\n  type: map\n  sensitive: true\n  default: {}\n```\n</Form>',
    `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} inputsId="cfg" tenants={[{ role: "billing", id: ${JSON.stringify(FALLBACK)} }]} />`,
  ].join("\n\n")

  it("is checked at the fallback, and shown as <redacted>, as a value of a sensitive field is, though the key is not set", async () => {
    const rows = await trusted(runbook, (s) =>
      Effect.gen(function* () {
        yield* signedInAtContoso(s)
        return yield* rowsWhen(s, (all) => all[0]?.status === "needsMfa")
      }),
    )
    expect(rows.map((row) => [row.role, row.id, row.status])).toEqual([
      ["billing", "<redacted>", "needsMfa"],
    ])
    expect(JSON.stringify(rows)).not.toContain(FABRIKAM)
  })
})

describe("a task that needs a tenant role whose id reads an input, with the sign-in Ready", () => {
  const runbookWith = (id: string, form: string) =>
    [
      `<Pick id="pick" value="${CONTOSO}" />`,
      form,
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} inputsId="cfg" tenants={[{ role: "billing", id: ${JSON.stringify(id)} }]} />`,
      '<Needy id="needy" envFrom={["azure"]} azureTenants={["billing"]} />',
    ].join("\n\n")
  const statusOfNeedy = (s: TrustedSession) =>
    Effect.map(
      viewWhen(s, "needy", asTask, () => true),
      (view) => view.status,
    )

  it("is still a tenant it can't reach for an input no form has", async () => {
    const status = await trusted(
      runbookWith(
        "{{ if .inputs.nobody }}a{{ else }}b{{ end }}",
        '<Form id="cfg">\n```yaml\n- name: where\n  type: string\n  default: x\n```\n</Form>',
      ),
      (s) =>
        Effect.gen(function* () {
          yield* signedInAtContoso(s)
          return yield* statusOfNeedy(s)
        }),
    )
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "billing" }],
    })
  })
})

describe("a task that needs a tenant role whose id reads a field that is rendering", () => {
  const FORM = [
    '<Form id="cfg">',
    "```yaml",
    "- name: Name",
    "  type: string",
    "  default: web",
    "- name: Label",
    "  type: string",
    '  default: "{{ .Name | upper }}"',
    "```",
    "</Form>",
  ].join("\n")
  const runbook = [
    FORM,
    `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} inputsId="cfg" tenants={[{ role: "billing", id: ${JSON.stringify(`{{ if .inputs.Label }}${CONTOSO}{{ else }}${FABRIKAM}{{ end }}`)} }]} />`,
    '<Needy id="needy" envFrom={["azure"]} azureTenants={["billing"]} />',
  ].join("\n\n")

  const gated = () => {
    const gate: { current: Deferred.Deferred<void> } = { current: Deferred.makeUnsafe<void>() }
    Deferred.doneUnsafe(gate.current, Effect.void)
    const layer = Layer.succeed(BoilerplateRenderer, {
      renderFile: () => Effect.die("a value renders within its bounds"),
      renderFileStrict: () => Effect.die("a value renders within its bounds"),
      renderPreview: (template, variables) =>
        Effect.gen(function* () {
          yield* Deferred.await(gate.current)
          const text = String(variables["Name"]).toUpperCase()
          return {
            text: template === "{{ .Name | upper }}" ? text : template,
            length: text.length,
          }
        }),
      renderTemplate: () => Effect.die("a value renders no folder"),
    })
    return { gate, layer }
  }

  it("waits for the sign-in, not a tenant it can't reach, while the field renders, and is idle with the sign-in Ready once it is rendered", async () => {
    const { gate, layer } = gated()
    const seen = await trusted(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* signedInAtContoso(s)
          const settled = yield* viewWhen(s, "needy", asTask, (view) => view.status._tag === "Idle")
          gate.current = yield* Deferred.make<void>()
          const setting = yield* Effect.forkChild(
            s.client.SetValues({
              session: s.session,
              block: blockId("cfg"),
              values: { Name: "edge" },
            }),
          )
          const waiting = yield* viewWhen(
            s,
            "needy",
            asTask,
            (view) => view.status._tag === "Blocked",
          )
          yield* Deferred.succeed(gate.current, undefined)
          yield* Fiber.join(setting)
          yield* once(s, "azure", "Ready")
          const rendered = yield* viewWhen(
            s,
            "needy",
            asTask,
            (view) => view.status._tag === "Idle",
          )
          return { settled: settled.status, waiting: waiting.status, rendered: rendered.status }
        }),
      layer,
      "live",
    )
    expect(seen).toEqual({
      settled: { _tag: "Idle" },
      waiting: {
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: blockId("azure"), capability: "env" }],
      },
      rendered: { _tag: "Idle" },
    })
  })
})
