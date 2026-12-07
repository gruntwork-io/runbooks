import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockId } from "@runbooks/blocks-core/contract"
import { ShowWhenView } from "./View.tsx"

// What ShowWhen's view draws. Hiding it, and its condition in instruction
// mode, are the frame's (packages/app-renderer/src/frame.test.tsx), and
// its place in the window e2e/show-when.spec.ts's.

describe("ShowWhen's view", () => {
  it("draws what is written inside it, and nothing else", () => {
    expect(
      renderToStaticMarkup(
        <ShowWhenView
          props={{
            output: { block: Schema.decodeSync(BlockId)("pick"), key: "PROVIDER" },
            equals: "gitlab",
          }}
        >
          <p>On GitLab.</p>
        </ShowWhenView>,
      ),
    ).toBe("<p>On GitLab.</p>")
  })
})
