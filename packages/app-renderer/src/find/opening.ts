// What Find asks of the parts of the window that open and close what it goes to.

const SHOW_CHAPTER = "runbooks:find-show-chapter"
const COVER_RUNBOOK = "runbooks:find-cover-runbook"
const SHOW_INTRODUCTION = "runbooks:find-show-introduction"
const RUNBOOK_SHOWN = "runbooks:find-runbook-shown"

interface Chapter {
  readonly chapter: number
  readonly toStart: boolean
}

/** Draws the chapter before it returns and takes no focus, scrolling only to go to its start. */
export function showChapter(chapter: number, toStart: boolean): void {
  window.dispatchEvent(new CustomEvent<Chapter>(SHOW_CHAPTER, { detail: { chapter, toStart } }))
}

export function onShowChapter(show: (chapter: number, toStart: boolean) => void): () => void {
  const listener = (event: Event) => {
    const { chapter, toStart } = (event as CustomEvent<Chapter>).detail
    show(chapter, toStart)
  }
  window.addEventListener(SHOW_CHAPTER, listener)
  return () => window.removeEventListener(SHOW_CHAPTER, listener)
}

/** Opens the folded introduction before it returns. */
export function showIntroduction(): void {
  window.dispatchEvent(new Event(SHOW_INTRODUCTION))
}

export function onShowIntroduction(show: () => void): () => void {
  window.addEventListener(SHOW_INTRODUCTION, show)
  return () => window.removeEventListener(SHOW_INTRODUCTION, show)
}

/** Puts Files over the runbook, or takes it away, where they can't stand side by side. */
export function coverRunbook(covered: boolean): void {
  window.dispatchEvent(new CustomEvent<boolean>(COVER_RUNBOOK, { detail: covered }))
  if (!covered) window.dispatchEvent(new Event(RUNBOOK_SHOWN))
}

/** For what has to be done as the runbook comes back, before Find measures it. */
export function onRunbookShown(then: () => void): () => void {
  window.addEventListener(RUNBOOK_SHOWN, then)
  return () => window.removeEventListener(RUNBOOK_SHOWN, then)
}

export function onCoverRunbook(cover: (covered: boolean) => void): () => void {
  const listener = (event: Event) => cover((event as CustomEvent<boolean>).detail)
  window.addEventListener(COVER_RUNBOOK, listener)
  return () => window.removeEventListener(COVER_RUNBOOK, listener)
}
