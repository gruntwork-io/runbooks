import { describe, it, expect } from "vitest"
import { createElement, type ReactNode } from "react"
import { act, renderHook } from "@testing-library/react"
import { ApiProvider } from "@/contexts/ApiContext"
import { makeTestApi } from "@/test/test-api"
import { useCommitPush } from "../useCommitPush"

describe("useCommitPush", () => {
  // StrictMode (main.tsx wraps the app in it) runs the mount effect's cleanup and setup again.
  it("lands a push's result under StrictMode", async () => {
    const testApi = makeTestApi({
      "git:push": () => ({ ok: true, branch: "runbook/1", commitSha: "abc1234", committed: true }),
    })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(ApiProvider, { api: testApi.api }, children)
    const { result } = renderHook(useCommitPush, { wrapper, reactStrictMode: true })

    await act(async () => {
      await result.current.run({
        worktreePath: "/work/infra",
        commitMessage: "Add unit",
        provider: "github",
      })
    })

    expect(result.current.pushed).toEqual({
      branch: "runbook/1",
      commitSha: "abc1234",
      committed: true,
    })
    expect(result.current.running).toBe(false)
  })
})
