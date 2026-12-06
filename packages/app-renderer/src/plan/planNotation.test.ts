import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { PlanResourceChange, PlanUnit } from "@runbooks/core/protocol"
import { fixturePlan, recordedSummaries } from "../test-utils/recordedPlans.ts"
import { planLines } from "./planNotation.ts"

// The real plans of testdata/test-fixtures/terragrunt-plans, summarized by the
// real summarizer, as recorded in testdata/test-fixtures/plan-view
// (test-utils/recordedPlans.ts): the window can't import it. The expected
// text is modelled on what `tofu plan` (1.13.9) printed for the same plans,
// but isn't the same text:
// - Values that don't change aren't in the summary, so none is shown, and the
//   unchanged count isn't tofu's: tofu always prints id, name and tags and
//   counts only the rest as hidden, where the summary counts every top-level
//   attribute that keeps its value.
// - "# forces replacement" goes where the plan's replace_paths point. Tofu
//   printed none for terraform_data's triggers_replace.
const summarizePlanDir = recordedSummaries(
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../../testdata/test-fixtures/plan-view/summaries.json"),
      "utf8",
    ),
  ),
)

/** A plan's unit, as the summarizer gives it: a plan file at the top of a folder is the unit of its name. */
function summarizePlan(name: string, plan: unknown): PlanUnit {
  const unit = summarizePlanDir([{ relativePath: `${name}.json`, content: { json: plan } }])
    ?.units[0]
  if (unit === undefined) throw new Error(`no unit ${name}`)
  return unit
}

function resource(subscription: string, address: string): PlanResourceChange {
  const plan = fixturePlan(`subscriptions/${subscription}/tfplan.json`)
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

  it("writes a replace that destroys first as -/+, and # forces replacement on the attribute that forces it", () => {
    expect(text(resource("staging", "terraform_data.managed_identity"))).toEqual([
      "  # terraform_data.managed_identity must be replaced",
      '-/+ resource "terraform_data" "managed_identity" {',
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

  it("writes a create_before_destroy replace as +/-, at the line's start as tofu does", () => {
    const lines = planLines({
      address: "aws_instance.web",
      action: "replace",
      createBeforeDestroy: true,
      attributes: [
        { path: "ami", before: '"ami-1"', after: '"ami-2"', forcesReplacement: true },
        { path: "id", before: '"i-1"', unknownAfter: true },
      ],
    })
    expect(
      lines.map((line) =>
        line.tokens
          .map((t) => t.text)
          .join("")
          .trimEnd(),
      ),
    ).toEqual([
      "  # aws_instance.web must be replaced",
      '+/- resource "aws_instance" "web" {',
      '      ~ ami = "ami-1" -> "ami-2" # forces replacement',
      '      ~ id  = "i-1" -> (known after apply)',
      "    }",
    ])
    // The sign is one token, of the replace kind, whichever order it says.
    const sign = lines[1]!.tokens.find((t) => t.text.trim() === "+/-")
    expect(sign?.kind).toBe("replace")
    const destroyFirst = planLines({
      address: "aws_instance.web",
      action: "replace",
      attributes: [{ path: "ami", before: '"ami-1"', after: '"ami-2"', forcesReplacement: true }],
    })
    expect(destroyFirst[1]!.tokens.find((t) => t.text.trim() === "-/+")?.kind).toBe("replace")
    expect(
      JSON.stringify(planLines(resource("staging", "terraform_data.managed_identity"))),
    ).not.toContain("±")
  })

  it("never writes a replace's sign for any other action", () => {
    for (const action of ["create", "update", "delete", "forget"] as const) {
      const header = text({
        address: "a.b",
        action,
        createBeforeDestroy: true,
        attributes: [],
      })[1]!
      expect(header).not.toMatch(/^[-+]\/[-+] /)
    }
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
    // Inside the resource's braces, at the attributes' name column (8), as tofu writes it.
    expect(text(resource("dev", "terraform_data.role_definition")).slice(-2)).toEqual([
      "        # (1 unchanged attribute hidden)",
      "    }",
    ])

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
    expect(text(resource("dev", "terraform_data.legacy_role_assignment[0]"))).toEqual([
      "  # terraform_data.legacy_role_assignment[0] will be destroyed",
      "  # (because index [0] is out of range for count)",
      '  - resource "terraform_data" "legacy_role_assignment" {',
      "        # (attributes not shown for a destroy)",
      "    }",
    ])
  })

  it("writes every comment inside the block at the attributes' name column", () => {
    const at8 = (line: string) => /^ {8}# \(/.test(line)
    const forget = text({ address: "a.b", action: "forget", attributes: [] })
    expect(forget).toContain("        # (attributes not shown for a forget)")
    const update = text({
      address: "a.b",
      action: "update",
      attributes: [
        { path: "name", before: '"a"', after: '"b"' },
        { path: "output", before: `"${"x".repeat(299)}…`, after: '"y"' },
      ],
      omittedAttributes: 3,
      unchangedAttributes: 2,
    })
    const comments = update.filter((line) => line.trim().startsWith("# ("))
    expect(comments).toEqual([
      "        # (value cut at 300 characters)",
      "        # (3 more changed attributes: see the log)",
      "        # (2 unchanged attributes hidden)",
    ])
    expect(comments.every(at8)).toBe(true)
    // The attribute lines' names start at the same column, past a sign at 6.
    expect(update.find((line) => /~ name\s+=/.test(line))).toMatch(/^ {6}~ name/)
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

  it("says a value cut around its change was cut there, not from its start", () => {
    const lines = text({
      address: "aws_iam_policy.p",
      action: "update",
      attributes: [
        {
          path: "policy",
          before: `…${"a".repeat(290)}Allow…`,
          after: `…${"a".repeat(290)}Deny…`,
        },
      ],
    })
    expect(lines.join("\n")).toContain(
      `~ policy = …${"a".repeat(290)}Allow… -> …${"a".repeat(290)}Deny…`,
    )
    expect(lines).toContain("        # (values cut to the 300 characters around the first change)")
    expect(lines.join("\n")).not.toContain("# (value cut at 300 characters)")
  })

  it("says when a cut value changes again past what it shows, under the cut's note", () => {
    const windowed = text({
      address: "a.b",
      action: "update",
      attributes: [
        {
          path: "policy",
          before: `…${"a".repeat(290)}A…`,
          after: `…${"a".repeat(290)}B…`,
          changesPastCut: true,
        },
      ],
    })
    expect(windowed.slice(3, 5)).toEqual([
      "        # (values cut to the 300 characters around the first change)",
      "        # (more changes past this)",
    ])
    const head = text({
      address: "a.b",
      action: "update",
      attributes: [
        {
          path: "data",
          before: `"${"a".repeat(299)}…`,
          after: `"${"b".repeat(299)}…`,
          changesPastCut: true,
        },
      ],
    })
    expect(head.slice(3, 5)).toEqual([
      "        # (value cut at 300 characters)",
      "        # (more changes past this)",
    ])
    const once = text({
      address: "a.b",
      action: "update",
      attributes: [{ path: "data", before: `"${"a".repeat(299)}…`, after: `"${"b".repeat(299)}…` }],
    })
    expect(once.join("\n")).not.toContain("more changes")
  })

  it("writes an attribute that becomes null with all it held, from the plan", () => {
    const unit = summarizePlan("u", {
      format_version: "1.2",
      resource_changes: [
        {
          address: "terraform_data.x",
          change: {
            actions: ["update"],
            before: { input: { a: "1", b: { c: "2" } } },
            after: { input: null },
          },
        },
      ],
    })
    expect(text(unit.resources[0]!).slice(2, -1)).toEqual([
      "      - input = {",
      '          - a = "1"',
      "          - b = {",
      '              - c = "2"',
      "            }",
      "        } -> null",
    ])
  })

  it("writes a nested object that is null on one side as a change from or to null", () => {
    // As OpenTofu 1.13.9 prints it: only a resource's own attribute is signed
    // as a create or a delete.
    expect(
      text({
        address: "a.b",
        action: "update",
        attributes: [
          { path: "config.appear", nullSide: "before" },
          { path: "config.appear.size", after: "2" },
          { path: "config.gone", nullSide: "after" },
          { path: "config.gone.size", before: "1" },
        ],
      }).slice(2, -1),
    ).toEqual([
      "      ~ config = {",
      "          ~ appear = null -> {",
      "              + size = 2",
      "            }",
      "          ~ gone   = {",
      "              - size = 1",
      "            } -> null",
      "        }",
    ])
  })

  it("writes an object that appears from null as a create, + on every line", () => {
    expect(
      text({
        address: "a.b",
        action: "update",
        attributes: [
          { path: "tags", nullSide: "before" },
          { path: "tags.env", after: '"dev"' },
          { path: "tags.team", after: '"ops"' },
        ],
      }),
    ).toEqual([
      "  # a.b will be updated in-place",
      '  ~ resource "a" "b" {',
      "      + tags = {",
      '          + env  = "dev"',
      '          + team = "ops"',
      "        }",
      "    }",
    ])
  })

  it("writes an object or list that becomes null as a delete, closed with -> null", () => {
    expect(
      text({
        address: "a.b",
        action: "update",
        attributes: [
          { path: "list_goes", nullSide: "after" },
          { path: "list_goes[0]", before: '"a"' },
          { path: "list_goes[1]", before: '"b"' },
          { path: "tags", nullSide: "after" },
          { path: "tags.env", before: '"dev"' },
        ],
      }),
    ).toEqual([
      "  # a.b will be updated in-place",
      '  ~ resource "a" "b" {',
      "      - list_goes = [",
      '          - "a",',
      '          - "b",',
      "        ] -> null",
      "      - tags      = {",
      '          - env = "dev"',
      "        } -> null",
      "    }",
    ])
  })

  it("writes an object emptied to {} as an update, each value -> null", () => {
    expect(
      squashed({
        address: "a.b",
        action: "update",
        attributes: [{ path: "tags.env", before: '"dev"' }],
      }),
    ).toEqual([
      "# a.b will be updated in-place",
      '~ resource "a" "b" {',
      "~ tags = {",
      '- env = "dev" -> null',
      "}",
      "}",
    ])
  })

  it("closes a changed object in a list with },", () => {
    expect(
      text({
        address: "a.b",
        action: "update",
        attributes: [{ path: "rules[1].port", before: "80", after: "443" }],
      }).slice(2, -1),
    ).toEqual([
      "      ~ rules = [",
      "          ~ {",
      "              ~ port = 80 -> 443",
      "            },",
      "        ]",
    ])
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

  describe("headings, as OpenTofu 1.13 words them", () => {
    const heading = (change: PlanResourceChange) => text(change).slice(0, 2)

    it("says a tainted resource must be replaced", () => {
      expect(
        heading({
          address: "module.app.aws_instance.web",
          action: "replace",
          actionReason: "replace_because_tainted",
          attributes: [],
        }),
      ).toEqual([
        "  # module.app.aws_instance.web is tainted, so it must be replaced",
        '-/+ resource "aws_instance" "web" {',
      ])
    })

    it("says a forget leaves the resource in place", () => {
      expect(heading({ address: "aws_instance.legacy", action: "forget", attributes: [] })).toEqual(
        [
          "  # aws_instance.legacy will be removed from the OpenTofu state but will not be destroyed",
          '  . resource "aws_instance" "legacy" {',
        ],
      )
    })

    it("names a resource a module no longer has without the module's path", () => {
      expect(
        text({
          address: "module.app.aws_instance.old",
          action: "delete",
          actionReason: "delete_because_no_resource_config",
          attributes: [],
        })[1],
      ).toBe("  # (because aws_instance.old is not in configuration)")
      expect(
        text({
          address: 'module.app.data.aws_ami.old["x"]',
          action: "delete",
          actionReason: "delete_because_no_resource_config",
          attributes: [],
        })[1],
      ).toBe("  # (because data.aws_ami.old is not in configuration)")
    })

    it("names the module a resource went with when the module is gone", () => {
      expect(
        text({
          address: "module.gone.module.inner.aws_instance.x",
          action: "delete",
          actionReason: "delete_because_no_module",
          attributes: [],
        })[1],
      ).toBe("  # (because module.gone.module.inner is not in configuration)")
    })

    it("words a replace asked for, or set off by replace_triggered_by", () => {
      expect(
        heading({
          address: "a.b",
          action: "replace",
          actionReason: "replace_by_request",
          attributes: [],
        })[0],
      ).toBe("  # a.b will be replaced, as requested")
      expect(
        heading({
          address: "a.b",
          action: "replace",
          actionReason: "replace_by_triggers",
          attributes: [],
        })[0],
      ).toBe("  # a.b will be replaced due to changes in replace_triggered_by")
    })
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

  it("says it of one changed attribute in the singular", () => {
    const lines = squashed({
      address: "a.b",
      action: "update",
      attributes: [{ path: "name", before: '"a"', after: '"b"' }],
      omittedAttributes: 1,
    })
    expect(lines).toContain("# (1 more changed attribute: see the log)")
    expect(lines.some((line) => /changed attributes/.test(line))).toBe(false)
  })

  it("hangs a wrapped line under its text, past the indent and the sign", () => {
    for (const line of planLines(resource("staging", "terraform_data.managed_identity"))) {
      const joined = line.tokens.map((token) => token.text).join("")
      const indent = joined.length - joined.trimStart().length
      expect(line.hang).toBeGreaterThanOrEqual(indent)
    }
  })
})

describe("an object that is null on one side and holds only nulls on the other", () => {
  // Such an object has no parts to list, so the summary has just its marker:
  // the path, which side is null, and whether it forces replacement. One line
  // says it, signed as an object with parts would be. The marker doesn't say
  // whether it was an object or a list, so either is written as {}.
  const marker = (attributes: PlanResourceChange["attributes"]): PlanResourceChange => ({
    address: "a.b",
    action: "update",
    attributes,
  })
  const lines = (attributes: PlanResourceChange["attributes"]) => text(marker(attributes))

  /** A resource's summary as the real summarizer makes it from a plan's before and after. */
  function through(before: unknown, after: unknown, replacePaths: string[][] = []) {
    const plan = {
      format_version: "1.2",
      resource_changes: [
        {
          address: "a.b",
          change: {
            actions: ["update"],
            before,
            after,
            ...(replacePaths.length > 0 ? { replace_paths: replacePaths } : {}),
          },
        },
      ],
    }
    return summarizePlan("u", plan).resources[0]!
  }

  it("is a delete line at the top when it becomes null: - cfg = {} -> null", () => {
    expect(lines([{ path: "cfg", nullSide: "after" }])).toEqual([
      "  # a.b will be updated in-place",
      '  ~ resource "a" "b" {',
      "      - cfg = {} -> null",
      "    }",
    ])
  })

  it("is a create line at the top when it appears from null: + cfg = {}", () => {
    expect(lines([{ path: "cfg", nullSide: "before" }])).toEqual([
      "  # a.b will be updated in-place",
      '  ~ resource "a" "b" {',
      "      + cfg = {}",
      "    }",
    ])
  })

  it("is a change to null inside another object, lined up with its siblings", () => {
    expect(
      lines([
        { path: "outer.cfg", nullSide: "after" },
        { path: "outer.n", before: "1", after: "2" },
      ]).slice(2, -1),
    ).toEqual([
      "      ~ outer = {",
      "          ~ cfg = {} -> null",
      "          ~ n   = 1 -> 2",
      "        }",
    ])
  })

  it("is a change from null inside another object, lined up with its siblings", () => {
    expect(
      lines([
        { path: "outer.cfg", nullSide: "before" },
        { path: "outer.n", before: "1", after: "2" },
      ]).slice(2, -1),
    ).toEqual([
      "      ~ outer = {",
      "          ~ cfg = null -> {}",
      "          ~ n   = 1 -> 2",
      "        }",
    ])
  })

  it("closes with a comma as an element of a list", () => {
    expect(
      lines([
        { path: "rules[0].port", before: "80", after: "443" },
        { path: "rules[1]", nullSide: "after" },
      ]).slice(2, -1),
    ).toEqual([
      "      ~ rules = [",
      "          ~ {",
      "              ~ port = 80 -> 443",
      "            },",
      "          ~ {} -> null,",
      "        ]",
    ])
    expect(
      lines([
        { path: "rules[0].port", before: "80", after: "443" },
        { path: "rules[1]", nullSide: "before" },
      ]).slice(2, -1),
    ).toEqual([
      "      ~ rules = [",
      "          ~ {",
      "              ~ port = 80 -> 443",
      "            },",
      "          ~ null -> {},",
      "        ]",
    ])
  })

  it("says it forces replacement on its own line", () => {
    expect(
      lines([{ path: "cfg", nullSide: "after", forcesReplacement: true }]).slice(2, -1),
    ).toEqual(["      - cfg = {} -> null # forces replacement"])
    expect(
      lines([{ path: "cfg", nullSide: "before", forcesReplacement: true }]).slice(2, -1),
    ).toEqual(["      + cfg = {} # forces replacement"])
  })

  it("says it forces replacement once, on the outer object that holds it", () => {
    expect(
      lines([
        { path: "outer.cfg", nullSide: "after", forcesReplacement: true },
        { path: "outer.n", before: "1", after: "2" },
      ]).slice(2, -1),
    ).toEqual([
      "      ~ outer = { # forces replacement",
      "          ~ cfg = {} -> null",
      "          ~ n   = 1 -> 2",
      "        }",
    ])
  })

  it("is the line an object that is empty, not null-valued, is written with at the top", () => {
    // {} -> null is the same change to a reader, so it reads the same.
    const empty = squashed(through({ cfg: {} }, { cfg: null }))
    const nulls = squashed(through({ cfg: { k: null } }, { cfg: null }))
    expect(nulls).toEqual(empty)
    expect(nulls).toContain("- cfg = {} -> null")
  })

  it("leaves the unchanged count and the lines around it as they were", () => {
    expect(text(through({ id: "a", cfg: { k: null } }, { id: "a", cfg: null }))).toEqual([
      "  # a.b will be updated in-place",
      '  ~ resource "a" "b" {',
      "      - cfg = {} -> null",
      "        # (1 unchanged attribute hidden)",
      "    }",
    ])
    expect(text(through({ id: "a", cfg: null }, { id: "a", cfg: { k: null } }))).toEqual([
      "  # a.b will be updated in-place",
      '  ~ resource "a" "b" {',
      "      + cfg = {}",
      "        # (1 unchanged attribute hidden)",
      "    }",
    ])
  })

  it("says it forces replacement when the plan's replace_paths point at it", () => {
    expect(
      text(through({ n: 1, cfg: { k: null } }, { n: 2, cfg: null }, [["cfg"]])).slice(2, -1),
    ).toEqual(["      - cfg = {} -> null # forces replacement", "      ~ n   = 1 -> 2"])
  })

  it("leaves an object that has parts as it was", () => {
    expect(squashed(through({ cfg: { k: 1 } }, { cfg: null }))).toEqual([
      "# a.b will be updated in-place",
      '~ resource "a" "b" {',
      "- cfg = {",
      "- k = 1",
      "} -> null",
      "}",
    ])
  })

  describe("at the limit on the changed attributes listed", () => {
    const leaves = (count: number, value: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`k${String(i).padStart(3, "0")}`, value]),
      )
    const atLimit = (leafCount: number, before: unknown, after: unknown) =>
      text(
        through(
          { ...leaves(leafCount, 0), zconfig: before },
          { ...leaves(leafCount, 1), zconfig: after },
        ),
      )

    it("has a line for one that has no parts, which the limit keeps as its 100th", () => {
      const created = atLimit(99, null, { a: null })
      expect(created.slice(-2)).toEqual(["      + zconfig = {}", "    }"])
      const deleted = atLimit(99, { a: null }, null)
      expect(deleted.slice(-2)).toEqual(["      - zconfig = {} -> null", "    }"])
    })

    it("has none for one whose parts the limit cut: {} would say it was empty", () => {
      const cut = atLimit(99, null, { a: 1, b: 2, c: 3 })
      expect(cut.some((line) => line.includes("zconfig"))).toBe(false)
      expect(cut.slice(-2)).toEqual(["        # (4 more changed attributes: see the log)", "    }"])
    })

    it("keeps an object with some of its parts as it was", () => {
      const partly = atLimit(98, null, { a: 1, b: 2, c: 3 })
      expect(partly.some((line) => line.endsWith("zconfig = {"))).toBe(true)
      expect(partly.at(-2)).toBe("        # (2 more changed attributes: see the log)")
    })
  })
})
