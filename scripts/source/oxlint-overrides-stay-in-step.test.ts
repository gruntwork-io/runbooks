import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"

const REPO = path.resolve(import.meta.dirname, "../..")

it("keeps every entry of an earlier override's restricted imports, globals or properties, word for word, in each later one that replaces them for a file, but one refusing every import and the replacements made on purpose, since oxlint replaces an override's options rather than merging them", () => {
  type Entry = {
    readonly name?: string
    readonly importNames?: ReadonlyArray<string>
    readonly group?: ReadonlyArray<string>
    readonly regex?: string
    readonly object?: string
    readonly property?: string
  }
  type Override = {
    readonly files: ReadonlyArray<string>
    readonly excludeFiles?: ReadonlyArray<string>
    readonly rules?: Record<string, unknown>
  }
  const replacedOnPurpose = shrinkOnly(
    [
      "no-restricted-imports: blocks/**, packages/core/** by blocks/**/*.test.ts, blocks/**/*.test.tsx, packages/core/**/*.test.ts",
      "no-restricted-properties: packages/app-renderer/** by packages/app-renderer/**/*.test.ts, packages/app-renderer/**/*.test.tsx",
      "no-restricted-properties: packages/ui/** by packages/ui/src/clipboard.ts",
    ],
    3,
  )
  const config = JSON.parse(readFileSync(path.join(REPO, ".oxlintrc.json"), "utf8")) as {
    readonly overrides: ReadonlyArray<Override>
  }
  const keyed = (key: string, entry: unknown) => [key, entry] as const
  const entriesOf = (rule: string, setting: unknown) => {
    const options = (Array.isArray(setting) ? setting.slice(1) : []) as ReadonlyArray<
      | string
      | Entry
      | {
          readonly paths?: ReadonlyArray<string | Entry>
          readonly patterns?: ReadonlyArray<Entry>
        }
    >
    if (rule === "no-restricted-globals")
      return options.map((entry) =>
        typeof entry === "string"
          ? keyed(entry, entry)
          : keyed(String((entry as Entry).name), entry),
      )
    if (rule === "no-restricted-properties")
      return options.map((entry) => {
        const { object, property } = entry as Entry
        return keyed(`${object ?? "*"}.${property ?? "*"}`, entry)
      })
    return options.flatMap((option) => {
      const { paths = [], patterns = [] } =
        typeof option === "object" && ("paths" in option || "patterns" in option)
          ? (option as {
              readonly paths?: ReadonlyArray<string | Entry>
              readonly patterns?: ReadonlyArray<Entry>
            })
          : { paths: [option as string | Entry] }
      return [
        ...paths.map((entry) =>
          typeof entry === "string"
            ? keyed(entry, entry)
            : keyed(
                `${entry.name}${entry.importNames ? ` ${entry.importNames.join(",")}` : ""}`,
                entry,
              ),
        ),
        ...patterns.map((entry) => keyed(JSON.stringify(entry.group ?? entry.regex), entry)),
      ]
    })
  }
  const globs = new Map<string, Bun.Glob>()
  const matches = (patterns: ReadonlyArray<string>, file: string) =>
    patterns.some((pattern) => {
      const glob = globs.get(pattern) ?? new Bun.Glob(pattern)
      globs.set(pattern, glob)
      return glob.match(file)
    })
  const files = [...new Bun.Glob("{packages,blocks}/**/*.{ts,tsx}").scanSync({ cwd: REPO })]
  const found = new Set<string>()
  const used = new Set<string>()
  let replacements = 0
  for (const file of files)
    for (const rule of [
      "no-restricted-imports",
      "no-restricted-globals",
      "no-restricted-properties",
    ]) {
      const setters = config.overrides.flatMap((override, at) =>
        override.rules?.[rule] !== undefined &&
        matches(override.files, file) &&
        !matches(override.excludeFiles ?? [], file)
          ? [
              {
                at,
                files: override.files.join(", "),
                entries: entriesOf(rule, override.rules[rule]),
              },
            ]
          : [],
      )
      for (const [earlier, later] of setters
        .slice(1)
        .map((next, at) => [setters[at]!, next] as const)) {
        replacements += 1
        if (rule === "no-restricted-imports" && later.entries.some(([key]) => key === '["*"]'))
          continue
        const named = `${rule}: ${earlier.files} by ${later.files}`
        if (replacedOnPurpose.includes(named)) {
          used.add(named)
          continue
        }
        for (const [key, entry] of earlier.entries) {
          const kept = later.entries.find(([other]) => other === key)
          if (kept === undefined)
            found.add(`${rule}: override ${later.at} drops override ${earlier.at}'s ${key}`)
          else if (JSON.stringify(kept[1]) !== JSON.stringify(entry))
            found.add(
              `${rule}: override ${later.at}'s ${key} differs from override ${earlier.at}'s`,
            )
        }
      }
    }
  expect(files.length).toBeGreaterThan(900)
  expect(replacements).toBeGreaterThan(1000)
  expect({
    found: [...found].sort(),
    unused: replacedOnPurpose.filter((named) => !used.has(named)),
  }).toEqual({
    found: [],
    unused: [],
  })
})
