import { describe, expect, it } from "bun:test"
import { filesInTreeOrder, rowsOf, treeOf } from "./tree.ts"

const PATHS = ["config/static.txt", "README.md", "config/app.yaml", "notes/inline.txt", "a.txt"]

/** Each row as `name@level`, as the tree shows it. */
const shown = (open: ReadonlySet<string> | "all") =>
  rowsOf(treeOf(PATHS), open).map(({ node, level }) => `${node.name}@${level}`)

describe("the generated files' tree", () => {
  it("puts folders first, each kind by name, with folders closed at first", () => {
    expect(shown(new Set())).toEqual(["config@1", "notes@1", "a.txt@1", "README.md@1"])
  })

  it("shows an open folder's files under it, one level in, and only an open one's", () => {
    expect(shown(new Set(["config"]))).toEqual([
      "config@1",
      "app.yaml@2",
      "static.txt@2",
      "notes@1",
      "a.txt@1",
      "README.md@1",
    ])
    // A folder inside a closed one stays out, open or not.
    const nested = treeOf(["a/b/c.txt"])
    expect(rowsOf(nested, new Set(["a/b"])).map(({ node }) => node.path)).toEqual(["a"])
    expect(rowsOf(nested, new Set(["a", "a/b"])).map(({ node }) => node.path)).toEqual([
      "a",
      "a/b",
      "a/b/c.txt",
    ])
  })

  it("gives each row its place among its folder's, as a tree item says it", () => {
    const rows = rowsOf(treeOf(PATHS), new Set(["config"]))
    expect(rows.map(({ setSize, position }) => `${position}/${setSize}`)).toEqual([
      "1/4",
      "1/2",
      "2/2",
      "2/4",
      "3/4",
      "4/4",
    ])
  })

  it("orders the files' cards as the tree, every folder open", () => {
    expect(filesInTreeOrder(treeOf(PATHS))).toEqual([
      "config/app.yaml",
      "config/static.txt",
      "notes/inline.txt",
      "a.txt",
      "README.md",
    ])
  })
})
