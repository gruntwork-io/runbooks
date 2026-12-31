import { Result } from "effect"
import type { BlockId, NameSource, NameText, PropError } from "@runbooks/blocks-core/contract"
import type { Field } from "@runbooks/blocks-core/form"
import type { ItemRead } from "../domain/boilerplate/nameLookups.ts"
import { saidInCode, saidPath } from "../domain/boilerplate/said.ts"
import { namesRead, outputsReadBy } from "./valueReads.ts"

interface SensitiveName<N extends NameText = NameText> {
  readonly name: N
  readonly read: ItemRead
}

function sensitiveName<N extends NameText>(
  names: ReadonlyArray<N>,
  sensitive: (source: NameSource) => boolean,
): SensitiveName<N> | undefined {
  for (const name of names)
    for (const read of name.reads) if (sensitive(read.source)) return { name, read }
  return undefined
}

export function refusedName<N extends NameText & { readonly prop?: string }>(
  listed: Result.Result<ReadonlyArray<N>, PropError>,
  sensitive: (source: NameSource) => boolean,
  anySensitive: () => boolean,
): { readonly prop: string | undefined; readonly message: string } | undefined {
  if (Result.isFailure(listed)) {
    const { prop, message } = listed.failure
    return anySensitive() ? { prop, message } : undefined
  }
  const first = sensitiveName(listed.success, sensitive)
  const hit = first && (readWheneverRendered(listed.success, sensitive, first) ?? first)
  return hit === undefined ? undefined : { prop: hit.name.prop, message: sensitiveNameMessage(hit) }
}

/** The same lookup of the same text, where no list has to be empty for it. */
function readWheneverRendered<N extends NameText>(
  names: ReadonlyArray<N>,
  sensitive: (source: NameSource) => boolean,
  { name, read }: SensitiveName<N>,
): SensitiveName<N> | undefined {
  const same = names.filter((other) => other.text === name.text && other.where === name.where)
  return sensitiveName(
    same.map((other) => ({
      ...other,
      reads: other.reads.filter(
        (again: ItemRead) =>
          again.whenEmpty === undefined &&
          again.written === read.written &&
          again.from === read.from,
      ),
    })),
    sensitive,
  )
}

function sensitiveNameMessage({ name, read }: SensitiveName): string {
  const where = name.where === undefined ? "" : ` in \`${saidPath(name.where)}\``
  const from = read.from === undefined ? "" : `, each item of \`${saidInCode(read.from)}\``
  const through =
    name.through === undefined
      ? ""
      : `, and the task could write it: \`${saidInCode(name.through)}\` may name its folder`
  const lists = (read.whenEmpty ?? []).map((list) => `\`${saidInCode(list)}\``)
  const last = lists.pop()
  const called = name.field ?? "name"
  const subject =
    last === undefined
      ? `The ${called}`
      : lists.length === 0
        ? `When ${last} is empty, the ${called}`
        : `When ${lists.join(", ")} and ${last} are empty, the ${called}`
  const shown =
    name.kind === "branch"
      ? "A branch's name is shown with its repository"
      : "A file's or folder's name is shown wherever its files are listed"
  return `${subject} \`${saidInCode(name.text)}\`${where} reads \`${saidInCode(read.written)}\`${from}, which is sensitive${through}. ${shown}, so it can't hold a secret. Name it from a value that isn't sensitive.`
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

export function anyFieldSensitive(
  form: FormAt,
  outputSensitive: (block: BlockId, key: string) => boolean,
): boolean {
  const forms = [form]
  for (let at = 0; at < forms.length; at++) {
    const here = forms[at]!
    if (here.fields.some(({ name }) => fieldSensitive(here, name, outputSensitive))) return true
    for (const next of here.reads()) if (!forms.includes(next)) forms.push(next)
  }
  return false
}
