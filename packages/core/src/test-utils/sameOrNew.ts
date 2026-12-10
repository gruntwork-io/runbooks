/** Keys whose values each run makes its own, wherever they are. */
const MARKED: ReadonlySet<string> = new Set(["session", "version"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/** Whether `key`, in `holder`, holds a value each run makes its own: a session's name only beside its id. */
const marked = (holder: Record<string, unknown>, key: string): boolean =>
  MARKED.has(key) || (key === "name" && "session" in holder)

/** `after`, each session id, session name and version in it written "same" if `before` holds it, else "new". */
export const sameOrNew = (before: unknown, after: unknown): unknown => {
  const known = new Set<unknown>()
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) for (const each of value) collect(each)
    else if (isRecord(value))
      for (const [at, each] of Object.entries(value)) {
        if (marked(value, at) && !isRecord(each) && !Array.isArray(each)) known.add(each)
        else collect(each)
      }
  }
  const mark = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((each) => mark(each))
    if (!isRecord(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([at, each]) => [
        at,
        marked(value, at) && !isRecord(each) && !Array.isArray(each)
          ? known.has(each)
            ? "same"
            : "new"
          : mark(each),
      ]),
    )
  }
  collect(before)
  return mark(after)
}
