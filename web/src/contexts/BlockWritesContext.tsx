import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react"

/** The files a block last wrote into a clone. */
export interface BlockWrite {
  readonly blockId: string
  /** What the files panel calls the block, such as its title. */
  readonly label: string
  /** The clone the files are in. */
  readonly worktreePath: string
  /**
   * The files, from the clone's root: every file the block wrote in this clone,
   * including ones a later write removed, since a removal is a change too.
   */
  readonly paths: readonly string[]
}

interface BlockWritesContextType {
  /** Each block's last write, in the order the blocks first wrote. */
  readonly writes: readonly BlockWrite[]
  /** Records a block's write, adding its files to those it wrote before in the same clone. */
  readonly recordWrite: (write: BlockWrite) => void
  /** Forgets every write, as when another runbook or session loads. */
  readonly resetWrites: () => void
}

const NO_WRITES: BlockWritesContextType = {
  writes: [],
  recordWrite: () => {},
  resetWrites: () => {},
}

// Without a provider there's no files panel to tell which block wrote a file.
const BlockWritesContext = createContext<BlockWritesContextType>(NO_WRITES)

/** Remembers which files each block wrote, so the files panel can show one block's. */
export function BlockWritesProvider({ children }: { children: ReactNode }) {
  const [writes, setWrites] = useState<readonly BlockWrite[]>([])
  const recordWrite = useCallback((write: BlockWrite) => {
    setWrites((prev) =>
      prev.some((w) => w.blockId === write.blockId)
        ? prev.map((w) =>
            w.blockId !== write.blockId
              ? w
              : w.worktreePath === write.worktreePath
                ? { ...write, paths: [...new Set([...w.paths, ...write.paths])] }
                : write,
          )
        : [...prev, write],
    )
  }, [])
  const resetWrites = useCallback(() => setWrites([]), [])
  const value = useMemo(
    () => ({ writes, recordWrite, resetWrites }),
    [writes, recordWrite, resetWrites],
  )
  return <BlockWritesContext.Provider value={value}>{children}</BlockWritesContext.Provider>
}

export function useBlockWrites(): BlockWritesContextType {
  return useContext(BlockWritesContext)
}
