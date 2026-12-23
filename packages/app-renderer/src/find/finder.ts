/** How long the typing has stopped for before the page goes somewhere else, and the count is said. */
export const TYPING_STOPPED_MS = 300

export interface Finding<Match> {
  readonly matches: ReadonlyArray<Match>
  readonly current: number
}

/** What Find asks of the page. */
export interface Searched<Match> {
  readonly find: (query: string) => ReadonlyArray<Match>
  /** The first match from where the person is. */
  readonly first: (matches: ReadonlyArray<Match>) => number
  readonly firstOfChapter: (matches: ReadonlyArray<Match>) => number
  /** Where Find was closed on, while neither the focus nor the page has moved since. */
  readonly left: (matches: ReadonlyArray<Match>) => number | undefined
  /** The match that was at `old`, else the one that takes its place. */
  readonly again: (
    matches: ReadonlyArray<Match>,
    old: Match,
  ) => { readonly current: number; readonly gone: boolean }
  /** Whether going to it shows nothing the person wasn't looking at. */
  readonly atOnce: (match: Match) => boolean
  readonly inView: (match: Match) => boolean
  /** Answers whether going there took Files, and its matches, off the screen. */
  readonly go: (match: Match) => boolean
  /** The person is now where this match is. */
  readonly arriveAt: (match: Match) => void
  readonly back: () => void
  readonly forgetPlace: () => void
}

export function makeFinder<Match>({
  page,
  draw,
  say,
  after,
}: {
  readonly page: Searched<Match>
  readonly draw: (found: Finding<Match>, query: string) => void
  /** What a screen reader hears, or nothing for an empty field. */
  readonly say: (found: Finding<Match> | undefined) => void
  readonly after: (milliseconds: number, then: () => void) => () => void
}) {
  let query = ""
  let matches: ReadonlyArray<Match> = []
  let current = -1
  let arrived = false
  let goesWhenTypingStops = false
  let cancel: (() => void) | undefined

  const drawn = () => draw({ matches, current }, query)
  const said = () => say(query.trim() === "" ? undefined : { matches, current })

  const settle = () => {
    cancel?.()
    cancel = undefined
    goesWhenTypingStops = false
  }

  const keep = (next: ReadonlyArray<Match>) => {
    const old = matches[current]
    matches = next
    if (next.length === 0) {
      current = -1
      arrived = false
    } else if (old === undefined) current = page.first(next)
    else {
      const found = page.again(next, old)
      current = found.current
      if (found.gone) arrived = false
    }
  }

  const go = () => {
    const match = matches[current]
    if (match === undefined) return
    goesWhenTypingStops = false
    const filesLeft = page.go(match)
    arrived = true
    if (!filesLeft) return
    keep(page.find(query))
    arrived = current >= 0
  }

  const goAndStay = () => {
    go()
    const match = matches[current]
    if (match !== undefined) page.arriveAt(match)
  }

  const search = (text: string) => {
    settle()
    query = text
    matches = page.find(text)
    current = -1
    arrived = false
  }

  return {
    type(text: string) {
      search(text)
      if (matches.length === 0) page.back()
      else {
        current = page.first(matches)
        if (page.atOnce(matches[current]!)) go()
        else goesWhenTypingStops = true
      }
      drawn()
      if (text.trim() === "") return say(undefined)
      cancel = after(TYPING_STOPPED_MS, () => {
        cancel = undefined
        if (goesWhenTypingStops) {
          go()
          drawn()
        }
        said()
      })
    },
    /** With words Find already had, it moves nothing unless it is asked to go. */
    open(text: string, goes: boolean) {
      search(text)
      if (matches.length > 0) {
        current = page.left(matches) ?? page.first(matches)
        if (goes) goAndStay()
        else arrived = page.inView(matches[current]!)
      }
      drawn()
      if (goes) said()
    },
    step(by: 1 | -1) {
      if (matches.length === 0) return
      settle()
      // The first Enter goes to the match in the count, not past it.
      if (arrived || by < 0) current = (current + by + matches.length) % matches.length
      goAndStay()
      drawn()
      said()
    },
    changed() {
      if (query.trim() === "") return
      keep(page.find(query))
      drawn()
    },
    /** The person went somewhere by themselves. */
    moved(toAnotherChapter: boolean) {
      goesWhenTypingStops = false
      page.forgetPlace()
      if (!toAnotherChapter || matches.length === 0) return
      current = page.firstOfChapter(matches)
      arrived = false
      drawn()
    },
    /** The match in the count, and whether the page has gone to it. */
    close(): { readonly match: Match | undefined; readonly arrived: boolean } {
      if (goesWhenTypingStops) go()
      settle()
      return { match: matches[current], arrived }
    },
    stop() {
      settle()
      query = ""
      matches = []
      current = -1
      arrived = false
    },
  }
}
