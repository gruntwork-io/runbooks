import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { configErrors } from "../test-utils/configErrors.ts"
import { TOY_REGISTRY, type ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { parseRunbook } from "./parse.ts"

const registry = {
  ...TOY_REGISTRY,
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    suggests: () => ({
      lists: { account: { from: "targets" as const, current: { id: "account" } } },
    }),
  },
}

const PREFILL = { suggest: { provider: "cloud", list: "account", value: "id", prefill: "current" } }

const page = (field: object, login = "") => {
  const fields = JSON.stringify([{ name: "Account", type: "string", ...field }])
  return parseRunbook(
    `<CloudLogin id="Cloud" detect={false} ${login} />\n\n<Form id="form" suggestFrom={["Cloud"]}>\n\n\`\`\`yaml\n${fields}\n\`\`\`\n\n</Form>\n`,
    registry,
    { file: "runbook.mdx", appVersion: "0.36.0" },
  )
}

const waitsIn = (result: ReturnType<typeof page>) =>
  result._tag === "Parsed"
    ? result.document.edges.map(({ from, to, source, filledIn }) => ({
        from,
        to,
        source,
        filledIn,
      }))
    : undefined

describe("a field that starts with the sign-in's current item", () => {
  it("adds nothing to what the form waits for, and takes nothing from it", () => {
    const reads = { description: "{{ .outputs.Cloud.account }}" }
    const waits = waitsIn(page(reads))
    expect(waits).toHaveLength(1)
    expect(waitsIn(page({ ...PREFILL, ...reads }))).toEqual(waits)
    expect(waitsIn(page(PREFILL))).toEqual([])
  })

  it("leaves a read of the same output as one a person can type in place of", () => {
    const task = (fields: ReadonlyArray<object>) =>
      waitsIn(
        parseRunbook(
          `<CloudLogin id="Cloud" detect={false} />\n\n<Run id="go" command="x" suggestFrom="Cloud" env={{ ACCOUNT: "{{ .outputs.Cloud.account }}" }} />\n`,
          {
            ...registry,
            Run: {
              ...TOY_REGISTRY.Run,
              fields: () => Effect.succeed(toyFormSpec(fields as ReadonlyArray<ToyField>)),
              ignoredSettings: () => [],
            },
          },
          { file: "runbook.mdx", appVersion: "0.36.0" },
        ),
      )
    const waits = task([])
    expect(waits).toMatchObject([{ filledIn: true }])
    expect(task([{ name: "Account", type: "string", ...PREFILL }])).toEqual(waits)
  })

  it("is refused where the sign-in reads the same form, since each would wait for the other", () => {
    const [error, ...others] = configErrors(page(PREFILL, 'inputsId="form"'))
    expect(others).toEqual([])
    expect(error).toMatchObject({ code: "cycle" })
    expect(error?.message).toContain("Cloud → form → Cloud")
  })
})
