import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import * as registry from "@runbooks/blocks"
import { loadRunbook } from "@runbooks/core/document/load"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { filesIn, patchFiles } from "../../baseline/behaviour-changes.ts"
import { SITE_PAGES } from "./site-pages.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const ABOVE_ANY_VERSION = "999.0.0"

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

interface Problem {
  readonly code: string
  readonly message: string
}

const problemsOf = async (
  runbook: string,
  files: Layer.Layer<FileSystem>,
): Promise<ReadonlyArray<Problem>> => {
  const loaded = await Effect.runPromise(
    loadRunbook(runbook, registry, { appVersion: ABOVE_ANY_VERSION }).pipe(Effect.provide(files)),
  )
  const { warnings } = loaded._tag === "Invalid" ? loaded : loaded.document
  return [...configErrors(loaded), ...warnings]
}

const leftOutOfTheExample = ({ code, message }: Problem): boolean =>
  code === "missingReference" ||
  (code === "badFile" && message.endsWith("The path is relative to the runbook's folder."))

const texts = pages.map((page) => ({ page, text: readFileSync(path.join(ROOT, page), "utf8") }))

const SHOWN = /<SourceFile[^>]*\bfile="([^"]+\.mdx)"/gu
const LINKED = /github\.com\/gruntwork-io\/runbooks\/(?:tree|blob)\/main\/([\w./-]+)/gu

const inRepository = texts.flatMap(({ page, text }) =>
  [...text.matchAll(SHOWN), ...text.matchAll(LINKED)].map(([, file]) => ({ page, file: file! })),
)

const runbooks = [
  ...new Set(
    inRepository
      .map(({ file }) => (file.endsWith(".mdx") ? file : path.posix.join(file, "runbook.mdx")))
      .filter((runbook) => existsSync(path.join(ROOT, runbook))),
  ),
].sort()

describe("the docs' examples", () => {
  const examples = texts.flatMap(({ page, text }) => examplesIn(page, text))

  it("hold no configuration error or warning but for a block or a file the example leaves out", async () => {
    expect(examples.length).toBeGreaterThan(100)
    const problems = await Promise.all(
      examples.map(async ({ at, source }) => {
        const files = testFileSystem({ "/rb/runbook.mdx": `${source}\n` }, ["/rb"])
        return (await problemsOf("/rb/runbook.mdx", Layer.succeed(FileSystem, files)))
          .filter((problem) => !leftOutOfTheExample(problem))
          .map(({ code, message }) => `${at}: ${code}: ${message}`)
      }),
    )
    expect(problems.flat()).toEqual([])
  })
})

describe("the runbooks the docs show or link to", () => {
  it("are there, and so is each other file and folder of this repository a page links to", () => {
    expect(
      inRepository
        .filter(({ file }) => !existsSync(path.join(ROOT, file)))
        .map(({ page, file }) => `${page}: ${file}`),
    ).toEqual([])
  })

  it("each open with no configuration error, and no warning but for a deprecated prop", async () => {
    expect(runbooks.length).toBeGreaterThan(5)
    const problems = await Promise.all(
      runbooks.map(async (runbook) =>
        (await problemsOf(path.join(ROOT, runbook), NodeFileSystemLive))
          .filter(({ code }) => code !== "deprecatedProp")
          .map(({ code, message }) => `${runbook}: ${code}: ${message}`),
      ),
    )
    expect(problems.flat()).toEqual([])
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
