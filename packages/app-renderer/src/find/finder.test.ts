import { describe, expect, it } from "bun:test"
import { makeFinder, type Searched, TYPING_STOPPED_MS } from "./finder.ts"

interface Match {
  readonly name: string
  readonly elsewhere?: boolean
  readonly seen?: boolean
}

const HERE: Match = { name: "rev here" }
const AWAY: Match = { name: "rev away", elsewhere: true }
const FURTHER: Match = { name: "rev further", elsewhere: true }

function setUp(matches: Match[] = [HERE, AWAY, FURTHER]) {
  let now = 0
  let timers: Array<{ readonly at: number; readonly run: () => void }> = []
  const pass = (milliseconds: number) => {
    now += milliseconds
    for (const due of timers.filter((each) => each.at <= now)) {
      timers = timers.filter((each) => each !== due)
      due.run()
    }
  }
  const did: string[] = []
  const said: Array<string | undefined> = []
  const world = {
    matches,
    first: 0,
    fromChapter: 0,
    left: undefined as number | undefined,
    takesFiles: false,
  }
  let count = ""
  const page: Searched<Match> = {
    find: (query) =>
      query.trim() === "" ? [] : world.matches.filter((match) => match.name.includes(query)),
    first: (found) => Math.min(world.first, found.length - 1),
    firstOfChapter: () => world.fromChapter,
    left: () => world.left,
    again: (found, old) => {
      const current = found.indexOf(old)
      return current < 0 ? { current: 0, gone: true } : { current, gone: false }
    },
    atOnce: (match) => match.elsewhere !== true,
    inView: (match) => match.seen === true,
    go: (match) => {
      did.push(`go ${match.name}`)
      if (!world.takesFiles) return false
      world.matches = world.matches.filter((each) => !each.name.includes("file"))
      return true
    },
    arriveAt: (match) => did.push(`arrive ${match.name}`),
    back: () => did.push("back"),
    forgetPlace: () => did.push("forget"),
  }
  const finder = makeFinder<Match>({
    page,
    draw: ({ matches: drawn, current }) => {
      count = drawn.length === 0 ? "none" : `${current + 1} of ${drawn.length}`
    },
    say: (found) => said.push(found && `${found.current + 1} of ${found.matches.length}`),
    after: (milliseconds, then) => {
      const timer = { at: now + milliseconds, run: then }
      timers.push(timer)
      return () => {
        timers = timers.filter((each) => each !== timer)
      }
    },
  })
  return { finder, world, did, said, pass, count: () => count, waiting: () => timers.length }
}

describe("typing", () => {
  it("goes at once to a match that is on screen, and says the count once the typing stops", () => {
    const { finder, did, said, pass, count } = setUp()
    finder.type("rev")
    expect(did).toEqual(["go rev here"])
    expect(count()).toBe("1 of 3")
    pass(TYPING_STOPPED_MS - 1)
    expect(said).toEqual([])
    pass(1)
    expect(said).toEqual(["1 of 3"])
    pass(5_000)
    expect(said).toEqual(["1 of 3"])
  })

  it("counts a match elsewhere at once, and goes there 300 ms after the last letter", () => {
    const { finder, world, did, pass, count } = setUp()
    world.first = 1
    finder.type("re")
    expect(count()).toBe("2 of 3")
    pass(200)
    finder.type("rev")
    pass(299)
    expect(did).toEqual([])
    pass(1)
    expect(did).toEqual(["go rev away"])
  })

  it("isn't delayed or ended by a recount", () => {
    const { finder, world, did, pass } = setUp()
    world.first = 1
    finder.type("rev")
    for (let at = 0; at < 300; at += 100) {
      expect(did).toEqual([])
      pass(100)
      finder.changed()
    }
    expect(did).toEqual(["go rev away"])
  })

  it("goes back where the person was when nothing matches or the field is empty", () => {
    const { finder, did, said, pass, count } = setUp()
    finder.type("revx")
    expect(did).toEqual(["back"])
    expect(count()).toBe("none")
    pass(300)
    expect(said).toEqual(["0 of 0"])
    finder.type("")
    expect(did).toEqual(["back", "back"])
    expect(said.at(-1)).toBeUndefined()
  })

  it("doesn't go after the person has moved by themselves", () => {
    const { finder, world, did, said, pass } = setUp()
    world.first = 1
    finder.type("rev")
    finder.moved(false)
    pass(300)
    expect(did).toEqual(["forget"])
    expect(said).toEqual(["2 of 3"])
  })
})

describe("Enter and the buttons", () => {
  it("goes to the match in the count first where the page hasn't gone to it, then past it", () => {
    const { finder, world, did, said, pass, count, waiting } = setUp()
    world.first = 1
    finder.type("rev")
    finder.step(1)
    expect(did).toEqual(["go rev away", "arrive rev away"])
    expect(said).toEqual(["2 of 3"])
    expect(waiting()).toBe(0)
    finder.step(1)
    expect(count()).toBe("3 of 3")
    finder.step(1)
    expect(count()).toBe("1 of 3")
    pass(1_000)
    expect(said).toEqual(["2 of 3", "3 of 3", "1 of 3"])
  })

  it("goes to the one before on Shift+Enter, arrived or not", () => {
    const { finder, world, count } = setUp()
    world.first = 1
    finder.type("rev")
    finder.step(-1)
    expect(count()).toBe("1 of 3")
    finder.step(-1)
    expect(count()).toBe("3 of 3")
  })

  it("counts without Files' matches once going there takes Files off the screen", () => {
    const { finder, world, count } = setUp([AWAY, { name: "rev in a file" }])
    world.takesFiles = true
    finder.type("rev")
    finder.step(1)
    expect(count()).toBe("1 of 1")
  })

  it("does nothing with no match", () => {
    const { finder, did } = setUp()
    finder.type("revx")
    finder.step(1)
    expect(did).toEqual(["back"])
  })
})

describe("while Find is open", () => {
  it("keeps the match as the page changes, and says nothing however long it changes", () => {
    const { finder, world, did, said, pass, count } = setUp()
    finder.type("rev")
    finder.step(1)
    const words = said.length
    const before = did.length
    for (let line = 0; line < 20; line++) {
      world.matches = [{ name: `rev log ${line}` }, ...world.matches]
      finder.changed()
      pass(150)
    }
    expect(count()).toBe("22 of 23")
    expect(said).toHaveLength(words)
    expect(did).toHaveLength(before)
  })

  it("has the next match take the place of one that went, and Enter goes there", () => {
    const { finder, world, did, count } = setUp()
    finder.type("rev")
    world.matches = [AWAY, FURTHER]
    finder.changed()
    expect(count()).toBe("1 of 2")
    finder.step(1)
    expect(did.slice(-2)).toEqual(["go rev away", "arrive rev away"])
  })

  it("counts from another chapter the person goes to, and leaves the page there", () => {
    const { finder, world, did, count } = setUp()
    finder.type("rev")
    finder.step(1)
    world.fromChapter = 2
    const before = did.length
    finder.moved(true)
    expect(count()).toBe("3 of 3")
    expect(did.slice(before)).toEqual(["forget"])
    finder.step(1)
    expect(did.at(-1)).toBe("arrive rev further")
    expect(count()).toBe("3 of 3")
  })
})

describe("opening and closing", () => {
  it("shows the count of its last words and moves nothing, then Enter goes to a match out of view", () => {
    const { finder, did, count } = setUp()
    finder.open("rev", false)
    expect(count()).toBe("1 of 3")
    expect(did).toEqual([])
    finder.step(1)
    expect(did).toEqual(["go rev here", "arrive rev here"])
  })

  it("has Enter go past a match that is in view as it opens", () => {
    const { finder, count } = setUp([{ name: "rev seen", seen: true }, AWAY])
    finder.open("rev", false)
    finder.step(1)
    expect(count()).toBe("2 of 2")
  })

  it("goes at once to the palette's words and to Find Next's", () => {
    const { finder, world, did, said } = setUp()
    world.first = 1
    finder.open("rev", true)
    expect(did).toEqual(["go rev away", "arrive rev away"])
    expect(said).toEqual(["2 of 3"])
  })

  it("opens on the match it was closed on", () => {
    const { finder, world, count } = setUp()
    world.left = 2
    finder.open("rev", false)
    expect(count()).toBe("3 of 3")
  })

  it("goes to a match still waiting as it closes, and not to one it was never asked for", () => {
    const waiting = setUp()
    waiting.world.first = 1
    waiting.finder.type("rev")
    expect(waiting.finder.close()).toEqual({ match: AWAY, arrived: true })
    expect(waiting.did).toEqual(["go rev away"])
    expect(waiting.waiting()).toBe(0)

    const opened = setUp()
    opened.world.first = 1
    opened.finder.open("rev", false)
    expect(opened.finder.close()).toEqual({ match: AWAY, arrived: false })
    expect(opened.did).toEqual([])
  })
})
