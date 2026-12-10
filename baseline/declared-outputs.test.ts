import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Schema } from "effect"
import * as registry from "@runbooks/blocks"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { loadRunbook } from "@runbooks/core/document/load"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appVersion } from "@runbooks/cli/appVersion"

const ROOT = path.resolve(import.meta.dir, "..")

const RUNBOOKS = [...new Bun.Glob("testdata/**/runbook.mdx").scanSync(ROOT)].sort((a, b) =>
  a.localeCompare(b),
)

const outputReads = (runbook: string) =>
  loadRunbook(path.resolve(ROOT, runbook), registry, { appVersion: appVersion() }).pipe(
    Effect.map((result) => {
      const undeclared = configErrors(result)
        .filter((error) => error.code === "undeclaredOutput")
        .map(({ location, message }) => ({
          file: location.file,
          line: location.span.start.line,
          message,
        }))
      const declared =
        result._tag !== "Parsed"
          ? 0
          : result.document.edges.filter(
              (edge) =>
                edge.source._tag === "Output" &&
                result.document.blocks[edge.to]?._tag === "Configured",
            ).length
      return { checked: declared + undeclared.length, undeclared }
    }),
  )

const KEY = String.raw`(?:sensitive:)?([A-Za-z_][A-Za-z0-9_]*)=`
const ECHOED = new RegExp(String.raw`\b(?:echo|printf)\s+(?:-\w+\s+)*["']?${KEY}`)
const TO_OUTPUT = String.raw`(?<!<)>>?\s*"?\$\{?RUNBOOK_OUTPUT\b`
const REDIRECTED = new RegExp(TO_OUTPUT)
const HEREDOC = new RegExp(String.raw`\bcat\s*${TO_OUTPUT}[^<]*<<-?\s*["']?(\w+)`)
const GROUP_END = new RegExp(String.raw`^\s*\}\s*${TO_OUTPUT}`)
const LINE_KEY = new RegExp(String.raw`^\s*${KEY}`)

const echoed = (line: string, redirected: boolean) =>
  line
    .split(/;|&&|\|\|?/)
    .filter((command) => !redirected || REDIRECTED.test(command))
    .flatMap((command) => ECHOED.exec(command)?.[1] ?? [])

function writtenKeys(script: string): string[] {
  const lines = script.split("\n")
  const keys = new Set<string>()
  for (const [at, line] of lines.entries()) {
    if (line.trimStart().startsWith("#")) continue
    const heredoc = HEREDOC.exec(line)
    if (heredoc !== null) {
      const end = lines.findIndex((body, i) => i > at && body.trim() === heredoc[1])
      for (const body of lines.slice(at + 1, end === -1 ? undefined : end)) {
        const key = LINE_KEY.exec(body)?.[1]
        if (key !== undefined) keys.add(key)
      }
    } else if (GROUP_END.test(line)) {
      let start = at - 1
      while (start >= 0 && lines[start]?.trim() !== "{") start--
      for (const body of lines.slice(start + 1, at))
        for (const key of echoed(body, false)) keys.add(key)
    } else for (const key of echoed(line, true)) keys.add(key)
  }
  return [...keys]
}

interface ScriptWrites {
  readonly command?: string
  readonly path?: string
  readonly declared: ReadonlyArray<string>
}

const scriptWrites =
  <P extends { readonly command?: string; readonly path?: string }>(task: {
    readonly props: Schema.Codec<P, unknown>
    readonly outputs: (p: P) => object
  }) =>
  (props: unknown): ScriptWrites | undefined =>
    Schema.is(task.props)(props)
      ? {
          ...(props.command === undefined ? {} : { command: props.command }),
          ...(props.path === undefined ? {} : { path: props.path }),
          declared: Object.keys(task.outputs(props)),
        }
      : undefined

const SCRIPT_TASKS = new Map([
  [registry.Command.name, scriptWrites(registry.Command)],
  [registry.Check.name, scriptWrites(registry.Check)],
  [registry.Finish.name, scriptWrites(registry.Finish)],
])

const undeclaredWrites = (runbook: string) =>
  loadRunbook(path.join(ROOT, runbook), registry, { appVersion: appVersion() }).pipe(
    Effect.map((parsed) => {
      if (parsed._tag === "Invalid")
        return [`${runbook}: does not parse: ${configErrors(parsed)[0]?.message ?? ""}`]
      return parsed.document.blocks.flatMap((node) => {
        const props =
          node._tag === "Configured" ? SCRIPT_TASKS.get(node.block.name)?.(node.props) : undefined
        if (props === undefined) return []
        const script =
          props.command ??
          (props.path === undefined
            ? ""
            : readFileSync(path.join(ROOT, path.dirname(runbook), props.path), "utf8"))
        return writtenKeys(script)
          .filter((key) => !props.declared.includes(key))
          .map(
            (key) =>
              `${runbook}: <${node.tag} id="${node.idAsWritten ?? ""}"> writes ${key}: add "${key}" to its outputs`,
          )
      })
    }),
  )

describe("declared outputs, against the testdata runbooks", () => {
  it("finds no runbook that reads an output its block does not declare, among the reads it checks", async () => {
    expect(RUNBOOKS.length).toBeGreaterThanOrEqual(44)
    const reads = await Effect.runPromise(
      Effect.forEach(RUNBOOKS, outputReads).pipe(Effect.provide(NodeFileSystemLive)),
    )
    expect(
      reads.flatMap(({ undeclared }) =>
        undeclared.map(
          ({ file, line, message }) => `${path.relative(ROOT, file)}:${line}: ${message}`,
        ),
      ),
    ).toEqual([])
    expect(reads.reduce((total, { checked }) => total + checked, 0)).toBeGreaterThanOrEqual(25)
    const blockOutputs = RUNBOOKS.indexOf("testdata/feature-demos/block-outputs/runbook.mdx")
    expect(reads[blockOutputs]?.checked).toBeGreaterThanOrEqual(12)
  })

  it("names a read of an output its block does not declare, at its line, and counts the reads it checks", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "declared-outputs-"))
    try {
      const runbook = path.join(folder, "runbook.mdx")
      writeFileSync(
        runbook,
        [
          '<Command id="greet" command="echo hi" outputs={["greeting"]} />',
          "",
          '<Command id="reply" command="echo ok" env={{ A: "{{ .outputs.greet.greeting }}", B: "{{ .outputs.greet.greting }}" }} />',
          "",
        ].join("\n"),
      )
      const { checked, undeclared } = await Effect.runPromise(
        outputReads(runbook).pipe(Effect.provide(NodeFileSystemLive)),
      )
      expect(checked).toBe(2)
      expect(undeclared).toHaveLength(1)
      expect(undeclared[0]).toMatchObject({ file: runbook, line: 3 })
      expect(undeclared[0]?.message).toContain("greting")
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it("finds no Command, Check or Finish that writes an output key it does not declare", async () => {
    const writes = await Effect.runPromise(
      Effect.forEach(RUNBOOKS, undeclaredWrites).pipe(Effect.provide(NodeFileSystemLive)),
    )
    expect(writes.flat()).toEqual([])
  })
})

describe("the keys a script writes to $RUNBOOK_OUTPUT", () => {
  it("are each KEY= it writes there as written, in each form testdata uses", () => {
    const script = [
      `echo "a=1" >> "$RUNBOOK_OUTPUT"`,
      `printf 'b=%s\\n' "$B" >> $RUNBOOK_OUTPUT`,
      `echo "sensitive:c=$C" >> "$RUNBOOK_OUTPUT"`,
      `pwd; echo "d=$(pwd)" >> "\${RUNBOOK_OUTPUT:-/dev/null}" && echo done`,
      `cat >> "$RUNBOOK_OUTPUT" <<'END'`,
      `e=1`,
      `END`,
      `{`,
      `  echo "f=1"`,
      `} >>"\${RUNBOOK_OUTPUT:?unset}"`,
    ].join("\n")
    expect(writtenKeys(script).sort()).toEqual(["a", "b", "c", "d", "e", "f"])
  })

  it("leave out a key it computes, a comment, and a line that only passes the file along", () => {
    const script = [
      `echo "$KEY=1" >> "$RUNBOOK_OUTPUT"`,
      `# echo "g=1" >> "$RUNBOOK_OUTPUT"`,
      `./report.sh "$RUNBOOK_OUTPUT"`,
      `touch "$RUNBOOK_OUTPUT"`,
      `echo "h=1 goes to $RUNBOOK_OUTPUT"`,
      `echo "i=1" >&2`,
      `echo "j=1" > out.txt`,
    ].join("\n")
    expect(writtenKeys(script)).toEqual([])
  })
})
