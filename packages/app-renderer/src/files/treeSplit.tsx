import { PanelLeftClose, PanelLeftOpen } from "lucide-react"
import { createContext, type CSSProperties, type ReactNode, useContext, useState } from "react"
import { ignoreHeldKey } from "../heldKey.ts"
import { Divider } from "./divider.tsx"
import {
  clampTreeWidth,
  keyedTreeWidth,
  MAX_TREE_WIDTH,
  MIN_TREE_WIDTH,
  MIN_VIEWER_WIDTH,
  TREE_DEFAULT_WIDTH,
  TREE_HANDLE_WIDTH,
} from "./width.ts"

export type TreeLayout = {
  readonly width: number
  readonly collapsed: boolean
  readonly onWidth: (width: number) => void
  readonly onCollapsed: (collapsed: boolean) => void
}

export const TreeLayoutContext = createContext<TreeLayout>({
  width: TREE_DEFAULT_WIDTH,
  collapsed: false,
  onWidth: () => {},
  onCollapsed: () => {},
})

export function useTreeLayout(): TreeLayout {
  const [width, onWidth] = useState(TREE_DEFAULT_WIDTH)
  const [collapsed, onCollapsed] = useState(false)
  return { width, collapsed, onWidth, onCollapsed }
}

export function TreeSplit({
  heading,
  tree,
  scrollRef,
  children,
}: {
  readonly heading: string
  readonly tree: ReactNode
  readonly scrollRef?: (element: HTMLElement | null) => void
  readonly children: ReactNode
}) {
  const { width, collapsed, onWidth, onCollapsed } = useContext(TreeLayoutContext)
  const [toggled, setToggled] = useState<"hidden" | "shown" | undefined>(undefined)
  return (
    <div className="files-tree-split">
      {collapsed ? null : (
        <>
          <div
            className="files-tree-column"
            style={
              {
                width: `${width}px`,
                minWidth: `${MIN_TREE_WIDTH}px`,
                maxWidth: `calc(100% - ${TREE_HANDLE_WIDTH + MIN_VIEWER_WIDTH}px)`,
              } satisfies CSSProperties
            }
          >
            <div className="files-tree-heading">
              <span>{heading}</span>
              <button
                type="button"
                title="Hide the file tree"
                aria-label="Hide the file tree"
                autoFocus={toggled === "shown"}
                onClick={() => {
                  ignoreHeldKey()
                  setToggled("hidden")
                  onCollapsed(true)
                }}
              >
                <PanelLeftClose aria-hidden />
              </button>
            </div>
            <div className="files-tree-scroll">{tree}</div>
          </div>
          <Divider
            className="files-tree-divider"
            label="Resize the file tree"
            title="Drag to resize. Double-click to reset."
            width={width}
            range={{ min: MIN_TREE_WIDTH, max: MAX_TREE_WIDTH }}
            clamp={clampTreeWidth}
            keyed={keyedTreeWidth}
            onLive={onWidth}
            onSave={(next) => onWidth(next ?? TREE_DEFAULT_WIDTH)}
          />
        </>
      )}
      <div className="files-viewer">
        {collapsed ? (
          <div className="files-viewer-bar">
            <button
              type="button"
              title="Show the file tree"
              aria-label="Show the file tree"
              autoFocus={toggled === "hidden"}
              onClick={() => {
                ignoreHeldKey()
                setToggled("shown")
                onCollapsed(false)
              }}
            >
              <PanelLeftOpen aria-hidden />
            </button>
          </div>
        ) : null}
        <div className="files-viewer-scroll" data-testid="files-viewer-scroll" ref={scrollRef}>
          {children}
        </div>
      </div>
    </div>
  )
}
