import { describe, expect, it } from "bun:test"
import { makeWindow } from "./window.ts"

/** A window of strings, each its length in characters. */
const windowOf = (items: number, chars: number, start?: number) =>
  makeWindow<string>({ items, chars, charsOf: (item) => item.length }, start)

describe("a window", () => {
  it("keeps its last `items`, each at its place in the whole list", () => {
    const window = windowOf(3, 1_000)
    window.push(["a", "b"])
    window.push(["c", "d", "e"])
    expect([window.start(), window.end()]).toEqual([2, 5])
    expect(window.slice(0)).toEqual(["c", "d", "e"])
    expect(window.slice(3, 4)).toEqual(["d"])
  })

  it("keeps at most `chars` characters, the oldest going first, each counted at its own size", () => {
    const window = windowOf(100, 10)
    const kept = () => [window.start(), window.slice(0)]
    window.push(["a", "bbbbb"])
    window.push(["cccc"])
    expect(kept()).toEqual([0, ["a", "bbbbb", "cccc"]])
    // 12: "a" goes, then "bbbbb".
    window.push(["dd"])
    expect(kept()).toEqual([2, ["cccc", "dd"]])
    window.push(["eeee"])
    expect(kept()).toEqual([2, ["cccc", "dd", "eeee"]])
    // 11: "cccc" goes, which leaves room for "g".
    window.push(["f"])
    expect(kept()).toEqual([3, ["dd", "eeee", "f"]])
    window.push(["g"])
    expect(kept()).toEqual([3, ["dd", "eeee", "f", "g"]])
    // 13: "dd" and "eeee" go; then 13 again: "f", "g" and "hhhhh".
    window.push(["hhhhh"])
    expect(kept()).toEqual([5, ["f", "g", "hhhhh"]])
    window.push(["iiiiii"])
    expect(kept()).toEqual([8, ["iiiiii"]])
  })

  it("keeps the newest item, whatever its size", () => {
    const window = windowOf(100, 3)
    window.push(["ab", "cdefgh"])
    expect([window.start(), window.end(), window.slice(0)]).toEqual([1, 2, ["cdefgh"]])
  })

  it("numbers on from the items its list had before it", () => {
    const window = windowOf(2, 1_000, 7)
    expect([window.start(), window.end(), window.slice(0)]).toEqual([7, 7, []])
    window.push(["a", "b", "c"])
    expect([window.start(), window.end(), window.slice(0)]).toEqual([8, 10, ["b", "c"]])
    window.push(["d"])
    window.push(["e"])
    expect([window.start(), window.end(), window.slice(0)]).toEqual([10, 12, ["d", "e"]])
    // From before the first kept item, a slice starts at it; one that ends before it holds none.
    expect([window.slice(9, 11), window.slice(0, 10), window.slice(0, 9)]).toEqual([["d"], [], []])
  })

  it("holds none of the items it dropped, so they can be collected", async () => {
    const window = makeWindow<object>({ items: 2, chars: 1_000, charsOf: () => 1 })
    const refs: Array<WeakRef<object>> = []
    for (let n = 0; n < 1_000; n++) {
      const item = { n }
      refs.push(new WeakRef(item))
      window.push([item])
    }
    // A WeakRef keeps its item until the job that made it ends.
    await Bun.sleep(0)
    Bun.gc(true)
    // The two kept, and at most a few that a conservative scan of the stack keeps.
    expect(refs.filter((ref) => ref.deref() !== undefined).length).toBeLessThan(20)
    // Read after the scan, so the window itself is still reachable when the collector runs.
    expect([window.start(), window.end(), window.slice(0)]).toEqual([
      998,
      1_000,
      [{ n: 998 }, { n: 999 }],
    ])
  })
})
