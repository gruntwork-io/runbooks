/**
 * A hostile version of each registered block's own fixture: the runbook of
 * a block's testdata with characters a reader doesn't see written after
 * each text the block takes, so a block added to the registry is covered
 * with no list to edit.
 *
 * Each text carries a label that names its block and prop
 * (`Admonition.title`), then `INVISIBLE`, so a text that reaches a page with
 * the characters as they are can be named. A text is hostile only where the
 * block's runbook still parses with the same errors and warnings: a prop that
 * takes one of a list, a block's id, a name another block reads, a path of
 * a file are left as they are, since a character there is refused, which the
 * parser's own tests cover.
 *
 * The texts are:
 *
 * - each attribute of the block's tag that is written as a quoted string;
 * - each prop of the block's schema, and a title and a description, the
 *   fixture doesn't write;
 * - each scalar of a YAML fence in the block's element.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import { type AnyBlock, blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { loadRunbook } from "@runbooks/core/document/load"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"

/**
 * A right-to-left override, a zero-width space, a zero-width joiner that
 * joins no emoji, an isolate, a tag character, a byte order mark, a
 * variation selector, a Hangul filler, and an emoji colour selector no emoji
 * takes.
 */
export const INVISIBLE = "\u202E\u200B\u200D\u2066\u{E0041}\uFEFF\uFE0E\u3164\uFE0F"

/** Where a fixture's runbook is, in the memory file system a document is opened in. */
export const RUNBOOK = "/rb/runbook.mdx"

const REPOSITORY = path.resolve(import.meta.dir, "../..")

/** A change to a runbook's text: `text` in place of what is from `from` to `to`. */
interface Edit {
  readonly from: number
  readonly to: number
  readonly text: string
  readonly label: string
  /** Whether it is in the block under test's own element, not another block's in the fixture. */
  readonly own?: boolean
}

/** A block's fixture, hostile: its files with the runbook rewritten, and the labels written. */
export interface HostileDocument {
  readonly block: AnyBlock
  /** The folder of the block's testdata the runbook is from. */
  readonly fixture: string
  readonly files: Readonly<Record<string, string>>
  /** The fixture's files as they are written, its runbook with no hostile text: what a block opens with when a provider's text is the hostile one. */
  readonly plain: Readonly<Record<string, string>>
  readonly folders: ReadonlyArray<string>
  readonly labels: ReadonlyArray<string>
  /** How many of the labels are the block's own. */
  readonly ownLabels: number
  /** The name of each output the document's blocks declare: what a script of the fixture may write to its outputs file. */
  readonly outputs: ReadonlyArray<string>
}

/** The folder of `block`'s files: its name in kebab case. */
const folderOf = (block: AnyBlock) =>
  path.join(
    REPOSITORY,
    "blocks",
    block.name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase(),
    "testdata",
  )

/** Each block in `registry`, a chooser's variants each, none twice. */
export function blocksIn(registry: Registry): ReadonlyArray<AnyBlock> {
  const found = new Map<string, AnyBlock>()
  for (const [tag, entry] of Object.entries(registry))
    if (!isAlias(entry)) for (const block of blocksOf(registry, tag)) found.set(block.name, block)
  return [...found.values()]
}

/** Each file under `folder`, by its path from it. */
const filesUnder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    statSync(path.join(folder, name)).isFile(),
  )

/** The runbook at `source`, with the other files of `files`, loaded as the engine loads it. */
const load = (
  registry: Registry,
  files: Readonly<Record<string, string>>,
  folders: ReadonlyArray<string>,
) =>
  Effect.runPromise(
    loadRunbook(RUNBOOK, registry, { appVersion: "0.31.0" }).pipe(
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ ...files }, ["/rb", ...folders]))),
    ),
  )

/** The offset of a line and column (from 1) in `source`. */
const offsetOf = (source: string, line: number, column: number): number => {
  let at = 0
  for (let n = 1; n < line; n++) at = source.indexOf("\n", at) + 1
  return at + column - 1
}

/** The offset just past the `>` that ends the opening tag at `start`: past quoted text, `{}` and template literals. */
function tagEnd(source: string, start: number): number {
  let depth = 0
  let quote: string | undefined
  for (let at = start; at < source.length; at++) {
    const char = source[at]!
    if (quote !== undefined) {
      if (char === "\\") at++
      else if (char === quote) quote = undefined
    } else if (char === '"' || char === "'" || char === "`") quote = char
    else if (char === "{") depth++
    else if (char === "}") depth--
    else if (char === ">" && depth === 0) return at + 1
  }
  return source.length
}

/** What a plain or quoted YAML scalar says, or undefined for one this doesn't rewrite: a flow, a block scalar, a comment, an anchor or a tag. */
function scalarOf(value: string): string | undefined {
  const trimmed = value.trimEnd()
  const quoted = /^(["'])(.*)\1$/u.exec(trimmed)
  const text = quoted === null ? trimmed : quoted[2]!
  if (text === "" || /["\\]/u.test(text)) return undefined
  if (quoted === null && (/^[[{|>&*!#%@`]/u.test(text) || / #|:$|: /u.test(text))) return undefined
  return text
}

/** The offset of the `}` that closes the `{` at `open`, past quoted text and nested braces, or undefined. */
function closeBrace(source: string, open: number): number | undefined {
  let depth = 0
  let quote: string | undefined
  for (let at = open; at < source.length; at++) {
    const char = source[at]!
    if (quote !== undefined) {
      if (char === "\\") at++
      else if (char === quote) quote = undefined
    } else if (char === '"' || char === "'" || char === "`") quote = char
    else if (char === "{") depth++
    else if (char === "}" && --depth === 0) return at
  }
  return undefined
}

/**
 * Where each text a `{ }` expression holds is, as the offset of the quote
 * that ends it: a quoted string, not a key (`{ block: "x" }` has `x`, and
 * `{ "A": "x" }` has `x`).
 */
function stringEnds(expression: string): ReadonlyArray<number> {
  return [...expression.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/gu)]
    .filter((found) => !/^\s*:/u.test(expression.slice(found.index + found[0].length)))
    .map((found) => found.index + found[0].length - 1)
}

/** Each item of the flow sequence `[a, "b"]` that is a scalar this rewrites, by its offset in the line and its text. */
function flowItems(
  value: string,
  at: number,
): ReadonlyArray<{ readonly from: number; readonly to: number; readonly scalar: string }> {
  if (!value.startsWith("[") || !value.endsWith("]")) return []
  const items: { from: number; to: number; scalar: string }[] = []
  let cursor = 1
  for (const item of value.slice(1, -1).split(",")) {
    const lead = item.length - item.trimStart().length
    const scalar = scalarOf(item)
    if (scalar !== undefined)
      items.push({ from: at + cursor + lead, to: at + cursor + item.trimEnd().length, scalar })
    cursor += item.length + 1
  }
  return items
}

/** Each edit that makes the block's element at `start` to `end` hostile: its attributes, its absent props, its YAML. */
function editsFor(
  source: string,
  block: AnyBlock,
  tag: string,
  start: number,
  end: number,
): ReadonlyArray<Edit> {
  const edits: Edit[] = []
  const opening = tagEnd(source, start)
  const tagText = source.slice(start, opening)
  const written = new Set(
    [...tagText.matchAll(/\s([A-Za-z][\w-]*)(?==|\s|\/|>)/gu)].map((m) => m[1]),
  )
  for (const found of tagText.matchAll(/\s([A-Za-z][\w-]*)="([^"\n]*)"/gu)) {
    const [text, name = ""] = found
    if (name === "id") continue
    const label = `${block.name}.${name}`
    const at = start + found.index + text.length - 1
    edits.push({ from: at, to: at, text: `${label}${INVISIBLE}`, label })
  }
  // Each text in a prop written as an expression: a list, an object.
  for (const found of tagText.matchAll(/\s([A-Za-z][\w-]*)=\{/gu)) {
    const name = found[1]!
    const open = start + found.index + found[0].length - 1
    const close = closeBrace(source, open)
    if (close === undefined || name === "id") continue
    stringEnds(source.slice(open, close + 1)).forEach((quote, order) => {
      const label = `${block.name}.${name}[${order}]`
      const at = open + quote
      edits.push({ from: at, to: at, text: `${label}${INVISIBLE}`, label })
    })
  }
  const props = "fields" in block.props ? Object.keys(block.props.fields as object) : []
  for (const name of new Set([...props, "title", "description"])) {
    if (written.has(name)) continue
    const label = `${block.name}.${name}`
    const at = start + 1 + tag.length
    edits.push({ from: at, to: at, text: ` ${name}="${label}${INVISIBLE}"`, label })
    // A prop that takes a list of texts, as `dirLabels` does.
    edits.push({ from: at, to: at, text: ` ${name}={["${label}${INVISIBLE}"]}`, label })
  }
  if (block.class !== "display" && !written.has("env")) {
    const label = `${block.name}.env`
    const at = start + 1 + tag.length
    edits.push({ from: at, to: at, text: ` env={{ GUARD: "${label}${INVISIBLE}" }}`, label })
  }
  let fenced = false
  let lineStart = start
  for (const line of source.slice(start, end).split("\n")) {
    if (/^\s*```/u.test(line)) fenced = !fenced
    else if (fenced) {
      const found = /^(\s*(?:-\s+)?)([A-Za-z][\w-]*):\s+(\S.*)$/u.exec(line)
      const scalar = found === null ? undefined : scalarOf(found[3]!)
      const item = found === null ? /^(\s*-\s+)(\S.*)$/u.exec(line) : null
      const rewrite = (label: string, from: number, to: number, text: string) =>
        edits.push({ from, to, text: `"${text}${label}${INVISIBLE}"`, label })
      if (found !== null && scalar !== undefined)
        rewrite(
          `${block.name}.yaml.${found[2]}`,
          lineStart + line.length - found[3]!.length,
          lineStart + line.length,
          scalar,
        )
      else if (found !== null)
        // A flow list, as `options: [a, b]`.
        for (const each of flowItems(
          found[3]!.trimEnd(),
          lineStart + line.length - found[3]!.length,
        ))
          rewrite(`${block.name}.yaml.${found[2]}[]`, each.from, each.to, each.scalar)
      else if (item !== null && scalarOf(item[2]!) !== undefined)
        // An item of a block list, as `- a`.
        rewrite(
          `${block.name}.yaml.item`,
          lineStart + item[1]!.length,
          lineStart + line.length,
          scalarOf(item[2]!)!,
        )
    }
    lineStart += line.length + 1
  }
  return edits
}

/** `source` with `edits` made, from the last to the first. */
const applied = (source: string, edits: ReadonlyArray<Edit>): string =>
  [...edits]
    .map((edit, order) => ({ edit, order }))
    .sort((a, b) => b.edit.from - a.edit.from || b.order - a.order)
    .reduce((text, { edit }) => text.slice(0, edit.from) + edit.text + text.slice(edit.to), source)

/** What `hostileDocuments` made: a document for each block it could, and why it could for the others. */
interface HostileDocuments {
  readonly documents: ReadonlyArray<HostileDocument>
  /** Each block with no fixture to make hostile, and each fixture of a block that doesn't open, with why. */
  readonly unusable: ReadonlyArray<string>
}

/**
 * The most hostile fixture of each block in `registry`: the one whose
 * runbook takes the most of the texts above. A block with no fixture, and a
 * fixture with no runbook or one that doesn't parse, are `unusable`, not
 * skipped: the guard says what it didn't open.
 */
export async function hostileDocuments(registry: Registry): Promise<HostileDocuments> {
  const documents: HostileDocument[] = []
  const unusable: string[] = []
  for (const block of blocksIn(registry)) {
    const testdata = folderOf(block)
    if (!existsSync(testdata)) {
      unusable.push(`${block.name}: no testdata folder`)
      continue
    }
    let best: HostileDocument | undefined
    for (const fixture of readdirSync(testdata).sort()) {
      const folder = path.join(testdata, fixture)
      const files: Record<string, string> = {}
      for (const name of filesUnder(folder))
        files[path.posix.join("/rb", name.split(path.sep).join("/"))] = readFileSync(
          path.join(folder, name),
          "utf8",
        )
      const folders = readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((name) => statSync(path.join(folder, name)).isDirectory())
        .map((name) => path.posix.join("/rb", name.split(path.sep).join("/")))
      const source = files[RUNBOOK]
      if (source === undefined) {
        unusable.push(`${block.name} ${fixture}: no runbook.mdx`)
        continue
      }
      const base = await load(registry, files, folders)
      if (base._tag !== "Parsed") {
        unusable.push(`${block.name} ${fixture}: doesn't parse (${base._tag})`)
        continue
      }
      // The codes of the errors and of the warnings: a prop the block doesn't take is only a warning.
      const codes = (result: Awaited<ReturnType<typeof load>>) =>
        [
          ...configErrors(result).map((error) => error.code),
          ...(result._tag === "Parsed" ? result.document.warnings : result.warnings).map(
            (warning) => `warning ${warning.code}`,
          ),
        ].join()
      const baseCodes = codes(base)
      const outputs = [
        ...new Set(
          base.document.blocks.flatMap((node) =>
            node._tag === "Configured" && node.block.class !== "display"
              ? Object.keys(node.block.outputs(node.props))
              : [],
          ),
        ),
      ]
      // The block's own elements first, then every other block's in the fixture: what one block
      // writes another draws, as a next run draws the value of an input it reads.
      const editsOf = (own: boolean) =>
        base.document.blocks.flatMap((node) =>
          node._tag === "Configured" && (node.block.name === block.name) === own
            ? editsFor(
                source,
                node.block,
                node.tag,
                offsetOf(source, node.span.start.line, node.span.start.column),
                offsetOf(source, node.span.end.line, node.span.end.column),
              ).map((edit) => ({ ...edit, own }))
            : [],
        )
      const candidates = [...editsOf(true), ...editsOf(false)]
      const holds = async (edits: ReadonlyArray<Edit>) =>
        codes(await load(registry, { ...files, [RUNBOOK]: applied(source, edits) }, folders)) ===
        baseCodes
      let kept: Edit[] = []
      for (const edit of candidates) if (await holds([edit])) kept.push(edit)
      while (kept.length > 0 && !(await holds(kept))) kept = kept.slice(0, -1)
      const labels = [...new Set(kept.map((edit) => edit.label))]
      const ownLabels = new Set(kept.filter((edit) => edit.own).map((edit) => edit.label)).size
      // The fixture whose runbook has the most of the block's own texts hostile, then the most in all.
      if (
        best === undefined ||
        ownLabels > best.ownLabels ||
        (ownLabels === best.ownLabels && labels.length > best.labels.length)
      )
        best = {
          block,
          fixture,
          files: { ...files, [RUNBOOK]: applied(source, kept) },
          plain: files,
          folders,
          labels,
          ownLabels,
          outputs,
        }
    }
    if (best === undefined) unusable.push(`${block.name}: no fixture opens`)
    else documents.push(best)
  }
  return { documents, unusable }
}
