import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Result, Schema } from "effect"
import {
  type AnyBlock,
  blocksOf,
  folderOf,
  isAlias,
  isChooser,
  type Registry,
} from "@runbooks/blocks-core/registry"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { SharedProps } from "@runbooks/core/document/document"
import { loadRunbook } from "@runbooks/core/document/load"
import { writtenProps } from "@runbooks/core/document/parse"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { TOY_FOLDERS_VARIABLE, TOYS_FOLDER } from "../../baseline/gate/toyBlock.ts"

export const INVISIBLE = "\u202E\u200B\u200D\u2066\u{E0041}\uFEFF\uFE0E\u3164\uFE0F"

export const RUNBOOK = "/rb/runbook.mdx"

const REPOSITORY = path.resolve(import.meta.dir, "../..")

interface Edit {
  readonly from: number
  readonly to: number
  readonly text: string
  readonly label: string
  readonly own?: boolean
}

export interface HostileDocument {
  readonly block: AnyBlock
  readonly fixture: string
  readonly files: Readonly<Record<string, string>>
  readonly plain: Readonly<Record<string, string>>
  readonly folders: ReadonlyArray<string>
  readonly labels: ReadonlyArray<string>
  readonly ownLabels: number
  readonly outputs: ReadonlyArray<string>
}

const FINDS_A_LOGIN: Readonly<Record<string, string>> = {
  AwsAuth: "detect",
  AzureAuth: "tenants",
  GoogleAuth: "detect",
}

const testdataOf = (block: AnyBlock) =>
  path.join(REPOSITORY, "blocks", folderOf(block.name), "testdata")

export function blocksIn(registry: Registry): ReadonlyArray<AnyBlock> {
  const found = new Map<string, AnyBlock>()
  for (const [tag, entry] of Object.entries(registry))
    if (!isAlias(entry)) for (const block of blocksOf(registry, tag)) found.set(block.name, block)
  return [...found.values()]
}

function onlyToysIn(registry: Registry): ReadonlyArray<AnyBlock> | undefined {
  const folders = process.env[TOY_FOLDERS_VARIABLE]
  if (folders === undefined) return undefined
  const toys = blocksIn(registry).filter(({ name }) =>
    existsSync(path.join(TOYS_FOLDER, `${folderOf(name)}.patch`)),
  )
  const inTree = toys.map(({ name }) => folderOf(name)).sort()
  if (toys.length === 0 || folders.split(",").sort().join() !== inTree.join())
    throw new Error(
      `${TOY_FOLDERS_VARIABLE} is ${JSON.stringify(folders)}, and the toys in the tree are ${JSON.stringify(inTree.join())}. Set it to all of those, or leave it unset for every block. \`just gate-toy-block-put <name>\` puts a toy into the tree.`,
    )
  return toys
}

const filesUnder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    statSync(path.join(folder, name)).isFile(),
  )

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

const offsetOf = (source: string, line: number, column: number): number => {
  let at = 0
  for (let n = 1; n < line; n++) at = source.indexOf("\n", at) + 1
  return at + column - 1
}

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

function scalarOf(value: string): string | undefined {
  const trimmed = value.trimEnd()
  const quoted = /^(["'])(.*)\1$/u.exec(trimmed)
  const text = quoted === null ? trimmed : quoted[2]!
  if (text === "" || /["\\]/u.test(text)) return undefined
  if (quoted === null && (/^[[{|>&*!#%@`]/u.test(text) || / #|:$|: /u.test(text))) return undefined
  return text
}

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

function stringEnds(expression: string): ReadonlyArray<number> {
  return [...expression.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/gu)]
    .filter((found) => !/^\s*:/u.test(expression.slice(found.index + found[0].length)))
    .map((found) => found.index + found[0].length - 1)
}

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

const fieldsOf = ({ props }: AnyBlock) =>
  "fields" in props
    ? (props.fields as Readonly<Record<string, Schema.Codec<unknown, unknown>>>)
    : undefined

type Takes = (name: string, value: unknown) => boolean

function takenBy(registry: Registry, block: AnyBlock, tag: string): Takes {
  const own = fieldsOf(block)
  // Another prop may make a chooser pick another block, which takes other props.
  if (own === undefined || isChooser(registry[tag]!)) return () => true
  const fields = new Map(Object.entries({ ...SharedProps.fields, ...own }))
  const taken = new Set(
    writtenProps(registry, block).flatMap((prop) => (prop.kind === "id" ? [] : [prop.name])),
  )
  return (name, value) =>
    (Object.hasOwn(own, name) || taken.has(name)) &&
    Result.isSuccess(Schema.decodeUnknownResult(fields.get(name)!)(value))
}

function editsFor(
  source: string,
  block: AnyBlock,
  tag: string,
  start: number,
  end: number,
  takes: Takes,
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
  const unwritten = (name: string, value: unknown, text: string) => {
    const at = start + 1 + tag.length
    if (!written.has(name) && takes(name, value))
      edits.push({ from: at, to: at, text: ` ${name}=${text}`, label: `${block.name}.${name}` })
  }
  for (const name of new Set([...Object.keys(fieldsOf(block) ?? {}), "title", "description"])) {
    const text = `${block.name}.${name}${INVISIBLE}`
    unwritten(name, text, `"${text}"`)
    unwritten(name, [text], `{["${text}"]}`)
  }
  if (block.class !== "display") {
    const text = `${block.name}.env${INVISIBLE}`
    unwritten("env", { GUARD: text }, `{{ GUARD: "${text}" }}`)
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
        for (const each of flowItems(
          found[3]!.trimEnd(),
          lineStart + line.length - found[3]!.length,
        ))
          rewrite(`${block.name}.yaml.${found[2]}[]`, each.from, each.to, each.scalar)
      else if (item !== null && scalarOf(item[2]!) !== undefined)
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

const applied = (source: string, edits: ReadonlyArray<Edit>): string =>
  [...edits]
    .map((edit, order) => ({ edit, order }))
    .sort((a, b) => b.edit.from - a.edit.from || b.order - a.order)
    .reduce((text, { edit }) => text.slice(0, edit.from) + edit.text + text.slice(edit.to), source)

interface HostileDocuments {
  readonly documents: ReadonlyArray<HostileDocument>
  readonly unusable: ReadonlyArray<string>
  readonly only: ReadonlyArray<string> | undefined
}

export async function hostileDocuments(registry: Registry): Promise<HostileDocuments> {
  const toys = onlyToysIn(registry)
  const documents: HostileDocument[] = []
  const unusable: string[] = []
  for (const block of toys ?? blocksIn(registry)) {
    const testdata = testdataOf(block)
    if (!existsSync(testdata)) {
      unusable.push(`${block.name}: no testdata folder`)
      continue
    }
    const named = FINDS_A_LOGIN[block.name]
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
      if (named !== undefined && fixture !== named) continue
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
      // A prop its block refuses can silence another block's error of the same code.
      const sound = configErrors(base).length === 0
      const editsOf = (own: boolean) =>
        base.document.blocks.flatMap((node) =>
          node._tag === "Configured" && (node.block.name === block.name) === own
            ? editsFor(
                source,
                node.block,
                node.tag,
                offsetOf(source, node.span.start.line, node.span.start.column),
                offsetOf(source, node.span.end.line, node.span.end.column),
                sound ? takenBy(registry, node.block, node.tag) : () => true,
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
  return { documents, unusable, only: toys?.map(({ name }) => name) }
}
