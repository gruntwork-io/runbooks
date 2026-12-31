import path from "node:path"
import { Effect } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { FileNotFoundError, FileReadError } from "../errors/index.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { ConfigError, type RunbookErrorCode } from "./configError.ts"
import type { ParseResult } from "./document.ts"
import { type FileFact, readRunbookFile, readRunbookFolder } from "./files.ts"
import { startParse } from "./parse.ts"
import { isRunbookFile, NOT_A_RUNBOOK } from "./runbookFile.ts"

export const MAX_RUNBOOK_BYTES = 256 * 1024

const refused = (
  file: string,
  error: {
    readonly code: RunbookErrorCode
    readonly message: string
    readonly expected?: string
  },
): ParseResult => ({
  _tag: "Invalid",
  errors: [
    new ConfigError({
      ...error,
      location: { file, span: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } } },
    }),
  ],
  warnings: [],
})

const tooLarge = (file: string, size: number): ParseResult =>
  refused(file, {
    code: "tooLarge",
    message: `The runbook is ${size} bytes, over the ${MAX_RUNBOOK_BYTES} bytes (${MAX_RUNBOOK_BYTES / 1024} KiB) a runbook file may hold. Move long scripts and templates into files its blocks name, or split it into more than one runbook.`,
    expected: `at most ${MAX_RUNBOOK_BYTES} bytes`,
  })

interface LoadOptions {
  readonly appVersion: string
  readonly homeFolders?: ReadonlyArray<string> | undefined
}

export const readRunbook = (
  file: string,
  registry: Registry,
  options: LoadOptions,
): Effect.Effect<
  { readonly text: string | undefined; readonly parsed: ParseResult },
  FileNotFoundError | FileReadError,
  FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const head = yield* fs.readFileUpTo(file, MAX_RUNBOOK_BYTES)
    if (!isRunbookFile(file)) {
      const parsed = refused(file, { code: "notARunbook", message: NOT_A_RUNBOOK })
      return { text: undefined, parsed }
    }
    if (head.truncated)
      return { text: undefined, parsed: tooLarge(file, (yield* fs.stat(file)).size) }
    const parse = startParse(head.text, registry, { file, appVersion: options.appVersion })
    const folder = path.dirname(file)
    const facts = new Map<RunbookPath, FileFact>()
    for (let next = parse.files; next.length > 0; next = parse.more(facts))
      for (const named of next) facts.set(named, yield* readRunbookFile(folder, named))
    const parsed = parse.finish(
      facts,
      parse.readsFolder ? yield* readRunbookFolder(folder, options) : undefined,
    )
    return { text: head.text, parsed }
  })

export const loadRunbook = (file: string, registry: Registry, options: LoadOptions) =>
  Effect.map(readRunbook(file, registry, options), ({ parsed }) => parsed)
