import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

/** Files a block asks the files panel to show, in a clone's changed files. */
export interface FileReveal {
  /** Tells one request from the next, so the same files can be shown again. */
  readonly id: number
  /** The clone the files are in. */
  readonly worktreePath: string
  /** The files, from the clone's root. The first one that has changed is selected. */
  readonly paths: readonly string[]
  /** The block that wrote them. */
  readonly blockId?: string | undefined
}

interface WorkspaceRevealContextType {
  /** The latest request, or null before the first. */
  readonly reveal: FileReveal | null
  /** Whether the files panel has already shown the latest request. Each is shown once. */
  readonly shown: boolean
  readonly revealFiles: (worktreePath: string, paths: readonly string[], blockId?: string) => void
  /** Records that the request with this id was shown, so a view that mounts later skips it. */
  readonly markShown: (id: number) => void
  /** Drops the latest request, as when another runbook or session loads. */
  readonly clearReveal: () => void
}

const NO_REVEAL: WorkspaceRevealContextType = {
  reveal: null,
  shown: false,
  revealFiles: () => {},
  markShown: () => {},
  clearReveal: () => {},
}

// Without a provider there's no files panel to show anything in.
const WorkspaceRevealContext = createContext<WorkspaceRevealContextType>(NO_REVEAL)

/** Holds the latest request to show a block's files in the files panel. */
export function WorkspaceRevealProvider({ children }: { children: ReactNode }) {
  const [reveal, setReveal] = useState<FileReveal | null>(null)
  const [shownId, setShownId] = useState<number | undefined>(undefined)
  // Ids keep counting after a clear, so a view never takes a new request for one it showed.
  const lastId = useRef(0)
  const revealFiles = useCallback(
    (worktreePath: string, paths: readonly string[], blockId?: string) => {
      if (paths.length === 0) return
      lastId.current += 1
      setReveal({ id: lastId.current, worktreePath, paths, blockId })
    },
    [],
  )
  const markShown = useCallback((id: number) => setShownId(id), [])
  const clearReveal = useCallback(() => setReveal(null), [])
  const shown = reveal !== null && reveal.id === shownId
  const value = useMemo(
    () => ({ reveal, shown, revealFiles, markShown, clearReveal }),
    [reveal, shown, revealFiles, markShown, clearReveal],
  )
  return <WorkspaceRevealContext.Provider value={value}>{children}</WorkspaceRevealContext.Provider>
}

export function useWorkspaceReveal(): WorkspaceRevealContextType {
  return useContext(WorkspaceRevealContext)
}
