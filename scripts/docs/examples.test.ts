import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import { loadRunbook } from "@runbooks/core/document/load"
import { parseRunbook } from "@runbooks/core/document/parse"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { filesIn, patchFiles } from "../../baseline/behaviour-changes.ts"
import { SITE_PAGES } from "./site-pages.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const APP_VERSION = "0.36.0"
const LEFT_OUT_OF_AN_EXAMPLE: ReadonlySet<string> = new Set(["missingReference", "badFile"])

const pages = ["docs/src/content/docs/**/*.{md,mdx}", "blocks/*/docs.mdx", "README.md"]
  .flatMap((glob) => [...new Bun.Glob(glob).scanSync(ROOT)])
  .filter((file) => !file.startsWith(`${SITE_PAGES}/`))
  .sort()

interface Example {
  readonly at: string
  readonly source: string
}

const EARLIER = /\{\/\* Earlier \*\/\}[\s\S]*?(?=\{\/\* Now \*\/\}|$)/gu

function examplesIn(page: string, text: string): Example[] {
  const lines = text.split("\n")
  const found: Example[] = []
  for (let line = 0; line < lines.length; line++) {
    const open = /^(\s*)(`{3,})mdx\b/u.exec(lines[line]!)
    if (open === null) continue
    const [, indent = "", ticks = ""] = open
    const start = line + 1
    line = lines.findIndex((each, at) => at >= start && each.trim() === ticks)
    if (line < 0) throw new Error(`${page}:${start}: the example has no end`)
    found.push({
      at: `${page}:${start}`,
      source: lines
        .slice(start, line)
        .map((each) => (each.startsWith(indent) ? each.slice(indent.length) : each))
        .join("\n")
        .replace(EARLIER, ""),
    })
  }
  return found
}

const problemsIn = (source: string): ReadonlyArray<string> => {
  const parsed = parseRunbook(`${source}\n`, registry, {
    file: "/runbook.mdx",
    appVersion: APP_VERSION,
  })
  const { warnings } = parsed._tag === "Invalid" ? parsed : parsed.document
  return [...configErrors(parsed), ...warnings]
    .filter(({ code }) => !LEFT_OUT_OF_AN_EXAMPLE.has(code))
    .map(({ code, message }) => `${code}: ${message}`)
}

const texts = pages.map((page) => ({ page, text: readFileSync(path.join(ROOT, page), "utf8") }))

const SHOWN = /<SourceFile[^>]*\bfile="([^"]+\.mdx)"/gu
const LINKED = /github\.com\/gruntwork-io\/runbooks\/(?:tree|blob)\/main\/([\w./-]+)/gu

const runbooks = [
  ...new Set(
    texts.flatMap(({ text }) => [
      ...[...text.matchAll(SHOWN)].map(([, file]) => file!),
      ...[...text.matchAll(LINKED)].flatMap(([, file]) => {
        const runbook = file!.endsWith(".mdx") ? file! : path.posix.join(file!, "runbook.mdx")
        return existsSync(path.join(ROOT, runbook)) ? [runbook] : []
      }),
    ]),
  ),
].sort()

describe("the docs' examples", () => {
  const examples = texts.flatMap(({ page, text }) => examplesIn(page, text))

  it("hold no configuration error or warning but for a block or a file the example leaves out", () => {
    expect(examples.length).toBeGreaterThan(100)
    expect(
      examples.flatMap(({ at, source }) =>
        problemsIn(source).map((problem) => `${at}: ${problem}`),
      ),
    ).toEqual([])
  })
})

describe("the runbooks the docs show or link to", () => {
  it("each open with no configuration error", async () => {
    expect(runbooks.length).toBeGreaterThan(5)
    const refused = await Promise.all(
      runbooks.map(async (runbook) => {
        const loaded = await Effect.runPromise(
          loadRunbook(path.join(ROOT, runbook), registry, { appVersion: APP_VERSION }).pipe(
            Effect.provide(NodeFileSystemLive),
          ),
        )
        return configErrors(loaded).map((error) => `${runbook}: ${error.message}`)
      }),
    )
    expect(refused.flat()).toEqual([])
  })

  it("are none that a behaviour change's patch rewrites, so each does what its page says", () => {
    const patched = patchFiles().flatMap(filesIn)
    expect(
      runbooks.filter((runbook) =>
        patched.some((file) => file.startsWith(`${path.posix.dirname(runbook)}/`)),
      ),
    ).toEqual([])
  })
})
