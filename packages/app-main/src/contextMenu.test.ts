import { describe, expect, it } from "bun:test"
import type { MenuItemConstructorOptions } from "electron"
import { type ContextMenuAsk, contextMenuTemplate } from "./contextMenu.ts"

const NOTHING: ContextMenuAsk = {
  linkURL: "",
  isEditable: false,
  selectionText: "",
  editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
}

const EVERYTHING = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }

const opened: string[] = []
const copied: string[] = []
const actions = (outside = (url: string) => url.startsWith("https:")) => ({
  opensOutside: outside,
  openLink: (url: string) => void opened.push(url),
  copyLink: (url: string) => void copied.push(url),
})

const click = (item: MenuItemConstructorOptions | undefined) => {
  if (item?.click === undefined) throw new Error(`${item?.label ?? "The item"} does nothing`)
  ;(item.click as () => void)()
}

const shown = (template: MenuItemConstructorOptions[]) =>
  template.map((item) => (item.type === "separator" ? "-" : (item.label ?? item.role)))

describe("the window's right-click menu", () => {
  it("is empty on text that can't be selected, a link or a field", () => {
    expect(contextMenuTemplate(NOTHING, actions())).toEqual([])
  })

  it("offers Copy and Select All on selected text, and none of Cut or Paste", () => {
    const template = contextMenuTemplate(
      { ...NOTHING, selectionText: "kubectl apply", editFlags: EVERYTHING },
      actions(),
    )
    expect(shown(template)).toEqual(["copy", "selectAll"])
  })

  it("offers each edit the field allows in a field, and leaves out one it doesn't", () => {
    const template = contextMenuTemplate(
      {
        ...NOTHING,
        isEditable: true,
        editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
      },
      actions(),
    )
    expect(shown(template)).toEqual(["paste", "selectAll"])
  })

  it("offers Cut, Copy, Paste and Select All, in that order, in a field that allows them all", () => {
    const template = contextMenuTemplate(
      { ...NOTHING, isEditable: true, editFlags: EVERYTHING },
      actions(),
    )
    expect(shown(template)).toEqual(["cut", "copy", "paste", "selectAll"])
  })

  it("leaves out an edit the page can't do on selected text, as Copy of text it won't copy", () => {
    const template = contextMenuTemplate(
      {
        ...NOTHING,
        selectionText: "x",
        editFlags: { canCut: true, canCopy: false, canPaste: true, canSelectAll: true },
      },
      actions(),
    )
    expect(shown(template)).toEqual(["selectAll"])
  })

  it("offers Open Link and Copy Link on a link that opens outside the app, each acting on that link", () => {
    opened.length = 0
    copied.length = 0
    const template = contextMenuTemplate(
      { ...NOTHING, linkURL: "https://example.com/docs" },
      actions(),
    )
    expect(shown(template)).toEqual(["Open Link", "Copy Link"])
    click(template[0])
    click(template[1])
    expect([opened, copied]).toEqual([["https://example.com/docs"], ["https://example.com/docs"]])
  })

  it("offers only Copy Link on a link the app does not open outside", () => {
    const template = contextMenuTemplate({ ...NOTHING, linkURL: "file:///etc/passwd" }, actions())
    expect(shown(template)).toEqual(["Copy Link"])
  })

  it("separates the link's items from the edit items when a link is selected text", () => {
    const template = contextMenuTemplate(
      {
        ...NOTHING,
        linkURL: "https://example.com",
        selectionText: "docs",
        editFlags: EVERYTHING,
      },
      actions(),
    )
    expect(shown(template)).toEqual(["Open Link", "Copy Link", "-", "copy", "selectAll"])
  })

  it("puts no separator beside a lone group", () => {
    const link = contextMenuTemplate({ ...NOTHING, linkURL: "https://example.com" }, actions())
    const edit = contextMenuTemplate(
      { ...NOTHING, isEditable: true, editFlags: EVERYTHING },
      actions(),
    )
    expect(shown(link)).not.toContain("-")
    expect(shown(edit)).not.toContain("-")
  })
})
