import type { ContextMenuParams, MenuItemConstructorOptions } from "electron"

export type ContextMenuAsk = Pick<ContextMenuParams, "linkURL" | "isEditable" | "selectionText"> & {
  readonly editFlags: Pick<
    ContextMenuParams["editFlags"],
    "canCut" | "canCopy" | "canPaste" | "canSelectAll"
  >
}

export interface ContextMenuActions {
  /** Whether a link opens outside the app, as the ones the window opens do. */
  readonly opensOutside: (url: string) => boolean
  readonly openLink: (url: string) => void
  readonly copyLink: (url: string) => void
}

export function contextMenuTemplate(
  params: ContextMenuAsk,
  { opensOutside, openLink, copyLink }: ContextMenuActions,
): MenuItemConstructorOptions[] {
  const { linkURL, isEditable, selectionText, editFlags } = params
  const link: MenuItemConstructorOptions[] =
    linkURL === ""
      ? []
      : [
          ...(opensOutside(linkURL)
            ? [{ label: "Open Link", click: () => openLink(linkURL) }]
            : []),
          { label: "Copy Link", click: () => copyLink(linkURL) },
        ]
  const selected = selectionText !== ""
  const edit: MenuItemConstructorOptions[] = [
    ...(isEditable && editFlags.canCut ? [{ role: "cut" } as const] : []),
    ...((isEditable || selected) && editFlags.canCopy ? [{ role: "copy" } as const] : []),
    ...(isEditable && editFlags.canPaste ? [{ role: "paste" } as const] : []),
    ...((isEditable || selected) && editFlags.canSelectAll ? [{ role: "selectAll" } as const] : []),
  ]
  return link.length > 0 && edit.length > 0
    ? [...link, { type: "separator" }, ...edit]
    : [...link, ...edit]
}
