import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import postcss, { type AtRule, type Node, type Rule } from "postcss"
import { contentSecurityPolicy } from "./contentSecurityPolicy.ts"

const ROOT = path.resolve(import.meta.dirname, "../../..")
const PAGE = path.join(ROOT, "packages/app-renderer/index.html")
const HOLDERS = ["packages/app-renderer", "packages/ui", "blocks"]

interface Load {
  readonly at: string
  readonly directive: string
  readonly url: string
}

const POLICY = new Map(
  contentSecurityPolicy(undefined)
    .split("; ")
    .map((directive) => {
      const [name = "", ...sources] = directive.split(" ")
      return [name, sources] as const
    }),
)

const schemeOf = (url: string) => /^([a-z][a-z\d+.-]*):/i.exec(url)?.[1]?.toLowerCase()

const isLoad = (url: string) => url !== "" && !url.startsWith("#")

const refuses = (directive: string, url: string): boolean => {
  const sources = POLICY.get(directive) ?? POLICY.get("default-src") ?? []
  const scheme = schemeOf(url)
  return scheme === undefined
    ? !(sources.includes("'self'") && sources.includes("data:"))
    : !sources.includes(`${scheme}:`)
}

const URL_CALL = /(?<![\w-])url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi
const CANDIDATE = /\[[^\s[\]]*?(?<![\w-])url\(\s*['"]?([^)'"\s]*)['"]?\s*\)[^\s[\]]*\]/g
const CSS_IMPORT = /^\s*import\s+(?:[\w*{},\s]+\s+from\s+)?["']([^"']+\.css)(?:\?[^"']*)?["']/gm

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join("/")

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length

const within = (node: Node, name: string): boolean => {
  const up = node.parent
  if (up === undefined) return false
  return (up.type === "atrule" && (up as AtRule).name === name) || within(up, name)
}

interface Manifest {
  readonly style?: string
  readonly exports?: Readonly<Record<string, string | { readonly style?: string }>>
}

function stylesheetOf(specifier: string, from: string): string {
  if (specifier.startsWith(".") || specifier.startsWith("/"))
    return path.resolve(path.dirname(from), specifier)
  const parts = specifier.split("/")
  const size = specifier.startsWith("@") ? 2 : 1
  const folder = path.join(ROOT, "node_modules", ...parts.slice(0, size))
  const subpath = parts.slice(size).join("/")
  const manifest = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as Manifest
  const exported = manifest.exports?.[subpath === "" ? "." : `./${subpath}`]
  const entry =
    (typeof exported === "object" ? exported.style : undefined) ??
    (subpath === "" ? manifest.style : subpath)
  if (entry === undefined)
    throw new Error(`${relative(from)} imports ${specifier}, which names no stylesheet`)
  return path.join(folder, entry)
}

function sheetOf(css: string, file: string) {
  const loads: Load[] = []
  const imports: string[] = []
  const sources: string[] = []
  const at = (node: Node) => `${relative(file)}:${node.source?.start?.line ?? 0}`
  const root = postcss.parse(css, { from: file })
  root.walkDecls((declaration) => {
    const directive = within(declaration, "font-face") ? "font-src" : "img-src"
    for (const match of declaration.value.matchAll(URL_CALL))
      loads.push({ at: at(declaration), directive, url: match[1] ?? match[2] ?? match[3] ?? "" })
  })
  root.walkAtRules((rule) => {
    if (rule.name === "import") {
      const target = /^\s*(?:url\(\s*)?(["']?)([^"')\s]+)\1/.exec(rule.params)?.[2]
      if (target === undefined) throw new Error(`${at(rule)} imports what this test can't read`)
      if (schemeOf(target) === undefined) imports.push(stylesheetOf(target, file))
      else loads.push({ at: at(rule), directive: "style-src", url: target })
      const base = /\bsource\(\s*["']([^"']+)["']\s*\)/.exec(rule.params)?.[1]
      if (base !== undefined) sources.push(path.resolve(path.dirname(file), base))
      return
    }
    const folder =
      rule.name === "source" ? /^\s*["']([^"']+)["']\s*$/.exec(rule.params)?.[1] : undefined
    if (folder !== undefined) sources.push(path.resolve(path.dirname(file), folder))
    for (const match of rule.params.matchAll(CANDIDATE))
      loads.push({ at: at(rule), directive: "img-src", url: match[1] ?? "" })
  })
  return { loads, imports, sources }
}

const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => !file.split(path.sep).includes("node_modules"))
    .map((file) => path.join(folder, file))
    .filter((file) => statSync(file).isFile())

function windowStylesheets() {
  const sheets = new Set<string>()
  const scanned = new Set<string>()
  const loads: Load[] = []
  const read = (file: string) => {
    if (sheets.has(file)) return
    if (!existsSync(file)) throw new Error(`The window loads ${relative(file)}, which isn't there`)
    sheets.add(file)
    const sheet = sheetOf(readFileSync(file, "utf8"), file)
    loads.push(...sheet.loads)
    for (const folder of sheet.sources) scan(folder)
    for (const imported of sheet.imports) read(imported)
  }
  const scan = (folder: string) => {
    if (scanned.has(folder)) return
    if (!statSync(folder).isDirectory())
      throw new Error(`Tailwind reads ${relative(folder)}, which this test reads only as a folder`)
    scanned.add(folder)
    for (const file of filesUnder(folder).filter((each) => !each.endsWith(".css"))) {
      const text = readFileSync(file, "utf8")
      if (/\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
        for (const match of text.matchAll(CSS_IMPORT)) read(stylesheetOf(match[1] ?? "", file))
      for (const match of text.matchAll(CANDIDATE))
        loads.push({
          at: `${relative(file)}:${lineAt(text, match.index)}`,
          directive: "img-src",
          url: match[1] ?? "",
        })
    }
  }
  const page = readFileSync(PAGE, "utf8")
  for (const [link] of page.matchAll(/<link\b[^>]*>/g))
    if (/\brel=["']stylesheet["']/.test(link))
      read(path.resolve(path.dirname(PAGE), /\bhref=["']([^"']+)["']/.exec(link)?.[1] ?? ""))
  if (/<style\b/.test(page))
    throw new Error("index.html has a <style>, which this test doesn't read")
  return { sheets: [...sheets].map(relative), scanned: [...scanned].map(relative), loads }
}

describe("the window's stylesheets, under the window's CSP", () => {
  const found = windowStylesheets()

  it("reach every stylesheet the renderer, the kit and the blocks hold, from the page's link, each @import and the code's imports", () => {
    const held = HOLDERS.flatMap((holder) => filesUnder(path.join(ROOT, holder)))
      .filter((file) => file.endsWith(".css") && !file.split(path.sep).includes("testdata"))
      .map(relative)
    expect(held).toContain("packages/app-renderer/src/app.css")
    expect(held.filter((file) => !found.sheets.includes(file))).toEqual([])
    expect(found.scanned).toEqual(expect.arrayContaining(["packages/app-renderer/src", "blocks"]))
  })

  it("set a color scheme only for the page, light and dark, and for a document with a theme of its own, so what is drawn over the page takes the chosen one", () => {
    const declared: string[] = []
    for (const sheet of found.sheets)
      postcss
        .parse(readFileSync(path.join(ROOT, sheet), "utf8"))
        .walkDecls("color-scheme", (decl) => {
          const selector = (decl.parent as Rule).selector.replace(/\s+/g, " ")
          declared.push(`${sheet} ${selector} ${decl.value}`)
        })
    const markdown = "packages/app-renderer/src/github-markdown.css"
    expect(declared.sort()).toEqual([
      `${markdown} html.dark .markdown-body, .markdown-body[data-theme="dark"] dark`,
      `${markdown} html:not(.dark) .markdown-body:not([data-theme="dark"]), .markdown-body[data-theme="light"] light`,
      "packages/ui/src/theme.css :root light",
      "packages/ui/src/theme.css :root.dark dark",
    ])
  })

  it("load nothing by url() that the policy contentSecurityPolicy() gives refuses, each judged by its own directive", () => {
    const refused = found.loads
      .filter(({ directive, url }) => isLoad(url) && refuses(directive, url))
      .map(({ at, directive, url }) => `${at} ${directive} ${url.slice(0, 60)}`)
    expect(
      refused,
      "The window never draws what its CSP refuses: draw it without a url(), or allow its scheme in contentSecurityPolicy.ts",
    ).toEqual([])
  })

  it("judge an image, a font and an imported stylesheet each by its directive, and skip a comment and a reference within the page", () => {
    const css = [
      '@import url("https://example.invalid/more.css");',
      '.a { mask-image: url("data:image/svg+xml,<svg/>"); }',
      ".b { background: url(runbook-asset://runbook/b.png) }",
      "/* .c { background: url(data:image/png;base64,AA) } */",
      ".d { clip-path: url(#clip) }",
      '@font-face { font-family: F; src: url(./f.woff2) format("woff2") }',
      ".e { @apply bg-[url(data:image/png;base64,AA)]; }",
    ].join("\n")
    const { loads } = sheetOf(css, path.join(ROOT, "packages/app-renderer/src/sample.css"))
    expect(
      [...loads]
        .sort((one, other) => one.at.localeCompare(other.at))
        .map(({ at, directive, url }) => [
          at,
          directive,
          url,
          isLoad(url) && refuses(directive, url),
        ]),
    ).toEqual([
      [
        "packages/app-renderer/src/sample.css:1",
        "style-src",
        "https://example.invalid/more.css",
        true,
      ],
      ["packages/app-renderer/src/sample.css:2", "img-src", "data:image/svg+xml,<svg/>", true],
      ["packages/app-renderer/src/sample.css:3", "img-src", "runbook-asset://runbook/b.png", false],
      ["packages/app-renderer/src/sample.css:5", "img-src", "#clip", false],
      ["packages/app-renderer/src/sample.css:6", "font-src", "./f.woff2", true],
      ["packages/app-renderer/src/sample.css:7", "img-src", "data:image/png;base64,AA", true],
    ])
  })
})
