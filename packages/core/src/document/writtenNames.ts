import type { BlockId, NameRead, NameSource, NameText } from "@runbooks/blocks-core/contract"
import type { Field } from "@runbooks/blocks-core/form"
import { saidInCode, saidPath } from "../domain/boilerplate/said.ts"
import { namesRead, outputsReadBy } from "./valueReads.ts"

export interface SensitiveName<N extends NameText = NameText> {
  readonly name: N
  readonly read: NameRead
}

export function sensitiveName<N extends NameText>(
  names: ReadonlyArray<N>,
  sensitive: (source: NameSource) => boolean,
): SensitiveName<N> | undefined {
  for (const name of names)
    for (const read of name.reads) if (sensitive(read.source)) return { name, read }
  return undefined
}

export function sensitiveNameMessage({ name, read }: SensitiveName): string {
  const where = name.where === undefined ? "" : ` in \`${saidPath(name.where)}\``
  const from = read.from === undefined ? "" : `, each item of \`${saidInCode(read.from)}\``
  const through =
    name.through === undefined
      ? ""
      : `, and the task could write it: \`${saidInCode(name.through)}\` may name its folder`
  return `The name \`${saidInCode(name.text)}\`${where} reads \`${saidInCode(read.written)}\`${from}, which is sensitive${through}. A file's or folder's name is shown wherever its files are listed, so it can't hold a secret. Name it from a value that isn't sensitive.`
}

export interface FormAt {
  readonly index: number
  readonly fields: ReadonlyArray<Field>
  readonly inherits: boolean
  readonly reads: () => ReadonlyArray<FormAt>
}

export function fieldSensitive(
  form: FormAt,
  name: string,
  outputSensitive: (block: BlockId, key: string) => boolean,
  seen: Set<string> = new Set(),
): boolean {
  const key = `${form.index}:${name}`
  if (seen.has(key)) return false
  seen.add(key)
  const named = [...form.reads()].reverse()
  for (const holder of form.inherits ? [...named, form] : [form, ...named]) {
    const field = holder.fields.find((entry) => entry.name === name)
    if (field === undefined) continue
    if (holder !== form) return fieldSensitive(holder, name, outputSensitive, seen)
    if (field.sensitive) return true
    if (field.default === undefined) return false
    return (
      namesRead(field.default).some((read) => fieldSensitive(form, read, outputSensitive, seen)) ||
      Array.from(outputsReadBy(field.default)).some(([block, keys]) =>
        Array.from(keys).some((output) => outputSensitive(block, output)),
      )
    )
  }
  return false
}
