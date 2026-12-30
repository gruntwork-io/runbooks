import { describe, expect, it } from "bun:test"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { parseRunbook } from "./parse.ts"
import { runbookTitleOf } from "./runbookTitle.ts"

const parse = (source: string) =>
  parseRunbook(source, TOY_REGISTRY, { file: "demo/runbook.mdx", appVersion: "0.31.0" })

const nameOf = (source: string) => {
  const result = parse(source)
  if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return runbookTitleOf(result.document)
}

const inside = (tag: string, open = `<${tag}>`) => `${open}\n\n# In\n\n</${tag}>`

describe("a runbook's name", () => {
  it.each([
    ["the front matter's title over a heading", "---\ntitle: Set\n---\n\n# Head", "Set"],
    ["the heading where the title is blank", '---\ntitle: "  "\n---\n\n# Head', "Head"],
    ["a heading underlined with =", "Deploy\n===", "Deploy"],
    ["a # heading, not one of a lower level", "## A\n\n# B", "B"],
    ["the first of two headings", "# A\n\n# B", "A"],
    ["a heading inside a div", inside("div", '<div align="center">'), "In"],
    ["a heading inside a details", inside("details"), "In"],
    ["a heading inside a quote", "> # In", "In"],
    ["a heading inside a list", "- # In", "In"],
    ["none from inside a block", inside("Part", '<Part title="One">'), undefined],
    ["the heading after a block", `${inside("Part", '<Part title="One">')}\n\n# Out`, "Out"],
    ["an h1 tag", "<h1>Head</h1>", "Head"],
    ["an h1 tag with an attribute", '<h1 align="center">Head</h1>', "Head"],
    ["an h1 tag above a # heading", "<h1>Head</h1>\n\n# Before you start", "Head"],
    ["none from escaped braces", "# Report: \\{\\{ .inputs.x }}", undefined],
    ["none from braces in an expression", '# Report: {"{{ .inputs.x }}"}', undefined],
    ["none from an unfinished action", "# Report: \\{\\{ x", undefined],
    ["braces in backticks as text", "# Use `{{ .x }}`", "Use {{ .x }}"],
    ["none from an image, nor from the next heading", "# ![alt](./a.png)\n\n# Next", undefined],
    ["the plain text", "# **Launch** `it` &amp; [go](https://x.y)", "Launch it & go"],
    ["a space for a br tag", "# a<br/>b", "a b"],
    ["a space for a hard break", "a\\\nb\n===", "a b"],
    ["a space for a line break", "a\nb\n===", "a b"],
  ])("is %s", (_, source, name) => {
    expect(nameOf(source)).toBe(name)
  })

  it("is never read from a bare action, which doesn't open", () => {
    expect(parse("# Team report: {{ .inputs.team_name }}")._tag).toBe("Invalid")
  })
})
