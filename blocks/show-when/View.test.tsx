import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockId } from "@runbooks/blocks-core/contract"
import { ShowWhenView } from "./View.tsx"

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
