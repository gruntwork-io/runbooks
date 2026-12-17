import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { tickedItemsIn, tickedTree } from "./ticks.ts"
import { TickKey, type TreeNode } from "./tree.ts"

const text = (value: string): TreeNode => ({ type: "text", value })
const heading = (value: string): TreeNode => ({
  type: "heading",
  depth: 2,
  children: [text(value)],
})
const item = (
  value: string,
  checked: boolean | null = false,
  ...nested: ReadonlyArray<TreeNode>
): TreeNode => ({
  type: "listItem",
  checked,
  children: [
    { type: "paragraph", children: [text(value)] },
    ...(nested.length === 0 ? [] : [{ type: "list", children: nested }]),
  ],
})
const list = (...items: ReadonlyArray<TreeNode>): TreeNode => ({ type: "list", children: items })
const root = (...children: ReadonlyArray<TreeNode>): TreeNode => ({ type: "root", children })

const keysIn = (tree: TreeNode): ReadonlyArray<TickKey> => [...tickedItemsIn(tree).keys()]

const keyed = (
  tree: TreeNode,
  ...scope: Parameters<typeof tickedTree> extends [unknown, ...infer S] ? S : never
) => keysIn(tickedTree(tree, ...scope))

describe("the keys of a task list's items", () => {
  it("gives each task-list item a key of 16 hexadecimal characters, and a plain item or any other node none", () => {
    const made = tickedTree(
      root(
        { type: "paragraph", children: [text("Intro")] },
        list(item("Install"), item("Log in", true), item("Plain item", null)),
      ),
      {},
    )
    const keys = keysIn(made)
    expect(keys).toHaveLength(2)
    for (const key of keys) expect(Schema.is(TickKey)(key)).toBe(true)
    expect(JSON.stringify(made)).not.toContain('"tick":"undefined"')
    const [intro, items] = made.children ?? []
    expect(intro).toEqual({ type: "paragraph", children: [text("Intro")] })
    expect((items?.children ?? []).map((one) => "tick" in one)).toEqual([true, true, false])
  })

  it("keeps a key when the same runbook is read again, whether the box is ticked as written or not", () => {
    const written = (checked: boolean) => root(heading("Setup"), list(item("Install", checked)))
    expect(keyed(written(false), {})).toEqual(keyed(written(false), {}))
    expect(keyed(written(true), {})).toEqual(keyed(written(false), {}))
  })

  it("gives two items of one text under one heading two keys, and keeps the first two when a third is written", () => {
    const two = keyed(root(heading("Setup"), list(item("Install"), item("Install"))), {})
    const three = keyed(
      root(heading("Setup"), list(item("Install"), item("Install"), item("Install"))),
      {},
    )
    expect(new Set(two).size).toBe(2)
    expect(new Set(three).size).toBe(3)
    expect(three.slice(0, 2)).toEqual([...two])
  })

  it("makes another key of the same text under another heading, and of another text, but leaves each key alone when an item elsewhere is added", () => {
    const base = keyed(root(heading("Setup"), list(item("Install"))), {})
    expect(keyed(root(heading("Deploy"), list(item("Install"))), {})).not.toEqual(base)
    expect(keyed(root(heading("Setup"), list(item("Install tools"))), {})).not.toEqual(base)
    expect(keyed(root(heading("Setup"), list(item("Log in"), item("Install"))), {})[1]).toBe(
      base[0]!,
    )
    expect(
      keyed(
        root(heading("Setup"), list(item("Install")), heading("Deploy"), list(item("Ship"))),
        {},
      )[0],
    ).toBe(base[0]!)
  })

  it("keys a nested item by the text of the items it is nested under, and a parent by its own text without its sublist's", () => {
    const tree = (parent: string, child: string) =>
      root(heading("Setup"), list(item(parent, false, item(child))))
    const [parent, child] = keyed(tree("Parent", "Child"), {})
    const [renamedParent, childUnderRenamed] = keyed(tree("Other", "Child"), {})
    const [sameParent, renamedChild] = keyed(tree("Parent", "Renamed"), {})
    expect(sameParent).toBe(parent!)
    expect(renamedChild).not.toBe(child!)
    expect(renamedParent).not.toBe(parent!)
    expect(childUnderRenamed).not.toBe(child!)
  })

  it("keys an item by the block it is in and the prop of that block it is written in", () => {
    const tree = root(list(item("Install")))
    const keys = [
      keyed(tree, {}),
      keyed(tree, { block: "deploy", prop: "description" }),
      keyed(tree, { block: "deploy", prop: "title" }),
      keyed(tree, { block: "other", prop: "description" }),
    ]
    expect(new Set(keys.map((one) => one[0])).size).toBe(4)
    expect(keyed(tree, { block: "deploy", prop: "description" })).toEqual(keys[1]!)
  })

  it("keys the items inside a block by the block's id, and an item outside any block by none", () => {
    const tree = root(
      { type: "block", index: 0, children: [list(item("Install"))] },
      list(item("Log in")),
    )
    const idOf = (id: string | undefined) => (index: number) => (index === 0 ? id : undefined)
    const [inside, outside] = keyed(tree, {}, idOf("deploy"))
    const [otherInside] = keyed(tree, {}, idOf("ship"))
    const [unnamedInside, unnamedOutside] = keyed(tree, {}, idOf(undefined))
    expect(inside).not.toBe(outside!)
    expect(otherInside).not.toBe(inside!)
    expect(outside).toBe(unnamedOutside!)
    expect(unnamedInside).not.toBe(inside!)
  })
})

describe("the ticks a tree holds", () => {
  it("lists each task-list item's key with whether the runbook writes it ticked, in the order written", () => {
    const made = tickedTree(
      root(heading("Setup"), list(item("Install"), item("Log in", true), item("Plain", null))),
      {},
    )
    const keys = keysIn(made)
    expect([...tickedItemsIn(made)]).toEqual([
      [keys[0]!, false],
      [keys[1]!, true],
    ])
  })

  it("lists none of an item that has no key or a key that isn't one", () => {
    const tree = root(
      list(
        item("No key", true),
        Object.assign(item("Bad key", true), { tick: "not-a-key" }),
        Object.assign(item("Upper", true), { tick: "0123456789ABCDEF" }),
        Object.assign(item("Short", true), { tick: "0123" }),
        Object.assign(item("Good", true), { tick: "0123456789abcdef" }),
      ),
    )
    expect([...tickedItemsIn(tree)]).toEqual([
      [Schema.decodeSync(TickKey)("0123456789abcdef"), true],
    ])
  })
})
