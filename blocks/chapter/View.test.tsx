import { describe, expect, it } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChapterView } from "./View.tsx"

// What Chapter's view draws from its props and its content. Its place in
// the window, with the blocks inside it in their frames, is
// e2e/chapter.spec.ts's.

describe("Chapter's view", () => {
  it("draws its content as a region named by its title, and nothing else", () => {
    expect(
      renderToStaticMarkup(
        <ChapterView props={{ title: "Deploy" }}>
          <h2>Ship it</h2>
          <p>Run the deploy.</p>
        </ChapterView>,
      ),
    ).toBe('<section aria-label="Deploy"><h2>Ship it</h2><p>Run the deploy.</p></section>')
  })
})
