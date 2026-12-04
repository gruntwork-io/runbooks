import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { planLines } from "../planNotation"
import type { PlanResourceChange } from "@/lib/planSummary"
import { summarizePlan } from "../../../../../../../../src/domain/exec/planSummary"

// The real plans of testdata/feature-demos/terragrunt-plan, summarized by the
// real summarizer. The expected text follows what `tofu plan` printed for the
// same plans, except where the summary can't say what tofu does: a replace
// shows ±, as the summary can't tell -/+ from +/-, and values that don't
// change aren't in the summary to show.
const FIXTURES = resolve(
  __dirname,
  "../../../../../../../../testdata/test-fixtures/terragrunt-plans",
)

function resource(subscription: string, address: string): PlanResourceChange {
  const plan = JSON.parse(
    readFileSync(resolve(FIXTURES, `subscriptions/${subscription}/tfplan.json`), "utf8"),
  ) as Record<string, unknown>
  const found = summarizePlan(subscription, plan).resources.find((r) => r.address === address)
  if (!found) throw new Error(`no ${address} in ${subscription}`)
  return found
}

/** The notation as text, a line each, without trailing spaces. */
const text = (r: PlanResourceChange): string[] =>
  planLines(r).map((line) =>
    line.tokens
      .map((token) => token.text)
      .join("")
      .trimEnd(),
  )

/** The lines with their alignment collapsed, to check content without layout. */
const squashed = (r: PlanResourceChange): string[] =>
  text(r).map((line) => line.replace(/\s+/g, " ").trim())

describe("planLines", () => {
  it("writes a create as tofu does", () => {
    expect(
      text({
        address: 'terraform_data.role_assignment["team-0"]',
        action: "create",
        attributes: [
          { path: "id", unknownAfter: true },
          { path: "input.role", after: '"Owner"' },
          { path: "input.scope", after: '"/subscriptions/staging/resourceGroups/team-0"' },
          { path: "output", unknownAfter: true },
        ],
      }),
    ).toEqual([
      '  # terraform_data.role_assignment["team-0"] will be created',
      '  + resource "terraform_data" "role_assignment" {',
      "      + id     = (known after apply)",
      "      + input  = {",
      '          + role  = "Owner"',
      '          + scope = "/subscriptions/staging/resourceGroups/team-0"',
      "        }",
      "      + output = (known after apply)",
      "    }",
    ])
  })

  it("writes a replace with ±, and # forces replacement on the attribute that forces it", () => {
    expect(text(resource("staging", "terraform_data.managed_identity"))).toEqual([
      "  # terraform_data.managed_identity must be replaced",
      '  ± resource "terraform_data" "managed_identity" {',
      '      ~ id               = "e275d528-422f-8900-f22a-cfa3ab5bf0a9" -> (known after apply)',
      "      ~ input            = {",
      '          ~ location = "eastus" -> "westus2"',
      "        }",
      "      ~ output           = {",
      '          - location = "eastus"',
      '          - name     = "pipelines-staging"',
      "        } -> (known after apply)",
      "      ~ triggers_replace = [ # forces replacement",
      '          - "eastus",',
      '          + "westus2",',
      "        ]",
      "    }",
    ])
  })

  it("marks forces replacement once, on the outermost value that forces it", () => {
    const lines = text(resource("staging", "terraform_data.managed_identity"))
    expect(lines.filter((line) => line.includes("# forces replacement"))).toHaveLength(1)
  })

  it("writes an update in place with ~, a list's added element with +, and a value only known after apply", () => {
    const lines = squashed(resource("dev", "terraform_data.role_definition"))
    expect(lines[0]).toBe("# terraform_data.role_definition will be updated in-place")
    expect(lines[1]).toBe('~ resource "terraform_data" "role_definition" {')
    expect(lines).toContain("~ input = {")
    expect(lines).toContain("~ actions = [")
    expect(lines).toContain('+ "Microsoft.Authorization/roleAssignments/write",')
    expect(lines).toContain("~ output = {")
    expect(lines).toContain('- name = "pipelines-dev"')
    expect(lines).toContain("} -> (known after apply)")
    expect(lines.at(-1)).toBe("}")
  })

  it("says how many top-level attributes it hides because they don't change", () => {
    const lines = squashed(resource("dev", "terraform_data.role_definition"))
    expect(lines).toContain("# (1 unchanged attribute hidden)")
    // Inside the resource's braces.
    expect(lines.indexOf("# (1 unchanged attribute hidden)")).toBeLessThan(lines.length - 1)

    const two = squashed({
      address: "a.b",
      action: "update",
      attributes: [{ path: "name", before: '"a"', after: '"b"' }],
      unchangedAttributes: 2,
    })
    expect(two).toContain("# (2 unchanged attributes hidden)")
  })

  it("says nothing of unchanged attributes when there are none", () => {
    const lines = text(resource("staging", "terraform_data.managed_identity"))
    expect(lines.join("\n")).not.toMatch(/unchanged/)
  })

  it("hides a sensitive value", () => {
    const lines = squashed(resource("staging", "terraform_data.federated_credential"))
    expect(lines).toContain("~ output = (sensitive value)")
    expect(lines.join("\n")).not.toContain("s3cr3t")
  })

  it("says why a resource is destroyed, and that a destroy's attributes aren't in the summary", () => {
    expect(squashed(resource("dev", "terraform_data.legacy_role_assignment[0]"))).toEqual([
      "# terraform_data.legacy_role_assignment[0] will be destroyed",
      "# (because index [0] is out of range for count)",
      '- resource "terraform_data" "legacy_role_assignment" {',
      "# (attributes not shown for a destroy)",
      "}",
    ])
  })

  it("adds no line for a reason it has no words for", () => {
    const lines = squashed({
      address: "a.b",
      action: "delete",
      actionReason: "delete_because_something_new",
      attributes: [],
    })
    expect(lines[0]).toBe("# a.b will be destroyed")
    expect(lines[1]).toBe('- resource "a" "b" {')
    expect(lines.join("\n")).not.toContain("delete_because_something_new")
  })

  it("shows a value cut at 300 characters as it is, and says it was cut", () => {
    const cut =
      `{"actions":["${"Microsoft.Storage/storageAccounts/read,".repeat(10)}`.slice(0, 300) + "…"
    const lines = text({
      address: "terraform_data.role_definition",
      action: "update",
      attributes: [{ path: "output", before: cut, unknownAfter: true }],
    })
    expect(lines.join("\n")).toContain(cut)
    expect(lines.some((line) => line.includes("-> (known after apply)"))).toBe(true)
    expect(lines.some((line) => line.trim() === "# (value cut at 300 characters)")).toBe(true)
  })

  it("pretty-prints an object value that is added whole", () => {
    expect(
      squashed({
        address: "a.b",
        action: "update",
        attributes: [{ path: "tags", after: '{"env":"dev","team":"ops"}' }],
      }),
    ).toEqual([
      "# a.b will be updated in-place",
      '~ resource "a" "b" {',
      "+ tags = {",
      '+ env = "dev"',
      '+ team = "ops"',
      "}",
      "}",
    ])
  })

  it("writes a value removed as before -> null", () => {
    expect(
      squashed({
        address: "a.b",
        action: "update",
        attributes: [{ path: "description", before: '"old"' }],
      }),
    ).toContain('- description = "old" -> null')
  })

  it("nests a map key that isn't a plain name under its map, quoted as tofu writes it", () => {
    const lines = squashed({
      address: "a.b",
      action: "update",
      attributes: [
        { path: "tags.env", before: '"dev"', after: '"prod"' },
        { path: 'tags["k8s.io/role"]', before: '"a"', after: '"b"' },
        { path: 'tags["q\\"t"]', before: '"q"', after: '"s"' },
        { path: 'tags[""]', before: '"e"', after: '"f"' },
      ],
    })
    expect(lines).toContain("~ tags = {")
    expect(lines).toContain('~ env = "dev" -> "prod"')
    expect(lines).toContain('~ "k8s.io/role" = "a" -> "b"')
    expect(lines).toContain('~ "q\\"t" = "q" -> "s"')
    expect(lines).toContain('~ "" = "e" -> "f"')
    // No line nests on the key's dot.
    expect(lines.join("\n")).not.toMatch(/~ k8s = |~ io\/role = /)
  })

  it("names a data source, a resource in a module and one keyed by for_each from its address", () => {
    const header = (address: string) =>
      squashed({
        address,
        action: "update",
        attributes: [{ path: "x", before: "1", after: "2" }],
      })[1]
    expect(header('module.net.module.vpc.aws_subnet.private["us-east-1.a"]')).toBe(
      '~ resource "aws_subnet" "private" {',
    )
    expect(header("data.aws_ami.ubuntu")).toBe('~ data "aws_ami" "ubuntu" {')
  })

  it("says how many changed attributes were left out", () => {
    const lines = squashed({
      address: "a.b",
      action: "update",
      attributes: [{ path: "name", before: '"a"', after: '"b"' }],
      omittedAttributes: 3,
    })
    expect(lines).toContain("# (3 more changed attributes: see the log)")
  })

  it("hangs a wrapped line under its text, past the indent and the sign", () => {
    for (const line of planLines(resource("staging", "terraform_data.managed_identity"))) {
      const joined = line.tokens.map((token) => token.text).join("")
      const indent = joined.length - joined.trimStart().length
      expect(line.hang).toBeGreaterThanOrEqual(indent)
    }
  })
})
