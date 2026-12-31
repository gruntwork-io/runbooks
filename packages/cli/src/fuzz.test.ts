import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { Arbitrary, Effect, Random, Result } from "effect"
import type { FieldView } from "@runbooks/core/protocol"
import { between, holds, oneOf } from "@runbooks/core/test-utils/holds"
import { fuzzValue } from "./fuzz.ts"
import { type FuzzConfig, FUZZ_LIMITS } from "./testFile.ts"

const VARIABLE_BYTES = 128 * 1024

const SAMPLES = 40
const SEEDS = Array.from({ length: SAMPLES }, (_, i) => i)
const MANY = Array.from({ length: 400 }, (_, i) => i)
const whole = (lo: number, hi: number) =>
  new Set(Array.from({ length: hi - lo + 1 }, (_, i) => lo + i))

const drawn = (config: FuzzConfig, seed: number | string = 0, field?: FieldView) =>
  Effect.runSync(Effect.result(fuzzValue(config, field).pipe(Random.withSeed(seed))))

function draw(config: FuzzConfig, seed: number | string = 0, field?: FieldView): unknown {
  const result = drawn(config, seed, field)
  if (Result.isFailure(result)) throw new Error(`no value: ${result.failure.message}`)
  return result.success
}

const text = (config: FuzzConfig, seed?: number) => draw(config, seed) as string
const number = (config: FuzzConfig, seed?: number) => draw(config, seed) as number

function refusal(config: FuzzConfig): string {
  const result = drawn(config)
  if (Result.isSuccess(result)) throw new Error(`drew ${JSON.stringify(result.success)}`)
  expect(result.failure._tag).toBe("FuzzError")
  return result.failure.message
}

describe("a fuzz value", () => {
  it("is the same for the same seed, and differs across seeds", () => {
    const config: FuzzConfig = { type: "string", minLength: 5, maxLength: 20 }
    expect(draw(config, "abc")).toBe(draw(config, "abc"))
    expect(new Set(SEEDS.map((seed) => draw(config, seed))).size).toBe(SAMPLES)
  })
})

describe("string", () => {
  it("has the length asked for, or one in minLength..maxLength", () => {
    for (const seed of SEEDS) {
      expect(text({ type: "string", length: 7 }, seed)).toHaveLength(7)
      const ranged = text({ type: "string", minLength: 3, maxLength: 5 }, seed)
      expect(ranged.length).toBeGreaterThanOrEqual(3)
      expect(ranged.length).toBeLessThanOrEqual(5)
    }
  })

  it("is 8 to 18 letters and digits by default, or with each setting left empty", () => {
    const lengths = new Set<number>()
    for (const seed of MANY)
      for (const config of [
        { type: "string" },
        { type: "string", length: null, minLength: null, maxLength: null },
      ] satisfies ReadonlyArray<FuzzConfig>) {
        const value = text(config, seed)
        expect(value).toMatch(/^[A-Za-z0-9]{8,18}$/u)
        lengths.add(value.length)
      }
    expect(lengths).toEqual(whole(8, 18))
  })

  it("takes a prefix and a suffix around its length", () => {
    expect(text({ type: "string", length: 4, prefix: "p-", suffix: "-s" })).toMatch(
      /^p-[A-Za-z0-9]{4}-s$/u,
    )
    expect(text({ type: "string", length: 0, prefix: "p-" })).toBe("p-")
  })

  it("keeps a lone maxLength below the default minLength (8)", () => {
    for (const seed of SEEDS) expect(text({ type: "string", maxLength: 3 }, seed)).toHaveLength(3)
  })

  it("draws spaces and special characters only when asked", () => {
    const all = SEEDS.map((seed) =>
      text({ type: "string", length: 40, includeSpaces: true, includeSpecialChars: true }, seed),
    ).join("")
    expect(all).toContain(" ")
    expect(all).toMatch(/[!@#$%^&*()\-_=+[\]{}|;:,.<>?]/u)
    for (const seed of SEEDS) expect(text({ type: "string", length: 40 }, seed)).toMatch(/^\w+$/u)
  })

  it("refuses a maxLength below its minLength", () => {
    expect(refusal({ type: "string", minLength: 5, maxLength: 3 })).toBe(
      "fuzz string: maxLength (3) is less than minLength (5)",
    )
  })
})

describe("int and float", () => {
  it("stay in min..max, both included", () => {
    const ints = new Set<number>()
    for (const seed of SEEDS) {
      const int = number({ type: "int", min: 5, max: 7 }, seed)
      expect(Number.isInteger(int)).toBe(true)
      expect(int).toBeGreaterThanOrEqual(5)
      expect(int).toBeLessThanOrEqual(7)
      ints.add(int)
      const float = number({ type: "float", min: 0, max: 1 }, seed)
      expect(float).toBeGreaterThanOrEqual(0)
      expect(float).toBeLessThanOrEqual(1)
    }
    expect(ints).toEqual(new Set([5, 6, 7]))
  })

  it("keep a lone min: max is min + 100", () => {
    for (const type of ["int", "float"] as const)
      for (const seed of SEEDS) {
        const value = number({ type, min: 200 }, seed)
        expect(value).toBeGreaterThanOrEqual(200)
        expect(value).toBeLessThanOrEqual(300)
      }
  })

  it("keep a lone max: min is 0, or max - 100 when max is 0 or less", () => {
    const zeroes = new Set<number>()
    for (const seed of SEEDS) {
      const positive = number({ type: "int", max: 50 }, seed)
      expect(positive).toBeGreaterThanOrEqual(0)
      expect(positive).toBeLessThanOrEqual(50)
      const negative = number({ type: "int", max: -5 }, seed)
      expect(negative).toBeGreaterThanOrEqual(-105)
      expect(negative).toBeLessThanOrEqual(-5)
      const zero = number({ type: "int", max: 0 }, seed)
      expect(zero).toBeGreaterThanOrEqual(-100)
      expect(zero).toBeLessThanOrEqual(0)
      zeroes.add(zero)
    }
    expect(zeroes.size).toBeGreaterThan(1)
  })

  it("are 0..100 with no bounds, or with each bound left empty", () => {
    for (const type of ["int", "float"] as const)
      for (const seed of SEEDS)
        for (const config of [
          { type },
          { type, min: null, max: null },
        ] satisfies ReadonlyArray<FuzzConfig>) {
          const value = number(config, seed)
          expect(value).toBeGreaterThanOrEqual(0)
          expect(value).toBeLessThanOrEqual(100)
        }
  })

  it("give exactly min when max equals it", () => {
    for (const seed of SEEDS) {
      expect(draw({ type: "int", min: 7, max: 7 }, seed)).toBe(7)
      expect(draw({ type: "float", min: 2.5, max: 2.5 }, seed)).toBe(2.5)
    }
  })

  it("refuse a max below min", () => {
    expect(refusal({ type: "int", min: 10, max: 5 })).toBe(
      "fuzz int: max (5) is less than min (10)",
    )
    expect(refusal({ type: "float", min: 10, max: 5 })).toBe(
      "fuzz float: max (5) is less than min (10)",
    )
  })

  it("int: narrows fractional bounds to the whole numbers between them, and refuses when there are none", () => {
    const seen = new Set(SEEDS.map((seed) => number({ type: "int", min: 0.5, max: 2.5 }, seed)))
    expect(seen).toEqual(new Set([1, 2]))
    expect(refusal({ type: "int", min: 0.2, max: 0.8 })).toBe(
      "fuzz int: no integer between min (0.2) and max (0.8)",
    )
  })
})

describe("bool and enum", () => {
  it("bool: is true or false, and both come up", () => {
    expect(new Set(SEEDS.map((seed) => draw({ type: "bool" }, seed)))).toEqual(
      new Set([true, false]),
    )
  })

  it("enum: is one of the options, and each comes up", () => {
    const options = ["red", "green", "blue"]
    expect(new Set(SEEDS.map((seed) => draw({ type: "enum", options }, seed)))).toEqual(
      new Set(options),
    )
  })

  it("enum: refuses no options", () => {
    for (const options of [undefined, null, []])
      expect(refusal({ type: "enum", ...(options === undefined ? {} : { options }) })).toBe(
        "fuzz enum: options lists nothing to choose from",
      )
  })
})

describe("email, url and uuid", () => {
  it("email: is a lowercase address at an example domain, or at its domain", () => {
    for (const seed of SEEDS)
      for (const config of [
        { type: "email" },
        { type: "email", domain: null },
        { type: "email", domain: "" },
      ] satisfies ReadonlyArray<FuzzConfig>)
        expect(text(config, seed)).toMatch(
          /^[a-z0-9]{6,10}@(example\.com|test\.org|demo\.net|sample\.io)$/u,
        )
    expect(text({ type: "email", domain: "acme.test" })).toMatch(/^[a-z0-9]{6,10}@acme\.test$/u)
  })

  it("url: is an https URL with a lowercase path", () => {
    for (const seed of SEEDS) {
      const url = new URL(text({ type: "url", domain: "acme.test" }, seed))
      expect(url.protocol).toBe("https:")
      expect(url.hostname).toBe("acme.test")
      expect(url.pathname).toMatch(/^\/[a-z0-9]{4,8}$/u)
    }
  })

  it("uuid: is a version 4 UUID", () => {
    for (const seed of SEEDS)
      expect(text({ type: "uuid" }, seed)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      )
  })
})

describe("date and timestamp", () => {
  it("date: is YYYY-MM-DD in minDate..maxDate", () => {
    const days = new Set<string>()
    for (const seed of SEEDS) {
      const day = text({ type: "date", minDate: "2024-01-01", maxDate: "2024-01-05" }, seed)
      expect(day).toMatch(/^2024-01-0[1-5]$/u)
      days.add(day)
    }
    expect(days.size).toBe(5)
  })

  it("date and timestamp: fall within the last year by default", () => {
    const now = Date.now()
    const yearAgo = now - 366 * 24 * 60 * 60 * 1000
    let oldest = now
    for (const seed of MANY) {
      const day = Date.parse(text({ type: "date" }, seed))
      oldest = Math.min(oldest, day)
      expect(day).toBeGreaterThanOrEqual(yearAgo)
      expect(day).toBeLessThanOrEqual(now)
      const stamp = text({ type: "timestamp" }, seed)
      expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
      expect(Date.parse(stamp)).toBeGreaterThanOrEqual(yearAgo)
      expect(Date.parse(stamp)).toBeLessThanOrEqual(now + 1000)
    }
    expect(oldest).toBeLessThan(now - 360 * 24 * 60 * 60 * 1000)
  })

  it("writes each token of a format once, never inside the year", () => {
    const day = { minDate: "2026-03-10", maxDate: "2026-03-10" }
    expect(draw({ type: "date", ...day, format: "2006-01-02" })).toBe("2026-03-10")
    expect(draw({ type: "date", ...day, format: "01/02/2006" })).toBe("03/10/2026")
    const at = "2019-07-18T09:30:45Z"
    const stamp = (format: string) => draw({ type: "timestamp", minDate: at, maxDate: at, format })
    expect(stamp("2006-01-02T15:04:05Z07:00")).toBe(at)
    expect(stamp("2006-01-02T15:04:05-07:00")).toBe("2019-07-18T09:30:45+00:00")
    expect(stamp("2006-01-02T15:04:05-0700")).toBe("2019-07-18T09:30:45+0000")
    expect(stamp("2006-01-02T15:04:05Z0700")).toBe("2019-07-18T09:30:45Z")
    expect(stamp("2006-01-02 15:04:05 MST")).toBe("2019-07-18 09:30:45 UTC")
  })

  it("formats in UTC, whatever the machine's zone", () => {
    // The zone is fixed when the process starts, so draw in one west of UTC, where a UTC midnight is the day before.
    const script = `
      import { Effect } from "effect"
      import { fuzzValue } from ${JSON.stringify(path.join(import.meta.dirname, "fuzz.ts"))}
      console.log(JSON.stringify(Effect.runSync(Effect.all([
        fuzzValue({ type: "date", minDate: "2026-03-10", maxDate: "2026-03-10", format: "01/02/2006" }),
        fuzzValue({ type: "timestamp", minDate: "2019-07-18T02:30:45Z", maxDate: "2019-07-18T02:30:45Z", format: "02 15:04" }),
      ]))))
    `
    const ran = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      cwd: import.meta.dirname,
      env: { PATH: process.env["PATH"] ?? "", TZ: "America/Los_Angeles" },
    })
    expect({ status: ran.status, stderr: ran.stderr }).toEqual({ status: 0, stderr: "" })
    expect(JSON.parse(ran.stdout)).toEqual(["03/10/2026", "18 02:30"])
  })

  it("refuses a minDate after maxDate, or one that is not a date", () => {
    expect(refusal({ type: "date", minDate: "2024-02-01", maxDate: "2024-01-01" })).toBe(
      "fuzz date: minDate (2024-02-01T00:00:00.000Z) is after maxDate (2024-01-01T00:00:00.000Z)",
    )
    expect(refusal({ type: "timestamp", maxDate: "last tuesday" })).toBe(
      'fuzz timestamp: maxDate "last tuesday" is not a date such as 2024-01-31 or 2024-01-31T09:30:00Z',
    )
    // JavaScript reads these as dates; the runner, and the docs, take neither form.
    for (const minDate of ["2024", "March 5, 2024"])
      expect(refusal({ type: "date", minDate })).toBe(
        `fuzz date: minDate "${minDate}" is not a date such as 2024-01-31 or 2024-01-31T09:30:00Z`,
      )
  })
})

describe("words", () => {
  it("has the count asked for, 2 to 5 by default, or a lone smaller maxWordCount", () => {
    expect(text({ type: "words", wordCount: 4 }).split(" ")).toHaveLength(4)
    expect(text({ type: "words", wordCount: 0 })).toBe("")
    const counts = new Set(MANY.map((seed) => text({ type: "words" }, seed).split(" ").length))
    expect(counts).toEqual(whole(2, 5))
    for (const seed of SEEDS)
      expect(text({ type: "words", maxWordCount: 1 }, seed)).toMatch(/^[a-z]+$/u)
  })

  it("refuses a maxWordCount below its minWordCount", () => {
    expect(refusal({ type: "words", minWordCount: 4, maxWordCount: 2 })).toBe(
      "fuzz words: maxWordCount (2) is less than minWordCount (4)",
    )
  })
})

describe("list and map", () => {
  const items = (config: FuzzConfig, seed?: number) => JSON.parse(text(config, seed)) as unknown

  it("list: is JSON text of `count` text items", () => {
    expect(items({ type: "list", count: 3 })).toEqual([
      expect.stringMatching(/^\w{5,12}$/u),
      expect.stringMatching(/^\w{5,12}$/u),
      expect.stringMatching(/^\w{5,12}$/u),
    ])
    expect(draw({ type: "list", count: 0 })).toBe("[]")
  })

  it("list: keeps a lone maxCount or maxLength below its default, and a lone minLength above", () => {
    const lengths = new Set<number>()
    for (const seed of SEEDS) {
      expect(items({ type: "list", maxCount: 1, maxLength: 3 }, seed)).toEqual([
        expect.stringMatching(/^\w{3}$/u),
      ])
      for (const item of items({ type: "list", minLength: 20 }, seed) as string[]) {
        expect(item.length).toBeGreaterThanOrEqual(20)
        expect(item.length).toBeLessThanOrEqual(27)
        lengths.add(item.length)
      }
    }
    expect(lengths.size).toBeGreaterThan(1)
  })

  it("map: is JSON text of `count` entries of text", () => {
    const entries = Object.entries(items({ type: "map", count: 2 }) as object)
    expect(entries).toHaveLength(2)
    for (const [name, value] of entries) {
      expect(name).toMatch(/^\w{5,12}$/u)
      expect(value).toMatch(/^\w{5,12}$/u)
    }
    expect(draw({ type: "map", count: 0 })).toBe("{}")
    for (const seed of SEEDS)
      expect(
        Object.values(items({ type: "map", maxCount: 1, maxLength: 3 }, seed) as object),
      ).toEqual([expect.stringMatching(/^\w{3}$/u)])
  })

  it("map with a schema: is a map of entries, each a map of the schema's names to text", () => {
    const value = draw({ type: "map", count: 2, schema: ["alpha", "beta"] }) as Record<
      string,
      Record<string, string>
    >
    expect(Object.keys(value)).toHaveLength(2)
    for (const entry of Object.values(value)) expect(Object.keys(entry)).toEqual(["alpha", "beta"])
    const lengths = new Set<number>()
    for (const seed of MANY)
      for (const entry of Object.values(
        draw({ type: "map", count: 1, schema: ["a"] }, seed) as Record<
          string,
          Record<string, string>
        >,
      ))
        for (const field of Object.values(entry)) {
          expect(field).toMatch(/^\w+$/u)
          lengths.add(field.length)
        }
    expect(lengths).toEqual(whole(5, 15))
    expect(draw({ type: "map", count: 0, schema: ["a"] })).toEqual({})
    const own = draw({ type: "map", count: 1, schema: ["__proto__"] }) as Record<string, object>
    const [entry] = Object.values(own)
    expect(Object.keys(entry ?? {})).toEqual(["__proto__"])
  })

  it("draw each count and each length in their bounds, and no other", () => {
    const configs = Arbitrary.map(
      Arbitrary.all({
        type: oneOf(["list", "map"]),
        minLength: between(0, 6),
        lengths: between(0, 4),
        minCount: between(1, 3),
        counts: between(0, 3),
      }),
      ({ type, minLength, lengths, minCount, counts }) => ({
        type,
        minLength,
        maxLength: minLength + lengths,
        minCount,
        maxCount: minCount + counts,
      }),
    )
    return holds(configs, { runs: 60, least: { "some of each": 20 } }, (config) => {
      const drawnLengths = new Set<number>()
      const drawnCounts = new Set<number>()
      for (const seed of MANY.slice(0, 150)) {
        const values = Object.values(items(config, seed) as object)
        drawnCounts.add(values.length)
        for (const value of values) drawnLengths.add(String(value).length)
      }
      expect({ lengths: drawnLengths, counts: drawnCounts }).toEqual({
        lengths: whole(config.minLength, config.maxLength),
        counts: whole(config.minCount, config.maxCount),
      })
      return drawnLengths.size > 1 && drawnCounts.size > 1 ? "some of each" : undefined
    })
  })

  it("fit one environment variable at the largest their capped settings draw, as text", () => {
    const largest = { count: FUZZ_LIMITS.count, minLength: FUZZ_LIMITS.length } as const
    for (const seed of SEEDS.slice(0, 4))
      for (const type of ["list", "map"] as const) {
        const value = text({ type, ...largest }, seed)
        expect(Object.keys(JSON.parse(value) as object)).toHaveLength(FUZZ_LIMITS.count)
        expect(Buffer.byteLength(`REGION=${value}`) + 1).toBeLessThan(VARIABLE_BYTES)
      }
  })

  it("refuse a maximum below its minimum", () => {
    for (const type of ["list", "map"] as const) {
      expect(refusal({ type, minCount: 3, maxCount: 1 })).toBe(
        `fuzz ${type}: maxCount (1) is less than minCount (3)`,
      )
      expect(refusal({ type, minLength: 6, maxLength: 3 })).toBe(
        `fuzz ${type}: maxLength (3) is less than minLength (6)`,
      )
    }
  })
})

describe("list and map, for the field they are entered in", () => {
  const common = {
    name: "value",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    linkedDefault: false,
    validations: [],
    reviewed: true,
    unresolved: [],
  } as const
  const plainList: FieldView = { ...common, type: "list" }
  const plainMap: FieldView = { ...common, type: "map" }
  const types = {
    "0": "string",
    "1": "int",
    "2": "float",
    "3": "number",
    "4": "bool",
    "5": "enum",
    "6": "list",
    "7": "map",
    "8": "unknown",
  } as const
  const tuple: FieldView = { ...plainList, items: { _tag: "Tuple", schema: types } }
  const typedMap: FieldView = { ...plainMap, schema: types }
  const choices = (options?: ReadonlyArray<string>): FieldView => ({
    ...plainList,
    items: { _tag: "Choices", ...(options === undefined ? {} : { options }) },
  })

  const word = expect.stringMatching(/^\w{5,15}$/u)
  const elements = [
    word,
    expect.any(Number),
    expect.any(Number),
    expect.any(Number),
    expect.any(Boolean),
    word,
    [word],
    expect.any(Object),
    word,
  ]

  it("a tuple gets an element of each position's type, whatever the count", () => {
    const wholes = new Set<unknown>()
    const flags = new Set<unknown>()
    for (const seed of MANY)
      for (const config of [
        { type: "list" },
        { type: "list", count: 2 },
        { type: "list", minCount: 20, maxCount: 20 },
      ] satisfies ReadonlyArray<FuzzConfig>) {
        const value = draw(config, seed, tuple) as ReadonlyArray<unknown>
        expect(value).toEqual(elements)
        expect(Object.entries(value[7] as object)).toEqual([[word, word]])
        expect(Number.isInteger(value[1])).toBe(true)
        for (const size of value.slice(1, 4)) {
          expect(size).toBeGreaterThanOrEqual(0)
          expect(size).toBeLessThanOrEqual(100)
        }
        wholes.add(value[1])
        flags.add(value[4])
      }
    expect(wholes.size).toBeGreaterThan(50)
    expect(flags).toEqual(new Set([true, false]))
  })

  it("a tuple's text has the length asked for", () => {
    const pair: FieldView = {
      ...plainList,
      items: { _tag: "Tuple", schema: { "0": "string", "1": "int" } },
    }
    expect(draw({ type: "list", minLength: 3, maxLength: 3 }, 0, pair)).toEqual([
      expect.stringMatching(/^\w{3}$/u),
      expect.any(Number),
    ])
  })

  it("a list of choices gets `count` of its options, none twice, and all of them at most", () => {
    const options = ["dev", "stage", "prod", "ops"]
    const firsts = new Set<string | undefined>()
    for (const seed of SEEDS) {
      const picked = draw({ type: "list", count: 2 }, seed, choices(options)) as string[]
      expect(new Set(picked).size).toBe(2)
      expect(options).toEqual(expect.arrayContaining(picked))
      firsts.add(picked[0])
      expect((draw({ type: "list", count: 9 }, seed, choices(options)) as string[]).sort()).toEqual(
        [...options].sort(),
      )
    }
    expect(firsts).toEqual(new Set(options))
    expect(draw({ type: "list", count: 0 }, 0, choices(options))).toEqual([])
    expect(draw({ type: "list", count: 2 }, 0, choices([]))).toEqual([])
  })

  it("a list of any items, or of options not known yet, gets `count` text items", () => {
    for (const field of [plainList, choices()]) {
      expect(draw({ type: "list", count: 2 }, 0, field)).toEqual([word, word])
      expect(draw({ type: "list", count: 0 }, 0, field)).toEqual([])
    }
  })

  it("a map of any values gets `count` entries of text, or with a schema a map of its names to text", () => {
    const flat = draw({ type: "map", count: 2 }, 0, plainMap) as object
    expect(Object.entries(flat)).toEqual([
      [word, word],
      [word, word],
    ])
    expect(draw({ type: "map", count: 0 }, 0, plainMap)).toEqual({})
    const nested = draw({ type: "map", count: 1, schema: ["port"] }, 0, plainMap) as object
    expect(Object.values(nested)).toEqual([{ port: word }])
  })

  it("a map whose field types its elements gets each of them of its type, or those its schema names", () => {
    for (const seed of SEEDS) {
      const every = draw({ type: "map", count: 2 }, seed, typedMap) as object
      expect(Object.keys(every)).toEqual([word, word])
      for (const entry of Object.values(every)) {
        expect(entry).toEqual(Object.fromEntries(elements.entries()))
        expect(Number.isInteger(entry["1"])).toBe(true)
      }
      const config: FuzzConfig = { type: "map", count: 1, schema: ["1", "4", "note"] }
      expect(Object.values(draw(config, seed, typedMap) as object)).toEqual([
        { "1": expect.any(Number), "4": expect.any(Boolean), note: word },
      ])
    }
    expect(draw({ type: "map", count: 0 }, 0, typedMap)).toEqual({})
  })

  it("a field of another type gets the value drawn for no field", () => {
    const textField: FieldView = { ...common, type: "string" }
    for (const [config, field] of [
      [{ type: "list" }, textField],
      [{ type: "list" }, typedMap],
      [{ type: "map" }, textField],
      [{ type: "map" }, tuple],
      [{ type: "map", schema: ["port"] }, textField],
    ] satisfies ReadonlyArray<readonly [FuzzConfig, FieldView]>)
      expect(draw(config, 3, field)).toEqual(draw(config, 3))
  })

  it("is the same for the same seed, and differs across seeds", () => {
    for (const [config, field] of [
      [{ type: "list" }, tuple],
      [{ type: "list" }, plainList],
      [{ type: "list" }, choices(["dev", "stage", "prod", "ops", "lab", "demo"])],
      [{ type: "map" }, typedMap],
      [{ type: "map" }, plainMap],
    ] satisfies ReadonlyArray<readonly [FuzzConfig, FieldView]>) {
      expect(draw(config, "abc", field)).toEqual(draw(config, "abc", field))
      expect(draw(config, "abc", field)).not.toEqual(draw(config, "abd", field))
    }
  })
})
