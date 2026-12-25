export function shrinkOnly<T>(
  list: ReadonlyArray<T>,
  ceiling: number,
  insteadOfAdding?: string,
): ReadonlyArray<T> {
  if (list.length > ceiling)
    throw new Error(
      `A list that only shrinks holds ${list.length} entries, past its ceiling of ${ceiling}: an entry leaves when its case is fixed, and none is added.${insteadOfAdding === undefined ? "" : ` ${insteadOfAdding}`}`,
    )
  if (list.length < ceiling)
    throw new Error(
      `A list that only shrinks holds ${list.length} entries, under its ceiling of ${ceiling}: lower the ceiling to ${list.length}.`,
    )
  return list
}
