import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { StrictMode } from "react"
import type { SyntaxWorker } from "./colourer.ts"
import { makeColourer } from "./colourer.ts"
import type { ColourRequest } from "./syntaxMessages.ts"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { ColourerContext, SyntaxText } = await import("./syntax.tsx")
const { act, cleanup, render } = await import("@testing-library/react")

// A card's text over a colourer whose workers a test controls: what the
// card shows while a worker is on its text, once it answers, and when the
// card's text, language or colour changes under it, or it goes.

/** A worker that says it started, and answers a request only when a test says. */
class FakeWorker implements SyntaxWorker {
  terminated = false
  readonly requests: ColourRequest[] = []
  readonly #message: Array<(event: MessageEvent) => void> = []

  constructor() {
    queueMicrotask(() => this.say({ _tag: "Started" }))
  }

  postMessage(request: ColourRequest) {
    if (this.terminated) throw new Error("a request posted to a terminated worker")
    this.requests.push(request)
  }

  terminate() {
    this.terminated = true
  }

  addEventListener(type: "message" | "error", listener: (event: MessageEvent) => void) {
    if (type === "message") this.#message.push(listener)
  }

  /** Delivers `data`, even after the colourer ended the worker, as a thread that had already sent it would. */
  say(data: unknown) {
    for (const listener of this.#message) listener(new MessageEvent("message", { data }))
  }

  /** Answers request `index` with one token of its whole text, or with `tokens`. */
  answer(index: number, tokens?: ReadonlyArray<readonly [string, string]>) {
    const request = this.requests[index]
    if (request === undefined) throw new Error(`the worker has no request ${index}`)
    this.say({
      _tag: "Coloured",
      id: request.id,
      tokens: tokens ?? [["token comment", request.text]],
    })
  }
}

/** A fresh colourer, and the workers it starts. */
const fresh = () => {
  const workers: FakeWorker[] = []
  const colourer = makeColourer(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker
  })
  return { colourer, workers }
}

const live = (workers: ReadonlyArray<FakeWorker>) => workers.filter(({ terminated }) => !terminated)

/** Lets the microtasks of the colourer, the fakes and React run. */
const tick = () =>
  act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

afterEach(async () => {
  cleanup()
  await tick()
})

const page = {}
const colourOf = (container: HTMLElement) =>
  container.querySelector(".files-text")?.getAttribute("data-colour")
const textOf = (container: HTMLElement) => container.querySelector(".files-text")?.textContent
const tokensIn = (container: HTMLElement) => container.querySelectorAll(".token")

describe("a card's text over a colourer with fake workers", () => {
  it("shows the text the card has now, plain, when the answer for the text it had comes late", async () => {
    const { colourer, workers } = fresh()
    const { container, rerender } = render(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# a\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    expect(colourOf(container)).toBe("colouring")
    const first = workers[0]!
    expect(first.requests.map(({ text }) => text)).toEqual(["# a\n"])
    rerender(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# b\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    // The worker on the old text ended, and a fresh one is on the new.
    expect(first.terminated).toBe(true)
    act(() => first.answer(0))
    await tick()
    expect(textOf(container)).toBe("# b\n")
    expect(tokensIn(container)).toHaveLength(0)
    const second = workers[1]!
    expect(second.requests.map(({ text }) => text)).toEqual(["# b\n"])
    act(() => second.answer(0))
    await tick()
    expect(colourOf(container)).toBe("coloured")
    expect(container.querySelector(".token")?.textContent).toBe("# b\n")
    expect(live(workers)).toHaveLength(1)
  })

  it("asks once for a card that mounts twice under StrictMode, and colours it", async () => {
    const { colourer, workers } = fresh()
    const { container } = render(
      <StrictMode>
        <ColourerContext value={colourer}>
          <SyntaxText text={"# a\n"} path="a.tf" colour={{ page }} />
        </ColourerContext>
      </StrictMode>,
    )
    await tick()
    expect(workers.flatMap(({ requests }) => requests.map(({ text }) => text))).toEqual(["# a\n"])
    act(() => live(workers)[0]!.answer(0))
    await tick()
    expect(colourOf(container)).toBe("coloured")
    // The idle worker stays until the window goes.
    expect(live(workers)).toHaveLength(1)
  })

  it("ends the worker on a card that unmounts, and takes no late answer of it", async () => {
    const { colourer, workers } = fresh()
    const { unmount } = render(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# a\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    const worker = workers[0]!
    unmount()
    await tick()
    expect(worker.terminated).toBe(true)
    act(() => worker.answer(0))
    await tick()
    expect(live(workers)).toHaveLength(0)
  })

  it("ends the worker on a card that goes plain, and shows its text with no colour state", async () => {
    const { colourer, workers } = fresh()
    const { container, rerender } = render(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# a\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    const worker = workers[0]!
    rerender(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# a\n"} path="a.tf" colour="plain" />
      </ColourerContext>,
    )
    await tick()
    expect(worker.terminated).toBe(true)
    expect(colourOf(container)).toBeNull()
    act(() => worker.answer(0))
    await tick()
    expect(tokensIn(container)).toHaveLength(0)
  })

  it("shows its text plain, and says so, for tokens that don't make the text", async () => {
    const { colourer, workers } = fresh()
    const { container } = render(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# a\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    act(() => workers[0]!.answer(0, [["token comment", "# not a\n"]]))
    await tick()
    expect(colourOf(container)).toBe("plain")
    expect(textOf(container)).toBe("# a\n")
  })

  it("gives two cards of one text each its answer, in the order they asked, from one worker", async () => {
    const { colourer, workers } = fresh()
    const both = render(
      <ColourerContext value={colourer}>
        <SyntaxText text={"# one\n"} path="a.tf" colour={{ page }} />
        <SyntaxText text={"# one\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    const worker = workers[0]!
    expect(worker.requests).toHaveLength(1)
    act(() => worker.answer(0))
    await tick()
    expect(worker.requests).toHaveLength(2)
    act(() => worker.answer(1))
    await tick()
    expect(
      Array.from(both.container.querySelectorAll(".files-text"), (text) =>
        text.getAttribute("data-colour"),
      ),
    ).toEqual(["coloured", "coloured"])
    expect(workers).toHaveLength(1)
  })

  it("asks again in the new language for a card whose file is renamed, and shows nothing of the old answer", async () => {
    const { colourer, workers } = fresh()
    const { container, rerender } = render(
      <ColourerContext value={colourer}>
        <SyntaxText text={"{}\n"} path="a.tf" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    const first = workers[0]!
    rerender(
      <ColourerContext value={colourer}>
        <SyntaxText text={"{}\n"} path="a.json" colour={{ page }} />
      </ColourerContext>,
    )
    await tick()
    expect(first.terminated).toBe(true)
    act(() => first.answer(0))
    await tick()
    expect(colourOf(container)).toBe("colouring")
    expect(workers[1]!.requests[0]!.language).toBe("json")
  })

  it("shows its text with no colour state when the window has no colourer", async () => {
    const { container } = render(<SyntaxText text={"# a\n"} path="a.tf" colour={{ page }} />)
    await tick()
    expect(colourOf(container)).toBeNull()
    expect(textOf(container)).toBe("# a\n")
  })
})
