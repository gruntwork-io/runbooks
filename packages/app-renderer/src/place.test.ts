import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { keepFiles, keepPlace, takeFiles, takePlace } = await import("./place.ts")

const KEY = "runbooks.place"
const PLACE = {
  session: "s-1",
  page: 2,
  at: { _tag: "Heading", text: "Rollback plan", turn: 1, outside: false },
} as const

afterEach(() => window.sessionStorage.clear())

function withStorage(storage: () => Partial<Storage>, during: () => void) {
  const own = Object.getOwnPropertyDescriptor(window, "sessionStorage")
  Object.defineProperty(window, "sessionStorage", { configurable: true, get: storage })
  try {
    during()
  } finally {
    if (own === undefined) Reflect.deleteProperty(window, "sessionStorage")
    else Object.defineProperty(window, "sessionStorage", own)
  }
}

const refused = () => {
  throw new Error("The page may not use storage.")
}

describe("the place a page keeps for the one loaded after it", () => {
  it("is taken once, by the same session", () => {
    keepPlace(PLACE)
    expect(takePlace("s-1")).toEqual(PLACE)
    expect(takePlace("s-1")).toBeUndefined()
  })

  it("is dropped, not left for later, by another session or by none", () => {
    for (const session of ["s-2", undefined]) {
      keepPlace(PLACE)
      expect(takePlace(session)).toBeUndefined()
      expect(takePlace("s-1")).toBeUndefined()
    }
  })

  it.each([
    "not JSON",
    "null",
    JSON.stringify({ session: "s-1", page: 0 }),
    JSON.stringify({ ...PLACE, page: -1 }),
    JSON.stringify({ ...PLACE, page: 1.5 }),
    JSON.stringify({ ...PLACE, at: { _tag: "Middle" } }),
    JSON.stringify({ ...PLACE, at: { ...PLACE.at, turn: -1 } }),
  ])("is nothing when what is stored is %s", (stored) => {
    window.sessionStorage.setItem(KEY, stored)
    expect(takePlace("s-1")).toBeUndefined()
    expect(window.sessionStorage.getItem(KEY)).toBeNull()
  })

  it("is nothing, and nothing is thrown, when the storage can't be reached", () => {
    withStorage(refused, () => {
      keepPlace(PLACE)
      expect(takePlace("s-1")).toBeUndefined()
    })
  })

  it("isn't kept, and nothing is thrown, when the storage refuses a write", () => {
    withStorage(
      () => ({ setItem: refused, getItem: () => null }),
      () => {
        keepPlace(PLACE)
        expect(takePlace("s-1")).toBeUndefined()
      },
    )
  })

  it("isn't used when it can't be removed, as a later load would use it again", () => {
    keepPlace(PLACE)
    const stored = window.sessionStorage.getItem(KEY)
    withStorage(
      () => ({ getItem: () => stored, removeItem: refused }),
      () => expect(takePlace("s-1")).toBeUndefined(),
    )
  })
})

describe("what Files keeps for the page loaded after it", () => {
  it("is read with or without what a narrow window showed", () => {
    const without = { session: "s-1", open: true, opens: "made" } as const
    for (const kept of [without, { ...without, narrow: "files", over: true } as const]) {
      keepFiles(kept)
      expect(takeFiles("s-1")).toEqual(kept)
    }
  })
})
