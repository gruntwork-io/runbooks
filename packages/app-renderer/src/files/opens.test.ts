import { describe, expect, test } from "bun:test"
import { afterRead, type FilesPlace, type FilesRead, shownBy } from "./opens.ts"

const read = (changes: Partial<FilesRead> = {}): FilesRead => ({
  holds: false,
  answered: false,
  wide: true,
  ...changes,
})

const place = (opens: FilesPlace["opens"], open?: boolean): FilesPlace => ({ open, opens })

describe("when Files opens by itself", () => {
  test("never once it was opened or closed", () => {
    for (const opens of ["held", "opening", "made"] as const)
      for (const open of [true, false]) {
        const chosen = place(opens, open)
        expect(afterRead(chosen, read({ holds: true, answered: true }))).toBe(chosen)
        expect(shownBy(chosen, true)).toBe(open)
      }
  })

  test("held: when it holds something in a wide window, and then stays", () => {
    const held = place("held")
    expect(afterRead(held, read({ holds: true }))).toEqual(place("held", true))
    expect(afterRead(held, read({ holds: true, wide: false }))).toBe(held)
    expect(afterRead(held, read({ answered: true }))).toBe(held)
    expect(shownBy(held, true)).toBe(true)
    expect(shownBy(held, false)).toBe(false)
  })

  test("opening: what the session already has leaves it closed for good", () => {
    const opening = place("opening")
    for (const wide of [true, false])
      expect(afterRead(opening, read({ holds: true, wide }))).toEqual(place("made", false))
    expect(afterRead(opening, read({ answered: true }))).toEqual(place("made"))
    expect(afterRead(opening, read())).toBe(opening)
    expect(shownBy(opening, true)).toBe(false)
  })

  test("made: what is made later opens it in a wide window, and in a narrow one never", () => {
    const made = place("made")
    expect(afterRead(made, read({ answered: true }))).toBe(made)
    expect(afterRead(made, read({ holds: true }))).toEqual(place("made", true))
    expect(afterRead(made, read({ holds: true, wide: false }))).toEqual(place("made", false))
    expect(shownBy(made, true)).toBe(false)
  })
})
