import { useCallback, useEffect, useRef, useState } from "react"
import { z } from "zod"
import { useApi } from "@/contexts/ApiContext"
import { cleanIpcErrorMessage } from "@/lib/ipcError"
import type { LogEntry } from "@/hooks/useApiExec"
import type { IpcChannelMap } from "../../../../../../electron/shared/channels"

/** Body for the git:push channel, less the requestId that run adds. */
export type CommitPushRequest = Omit<IpcChannelMap["git:push"]["params"], "requestId">

/** What the last successful push did. */
export interface Pushed {
  readonly branch: string
  readonly commitSha?: string | undefined
  /** Whether it made a new commit, as opposed to pushing ones already made. */
  readonly committed: boolean
}

/** The last push as the session's history keeps it, with the pull request it went to. */
export const SavedPushSchema = z.object({
  kind: z.literal("pushed"),
  branch: z.string(),
  commitSha: z.string().optional(),
  committed: z.boolean(),
  prUrl: z.string().optional(),
})
export type SavedPush = z.infer<typeof SavedPushSchema>

export interface CommitPush {
  readonly running: boolean
  readonly logs: LogEntry[]
  readonly pushed: Pushed | undefined
  readonly error: string | undefined
  /** Resolves with what was pushed, or undefined when it failed. */
  readonly run: (request: CommitPushRequest) => Promise<Pushed | undefined>
}

/** Commits and pushes a clone's changes, keeping the log of the last run. */
export function useCommitPush(restored?: Pushed): CommitPush {
  const api = useApi()
  const [running, setRunning] = useState(false)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [pushed, setPushed] = useState<Pushed | undefined>(restored)
  const [error, setError] = useState<string>()
  const mounted = useRef(true)
  // Set again on mount too, since StrictMode and Fast Refresh run the cleanup and mount again.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const run = useCallback(
    async (request: CommitPushRequest) => {
      setRunning(true)
      setError(undefined)
      setLogs([])
      // Main puts this on every event of this push, so another block's pushes
      // don't land in this log.
      const requestId = crypto.randomUUID()
      const unsubscribe = api.on("git:log", (event) => {
        if (mounted.current && event.requestId === requestId)
          setLogs((prev) => [...prev, { line: event.line, timestamp: event.timestamp }])
      })
      try {
        const result = await api.invoke("git:push", { ...request, requestId })
        if (!mounted.current) return undefined
        if ("error" in result) {
          setError(result.error)
          return undefined
        }
        const next: Pushed = {
          branch: result.branch,
          commitSha: result.commitSha,
          committed: result.committed,
        }
        setPushed(next)
        return next
      } catch (err) {
        if (mounted.current) {
          setError(cleanIpcErrorMessage(err instanceof Error ? err.message : String(err)))
        }
        return undefined
      } finally {
        unsubscribe()
        if (mounted.current) setRunning(false)
      }
    },
    [api],
  )

  return { running, logs, pushed, error, run }
}
