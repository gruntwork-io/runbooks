import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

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
    String.raw`\bcurl(?:\.exe)?\b[^;]{0,200}?[\s"'\x60,]-[a-z]*k[a-z]*(?=[\s"'\x60,)\]]|$)`,
  ].join("|"),
  "giu",
)

const turningOff = (source: string): number[] =>
  Array.from(source.matchAll(TURNS_VERIFICATION_OFF), (found) => found.index)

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
    .filter((file) => !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file))
}

it("turns certificate checks off in no source of the packages or the blocks", () => {
  const files = sources()
  expect(files.length).toBeGreaterThan(0)
  const turning = files.flatMap((file) => {
    const source = readFileSync(path.join(REPO, file), "utf8")
    const lines = source.split("\n")
    return turningOff(source).map(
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
  ]
  for (const source of ways) expect(turningOff(source)).not.toEqual([])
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
  ]
  for (const text of alike) expect(turningOff(text)).toEqual([])
})
