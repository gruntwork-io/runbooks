import { describe, it, expect } from "vitest"
import {
  buildRenderVariables,
  buildTemplatePayload,
  flattenBlockOutputs,
  computeUnmetInputDependencies,
  inputsThatMayBeEmpty,
  computeUnmetOutputDependencies,
  extractInputValueReferences,
  maskTemplateOutputs,
  resolveTemplateReferences,
  resolveTemplateValue,
  resolveValueReferences,
  revealTemplateOutputs,
  type TemplateOutputs,
} from "./templateUtils"
import { sensitiveOutput } from "./outputValues"
import type { TemplateContext } from "./templateUtils"
import { extractTemplateDependenciesFromString } from "./extractTemplateDependencies"
import type { BlockOutputs } from "@/contexts/RunbookContext"

describe("buildRenderVariables", () => {
  it("should wrap user variables under inputs key", () => {
    const result = buildRenderVariables({ AWSAccounts: "{}", Region: "us-west-2" }, {})
    expect(result).toHaveProperty("inputs")
    expect(result.inputs).toEqual({ AWSAccounts: "{}", Region: "us-west-2" })
  })

  it("should include outputs at the top level", () => {
    const outputs = { create_account: { account_id: "123" } }
    const result = buildRenderVariables({ Name: "test" }, outputs)
    expect(result.outputs).toEqual(outputs)
  })

  it("should not spread user variables at the root level", () => {
    const result = buildRenderVariables({ Name: "test", Region: "us-west-2" }, {})
    expect(result).not.toHaveProperty("Name")
    expect(result).not.toHaveProperty("Region")
    expect(Object.keys(result).sort()).toEqual(["inputs", "outputs"])
  })
})

describe("flattenBlockOutputs", () => {
  it("should return empty object for empty input", () => {
    expect(flattenBlockOutputs({})).toEqual({})
  })

  it("should strip the .values wrapper from block outputs", () => {
    const allOutputs: Record<string, BlockOutputs> = {
      create_account: {
        values: { account_id: "123", role_arn: "arn:aws:iam::123:role/Admin" },
        timestamp: "2024-01-01T00:00:00Z",
      },
      deploy: {
        values: { status: "success" },
        timestamp: "2024-01-01T00:01:00Z",
      },
    }

    expect(flattenBlockOutputs(allOutputs)).toEqual({
      create_account: { account_id: "123", role_arn: "arn:aws:iam::123:role/Admin" },
      deploy: { status: "success" },
    })
  })
})

// A render sends plain strings over IPC, so each one chooses what a sensitive
// output renders as: its real value when the result is run or written to a
// file, <redacted> when it's only shown.
describe("sensitive outputs in a render", () => {
  const outputs: TemplateOutputs = {
    mint: { user: "alice", token: sensitiveOutput("s3cr3t") },
    other: { region: "us-west-2" },
  }

  it("revealTemplateOutputs gives every output its real value", () => {
    expect(revealTemplateOutputs(outputs)).toEqual({
      mint: { user: "alice", token: "s3cr3t" },
      other: { region: "us-west-2" },
    })
  })

  it("maskTemplateOutputs shows a sensitive output as <redacted>", () => {
    expect(maskTemplateOutputs(outputs)).toEqual({
      mint: { user: "alice", token: "<redacted>" },
      other: { region: "us-west-2" },
    })
  })

  it("the template engine gets the real value from a revealed payload", () => {
    const payload = buildTemplatePayload({ inputs: {}, outputs: revealTemplateOutputs(outputs) })
    const sent = structuredClone(payload)
    expect(sent.find((v) => v.name === "outputs")?.value).toEqual({
      mint: { user: "alice", token: "s3cr3t" },
      other: { region: "us-west-2" },
    })
    expect(buildRenderVariables({}, revealTemplateOutputs(outputs)).outputs).toEqual({
      mint: { user: "alice", token: "s3cr3t" },
      other: { region: "us-west-2" },
    })
  })
})

describe("computeUnmetInputDependencies", () => {
  it("should return empty array when no deps", () => {
    expect(computeUnmetInputDependencies([], {})).toEqual([])
  })

  it("should return all deps when inputs are empty", () => {
    expect(computeUnmetInputDependencies(["region", "env"], {})).toEqual(["region", "env"])
  })

  it("should return only missing deps", () => {
    expect(computeUnmetInputDependencies(["region", "env"], { region: "us-west-2" })).toEqual([
      "env",
    ])
  })

  it("should return empty array when all deps satisfied", () => {
    expect(computeUnmetInputDependencies(["region"], { region: "us-west-2" })).toEqual([])
  })

  it("should treat null, undefined, and empty string as unmet", () => {
    expect(
      computeUnmetInputDependencies(["a", "b", "c"], { a: null, b: undefined, c: "" }),
    ).toEqual(["a", "b", "c"])
  })

  it("lets an input in mayBeEmpty be an empty string, but not missing", () => {
    expect(
      computeUnmetInputDependencies(["a", "b", "c"], { a: "", b: "" }, new Set(["a", "c"])),
    ).toEqual(["b", "c"])
  })

  it("should treat 0 and false as valid values", () => {
    expect(
      computeUnmetInputDependencies(["count", "enabled"], { count: 0, enabled: false }),
    ).toEqual([])
  })

  it("should treat inherited or built-in members on a nested path as unmet", () => {
    expect(
      computeUnmetInputDependencies(["tags.constructor", "list.length", "tags.env"], {
        tags: { env: "prod" },
        list: ["a"],
      }),
    ).toEqual(["tags.constructor", "list.length"])
  })
})

describe("resolveTemplateValue", () => {
  const ctx: TemplateContext = {
    inputs: { region: "us-gov-west-1", port: 443, tags: { env: "prod" }, empty: "" },
    outputs: {
      create_account: { account_id: "222222222222", url: sensitiveOutput("https://s3cr3t") },
    },
  }

  it("leaves text without references as it is", () => {
    expect(resolveTemplateValue("us-east-1", ctx)).toBe("us-east-1")
  })

  it("resolves inputs and outputs, revealing a sensitive output", () => {
    expect(resolveTemplateValue("{{ .inputs.region }}", ctx)).toBe("us-gov-west-1")
    expect(resolveTemplateValue("{{ .inputs.port }}", ctx)).toBe("443")
    expect(resolveTemplateValue("{{ .inputs.tags.env }}", ctx)).toBe("prod")
    expect(resolveTemplateValue("{{ .inputs.empty }}", ctx)).toBe("")
    expect(resolveTemplateValue("{{.outputs.create_account.account_id}}", ctx)).toBe("222222222222")
    expect(resolveTemplateValue("{{ .outputs.create_account.url }}/start", ctx)).toBe(
      "https://s3cr3t/start",
    )
  })

  it("can't resolve a missing value, a whole Map input, a pipe or template logic", () => {
    expect(resolveTemplateValue("{{ .inputs.missing }}", ctx)).toBeUndefined()
    expect(resolveTemplateValue("{{ .outputs.create_account.missing }}", ctx)).toBeUndefined()
    expect(resolveTemplateValue("{{ .inputs.tags }}", ctx)).toBeUndefined()
    expect(resolveTemplateValue("{{ .inputs.region | upper }}", ctx)).toBeUndefined()
    expect(resolveTemplateValue("{{ if .inputs.region }}x{{ end }}", ctx)).toBeUndefined()
  })
})

describe("resolveTemplateReferences", () => {
  const ctx = {
    inputs: { region: "us-west-2", env: "prod", name: "my-app" },
    outputs: {
      create_account: { account_id: "123456789012", role_arn: "arn:aws:iam::123:role/Admin" },
      deploy: { status: "success" },
    },
  }

  it("should return empty/null-ish text unchanged", () => {
    expect(resolveTemplateReferences("", ctx)).toBe("")
    // Untyped callers can pass null or undefined; the casts get them past the string type.
    expect(resolveTemplateReferences(null as unknown as string, ctx)).toBe(null)
    expect(resolveTemplateReferences(undefined as unknown as string, ctx)).toBe(undefined)
  })

  it("should return text without templates unchanged", () => {
    expect(resolveTemplateReferences("plain text", ctx)).toBe("plain text")
  })

  it("should resolve input references", () => {
    expect(resolveTemplateReferences("{{ .inputs.region }}", ctx)).toBe("us-west-2")
  })

  // Its results are titles, descriptions, form fields and PR text
  it("should resolve a sensitive output to <redacted>, never its value", () => {
    const withSecret = {
      ...ctx,
      outputs: { ...ctx.outputs, mint: { token: sensitiveOutput("s3cr3t") } },
    }
    expect(resolveTemplateReferences("token: {{ .outputs.mint.token }}", withSecret)).toBe(
      "token: <redacted>",
    )
  })

  it("should resolve output references", () => {
    expect(resolveTemplateReferences("{{ .outputs.create_account.account_id }}", ctx)).toBe(
      "123456789012",
    )
  })

  it("should resolve output references with hyphenated block IDs", () => {
    expect(resolveTemplateReferences("{{ .outputs.create-account.account_id }}", ctx)).toBe(
      "123456789012",
    )
  })

  it("should resolve mixed references in a string", () => {
    expect(
      resolveTemplateReferences(
        "deploy --region {{ .inputs.region }} --account {{ .outputs.create_account.account_id }}",
        ctx,
      ),
    ).toBe("deploy --region us-west-2 --account 123456789012")
  })

  it("should handle whitespace trimming markers", () => {
    expect(resolveTemplateReferences("{{- .inputs.region -}}", ctx)).toBe("us-west-2")
  })

  it("should handle pipe functions (strips them, resolves base value)", () => {
    expect(resolveTemplateReferences("{{ .inputs.region | upper }}", ctx)).toBe("us-west-2")
  })

  it("should resolve dotted input paths through nested objects", () => {
    const nestedCtx: TemplateContext = {
      inputs: { tags: { env: "prod" }, _module: { source: "git::x" } },
      outputs: {},
    }
    expect(resolveTemplateReferences("{{ .inputs.tags.env }}", nestedCtx)).toBe("prod")
    expect(resolveTemplateReferences("{{ .inputs._module.source }}", nestedCtx)).toBe("git::x")
    expect(resolveTemplateReferences("{{ .inputs.tags.team }}", nestedCtx)).toBe(
      "`{{ .inputs.tags.team }}`",
    )
  })

  it("should resolve a whole Map or List input as JSON", () => {
    const complexCtx: TemplateContext = {
      inputs: { tags: { env: "prod" }, zones: ["a", "b"], replicas: 3 },
      outputs: {},
    }
    expect(resolveTemplateReferences("{{ .inputs.tags }}", complexCtx)).toBe('{"env":"prod"}')
    expect(resolveTemplateReferences("{{ .inputs.zones }}", complexCtx)).toBe('["a","b"]')
    expect(resolveTemplateReferences("{{ .inputs.replicas }}", complexCtx)).toBe("3")
  })

  it("should not resolve inherited or built-in members as input values", () => {
    // The engine looks up map keys: an object's prototype members and an
    // array's length are not keys, so these stay unresolved.
    const nestedCtx: TemplateContext = {
      inputs: { tags: { env: "prod" }, list: ["a", "b"] },
      outputs: {},
    }
    for (const ref of [
      "{{ .inputs.tags.constructor }}",
      "{{ .inputs.tags.toString }}",
      "{{ .inputs.list.length }}",
      "{{ .inputs.constructor }}",
    ]) {
      expect(resolveTemplateReferences(ref, nestedCtx)).toBe(`\`${ref}\``)
    }
    // An own key with such a name still resolves.
    const ownCtx: TemplateContext = { inputs: { tags: { constructor: "mine" } }, outputs: {} }
    expect(resolveTemplateReferences("{{ .inputs.tags.constructor }}", ownCtx)).toBe("mine")
  })

  it("should wrap missing input values in backticks for inline-code rendering", () => {
    expect(resolveTemplateReferences("{{ .inputs.nonexistent }}", ctx)).toBe(
      "`{{ .inputs.nonexistent }}`",
    )
  })

  it("should wrap missing output values in backticks for inline-code rendering", () => {
    expect(resolveTemplateReferences("{{ .outputs.missing_block.key }}", ctx)).toBe(
      "`{{ .outputs.missing_block.key }}`",
    )
  })

  it("should wrap missing output key on existing block in backticks", () => {
    expect(resolveTemplateReferences("{{ .outputs.create_account.missing }}", ctx)).toBe(
      "`{{ .outputs.create_account.missing }}`",
    )
  })

  it("should handle multiple occurrences", () => {
    expect(resolveTemplateReferences("{{ .inputs.region }}-{{ .inputs.env }}", ctx)).toBe(
      "us-west-2-prod",
    )
  })

  it("should not resolve old-style bare variables", () => {
    expect(resolveTemplateReferences("{{ .region }}", ctx)).toBe("{{ .region }}")
  })

  it("should not resolve old-style _blocks references", () => {
    expect(resolveTemplateReferences("{{ ._blocks.create_account.outputs.account_id }}", ctx)).toBe(
      "{{ ._blocks.create_account.outputs.account_id }}",
    )
  })

  it("should coerce non-string input values via String()", () => {
    const numCtx: TemplateContext = {
      inputs: { count: 0, enabled: false, pi: 3.14 },
      outputs: {},
    }
    expect(resolveTemplateReferences("{{ .inputs.count }}", numCtx)).toBe("0")
    expect(resolveTemplateReferences("{{ .inputs.enabled }}", numCtx)).toBe("false")
    expect(resolveTemplateReferences("{{ .inputs.pi }}", numCtx)).toBe("3.14")
  })

  it("should wrap output reference without output name in backticks", () => {
    const outCtx: TemplateContext = {
      inputs: {},
      outputs: { block_only: { key: "val" } },
    }
    expect(resolveTemplateReferences("{{ .outputs.block_only }}", outCtx)).toBe(
      "`{{ .outputs.block_only }}`",
    )
  })
})

describe("extractInputValueReferences", () => {
  it("returns each input used as a plain value action, once", () => {
    expect(
      extractInputValueReferences(
        "{{ .inputs.a }} {{- .inputs.b -}} {{ .inputs.a }} {{ .inputs.tags.env | upper }} {{ .outputs.step.arn }}",
      ),
    ).toEqual(["a", "b", "tags.env"])
  })

  it("skips inputs referenced only inside template logic", () => {
    expect(
      extractInputValueReferences(
        '{{ if .inputs.x }}-x{{ end }} {{ eq .inputs.y "a" }} {{ printf "%s" .inputs.z }}',
      ),
    ).toEqual([])
  })

  it("matches exactly what resolveValueReferences substitutes", () => {
    const text = "{{ if .inputs.x }}{{ .inputs.y }}{{ end }} {{ .inputs.z | quote }}"
    const ctx: TemplateContext = { inputs: { x: "X", y: "Y", z: "Z" }, outputs: {} }
    expect(extractInputValueReferences(text)).toEqual(["y", "z"])
    expect(resolveValueReferences(text, ctx)).toBe("{{ if .inputs.x }}Y{{ end }} Z")
  })
})

describe("extract → resolve contract", () => {
  it("should resolve all simple expressions that the extractor finds", () => {
    const template = "url: {{ .inputs.region }}, acct: {{ .outputs.create_account.account_id }}"
    const deps = extractTemplateDependenciesFromString(template)

    expect(deps).toHaveLength(2)

    const ctx: TemplateContext = {
      inputs: { region: "us-east-1" },
      outputs: { create_account: { account_id: "999" } },
    }

    const resolved = resolveTemplateReferences(template, ctx)
    expect(resolved).toBe("url: us-east-1, acct: 999")
    expect(resolved).not.toMatch(/\{\{/)
  })

  it("should leave complex expressions (function calls) unresolved", () => {
    const template = "{{- range (fromJson .outputs.block.data) -}}item{{ end }}"
    const deps = extractTemplateDependenciesFromString(template)

    expect(deps).toHaveLength(1)
    expect(deps[0]).toMatchObject({ type: "output", blockId: "block", outputName: "data" })

    const ctx: TemplateContext = {
      inputs: {},
      outputs: { block: { data: '["a","b"]' } },
    }
    const resolved = resolveTemplateReferences(template, ctx)
    expect(resolved).toContain("fromJson")
  })
})

describe("computeUnmetOutputDependencies", () => {
  const produced: Record<string, BlockOutputs> = {
    clone_repo: {
      values: { clone_path: "/tmp/repo", repo_owner: "acme", repo_name: "infra" },
      timestamp: "2024-01-01T00:00:00Z",
    },
  }
  const required = {
    blockId: "clone_repo",
    outputName: "repo_owner",
    fullPath: "outputs.clone_repo.repo_owner",
  }
  const optional = {
    blockId: "clone_repo",
    outputName: "org_id",
    fullPath: "outputs.clone_repo.org_id",
    optional: true,
  }

  it("should report nothing when every required output exists", () => {
    expect(computeUnmetOutputDependencies([required], produced)).toEqual([])
  })

  it("should report a required output the block did not produce", () => {
    const missing = {
      blockId: "clone_repo",
      outputName: "org_id",
      fullPath: "outputs.clone_repo.org_id",
    }
    expect(computeUnmetOutputDependencies([required, missing], produced)).toEqual([
      { blockId: "clone_repo", outputNames: ["org_id"] },
    ])
  })

  it("should not wait for an optional output once the block has produced outputs", () => {
    expect(computeUnmetOutputDependencies([required, optional], produced)).toEqual([])
  })

  it("should wait for the block of an optional output without naming the output", () => {
    expect(computeUnmetOutputDependencies([optional], {})).toEqual([
      { blockId: "clone_repo", outputNames: [] },
    ])
  })

  it("should name only the required outputs of a block that hasn't run", () => {
    expect(computeUnmetOutputDependencies([required, optional], {})).toEqual([
      { blockId: "clone_repo", outputNames: ["repo_owner"] },
    ])
  })

  it("should not count withdrawn outputs as the block having run", () => {
    const withdrawn = (values: Record<string, string>): Record<string, BlockOutputs> => ({
      clone_repo: { values, timestamp: "2024-01-01T00:00:00Z" },
    })
    // A reset GitClone or failed Command publishes {}, a signed-out auth block a marker.
    for (const values of [{}, { __AUTHENTICATED: "false" }]) {
      expect(computeUnmetOutputDependencies([optional], withdrawn(values))).toEqual([
        { blockId: "clone_repo", outputNames: [] },
      ])
    }
  })

  it("should treat an output as required when any reference to it is unguarded", () => {
    const unguarded = {
      blockId: "clone_repo",
      outputName: "org_id",
      fullPath: "outputs.clone_repo.org_id",
    }
    expect(computeUnmetOutputDependencies([optional, unguarded], produced)).toEqual([
      { blockId: "clone_repo", outputNames: ["org_id"] },
    ])
  })

  it("should look the block up by its normalized ID", () => {
    const hyphenated = {
      blockId: "clone-repo",
      outputName: "repo_owner",
      fullPath: "outputs.clone_repo.repo_owner",
    }
    expect(computeUnmetOutputDependencies([hyphenated], produced)).toEqual([])
  })
})

describe("inputsThatMayBeEmpty", () => {
  const variable = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    description: "",
    type: "string",
    ...extra,
  })

  it("includes a variable with a default that isn't required, an empty default included", () => {
    const names = inputsThatMayBeEmpty([
      {
        variables: [
          variable("Optional", { default: "" }),
          variable("WithValue", { default: "x" }),
          variable("NoDefault"),
          variable("Required", { default: "", required: true }),
        ],
      } as never,
    ])
    expect([...names]).toEqual(["Optional", "WithValue"])
  })

  it("lets the last Inputs block that declares a variable decide", () => {
    const names = inputsThatMayBeEmpty([
      { variables: [variable("Id", { default: "" })] } as never,
      { variables: [variable("Id", { required: true })] } as never,
      undefined,
    ])
    expect([...names]).toEqual([])
  })
})

describe("resolveTemplateReferences conditionals", () => {
  const term = `{{ if eq .outputs.git_auth.GIT_PROVIDER "gitlab" }}Merge Request{{ else }}Pull Request{{ end }}`
  const withProvider = (provider?: string): TemplateContext => ({
    inputs: { env: "prod" },
    outputs: provider ? { git_auth: { GIT_PROVIDER: provider } } : {},
  })

  it("takes the branch whose comparison holds", () => {
    expect(resolveTemplateReferences(`Open the ${term}`, withProvider("gitlab"))).toBe(
      "Open the Merge Request",
    )
    expect(resolveTemplateReferences(`Open the ${term}`, withProvider("github"))).toBe(
      "Open the Pull Request",
    )
  })

  it("takes the else branch while the output doesn't exist yet", () => {
    expect(resolveTemplateReferences(`Open the ${term}`, withProvider())).toBe(
      "Open the Pull Request",
    )
  })

  it("reads a hyphenated block id as its normalized id", () => {
    const text = `{{ if eq .outputs.git-auth.GIT_PROVIDER "gitlab" }}MR{{ else }}PR{{ end }}`
    expect(resolveTemplateReferences(text, withProvider("gitlab"))).toBe("MR")
  })

  it("supports ne, else if, a bare reference and no else", () => {
    const ctx = withProvider("gitlab")
    expect(resolveTemplateReferences(`{{ if ne .inputs.env "prod" }}dev{{ end }}!`, ctx)).toBe("!")
    expect(
      resolveTemplateReferences(
        `{{ if eq .inputs.env "dev" }}a{{ else if eq .inputs.env "prod" }}b{{ else }}c{{ end }}`,
        ctx,
      ),
    ).toBe("b")
    expect(resolveTemplateReferences(`{{ if .inputs.env }}set{{ else }}unset{{ end }}`, ctx)).toBe(
      "set",
    )
    expect(
      resolveTemplateReferences(`{{ if .inputs.missing }}set{{ else }}unset{{ end }}`, ctx),
    ).toBe("unset")
  })

  it("resolves nested blocks and value references inside the branch taken", () => {
    const text = `{{ if eq .inputs.env "prod" }}{{ if .outputs.git_auth.GIT_PROVIDER }}on {{ .outputs.git_auth.GIT_PROVIDER }}{{ else }}nowhere{{ end }}{{ else }}dev{{ end }}`
    expect(resolveTemplateReferences(text, withProvider("gitlab"))).toBe("on gitlab")
    expect(resolveTemplateReferences(text, withProvider())).toBe("nowhere")
  })

  it("honors trim markers", () => {
    expect(
      resolveTemplateReferences(
        `a {{- if .inputs.env }} b {{- else }} c {{ end -}} d`,
        withProvider(),
      ),
    ).toBe("a bd")
  })

  it("compares a sensitive output as <redacted>", () => {
    const ctx: TemplateContext = {
      inputs: {},
      outputs: { mint: { token: sensitiveOutput("s3cr3t") } },
    }
    expect(
      resolveTemplateReferences(
        `{{ if eq .outputs.mint.token "s3cr3t" }}leak{{ else }}ok{{ end }}`,
        ctx,
      ),
    ).toBe("ok")
  })

  it("leaves a condition it doesn't understand as written", () => {
    const text = `{{ if hasKey .outputs "x" }}a{{ else }}b{{ end }}`
    expect(resolveTemplateReferences(text, withProvider())).toBe(text)
  })
})
