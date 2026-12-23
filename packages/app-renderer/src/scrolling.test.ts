import { afterAll, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { bringIntoView, placeAtOnce } = await import("./scrolling.ts")

const frame = () =>
  new Promise((resolve) => {
    requestAnimationFrame(resolve)
  })

function placing(): { readonly placed: string[]; readonly place: (name: string) => void } {
  const placed: string[] = []
  return { placed, place: (name) => placeAtOnce(() => void placed.push(name)) }
}

describe("a place set at once", () => {
  it("is set again a frame later, once", async () => {
    const { placed, place } = placing()
    place("here")
    expect(placed).toEqual(["here"])
    await frame()
    await frame()
    expect(placed).toEqual(["here", "here"])
  })

  it("isn't set again once another place is set", async () => {
    const { placed, place } = placing()
    place("first")
    place("second")
    await frame()
    expect(placed).toEqual(["first", "second", "second"])
  })

  it("isn't set again once something is brought into view", async () => {
    const { placed, place } = placing()
    place("here")
    bringIntoView(document.createElement("div"), "center")
    await frame()
    expect(placed).toEqual(["here"])
  })
})
