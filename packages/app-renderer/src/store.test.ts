import { describe, expect, it } from "bun:test"
import { makeStore } from "./store.ts"

describe("a store the window keeps", () => {
  it("gives the value it was made with, then each value set", () => {
    const store = makeStore<number>(1)
    expect(store.get()).toBe(1)
    store.set(2)
    expect(store.get()).toBe(2)
  })

  it("tells each listener of each change, until the listener stops listening", () => {
    const store = makeStore("a")
    const heard: string[] = []
    const stopFirst = store.subscribe(() => heard.push(`first ${store.get()}`))
    store.subscribe(() => heard.push(`second ${store.get()}`))
    store.set("b")
    stopFirst()
    store.set("c")
    expect(heard).toEqual(["first b", "second b", "second c"])
  })
})
