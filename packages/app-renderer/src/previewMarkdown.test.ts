import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { LIMITS } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { previewMarkdown } from "./previewMarkdown.ts"

// A form's Preview: the window asks the engine (`PreviewMarkdown`) against a
// main that answers as a test says, and gets the tree to draw, or the words
// to show for why there is none. Each answer is the JSON main sends.

const TREE = {
  type: "root",
  children: [
    {
      type: "heading",
      depth: 2,
      children: [{ type: "text", value: "Summary" }],
    },
  ],
}

/** Previews `text`, against a main that answers `answer`. */
const previewing = (text: string, answer: unknown) => {
  const main = fakeMain((tag) => (tag === "PreviewMarkdown" ? answer : undefined))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const outcome = yield* previewMarkdown(engine, text)
        return { outcome, asked: main.asked }
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )
}

describe("a form's Preview", () => {
  it("sends the text as it is, once, and gives the tree the engine answered", async () => {
    const { outcome, asked } = await previewing("## Summary\n- Adds the VPC module", TREE)
    expect(outcome).toEqual({ _tag: "Previewed", tree: TREE })
    expect(asked).toEqual([
      { tag: "PreviewMarkdown", payload: { text: "## Summary\n- Adds the VPC module" } },
    ])
  })

  it("sends a text of the most characters a preview takes, and sends none of one more, which it says is sent as written", async () => {
    const most = "a".repeat(LIMITS.maxPreviewMarkdownChars)
    const sent = await previewing(most, TREE)
    expect(sent.outcome._tag).toBe("Previewed")
    expect(sent.asked).toHaveLength(1)
    const over = await previewing(`${most}a`, TREE)
    expect(over.asked).toEqual([])
    expect(over.outcome).toEqual({
      _tag: "Refused",
      said: "The text is over 65,536 characters, the most a preview reads, so it isn't previewed. It is sent as written.",
    })
  })

  it("counts the characters of a text as a string's length does, as the engine's limit does", async () => {
    // Each emoji is two UTF-16 code units.
    const half = "\u{1F600}".repeat(LIMITS.maxPreviewMarkdownChars / 2)
    expect((await previewing(half, TREE)).outcome._tag).toBe("Previewed")
    expect((await previewing(`${half}\u{1F600}`, TREE)).outcome._tag).toBe("Refused")
  })

  it("gives the engine's words for a text it does not preview, and that the text is sent as written, whichever limit it passed", async () => {
    for (const reason of ["tooMuch", "tooDeep", "tooLarge", "tooSlow"] as const) {
      const message = `The text goes past what a preview takes (${reason}), so it isn't previewed.`
      const { outcome } = await previewing(
        "text",
        fails({ _tag: "MarkdownNotPreviewed", reason, message }),
      )
      expect(outcome).toEqual({ _tag: "Refused", said: `${message} It is sent as written.` })
    }
  })

  it("says in its own words that what reads the text failed, not the engine", async () => {
    const message = "The preview's worker ended (exit code 1) before it answered."
    expect((await previewing("text", fails({ _tag: "PreviewFailed", message }))).outcome).toEqual({
      _tag: "Failed",
      said: `Couldn't preview: ${message}`,
    })
  })

  it("says why no preview came when the engine did not answer it: a command it doesn't take, or a defect", async () => {
    const failed = async (answer: unknown) => (await previewing("text", answer)).outcome
    expect(
      await failed(
        fails({
          _tag: "Forbidden",
          command: "PreviewMarkdown",
          origin: "person",
          reason: "personOnly",
        }),
      ),
    ).toEqual({
      _tag: "Failed",
      said: "Couldn't preview: The engine doesn't take PreviewMarkdown from this window.",
    })
    expect(await failed(dies({ name: "Error", message: "main fell over" }))).toEqual({
      _tag: "Failed",
      said: "Couldn't preview: The engine failed: main fell over",
    })
  })
})
