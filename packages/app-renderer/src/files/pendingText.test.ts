import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockId, NEXT_FILE_UNREADABLE, NextFiles, NextFilesVersion } from "@runbooks/core/protocol"
import {
  heldNote,
  heldTitle,
  holdsFolder,
  isHeld,
  keptCountWithin,
  keptNote,
  keptWithin,
  noticeOf,
  overwriteNote,
  plainNote,
  reasonPhrase,
  sidesOf,
  statusOf,
  summaryOf,
  waitingCount,
  willHold,
  within,
  writtenLine,
} from "./pendingText.ts"

const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const FOLDER = "/work/s1/generated/vpc"

type Kind = "changed" | "deleted" | "wasThere" | "untracked"

interface Given {
  readonly path?: string
  readonly change?: "created" | "modified" | "deleted"
  readonly additions?: number
  readonly deletions?: number
  readonly edited?: Kind
  readonly state?: "held" | "kept"
  readonly unreadable?: true
}

const fileOf = ({
  path = "main.tf",
  change = "modified",
  additions = 1,
  deletions = 1,
  edited,
  state,
  unreadable,
}: Given = {}) => ({
  path,
  change,
  additions,
  deletions,
  diff:
    unreadable === true
      ? { _tag: "Unreadable", reason: "Permission denied." }
      : { _tag: "Lines", lines: [] },
  ...(edited === undefined ? {} : { edited }),
  ...(state === undefined ? {} : { state }),
})

const nextOf = (
  given: ReadonlyArray<Given>,
  counts: {
    readonly total?: number
    readonly edited?: number
    readonly waits?: string
    readonly folder?: string
    readonly wroteNothing?: true
  } = {},
): NextFiles => {
  const files = given.map(fileOf)
  const counted = (name: string, count: number) => (count === 0 ? {} : { [name]: count })
  return Schema.decodeUnknownSync(NextFiles)({
    version: V1,
    folder: counts.folder ?? FOLDER,
    files,
    total: counts.total ?? files.length,
    ...counted("edited", counts.edited ?? files.filter((file) => "edited" in file).length),
    ...counted("held", given.filter(({ state }) => state === "held").length),
    ...counted("kept", given.filter(({ state }) => state === "kept").length),
    ...(counts.waits === undefined ? {} : { waits: counts.waits }),
    ...(counts.wroteNothing === undefined ? {} : { wroteNothing: true }),
  })
}

const NOT_SURE =
  "The block lost its record of what it wrote, so it can't tell if you changed this file."

describe("why a block's next files wait, and what Accept all does to a file the person changed", () => {
  it.each([
    ["autoAcceptOff", "Auto-accept is off, so the template's changes wait for you.", undefined],
    [
      "lastRunFailed",
      "The block's last run failed, so auto-accept doesn't write these changes.",
      undefined,
    ],
    [
      "blockReset",
      "The block was reset, so its changes wait until you run it or accept them.",
      undefined,
    ],
    [
      "agentChange",
      "An AI agent may have changed something this block uses.",
      "an agent's change never writes until you accept it",
    ],
    [
      "noPersonChange",
      "You didn't change its inputs: a repository or sign-in it uses changed, a file it wrote changed on disk, the runbook changed, or the session opened again.",
      "it writes with your next change, or when you accept it",
    ],
    [
      "instructionMode",
      "Instruction mode is on, so nothing is written.",
      "turn instruction mode off to accept them",
    ],
  ])("says %s, and what it waits for, over plain changes", (waits, why, rest) => {
    expect(statusOf(nextOf([{}, { path: "b.tf" }], { waits }), "template")).toEqual({
      why,
      count: "2 changes wait",
      rest,
      heldOnly: false,
    })
    expect(statusOf(nextOf([{}], { waits }), "template").count).toBe("1 change waits")
  })

  it("names the files Accept all writes over or holds, by the choice, and nothing under Always use mine", () => {
    const changed = nextOf([{ edited: "changed" }, { path: "plain.tf" }], {
      waits: "autoAcceptOff",
    })
    expect(
      (["template", "ask", "mine"] as const).map((choice) => statusOf(changed, choice).rest),
    ).toEqual([
      "Accept all writes the template's files over main.tf, which you changed",
      "Accept all holds main.tf, which you changed, and asks you",
      undefined,
    ])
    expect(
      statusOf(nextOf([{ edited: "changed" }], { waits: "agentChange" }), "template").rest,
    ).toBe(
      "an agent's change never writes until you accept it. Accept all writes the template's files over main.tf, which you changed",
    )
    expect(
      statusOf(nextOf([{ edited: "changed" }], { waits: "instructionMode" }), "ask").rest,
    ).toBe("turn instruction mode off to accept them")
  })

  it.each([
    [["changed", "changed"], "which you changed"],
    [["changed", "deleted"], "which you changed or deleted"],
    [["changed", "wasThere"], "that you changed or that were already there"],
    [["untracked"], "that you changed or that were already there"],
    [["deleted", "wasThere"], "that you changed or deleted, or that were already there"],
  ] as const)("says the edited files %j are those %s", (kinds, which) => {
    const next = nextOf(
      kinds.map((edited, at) => ({ path: `f${at}.tf`, edited })),
      { waits: "autoAcceptOff" },
    )
    expect(statusOf(next, "template").rest).toBe(
      `Accept all writes the template's files over f0.tf${kinds.length === 2 ? " and f1.tf" : ""}, ${which}`,
    )
  })

  it("names two files and counts the rest, from the engine's count of edited files less those kept", () => {
    const next = nextOf(
      [
        { path: "a.tf", edited: "changed" },
        { path: "b.tf", edited: "changed" },
        { path: "c.tf", edited: "changed" },
        { path: "k.tf", edited: "changed", state: "kept" },
      ],
      { waits: "autoAcceptOff", total: 9, edited: 7 },
    )
    expect(statusOf(next, "ask")).toEqual({
      why: "Auto-accept is off, so the template's changes wait for you.",
      count: "8 changes wait",
      rest: "Accept all holds a.tf, b.tf and 4 more files, which you changed, and asks you",
      heldOnly: false,
    })
  })

  it("marks an invisible character in a named file", () => {
    const next = nextOf([{ path: "evil\u202Etxt.tf", edited: "changed" }], {
      waits: "autoAcceptOff",
    })
    expect(statusOf(next, "template").rest).toBe(
      "Accept all writes the template's files over evil[U+202E]txt.tf, which you changed",
    )
  })

  it("says a change waits with no reason while auto-accept is about to write it", () => {
    expect(statusOf(nextOf([{}]), "template")).toEqual({
      why: undefined,
      count: "1 change waits",
      rest: undefined,
      heldOnly: false,
    })
  })
})

describe("what the Pending tab says of a block whose files are only held or kept", () => {
  it.each([
    [
      { edited: "changed" },
      "you changed it since the block wrote it",
      "you changed them since the block wrote them",
    ],
    [
      { edited: "deleted" },
      "you deleted it since the block wrote it",
      "you deleted them since the block wrote them",
    ],
    [
      { edited: "wasThere" },
      "it was here before the block first wrote it",
      "they were here before the block first wrote them",
    ],
    [
      { edited: "untracked" },
      "the block lost its record of what it wrote, so it can't tell if you changed it",
      "the block lost its record of what it wrote, so it can't tell if you changed them",
    ],
    [{ edited: "changed", unreadable: true }, "Runbooks can't read it", "Runbooks can't read them"],
    [
      { edited: "changed", change: "deleted" },
      "you changed it, and the template no longer makes it",
      "you changed them, and the template no longer makes them",
    ],
    [
      { edited: "untracked", change: "deleted" },
      "the block lost its record of what it wrote, so it can't tell if you changed it, and the template no longer makes it",
      "the block lost its record of what it wrote, so it can't tell if you changed them, and the template no longer makes them",
    ],
    [
      { edited: "wasThere", change: "deleted" },
      "it was here before the block first wrote it, and the template no longer makes it",
      "they were here before the block first wrote them, and the template no longer makes them",
    ],
  ] as const)("gives a held %j its reason, for one file and for two", (given, one, many) => {
    const held = { ...given, state: "held" } as const
    expect(statusOf(nextOf([held]), "ask")).toEqual({
      why: undefined,
      count: "1 file held",
      rest: one,
      heldOnly: true,
    })
    expect(statusOf(nextOf([held, { ...held, path: "b.tf" }]), "ask")).toEqual({
      why: undefined,
      count: "2 files held",
      rest: many,
      heldOnly: true,
    })
  })

  it("gives held files of different reasons one reason for all", () => {
    expect(
      statusOf(
        nextOf([
          { edited: "changed", state: "held" },
          { path: "b.tf", edited: "wasThere", state: "held" },
        ]),
        "ask",
      ).rest,
    ).toBe("each is not as the block last wrote it")
  })

  it("is no longer held only once a file waits beside them, or a reason holds them", () => {
    expect(
      statusOf(nextOf([{ edited: "changed", state: "held" }, { path: "b.tf" }]), "ask").heldOnly,
    ).toBe(false)
    expect(
      statusOf(nextOf([{ edited: "changed", state: "held" }], { waits: "agentChange" }), "ask")
        .heldOnly,
    ).toBe(false)
  })

  it("counts the files kept once nothing else waits", () => {
    expect(statusOf(nextOf([{ edited: "changed", state: "kept" }]), "mine")).toEqual({
      why: undefined,
      count: "1 file kept as you changed it",
      rest: undefined,
      heldOnly: false,
    })
    expect(
      statusOf(
        nextOf([
          { edited: "changed", state: "kept" },
          { path: "b.tf", edited: "deleted", state: "kept" },
        ]),
        "template",
      ).count,
    ).toBe("2 files kept as you changed them")
  })
})

describe("the block's notice under its buttons", () => {
  it.each([
    ["autoAcceptOff", "2 changes wait: Auto-accept is off.", "accept"],
    ["lastRunFailed", "The last run failed: 2 changes wait.", "accept"],
    ["blockReset", "The block was reset: 2 changes wait.", "accept"],
    [
      "agentChange",
      "An AI agent may have changed something it uses: 2 changes wait for you.",
      "accept",
    ],
    ["noPersonChange", "You didn't change its inputs: 2 changes wait for you.", "accept"],
    [
      "instructionMode",
      "Instruction mode is on: 2 changes wait. Nothing is written until it is off.",
      undefined,
    ],
  ] as const)(
    "says why %s waits, with Accept all but in instruction mode",
    (waits, text, action) => {
      expect(noticeOf(nextOf([{}, { path: "b.tf", edited: "changed" }], { waits }), "ask")).toEqual(
        {
          tone: "waits",
          text,
          ...(action === undefined ? {} : { action }),
        },
      )
    },
  )

  it("counts a change that waits as one, leaving out the files kept", () => {
    expect(
      noticeOf(
        nextOf([{}, { path: "k.tf", edited: "changed", state: "kept" }], {
          waits: "autoAcceptOff",
        }),
        "template",
      )?.text,
    ).toBe("1 change waits: Auto-accept is off.")
  })

  it("sends a block whose files are only held to the Pending tab, with their reason", () => {
    expect(
      noticeOf(nextOf([{ edited: "changed", change: "deleted", state: "held" }]), "ask"),
    ).toEqual({
      tone: "held",
      text: "1 file held: you changed it, and the template no longer makes it.",
      action: "pending",
    })
    expect(
      noticeOf(
        nextOf([
          { edited: "changed", state: "held" },
          { path: "b.tf", edited: "untracked", state: "held" },
        ]),
        "ask",
      )?.text,
    ).toBe("2 files held: each is not as the block last wrote it.")
  })

  it("sends a block whose files are only kept to Changed files, saying the choice kept them under Always use mine", () => {
    const kept = nextOf([
      { edited: "changed", state: "kept" },
      { path: "b.tf", edited: "changed", state: "kept" },
    ])
    expect(noticeOf(kept, "mine")).toEqual({
      tone: "kept",
      text: "Kept 2 files you changed, as Always use mine says.",
      action: "changed",
    })
    for (const choice of ["template", "ask"] as const)
      expect(noticeOf(nextOf([{ edited: "changed", state: "kept" }]), choice)).toEqual({
        tone: "kept",
        text: "Kept 1 file you changed.",
        action: "changed",
      })
  })

  it("says nothing while auto-accept is about to write the changes", () => {
    expect(noticeOf(nextOf([{}, { path: "b.tf", edited: "changed" }]), "template")).toBeUndefined()
  })
})

describe("the line that says what the block wrote", () => {
  it.each([
    [{ files: 3, removed: 0, truncated: false }, "Wrote 3 files"],
    [{ files: 1, removed: 0, truncated: false }, "Wrote 1 file"],
    [{ files: 1, removed: 1, truncated: false }, "Wrote 1 file · removed 1"],
    [{ files: 0, removed: 1, truncated: false }, "Removed 1 file"],
    [{ files: 0, removed: 2, truncated: false }, "Removed 2 files"],
    [{ files: 2, removed: 1, truncated: true }, "Wrote at least 2 files · removed at least 1"],
    [{ files: 0, removed: 3, truncated: true }, "Removed at least 3 files"],
  ])("writes %j as %s", (written, line) => {
    expect(writtenLine(written, undefined)).toBe(line)
  })

  it.each([
    [{ files: 3, removed: 0, truncated: false }, "Last run wrote 3 files"],
    [{ files: 1, removed: 0, truncated: false }, "Last run wrote 1 file"],
    [{ files: 1, removed: 1, truncated: false }, "Last run wrote 1 file · removed 1"],
    [{ files: 0, removed: 1, truncated: false }, "Last run removed 1 file"],
    [{ files: 0, removed: 2, truncated: false }, "Last run removed 2 files"],
    [
      { files: 2, removed: 1, truncated: true },
      "Last run wrote at least 2 files · removed at least 1",
    ],
    [{ files: 0, removed: 3, truncated: true }, "Last run removed at least 3 files"],
  ])("writes %j, while changes wait, as %s", (written, line) => {
    expect(writtenLine(written, undefined, true)).toBe(line)
  })

  it("adds the files held and kept", () => {
    const next = nextOf([
      { edited: "changed", state: "held" },
      { path: "b.tf", edited: "changed", state: "held" },
      { path: "c.tf", edited: "deleted", state: "kept" },
    ])
    expect(writtenLine({ files: 3, removed: 0, truncated: false }, next)).toBe(
      "Wrote 3 files · 2 held · kept 1 of yours",
    )
    expect(writtenLine({ files: 3, removed: 0, truncated: false }, next, true)).toBe(
      "Last run wrote 3 files · 2 held · kept 1 of yours",
    )
  })

  const HELD = { edited: "changed", state: "held" } as const
  const KEPT = { edited: "changed", state: "kept" } as const
  const twice = <A>(given: A) => [given, { ...given, path: "b.tf" }]

  it.each([
    ["held 2, after a change that wrote nothing", 3, twice(HELD), true, "2 held"],
    ["kept 2, after a change that wrote nothing", 3, twice(KEPT), true, "Kept 2 of yours"],
    [
      "held 1 and kept 1, after a change that wrote nothing",
      3,
      [HELD, { ...KEPT, path: "b.tf" }],
      true,
      "1 held · kept 1 of yours",
    ],
    ["held 2, after a run that wrote 1", 1, twice(HELD), undefined, "Wrote 1 file · 2 held"],
    [
      "held 2, after a run that wrote 0, Accept all holding each file",
      0,
      twice(HELD),
      undefined,
      "2 held",
    ],
    ["kept 2, after a run that wrote 0", 0, twice(KEPT), undefined, "Kept 2 of yours"],
    [
      "kept 2, after a run that wrote 1",
      1,
      twice(KEPT),
      undefined,
      "Wrote 1 file · kept 2 of yours",
    ],
    ["nothing held or kept, after a run that wrote 3", 3, [], undefined, "Wrote 3 files"],
    ["nothing to say", 0, [], undefined, ""],
  ] as const)("writes the line for %s", (_, files, given, wroteNothing, line) => {
    const next = nextOf(given, wroteNothing === undefined ? {} : { wroteNothing })
    expect(writtenLine({ files, removed: 0, truncated: false }, next)).toBe(line)
  })

  it("leaves out the last run's count, at least or not, and what it removed, when a change since wrote nothing", () => {
    const next = nextOf(twice(HELD), { wroteNothing: true })
    expect(
      [
        { files: 3, removed: 0, truncated: true },
        { files: 0, removed: 2, truncated: false },
      ].map((written) => writtenLine(written, next)),
    ).toEqual(["2 held", "2 held"])
    expect(writtenLine({ files: 3, removed: 0, truncated: false }, next, true)).toBe("2 held")
  })
})

describe("the note beside a file the person changed", () => {
  const kinds = [
    ["changed", "You changed it."],
    ["deleted", "You deleted it."],
    ["wasThere", "Was here before the block first wrote it."],
    ["untracked", NOT_SURE],
  ] as const

  it.each(kinds)(
    "says Accept all holds a %s file under Ask me, but not in instruction mode",
    (edited, sentence) => {
      const file = fileOf({ edited }) as never
      expect(heldNote(file, false)).toBe(`${sentence} Accept all holds it for you.`)
      expect(heldNote(file, true)).toBe(sentence)
    },
  )

  it("says how many lines of a held file differ from the template's, and the same in instruction mode", () => {
    const held = (additions: number, deletions: number) =>
      fileOf({ edited: "changed", state: "held", additions, deletions }) as never
    expect([held(3, 1), held(1, 0), held(0, 0)].map((file) => heldNote(file, false))).toEqual([
      "3 lines differ.",
      "1 line differs.",
      "You changed it.",
    ])
    expect(heldNote(held(3, 1), true)).toBe("3 lines differ.")
  })

  it.each([
    [{ edited: "deleted" }, "You deleted it."],
    [{ edited: "wasThere" }, "Was here before the block first wrote it."],
    [{ edited: "untracked" }, NOT_SURE],
    [
      { edited: "changed", change: "deleted" },
      "You changed it, and the template no longer makes it.",
    ],
    [{ edited: "untracked", change: "deleted" }, `${NOT_SURE} The template no longer makes it.`],
  ] as const)("says why %j is held", (given, note) => {
    const file = fileOf({ ...given, state: "held" }) as never
    expect(heldNote(file, false)).toBe(note)
    expect(heldNote(file, true)).toBe(note)
  })

  it("says why a removal not yet held would be, once Accept all holds it", () => {
    expect(heldNote(fileOf({ edited: "changed", change: "deleted" }) as never, false)).toBe(
      "You changed it, and the template no longer makes it. Accept all holds it for you.",
    )
    expect(heldNote(fileOf({ edited: "untracked", change: "deleted" }) as never, false)).toBe(
      `${NOT_SURE} The template no longer makes it. Accept all holds it for you.`,
    )
  })

  it("gives a file Runbooks can't read no note of its own", () => {
    expect(
      heldNote(fileOf({ edited: "changed", unreadable: true }) as never, false),
    ).toBeUndefined()
  })

  it.each([
    [{ edited: "changed" }, "You changed it. Accept writes the template's file over it."],
    [{ edited: "deleted" }, "You deleted it. Accept writes the template's file again."],
    [
      { edited: "wasThere" },
      "Was here before the block first wrote it. Accept writes the template's file over it.",
    ],
    [{ edited: "untracked" }, `${NOT_SURE} Accept writes the template's file over it.`],
    [
      { edited: "changed", change: "deleted" },
      "You changed it, and the template no longer makes it. Accept removes it.",
    ],
    [
      { edited: "untracked", change: "deleted" },
      `${NOT_SURE} The template no longer makes it. Accept removes it.`,
    ],
    [
      { edited: "changed", unreadable: true },
      "Runbooks can't read it. Accept writes the template's file over it.",
    ],
    [
      { edited: "changed", change: "deleted", unreadable: true },
      "Runbooks can't read it. Accept removes it.",
    ],
  ] as const)("says what Accept does to %j under Always use the template's", (given, note) => {
    expect(overwriteNote(fileOf(given) as never)).toBe(note)
  })

  it("says the person's file stays when it is kept", () => {
    expect(
      [
        fileOf({ edited: "changed", state: "kept" }),
        fileOf({ edited: "deleted", state: "kept" }),
        fileOf({ edited: "changed", change: "deleted", state: "kept" }),
      ].map((file) => keptNote(file as never)),
    ).toEqual([
      "Yours stays. The template's, not written:",
      "Yours stays deleted. The template's, not written:",
      "Yours stays. The template no longer makes it.",
    ])
  })

  it("says what the template does to a file nobody changed", () => {
    expect(
      (["created", "modified", "deleted"] as const).map((change) =>
        plainNote(fileOf({ change }) as never),
      ),
    ).toEqual([
      "The template adds this file.",
      "The template changes this file.",
      "The template removes this file.",
    ])
  })
})

describe("which files Ask me holds", () => {
  it("holds a file held, and under Ask me a file the person changed that isn't kept", () => {
    const cases = [
      fileOf(),
      fileOf({ edited: "changed" }),
      fileOf({ edited: "changed", state: "held" }),
      fileOf({ edited: "changed", state: "kept" }),
    ] as never[]
    expect(
      (["template", "mine", "ask"] as const).map((choice) => [
        cases.map((file) => willHold(file, choice)),
        cases.map((file) => isHeld(file, choice)),
      ]),
    ).toEqual([
      [
        [false, false, false, false],
        [false, false, true, false],
      ],
      [
        [false, false, false, false],
        [false, false, true, false],
      ],
      [
        [false, true, false, false],
        [false, true, true, false],
      ],
    ])
  })

  it("counts each block's changes that wait, those held and those Ask me would hold, for the tab", () => {
    const groups = [
      {
        block: Schema.decodeSync(BlockId)("one"),
        title: "One",
        next: nextOf([
          { edited: "changed", state: "held" },
          { path: "b.tf", edited: "changed" },
          { path: "c.tf", edited: "changed", state: "kept" },
        ]),
      },
      {
        block: Schema.decodeSync(BlockId)("two"),
        title: "Two",
        next: nextOf([{}, { path: "d.tf", edited: "wasThere" }], { total: 5 }),
      },
    ]
    expect(groups.map(({ next }) => waitingCount(next))).toEqual([2, 5])
    expect(summaryOf(groups, "ask")).toEqual({ count: 7, held: 1, toHold: 2 })
    expect(summaryOf(groups, "template")).toEqual({ count: 7, held: 1, toHold: 0 })
    expect(
      [
        { count: 3, held: 0, toHold: 0 },
        { count: 3, held: 1, toHold: 0 },
        { count: 3, held: 0, toHold: 1 },
        { count: 3, held: 2, toHold: 1 },
      ].map(heldTitle),
    ).toEqual([undefined, "1 held", "1 to hold", "2 held, 1 to hold"])
  })
})

describe("the kept files a folder holds", () => {
  it("finds a folder within a root, by either slash, with or without one at the end", () => {
    expect([
      within("/work/gen", "/work/gen"),
      within("/work/gen/", "/work/gen/vpc/a"),
      within("C:\\work\\gen\\", "C:\\work\\gen\\vpc"),
      within("/work/gen", "/work/general"),
      within("/work/gen", "/work"),
    ]).toEqual(["", "vpc/a", "vpc", undefined, undefined])
    expect(holdsFolder(["/elsewhere", "/work/gen"], FOLDER)).toBe(false)
    expect(holdsFolder(["/elsewhere", "/work/s1/generated"], FOLDER)).toBe(true)
  })

  it("lists each kept file under a root by its path from the root, and counts the engine's kept files", () => {
    const block = Schema.decodeSync(BlockId)("vpc")
    const next = nextOf(
      [
        { edited: "changed", state: "kept" },
        { path: "b.tf", edited: "changed" },
        { path: "c/d.tf", edited: "deleted", state: "kept" },
      ],
      { total: 6 },
    )
    const groups = [
      { block, title: "VPC", next },
      {
        block: Schema.decodeSync(BlockId)("far"),
        title: "Far",
        next: nextOf([{ edited: "changed", state: "kept" }], { folder: "/elsewhere/out" }),
      },
    ]
    expect(
      keptWithin(groups, "/work/s1/generated").map(({ block: at, shown, version }) => [
        at,
        shown,
        version,
      ]),
    ).toEqual([
      [block, "vpc/main.tf", V1],
      [block, "vpc/c/d.tf", V1],
    ])
    expect(keptWithin(groups, FOLDER).map(({ shown }) => shown)).toEqual(["main.tf", "c/d.tf"])
    expect(keptCountWithin(groups, "/work/s1/generated")).toBe(2)
    expect(keptCountWithin(groups, "/elsewhere")).toBe(1)
    expect(keptCountWithin(groups, "/nowhere")).toBe(0)
  })
})

describe("a held file's two sides", () => {
  const line = (kind: "deletion" | "addition" | "context", text: string) => ({ kind, text })
  const shown = (lines: ReadonlyArray<ReturnType<typeof line>>) => {
    const { yours, template } = sidesOf(lines)
    const mark = ({ text, differs, ruleAbove, ruleBelow }: (typeof yours)[number]) =>
      `${ruleAbove ? "^" : ""}${differs ? "*" : ""}${text}${ruleBelow ? "_" : ""}`
    return [yours.map(mark), template.map(mark)]
  }

  it("puts the person's lines on theirs and the template's on its own, marking the lines that differ", () => {
    expect(
      shown([
        line("context", "a"),
        line("deletion", "mine"),
        line("addition", "its"),
        line("context", "z"),
      ]),
    ).toEqual([
      ["a", "*mine", "z"],
      ["a", "^*its", "z"],
    ])
  })

  it("rules where the person's lines go on the template's side, above the next line or below the last", () => {
    expect(shown([line("deletion", "gone"), line("context", "kept")])).toEqual([
      ["*gone", "kept"],
      ["^kept"],
    ])
    expect(shown([line("context", "kept"), line("deletion", "gone")])).toEqual([
      ["kept", "*gone"],
      ["kept_"],
    ])
    expect(shown([line("addition", "new"), line("context", "kept")])).toEqual([
      ["kept"],
      ["*new", "kept"],
    ])
  })
})

describe("why a next file can't be read, inside a sentence", () => {
  it("has words for each fixed reason the engine gives but the one that says nothing more, and none for any other text, an OS's own included", () => {
    expect(
      [
        NEXT_FILE_UNREADABLE.permissionDenied,
        NEXT_FILE_UNREADABLE.notAFile,
        NEXT_FILE_UNREADABLE.outsideItsFolder,
        NEXT_FILE_UNREADABLE.notRead,
        `EACCES: permission denied, open '/x${String.fromCodePoint(0x202e)}fdp.exe'`,
        "permission denied.",
        "Permission denied",
        "constructor",
        "",
      ].map(reasonPhrase),
    ).toEqual([
      "permission denied",
      "it is not a file",
      "it leads outside its folder",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })
})
