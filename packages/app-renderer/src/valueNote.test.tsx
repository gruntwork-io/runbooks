import { describe, expect, it } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ValueNote } from "./valueNote.tsx"

describe("a field's value note", () => {
  it("says a text's characters no one can see as their code points, and is a note a box can be tied to", () => {
    const html = renderToStaticMarkup(<ValueNote value={"us\u202E-east\u200B\u200B-1"} />)
    expect(html).toContain('role="note"')
    expect(html).toContain("data-value-note")
    expect(html).toContain("us[U+202E]-east[U+200B ×2]-1")
    expect(html).not.toMatch(/[\u202E\u200B]/u)
  })

  it("says a list's and a map's too, as the JSON a person would write", () => {
    expect(renderToStaticMarkup(<ValueNote value={["a", "b\u200B"]} />)).toContain(
      "[&quot;a&quot;,&quot;b[U+200B]&quot;]",
    )
    expect(renderToStaticMarkup(<ValueNote value={{ "k\u2066": "v" }} />)).toContain("k[U+2066]")
  })

  it("is nothing for a value with none, or with a tab or a line break, or with none at all", () => {
    for (const value of ["us-east-1", "a\tb\nc", "", undefined, 3, true, ["a"], { a: "b" }])
      expect(renderToStaticMarkup(<ValueNote value={value} />)).toBe("")
  })
})
