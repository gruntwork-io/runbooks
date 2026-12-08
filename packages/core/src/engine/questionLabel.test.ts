/**
 * A question's `subjectLabel` is a shorter name a window shows for its
 * subject: display only. An answer, a reply or a Cancel names the subject,
 * as the question shows it, never the label, and a label that changes
 * while the question holds is told to clients as the question changing.
 */
import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { defineTask } from "@runbooks/blocks-core/contract"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  type RootsSession,
  type UseRootsSession,
  withRootsSession,
} from "../test-utils/rootSessions.ts"
import { asTask } from "../test-utils/views.ts"

const RUNBOOK = "/rb/runbook.mdx"
const LABEL_FILE = "/rb/label.txt"

/** Asks about `/w/fixed`, labelled with what `label.txt` holds now. */
const Labelled = defineTask({
  name: "Labelled",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ label: Schema.String, subject: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files"],
  outputs: () => ({}),
  question: {
    choices: [{ key: "go", label: "Go", does: "It goes." }],
    ask: (p) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const text = yield* fs.readFile(LABEL_FILE).pipe(Effect.orDie)
        return Option.some({
          subject: p.subject,
          subjectLabel: text.trim(),
          heading: "H",
          message: "M",
          choices: ["go"] as const,
        })
      }),
  },
  run: () => Stream.empty,
  instruction: () => [],
})

const open = <A, E>(
  runbook: string,
  use: (rb: RootsSession, fs: FileSystemShape) => ReturnType<UseRootsSession<A, E>>,
) => {
  const fs = testFileSystem({ [RUNBOOK]: runbook, [LABEL_FILE]: "session/a" })
  return withRootsSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      fileSystem: Layer.succeed(FileSystem, fs),
      blocks: { Labelled },
    },
    (rb) => use(rb, fs),
  )
}

describe("a question's label", () => {
  it("is never what a reply or a Cancel names: those name the subject, and a question that shares the label with another is answered only by its own subject", async () => {
    await open(
      [
        '<Labelled id="x" label="x" subject="/w1/a" />',
        '<Labelled id="y" label="y" subject="/w2/a" />',
      ].join("\n\n"),
      (rb) =>
        Effect.gen(function* () {
          const asked = { _tag: "Asked" }
          expect(yield* rb.ask("x")).toMatchObject({ ...asked, subject: "/w1/a" })
          expect(yield* rb.ask("y")).toMatchObject({ ...asked, subject: "/w2/a" })
          expect(asTask(yield* rb.view("x")).question?.subjectLabel).toBe("session/a")
          expect(asTask(yield* rb.view("y")).question?.subjectLabel).toBe("session/a")
          // The label names no question: asked again, nothing started, the question stays.
          expect(yield* rb.ask("x", "go", "session/a")).toMatchObject({
            ...asked,
            subject: "/w1/a",
          })
          // Another question's subject, whose label is this one's, names none of this block's.
          expect(yield* rb.ask("x", "go", "/w2/a")).toMatchObject({ ...asked, subject: "/w1/a" })
          expect(rb.seen.size).toBe(0)
          expect(yield* rb.cancel("x", "session/a")).toBe("notAsked")
          expect(yield* rb.cancel("x", "/w2/a")).toBe("notAsked")
          expect(asTask(yield* rb.view("x")).question?.subject).toBe("/w1/a")
          // Its own subject answers it, and withdraws the other's question as it should: its own.
          expect((yield* rb.ask("x", "go", "/w1/a"))._tag).toBe("Started")
          expect(yield* rb.cancel("y", "/w2/a")).toBe("cancelled")
        }),
    )
  })

  it("is told to clients as the question changing when it changes while the question holds", async () => {
    await open('<Labelled id="x" label="x" subject="/w1/a" />', (rb, fs) =>
      Effect.gen(function* () {
        const labels = Effect.map(rb.events, (events) =>
          events.flatMap(({ event }) =>
            event._tag === "QuestionChanged" && event.question !== undefined
              ? [event.question.subjectLabel]
              : [],
          ),
        )
        yield* rb.ask("x")
        yield* rb.ask("x")
        expect(yield* labels).toEqual(["session/a"])
        yield* fs.writeFile(LABEL_FILE, "session/b").pipe(Effect.orDie)
        yield* rb.ask("x")
        expect(asTask(yield* rb.view("x")).question?.subjectLabel).toBe("session/b")
        expect(yield* labels).toEqual(["session/a", "session/b"])
        // The subject is the same, so a reply that names it still holds.
        expect((yield* rb.ask("x", "go", "/w1/a"))._tag).toBe("Started")
      }),
    )
  })
})
