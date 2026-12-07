import { describe, it, expect } from "bun:test"
import {
  listedOptions,
  shownOptions,
  parseOptionsReference,
  parseOutputOptions,
  type OptionsReference,
} from "./options.ts"

const reference: OptionsReference = {
  expression: "{{ fromJson .outputs.list_regions.regions }}",
  blockId: "list_regions",
  outputName: "regions",
}

describe("parseOptionsReference", () => {
  it.each([
    ["{{ fromJson .outputs.list_regions.regions }}", "list_regions", "regions"],
    ["{{ .outputs.list_regions.regions }}", "list_regions", "regions"],
    ["{{- fromJson .outputs.list-regions.regions -}}", "list-regions", "regions"],
    ["  {{fromJson .outputs.list_regions.regions}}\n", "list_regions", "regions"],
  ])("reads %j", (expression, blockId, outputName) => {
    expect(parseOptionsReference(expression)).toEqual({
      expression: expression.trim(),
      blockId,
      outputName,
    })
  })

  it.each([
    "eastus",
    "{{ .inputs.Regions }}",
    "{{ fromJson .outputs.list_regions }}",
    "{{ fromJson .outputs.a.regions }}{{ fromJson .outputs.b.regions }}",
    "regions: {{ fromJson .outputs.list_regions.regions }}",
    "{{ toJson .outputs.list_regions.regions }}",
  ])("rejects %j", (expression) => {
    expect(parseOptionsReference(expression)).toBeUndefined()
  })
})

describe("parseOutputOptions", () => {
  it("reads a JSON array of strings", () => {
    expect(parseOutputOptions(reference, '["eastus","westus"]')).toEqual({
      ok: true,
      items: [
        { value: "eastus", label: "eastus" },
        { value: "westus", label: "westus" },
      ],
    })
  })

  it("reads { value, label } objects, alone or mixed with strings", () => {
    expect(
      parseOutputOptions(
        reference,
        '[{"value":"eastus","label":"East US"},{"value":"westus"},"centralus"]',
      ),
    ).toEqual({
      ok: true,
      items: [
        { value: "eastus", label: "East US" },
        { value: "westus", label: "westus" },
        { value: "centralus", label: "centralus" },
      ],
    })
  })

  it("reads an empty array as no options", () => {
    expect(parseOutputOptions(reference, "[]")).toEqual({ ok: true, items: [] })
  })

  it("names the block and output when the output is missing", () => {
    expect(parseOutputOptions(reference, undefined)).toEqual({
      ok: false,
      error:
        'The options come from output "regions" of block "list_regions", which hasn\'t been produced.',
    })
  })

  it.each([
    ["eastus", "but it isn't valid JSON"],
    ['{"eastus": "East US"}', "but it is an object without a string value"],
    ['"eastus"', "but it is a string"],
    ["42", "but it is a number"],
    ["null", "but it is null"],
    ['["eastus", 1]', "but entry 2 is a number"],
    ['["eastus", ["westus"]]', "but entry 2 is an array"],
    ['[{"label": "East US"}]', "but entry 1 is an object without a string value"],
    ['[{"value": "eastus", "label": 1}]', "but entry 1 is an object without a string value"],
  ])("rejects %j", (output, reason) => {
    const result = parseOutputOptions(reference, output)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('output "regions" of block "list_regions"')
    expect(result.error).toContain(
      'which must be a JSON array of strings or { "value", "label" } objects',
    )
    expect(result.error).toContain(reason)
  })
})

describe("shownOptions and listedOptions", () => {
  it("keep plain strings as values only", () => {
    const items = [
      { value: "dev", label: "dev" },
      { value: "prod", label: "prod" },
    ] as const
    expect(shownOptions(items)).toEqual({ options: ["dev", "prod"] })
    expect(listedOptions(items)).toEqual({ _tag: "Listed", values: ["dev", "prod"] })
  })

  it("keep the labels by value when any differs", () => {
    const items = [
      { value: "eastus", label: "East US" },
      { value: "westus", label: "westus" },
    ] as const
    const labels = { eastus: "East US", westus: "westus" }
    expect(shownOptions(items)).toEqual({ options: ["eastus", "westus"], optionLabels: labels })
    expect(listedOptions(items)).toEqual({ _tag: "Listed", values: ["eastus", "westus"], labels })
  })
})
