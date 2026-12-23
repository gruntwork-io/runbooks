import { describe, expect, it } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ShowWhenView } from "./View.tsx"

describe("ShowWhen's view", () => {
  it("draws what is written inside it, and nothing else", () => {
    expect(
      renderToStaticMarkup(
        <ShowWhenView>
          <p>On GitLab.</p>
        </ShowWhenView>,
      ),
    ).toBe("<p>On GitLab.</p>")
  })
})
