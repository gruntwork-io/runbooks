import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { type Node, parseSync, Visitor } from "oxc-parser"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "../..")
const TURNS_VERIFICATION_OFF = new RegExp(
  [
    "rejectUnauthorized",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "GIT_SSL_NO_VERIFY",
    "ssl" + "Verify",
    "--insec" + "ure",
    "InsecureSkip" + "Verify",
    "ignore-certificate-errors",
    "setCertificateVerifyProc",
    "checkServerIdentity",
    "skip[_-]?tls[_-]?verify",
    "certificate-error",
    "strict[_-]?" + "ssl",
    "no-check-" + "certificate",
    "no-verify-ssl",
    "AZURE_CLI_DISABLE_CONNECTION_VERIFICATION",
    "disable[_-]?ssl[_-]?validation",
    "PYTHONHTTPSVERIFY",
    String.raw`\bcurl(?:\.exe)?\b[^;]{0,200}?[\s"'\x60,]-[a-z]*k[a-z]*(?=[\s"'\x60,)\]]|$)`,
  ].join("|"),
  "giu",
)

const UNKNOWN = String.fromCodePoint(0)
const JOINED = new Set(["concat", "join"])

interface Joined {
  readonly start: number
  readonly end: number
  readonly text: string
}

function joinedTexts(file: string, source: string): Joined[] {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const bound = new Map<string, Node[]>()
  const joins: Node[] = []
  new Visitor({
    VariableDeclarator(node) {
      if (node.id.type === "Identifier" && node.init)
        bound.set(node.id.name, [...(bound.get(node.id.name) ?? []), node.init])
    },
    BinaryExpression(node) {
      if (node.operator === "+") joins.push(node)
    },
    TemplateLiteral(node) {
      if (node.expressions.length > 0) joins.push(node)
    },
    CallExpression(node) {
      const { callee } = node
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        JOINED.has(callee.property.name)
      )
        joins.push(node)
    },
  }).visit(parsed.program)

  const resolved = (node: Node, seen: ReadonlySet<string>): Node | undefined => {
    if (node.type !== "Identifier") return node
    const once = bound.get(node.name)
    return seen.has(node.name) || once?.length !== 1 ? undefined : once[0]
  }
  const textOf = (node: Node | null | undefined, seen: ReadonlySet<string>): string => {
    if (node === null || node === undefined) return UNKNOWN
    if (node.type === "Identifier") {
      const value = resolved(node, seen)
      return value === undefined ? UNKNOWN : textOf(value, new Set([...seen, node.name]))
    }
    if (node.type === "Literal")
      return typeof node.value === "string" || typeof node.value === "number"
        ? String(node.value)
        : UNKNOWN
    if (node.type === "TemplateLiteral")
      return node.quasis
        .map(
          (quasi, at) =>
            (quasi.value.cooked ?? "") +
            (at < node.expressions.length ? textOf(node.expressions[at], seen) : ""),
        )
        .join("")
    if (node.type === "BinaryExpression")
      return node.operator === "+" ? textOf(node.left, seen) + textOf(node.right, seen) : UNKNOWN
    if (
      node.type === "ParenthesizedExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression"
    )
      return textOf(node.expression, seen)
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
      const method = node.callee.property.type === "Identifier" ? node.callee.property.name : ""
      const held = resolved(node.callee.object, seen)
      if (method === "concat")
        return (
          textOf(node.callee.object, seen) + node.arguments.map((one) => textOf(one, seen)).join("")
        )
      if (method === "join" && held?.type === "ArrayExpression") {
        const [separator] = node.arguments
        return held.elements
          .map((element) =>
            element === null || element.type === "SpreadElement" ? UNKNOWN : textOf(element, seen),
          )
          .join(separator === undefined ? "," : textOf(separator, seen))
      }
    }
    return UNKNOWN
  }
  return joins.map((node) => ({ start: node.start, end: node.end, text: textOf(node, new Set()) }))
}

const turningOff = (source: string, file = "a.ts"): number[] => {
  const written = Array.from(source.matchAll(TURNS_VERIFICATION_OFF), (found) => found.index)
  const made = joinedTexts(file, source).filter(
    ({ start, end, text }) =>
      text.match(TURNS_VERIFICATION_OFF) !== null &&
      !written.some((offset) => offset >= start && offset < end),
  )
  const outermost = made.filter(
    (one) =>
      !made.some(
        (other) =>
          other !== one &&
          other.start <= one.start &&
          one.end <= other.end &&
          (other.start < one.start || one.end < other.end),
      ),
  )
  return [...written, ...new Set(outermost.map(({ start }) => start))]
}

const lineAt = (source: string, offset: number): number =>
  source.slice(0, offset).split("\n").length

const sources = (): string[] => {
  const listed = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "-z",
      "--",
      "packages/*.ts",
      "packages/*.tsx",
      "blocks/*.ts",
      "blocks/*.tsx",
    ],
    { cwd: REPO },
  )
  expect(listed.exitCode).toBe(0)
  return listed.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .filter(
      (file) =>
        CHECKED_TEST_SUPPORT.has(file) ||
        !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file),
    )
}

it("turns certificate checks off in no source of the packages or the blocks", () => {
  const files = sources()
  expect(files.length).toBeGreaterThan(0)
  const turning = files.flatMap((file) => {
    const source = readFileSync(path.join(REPO, file), "utf8")
    const lines = source.split("\n")
    return turningOff(source, file).map(
      (offset) => `${file}:${lineAt(source, offset)}: ${lines[lineAt(source, offset) - 1]?.trim()}`,
    )
  })
  expect(turning).toEqual([])
})

it("finds each way a source turns certificate checks off, in any letter case", () => {
  const ways = [
    `const options = { rejectUnauthorized: false }`,
    `process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"`,
    `const env = { GIT_SSL_NO_VERIFY: "1" }`,
    `const args = ["-c", "http.sslVerify=false", "clone"]`,
    `const args = ["-c", "http.sslverify=false", "clone"]`,
    `const args = ["-c", "HTTP.SSLVERIFY=false", "clone"]`,
    `const args = ["--insecure", url]`,
    `const config = { InsecureSkipVerify: true }`,
    `app.commandLine.appendSwitch("ignore-certificate-errors")`,
    `app.commandLine.appendSwitch("Ignore-Certificate-Errors", "1")`,
    `session.setCertificateVerifyProc((request, callback) => callback(0))`,
    `https.request({ checkServerIdentity: () => undefined })`,
    `const config = ["config", "set", "skip_tls_verify", "true"]`,
    `const config = { skip_tls_verify: true }`,
    `const config = { "skip-tls-verify": true }`,
    `app.on("certificate-error", (event, contents, url, error, certificate, callback) => {\n  event.preventDefault()\n  callback(true)\n})`,
    `app.once("certificate-error", (e, w, u, er, c, cb) => { cb( true ) })`,
    `app.on("certificate-error", (e, w, u, er, c, cb) => cb(ok))`,
    `const allow = (e, w, u, er, c, cb) => cb(true)\napp.on("certificate-error", allow)`,
    `app.on("certificate-error", handler)`,
    `const options = { strictSSL: false }`,
    `const options = { strict_ssl: false }`,
    `await run("npm config set strict-ssl false")`,
    `const args = ["--no-check-certificate", url]`,
    "const text = `curl -k ${url}`",
    "const text = `curl -sSk ${url}`",
    `const args = ["curl", "-k", url]`,
    `const args = ["curl", "-sSk", url]`,
    `const args = ["curl", "-sS", "-o", out, "-k", url]`,
    `const args = ["curl.exe", "-K", file]`,
    `const args = [\n  "curl",\n  "-fsSLk",\n]`,
    `const args = ["aws", "s3", "ls", "--no-verify-ssl"]`,
    `const env = { AZURE_CLI_DISABLE_CONNECTION_VERIFICATION: "1" }`,
    `const args = ["config", "set", "auth/disable_ssl_validation", "true"]`,
    `const env = { CLOUDSDK_AUTH_DISABLE_SSL_VALIDATION: "true" }`,
    `const env = { PYTHONHTTPSVERIFY: "0" }`,
  ]
  for (const source of ways) expect(turningOff(source), source).not.toEqual([])
})

it("finds each way a source spells one of them in pieces", () => {
  const split = [
    `process.env["NODE_TLS_" + "REJECT_UNAUTHORIZED"] = "0"`,
    `process.env["NODE_" + "TLS_" + "REJECT_" + "UNAUTHORIZED"] = "0"`,
    "process.env[`NODE_TLS_${'REJECT_UNAUTHORIZED'}`] = '0'",
    `process.env["NODE_TLS_".concat("REJECT_UNAUTHORIZED")] = "0"`,
    `process.env[["NODE_TLS_", "REJECT_UNAUTHORIZED"].join("")] = "0"`,
    `process.env[["NODE", "TLS", "REJECT", "UNAUTHORIZED"].join("_")] = "0"`,
    `const prefix = "NODE_TLS_"\nprocess.env[prefix + "REJECT_UNAUTHORIZED"] = "0"`,
    `const parts = ["NODE_TLS_", "REJECT_UNAUTHORIZED"]\nprocess.env[parts.join("")] = "0"`,
    `const key = "NODE_TLS_" + "REJECT_UNAUTHORIZED"\nprocess.env[key] = "0"`,
    `const options = { ["reject" + "Unauthorized"]: false }`,
    `const flag = "--insec" + "ure"`,
    `const env = { ["GIT_SSL_" + "NO_VERIFY"]: "1" }`,
    `const env = { ["PYTHONHTTPS" + "VERIFY"]: "0" }`,
    `const args = ["aws", "--no-verify-" + "ssl"]`,
    `const text = ("NODE_TLS_" + "REJECT_UNAUTHORIZED") as string`,
    "const line = 'curl -s' + 'k ' + url",
  ]
  for (const source of split) expect(turningOff(source), source).toHaveLength(1)
})

it("reports a piece-wise way once, on the line it starts", () => {
  const written = `const a = 1\nenv["NODE_TLS_REJECT_UNAUTHORIZED" + suffix] = "0"`
  expect(turningOff(written)).toHaveLength(1)
  const apart = `const a = 1\n\nenv[prefix + ("NODE_TLS_" + "REJECT_UNAUTHORIZED")] = "0"`
  expect(turningOff(apart).map((offset) => lineAt(apart, offset))).toEqual([3])
})

it("reports the line of the way it finds, and leaves alone a word that only looks alike", () => {
  const source = `const a = 1\nconst b = { rejectUnauthorized: false }\nconst c = 3`
  expect(turningOff(source).map((offset) => lineAt(source, offset))).toEqual([2])
  const alike = [
    `const INSECURE_SESSION_KEY = "RUNBOOKS_TEST_INSECURE_SESSION_KEY"`,
    `const flags = { allowRunningInsecureContent: false }`,
    `const verified = serverIdentity(host)`,
    `const args = ["curl", "-sS", "--max-time", "5", "-H", "X-Api-Key: 1", "-o", out, url]`,
    "const text = `curl -fsSL --keepalive-time 5 --key ${file} ${url}`",
    `const expected = "curl 60 SSL certificate problem"`,
    `const args = ["git", "-c", "http.sslCAInfo=/x", "-k8"]`,
    `const name = "NODE_TLS_" + "OTHER"`,
    `const name = ["NODE_TLS", "REJECT"].join("_")`,
    `const name = "NODE_TLS_" + suffix`,
    `const key = prefix + "REJECT_UNAUTHORIZED"`,
    `const a = "no-verify" + "-cache"`,
    `const env = { PYTHONPATH: "x", PYTHONHTTPS: "1" }`,
    `const args = ["aws", "s3", "--verify-ssl"]`,
    `const same = "NODE_TLS_"\nconst same = "REJECT_UNAUTHORIZED"\nconst key = same + same`,
  ]
  for (const text of alike) expect(turningOff(text), text).toEqual([])
})
