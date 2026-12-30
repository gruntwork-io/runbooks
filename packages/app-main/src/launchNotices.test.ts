import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Queue } from "effect"
import { SessionId } from "@runbooks/core/protocol"
import {
  type Launch,
  type LaunchBox,
  makeLaterLaunches,
  MAX_WAITING_LAUNCHES,
  stopped,
} from "./launch.ts"
import { type Failure, makeLaunchNotices, type NotOpenedNotice } from "./launchNotices.ts"

const setUp = () => {
  const later = Effect.runSync(makeLaterLaunches())
  const logged: string[] = []
  const boxes: LaunchBox[] = []
  const notices = makeLaunchNotices({
    later,
    log: (line) => logged.push(line),
    box: (box) => boxes.push(box),
  })
  const notice = () => Effect.runSync(notices.service.notice)
  const queued = () => Effect.runSync(Queue.clear(later))
  const told = () => Effect.runSync(Queue.clear(notices.changes)).length
  return { notices, later, logged, boxes, notice, queued, told }
}

const launch = (argument: string): Launch => ({ argument, startedIn: "/work", inPlace: true })

const URL_ = "https://example.com/org/repo/tree/main/a"
const SESSION = SessionId.make("00000000-0000-7000-8000-000000000001")

const failure = (name: string, over: Partial<NotOpenedNotice> = {}): Failure => ({
  notice: {
    _tag: "NotOpened",
    name,
    from: `/work/${name}`,
    reason: { _tag: "Missing" },
    retry: "offered",
    ...over,
  },
  box: { type: "error", message: `Runbooks could not open /work/${name}`, detail: "Why." },
})

describe("the launch notice main keeps", () => {
  it("keeps one failure until it is closed, then says how many more there were", () => {
    const { notices, notice, told } = setUp()
    expect(notice()).toBeNull()
    notices.failed(launch("a"), failure("a"))
    expect(told()).toBe(1)
    notices.failed(launch("b"), failure("b"))
    notices.failed(launch("c"), failure("c"))
    expect(told()).toBe(0)
    expect(notice()).toEqual(failure("a").notice)
    notices.close()
    expect(told()).toBe(1)
    expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 2 })
    notices.close()
    expect(notice()).toBeNull()
  })

  it("opens again what the dialog is about, though something else failed since, one retry at a time, and tells the window when the retry fails", () => {
    const { notices, notice, queued, told } = setUp()
    notices.failed(launch("a"), failure("a"))
    notices.failed(launch("b"), failure("b"))
    notices.retry()
    notices.retry()
    const again = queued()
    expect(again).toEqual([{ ...launch("a"), retryOf: expect.anything() }])
    expect(notice()).toMatchObject({ retry: "running" })
    notices.failed(launch("c"), failure("c"))
    expect(notice()).toMatchObject({ name: "a", retry: "running" })
    told()
    notices.failed(again[0]!, failure("a", { reason: { _tag: "Busy" } }))
    expect(told()).toBe(1)
    expect(notice()).toMatchObject({ reason: { _tag: "Busy" }, retry: "offered" })
    notices.close()
    expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 2 })
  })

  it("downloads a URL again from the URL as given", () => {
    const { notices, queued } = setUp()
    const remote: Launch = {
      ...launch("/clones/1"),
      remote: "https://example.com/r",
      source: "https://example.com/r?ref=main",
    }
    notices.failed(remote, failure("r"))
    notices.retry()
    expect(queued()).toEqual([{ ...remote, argument: remote.source!, retryOf: expect.anything() }])
  })

  it("does nothing for Try again when none is offered", () => {
    const { notices, notice, queued } = setUp()
    notices.retry()
    notices.failed(launch("a"), failure("a", { retry: "none" }))
    notices.retry()
    expect(queued()).toEqual([])
    expect(notice()).toMatchObject({ retry: "none" })
  })

  it("says Try again couldn't start when too many launches wait, and offers it again", () => {
    const { notices, later, logged, notice } = setUp()
    notices.failed(launch("a"), failure("a"))
    for (let at = 0; at < MAX_WAITING_LAUNCHES; at += 1) Queue.offerUnsafe(later, launch("w"))
    notices.retry()
    expect(notice()).toMatchObject({
      reason: { _tag: "Failed", message: "16 launches already wait to open." },
      retry: "offered",
    })
    expect(logged).toHaveLength(1)
  })

  it("stops the retry of a dialog that is closed, and shows nothing if it fails after that", () => {
    const { notices, notice, queued, told, boxes } = setUp()
    notices.failed(launch("a"), failure("a"))
    notices.failed(launch("b"), failure("b"))
    notices.retry()
    const [again] = queued()
    expect(stopped(again!)).toBe(false)
    notices.close()
    expect(stopped(again!)).toBe(true)
    told()
    notices.failed(again!, failure("a"))
    expect(told()).toBe(0)
    expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 1 })
    notices.close()
    expect(notice()).toBeNull()
    notices.failed(again!, failure("a"))
    notices.noPage()
    notices.failed(again!, failure("a"))
    expect([notice(), boxes]).toEqual([null, []])
  })

  it("shows the dialog again when another runbook took it away and the retry then fails", () => {
    const { notices, notice, queued } = setUp()
    notices.failed(launch("a"), failure("a"))
    notices.retry()
    const [again] = queued()
    notices.opened(launch("b"), "/work/b/runbook.mdx", undefined)
    expect(notice()).toBeNull()
    notices.failed(again!, failure("a"))
    expect(notice()).toEqual(failure("a").notice)
  })

  it("takes down no dialog but the one that waits on the retry the person kept the runbook for", () => {
    const { notices, notice, queued } = setUp()
    notices.failed(launch("a"), failure("a"))
    notices.kept(launch("a"))
    expect(notice()).toEqual(failure("a").notice)
    notices.retry()
    const [again] = queued()
    notices.opened(launch("b"), "/work/b/runbook.mdx", undefined)
    notices.failed(launch("c"), failure("c"))
    notices.kept(again!)
    expect(notice()).toEqual(failure("c").notice)
    notices.retry()
    const [kept] = queued()
    notices.kept(kept!)
    expect(notice()).toBeNull()
  })

  it("says how many others didn't open after a retry that failed late, with those it said before", () => {
    const { notices, notice, queued } = setUp()
    notices.failed(launch("a"), failure("a"))
    notices.retry()
    const [again] = queued()
    notices.opened(launch("b"), "/work/b/runbook.mdx", undefined)
    for (const name of ["c", "d", "e", "a"]) notices.failed(launch(name), failure(name))
    notices.close()
    expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 3 })
    notices.failed(launch("f"), failure("f"))
    notices.failed(again!, failure("a"))
    expect(notice()).toEqual(failure("a").notice)
    notices.close()
    expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 3 })
    notices.close()
    expect(notice()).toBeNull()
  })

  it.each<[string, Launch, Launch]>([
    ["by its path", launch("a"), { argument: "/work/a", startedIn: undefined }],
    ["by its folder's path", launch("a/runbook.mdx"), launch("a")],
    ["by its URL", { ...launch("/clones/1"), source: URL_ }, launch(URL_)],
    [
      "as its saved session",
      { session: { id: SESSION, name: "one", path: "/work/a" }, startedIn: undefined },
      { session: { id: SESSION, name: "one", path: "/work/a" }, startedIn: undefined },
    ],
  ])("says what is wrong now with the same runbook, opened again %s", (_, first, second) => {
    const { notices, notice, told, queued } = setUp()
    const now = failure("a", { reason: { _tag: "Busy" } })
    notices.failed(first, failure("a"))
    told()
    notices.failed(second, now)
    expect(told()).toBe(1)
    expect(notice()).toEqual(now.notice)

    notices.retry()
    const [again] = queued()
    expect(again).toMatchObject(second)
    notices.failed(first, failure("a"))
    expect(notice()).toEqual({ ...now.notice, retry: "running" })
    notices.failed(again!, failure("a"))
    expect(notice()).toEqual(failure("a").notice)
    notices.close()
    expect(notice()).toBeNull()
  })

  it("counts a runbook that failed twice behind the dialog once", () => {
    const { notices, notice } = setUp()
    for (const name of ["a", "b", "c", "b", "b/runbook.mdx"])
      notices.failed(launch(name), failure(name))
    notices.close()
    expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 2 })
  })

  it("is gone once a runbook opens, and says so, with nothing more counted", () => {
    const { notices, notice, told } = setUp()
    notices.failed(launch("a"), failure("a"))
    notices.failed(launch("b"), failure("b"))
    told()
    notices.opened(launch("c"), "/work/c/runbook.mdx", undefined)
    expect(notice()).toBeNull()
    expect(told()).toBe(1)
    notices.close()
    expect(notice()).toBeNull()
    notices.opened(launch("d"), "/work/d/runbook.mdx", undefined)
    expect(told()).toBe(0)
    notices.failed(launch("e"), failure("e"))
    notices.close()
    expect(notice()).toBeNull()
  })

  it("says that it opened the first of several files dropped, but not on a retry", () => {
    const { notices, notice } = setUp()
    const dropped: Launch = { ...launch("a"), dropped: { files: 3 } }
    notices.opened(dropped, "/work/a", undefined)
    expect(notice()).toEqual({ _tag: "OpenedFirst", files: 3, runbook: "/work/a" })
    notices.opened({ ...dropped, retryOf: Deferred.makeUnsafe() }, "/work/a", undefined)
    expect(notice()).toBeNull()
  })

  it("says each in a system box once the window's page can't load, the one already kept too", () => {
    const { notices, boxes, told } = setUp()
    notices.failed(launch("a"), failure("a"))
    told()
    notices.noPage()
    expect(boxes).toEqual([failure("a").box])
    notices.failed(launch("b"), failure("b"))
    const opened: LaunchBox = { type: "info", message: "3 files dropped", detail: "" }
    notices.opened({ ...launch("c"), dropped: { files: 3 } }, "/work/c", opened)
    expect(boxes).toEqual([failure("a").box, failure("b").box, opened])
    expect(told()).toBe(0)
  })

  it("goes back to the window once its page asks, which a load cut short by a reload does", () => {
    const { notices, notice, boxes } = setUp()
    notices.noPage()
    expect(notice()).toBeNull()
    notices.failed(launch("a"), failure("a"))
    expect(boxes).toEqual([])
    expect(notice()).toEqual(failure("a").notice)
  })
})
