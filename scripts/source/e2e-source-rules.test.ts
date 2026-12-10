import { describe, expect, it } from "bun:test"
import path from "node:path"
import { type Argument, parseSync, Visitor, type VisitorObject } from "oxc-parser"
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const FIXTURES = "e2e/fixtures.ts"
const LOOPBACK = "127.0.0.1"
const CODE = /\.(?:ts|tsx|mjs)$/u

type Report = (offset: number, what: string) => void

const lineOf = (source: string, offset: number) => source.slice(0, offset).split("\n").length

function scan(file: string, source: string, rule: (report: Report) => VisitorObject): string[] {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const found: string[] = []
  new Visitor(
    rule((offset, what) => found.push(`${file}:${lineOf(source, offset)}: ${what}`)),
  ).visit(parsed.program)
  return found
}

interface Named {
  readonly type: string
  readonly name?: unknown
  readonly value?: unknown
}

const nameOf = (node: Named | null | undefined): string | undefined => {
  if (node === null || node === undefined) return undefined
  if (node.type === "Identifier") return typeof node.name === "string" ? node.name : undefined
  return node.type === "Literal" && typeof node.value === "string" ? node.value : undefined
}

const isText = (node: Named | null | undefined, text: string) =>
  node?.type === "Literal" && node.value === text

/** Playwright's launcher of an Electron app: a spec that uses it starts the app without the fixtures' switches and start gate. */
const launchesElectron = (file: string, source: string) =>
  scan(file, source, (report) => ({
    ImportSpecifier(node) {
      if (nameOf(node.imported) === "_electron") report(node.start, "imports _electron")
    },
    MemberExpression(node) {
      if (nameOf(node.property) === "_electron") report(node.start, "reads _electron")
    },
    Property(node) {
      if (nameOf(node.key) === "_electron") report(node.start, "takes _electron out of a module")
    },
  }))

/** A test server that names no host binds every interface of the machine. */
const listensBeyondLoopback = (file: string, source: string) =>
  scan(file, source, (report) => ({
    CallExpression(call) {
      const { callee } = call
      if (callee.type !== "MemberExpression") return
      const [first, second] = call.arguments
      const named = (options: typeof first, key: string) =>
        options?.type === "ObjectExpression" &&
        options.properties.some(
          (property) =>
            property.type === "Property" &&
            nameOf(property.key) === key &&
            isText(property.value, LOOPBACK),
        )
      if (
        nameOf(callee.property) === "listen" &&
        !isText(second, LOOPBACK) &&
        !named(first, "host")
      )
        report(call.start, `listens without the host ${LOOPBACK}`)
      if (
        nameOf(callee.property) === "serve" &&
        nameOf(callee.object) === "Bun" &&
        !named(first, "hostname")
      )
        report(call.start, `serves without the hostname ${LOOPBACK}`)
    },
  }))

const isOutputRead = (node: Argument): boolean => {
  const read = node.type === "CallExpression" ? node.callee : node
  return (
    nameOf(read) === "output" ||
    (read.type === "MemberExpression" && nameOf(read.property) === "output")
  )
}

const textOf = (node: Argument): string | undefined => {
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined
  if (node.type !== "TemplateLiteral") return undefined
  return node.quasis.map(({ value }) => value.cooked ?? value.raw).join("\u0000")
}

/** output() has Chromium's own lines between main's, so a line break inside the text it must hold is for mainOutput() to read. */
const expectsLinesTogetherFromOutput = (file: string, source: string) =>
  scan(file, source, (report) => ({
    CallExpression(call) {
      const { callee } = call
      if (callee.type !== "MemberExpression" || nameOf(callee.property) !== "toContain") return
      let subject = callee.object
      while (subject.type === "MemberExpression") subject = subject.object
      if (subject.type !== "CallExpression") return
      const asked = subject.callee
      const expects =
        nameOf(asked) === "expect" ||
        (asked.type === "MemberExpression" &&
          nameOf(asked.object) === "expect" &&
          nameOf(asked.property) === "poll")
      const read = subject.arguments[0]
      const wanted = call.arguments[0]
      if (!expects || read === undefined || wanted === undefined) return
      const text = textOf(wanted)
      if (isOutputRead(read) && text !== undefined && text.replace(/\n$/u, "").includes("\n"))
        report(call.start, "expects two lines of output() together: read mainOutput()")
    },
  }))

describe("the e2e specs' launch", () => {
  it("is found where _electron is imported, read from a module or taken out of one, and not where a parameter is named so", () => {
    const named = `import { _electron as electron, expect } from "@playwright/test"`
    expect(launchesElectron("a.ts", named)).toEqual(["a.ts:1: imports _electron"])
    expect(launchesElectron("a.ts", "const app = await pw._electron.launch()")).toEqual([
      "a.ts:1: reads _electron",
    ])
    expect(launchesElectron("a.ts", 'const { _electron } = require("playwright")')).toEqual([
      "a.ts:1: takes _electron out of a module",
    ])
    expect(launchesElectron("a.ts", "app.evaluate((_electron, pem) => pem)")).toEqual([])
  })

  const specs = trackedText(ROOT).filter(([file]) => file.startsWith("e2e/") && CODE.test(file))

  it("is read by the specs from e2e/", () => {
    expect(specs.map(([file]) => file)).toContain(FIXTURES)
    expect(specs.map(([file]) => file)).toContain("e2e/launch.spec.ts")
  })

  it("is made by e2e/fixtures.ts alone, which passes the mock keychain and holds the start gate", () => {
    expect(
      specs.flatMap(([file, source]) => (file === FIXTURES ? [] : launchesElectron(file, source))),
    ).toEqual([])
  })

  it("finds the launch in e2e/fixtures.ts, so it is not reading nothing", () => {
    const fixtures = specs.find(([file]) => file === FIXTURES)
    expect(launchesElectron(FIXTURES, fixtures?.[1] ?? "").length).toBeGreaterThan(0)
  })
})

describe("the e2e test servers", () => {
  it("are found where listen or Bun.serve names no loopback host", () => {
    for (const source of [
      "server.listen(0, resolve)",
      "server.listen(0)",
      'server.listen(0, "0.0.0.0", resolve)',
      "server.listen({ port: 0 })",
      "Bun.serve({ port: 0, fetch })",
    ])
      expect(listensBeyondLoopback("a.ts", source), source).toHaveLength(1)
    expect(listensBeyondLoopback("a.ts", "server.listen(0, '127.0.0.1', resolve)")).toEqual([])
    expect(listensBeyondLoopback("a.ts", 'server.listen({ port: 0, host: "127.0.0.1" })')).toEqual(
      [],
    )
    expect(listensBeyondLoopback("a.ts", 'Bun.serve({ hostname: "127.0.0.1", fetch })')).toEqual([])
    expect(listensBeyondLoopback("a.ts", 'const text = "server.listen(0)" // listen(0)')).toEqual(
      [],
    )
  })

  it("listen on 127.0.0.1 only", () => {
    const specs = trackedText(ROOT).filter(([file]) => file.startsWith("e2e/") && CODE.test(file))
    expect(specs.map(([file]) => file)).toContain("e2e/forge-stand-in.ts")
    expect(specs.flatMap(([file, source]) => listensBeyondLoopback(file, source))).toEqual([])
  })
})

describe("a spec that reads main's output", () => {
  it("is found where output() is made to hold two lines together, and not for one line, a count, a poll of mainOutput or a regular expression", () => {
    for (const source of [
      "expect(output()).toContain(`first\\nsecond`)",
      'await expect.poll(output).toContain("first\\nsecond")',
      "expect(launched.output()).not.toContain(`first ${name}\\n  second`)",
    ])
      expect(expectsLinesTogetherFromOutput("a.spec.ts", source), source).toHaveLength(1)
    for (const source of [
      'expect(output()).toContain("first\\n")',
      'expect(output()).toContain("first")',
      'await expect.poll(mainOutput).toContain("first\\nsecond")',
      "expect(output()).toMatch(/first\\n[\\s\\S]*second/)",
      'expect(files()).toContain("first\\nsecond")',
    ])
      expect(expectsLinesTogetherFromOutput("a.spec.ts", source), source).toEqual([])
  })

  it("holds lines together through mainOutput(), which has main's alone", () => {
    const specs = trackedText(ROOT).filter(
      ([file]) => file.startsWith("e2e/") && file.endsWith(".spec.ts"),
    )
    expect(specs.map(([file]) => file)).toContain("e2e/runbook.spec.ts")
    expect(specs.flatMap(([file, source]) => expectsLinesTogetherFromOutput(file, source))).toEqual(
      [],
    )
  })
})
