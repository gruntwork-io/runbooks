/**
 * `loadRunbook`: reads a runbook and each file its blocks name, and parses
 * it. Clients load runbooks through it, so a document's hash covers every
 * script and template a block uses, and a missing one fails at load.
 */
import path from "node:path"
import { Effect } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { FileNotFoundError, FileReadError } from "../errors/index.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { ConfigError } from "./configError.ts"
import type { ParseResult } from "./document.ts"
import { type FileFact, readRunbookFile } from "./files.ts"
import { startParse } from "./parse.ts"

/**
 * The most a runbook file may hold, in bytes: 256 KiB, which holds the
 * largest runbook here, testdata/feature-demos/google-auth (21,872 bytes),
 * twelve times over. It bounds the file, not the parse: the MDX parser's
 * time on an expression attribute grows with the square of its size, at a
 * rate its shape sets. An `env` of entries like `K1: "{{ .outputs.b.v1 }}"`
 * took 9 to 12 s at about 150 KB and 34 s just under 256 KiB, and a chain
 * of template literals 40 s at 80 KB. Bounding the parse's time is a
 * follow-up.
 */
export const MAX_RUNBOOK_BYTES = 256 * 1024

/** The `tooLarge` error that refuses the runbook at `file`, which is `size` bytes. */
const tooLarge = (file: string, size: number): ParseResult => ({
  _tag: "Invalid",
  errors: [
    new ConfigError({
      code: "tooLarge",
      message: `The runbook is ${size} bytes, over the ${MAX_RUNBOOK_BYTES} bytes (${MAX_RUNBOOK_BYTES / 1024} KiB) a runbook file may hold. Move long scripts and templates into files its blocks name, or split it into more than one runbook.`,
      location: { file, span: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } } },
      expected: `at most ${MAX_RUNBOOK_BYTES} bytes`,
    }),
  ],
  warnings: [],
})

/**
 * The runbook at `file`, parsed, with the files its blocks name read from
 * its folder. Fails only when the runbook itself can't be read; every
 * problem in it is a configuration error in the result. It reads at most
 * one byte past `MAX_RUNBOOK_BYTES` of it, and refuses a larger one
 * unparsed.
 */
export const loadRunbook = (
  file: string,
  registry: Registry,
  options: { readonly appVersion: string },
): Effect.Effect<ParseResult, FileNotFoundError | FileReadError, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const head = yield* fs.readFileUpTo(file, MAX_RUNBOOK_BYTES)
    if (head.truncated) return tooLarge(file, (yield* fs.stat(file)).size)
    const parse = startParse(head.text, registry, { file, appVersion: options.appVersion })
    const folder = path.dirname(file)
    const facts = new Map<RunbookPath, FileFact>()
    // The files the blocks name, then the further ones those files say they read, until no more.
    for (let next = parse.files; next.length > 0; next = parse.more(facts))
      for (const named of next) facts.set(named, yield* readRunbookFile(folder, named))
    return parse.finish(facts)
  })
