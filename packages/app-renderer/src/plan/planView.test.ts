import { describe, expect, it } from "bun:test"
import { wrapParts } from "./planView.ts"

// Where plan notation may wrap: at spaces, and after a , / . - _ or : in a
// word long enough (24 characters) that it might not fit on a line of its own.
describe("wrapParts", () => {
  it("wraps a long value after its separators", () => {
    expect(wrapParts('"Microsoft.Authorization/roleAssignments/write"')).toEqual([
      '"Microsoft.',
      "Authorization/",
      "roleAssignments/",
      'write"',
    ])
  })

  it("doesn't wrap right after an opening quote or bracket", () => {
    expect(wrapParts('"/subscriptions/staging/resourceGroups/team-0"')).toEqual([
      '"/subscriptions/',
      "staging/",
      "resourceGroups/",
      "team-",
      '0"',
    ])
    // Only separators that follow the quote or bracket: this one has no other.
    expect(wrapParts('["/aaaaaaaaaaaaaaaaaaaaaaaaaaaa"]')).toEqual([
      '["/aaaaaaaaaaaaaaaaaaaaaaaaaaaa"]',
    ])
  })

  it("wraps an ID at its hyphens", () => {
    expect(wrapParts('"85c5a497-4771-a35f-76ea-ce902cf1350d"')).toEqual([
      '"85c5a497-',
      "4771-",
      "a35f-",
      "76ea-",
      'ce902cf1350d"',
    ])
  })

  it("never splits a word shorter than 24 characters, whatever separators it has", () => {
    expect(wrapParts('"pipelines-staging"')).toEqual(['"pipelines-staging"'])
    expect(wrapParts("(known after apply)")).toEqual(["(known after apply)"])
    // 23 characters with ten separators: whole.
    expect(wrapParts("a.b/c-d_e:f.g/h-i_j:k.l")).toEqual(["a.b/c-d_e:f.g/h-i_j:k.l"])
    // 24: split after each.
    expect(wrapParts("a.b/c-d_e:f.g/h-i_j:k.lm")).toHaveLength(12)
  })

  it("splits only the long word of a text, and keeps its spaces where they are", () => {
    expect(
      wrapParts("will be updated in-place at /subscriptions/staging/resourceGroups now"),
    ).toEqual(["will be updated in-place at /subscriptions/", "staging/", "resourceGroups now"])
  })

  it("leaves a long word with no separator whole, for the code to scroll", () => {
    const word = "x".repeat(60)
    expect(wrapParts(word)).toEqual([word])
  })

  it("always joins back to the text it was given, with no empty part", () => {
    const texts = [
      "",
      " ",
      "  leading and https://example.com/path/to/thing trailing  ",
      "a//b//c//d//e//f//g//h//i//",
      "\t\ttabs/and/newlines/in/a/longer/word\nnext",
      "émoji🙂/ünïcödé/pāth/segments/long",
      'terraform_data.role_assignment["team-0"]',
      `"${"Microsoft.Storage/storageAccounts/read,".repeat(8)}"`,
      "--------------------------------",
      "/./././././././././././././././.",
    ]
    for (const text of texts) {
      const parts = wrapParts(text)
      expect(parts.join("")).toBe(text)
      if (text !== "") expect(parts.every((part) => part.length > 0)).toBe(true)
    }
  })

  it("ends each part but the last with a separator", () => {
    const parts = wrapParts(`"${"Microsoft.Storage/storageAccounts/read,".repeat(3)}"`)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts.slice(0, -1)) expect(part).toMatch(/[,/._:-]$/)
  })

  it("wraps after a comma, even straight after a quote", () => {
    expect(wrapParts('["s3:GetObject","s3:PutObject","s3:ListBucket"]')).toEqual([
      '["s3:',
      'GetObject",',
      '"s3:',
      'PutObject",',
      '"s3:',
      'ListBucket"]',
    ])
    expect(wrapParts('"a","b","c","d","e","f","g"')).toEqual([
      '"a",',
      '"b",',
      '"c",',
      '"d",',
      '"e",',
      '"f",',
      '"g"',
    ])
  })

  it("keeps a URL's // whole, never wrapping just before a /", () => {
    expect(wrapParts('"https://example.com/a/very/long/path/to/something"')).toEqual([
      '"https://',
      "example.",
      "com/",
      "a/",
      "very/",
      "long/",
      "path/",
      "to/",
      'something"',
    ])
    for (const text of [
      "a//b//c//d//e//f//g//h//i//",
      "/./././././././././././././././.",
      "s3://bucket-with-a-long-name/prefix//key",
      "file:///Users/someone/projects/runbooks",
    ]) {
      const parts = wrapParts(text)
      expect(parts.join("")).toBe(text)
      for (const part of parts.slice(1)) expect(part.startsWith("/")).toBe(false)
    }
  })

  it("wraps JSON held in a string, as an IAM policy is, into short parts", () => {
    const policy = JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "ReadBucket",
          Effect: "Allow",
          Action: ["s3:GetObject", "s3:ListBucket"],
          Resource: ["arn:aws:s3:::my-app-logs", "arn:aws:s3:::my-app-logs/*"],
        },
      ],
    })
    // As the plan notation shows a string attribute: its JSON.
    const value = JSON.stringify(policy)
    const parts = wrapParts(value)
    expect(parts.join("")).toBe(value)
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(40)
    // A separator straight after a quote isn't a break: a key keeps its value.
    expect(parts).toContain('\\"Effect\\":\\"Allow\\",')
  })
})
