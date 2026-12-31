import { Order, Schema } from "effect"
import type { IgnoredSettingCode } from "@runbooks/blocks-core/contract"
import { markedOneLine } from "./invisible.ts"

export const Position = Schema.Struct({
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  column: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type Position = typeof Position.Type

export const Span = Schema.Struct({ start: Position, end: Position })
export type Span = typeof Span.Type

export const Location = Schema.Struct({
  file: Schema.String,
  span: Span,
  block: Schema.optionalKey(
    Schema.Struct({ tag: Schema.String, id: Schema.optionalKey(Schema.String) }),
  ),
  prop: Schema.optionalKey(Schema.String),
})
export type Location = typeof Location.Type

export const RunbookErrorCode = Schema.Literals([
  "notARunbook",
  "syntax",
  "notAllowed",
  "unknownBlock",
  "versionRequired",
  "tooDeep",
  "tooLarge",
  "tooSlow",
  "nameTooLong",
])
export type RunbookErrorCode = typeof RunbookErrorCode.Type

export const BlockErrorCode = Schema.Literals([
  "badProp",
  "lockedProp",
  "badChildren",
  "nestedPage",
  "missingId",
  "duplicateId",
  "missingReference",
  "missingCapability",
  "undeclaredOutput",
  "cycle",
  "badFile",
  "unknownRole",
])
export type BlockErrorCode = typeof BlockErrorCode.Type

export const ConfigErrorCode = Schema.Union([RunbookErrorCode, BlockErrorCode])
export type ConfigErrorCode = typeof ConfigErrorCode.Type

const RUNBOOK_ERROR_CODES: ReadonlySet<ConfigErrorCode> = new Set(RunbookErrorCode.literals)

export const refusesRunbook = (code: ConfigErrorCode): code is RunbookErrorCode =>
  RUNBOOK_ERROR_CODES.has(code)

export const byPlace =
  (runbook: string) =>
  (a: { readonly location: Location }, b: { readonly location: Location }): number => {
    const [fa, fb] = [a.location.file, b.location.file]
    if (fa !== fb) return fa === runbook ? -1 : fb === runbook ? 1 : Order.String(fa, fb)
    return (
      a.location.span.start.line - b.location.span.start.line ||
      a.location.span.start.column - b.location.span.start.column
    )
  }

const Rest = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  code: ConfigErrorCode,
  message: Schema.String,
  location: Location,
  expected: Schema.optionalKey(Schema.String),
  received: Schema.optionalKey(Schema.String),
  suggestion: Schema.optionalKey(Schema.String),
  rest: Rest,
}) {}

export const didYouMean = ({ suggestion }: { readonly suggestion?: string }): string =>
  suggestion === undefined ? "" : ` Did you mean "${markedOneLine(suggestion)}"?`

export const MAX_ERRORS = 100

export const ConfigWarningCode = Schema.Literals([
  "deprecatedProp",
  "envConflict",
  "unknownProp",
  "ignoredSetting",
  "numberDefault",
  "unknownElementType",
  "referenceInScript",
  "unknownField",
  "unnamedGitCredential",
  "unusedSignIn",
  "unnamedRepository",
  "notCopied",
])
export type ConfigWarningCode = typeof ConfigWarningCode.Type

export const MAX_WARNINGS = 100

export class ConfigWarning extends Schema.TaggedClass<ConfigWarning>()("ConfigWarning", {
  code: ConfigWarningCode,
  message: Schema.String,
  location: Location,
  suggestion: Schema.optionalKey(Schema.String),
  rest: Rest,
}) {}

const MORE_OF: Readonly<Record<ConfigWarningCode, string>> = {
  deprecatedProp: "props `envFrom` replaces",
  envConflict: "variables an `envFrom` source replaces or leaves out",
  unknownProp: "props a block doesn't take",
  ignoredSetting: "ignored settings",
  numberDefault: "number defaults not kept as written",
  unknownElementType: "unknown `x-schema` types",
  referenceInScript: "references in scripts",
  unknownField: "`env` values that read a field no form has",
  unnamedGitCredential: "blocks that name no git credential",
  unusedSignIn: "sign-in blocks no block names",
  unnamedRepository: "scripts that read `$REPO_FILES` and name no repository",
  notCopied: "files left out of scripts' copy of the runbook's folder",
}

const TO_CHECK: Readonly<Record<IgnoredSettingCode, string>> = {
  numberDefault: "a number to check",
  unknownElementType: "a type to check",
}

export const ignoredSettingMessage = (
  yaml: string,
  setting: string,
  code?: IgnoredSettingCode,
): string =>
  `The YAML in ${yaml} has ${code === undefined ? "a setting that does nothing" : TO_CHECK[code]}: ${setting}`

export const MAX_BUILT_PER_SOURCE = MAX_WARNINGS + 1

export function firstWarnings(
  warnings: ReadonlyArray<ConfigWarning>,
  unbuilt: ReadonlyMap<ConfigWarningCode, number> = new Map(),
): ReadonlyArray<ConfigWarning> {
  const [next, ...after] = warnings.slice(MAX_WARNINGS)
  if (next === undefined) return warnings
  const unbuiltCount = [...unbuilt.values()].reduce((sum, count) => sum + count, 0)
  const kind = after.every(({ code }) => code === next.code) ? MORE_OF[next.code] : "warnings"
  const rest = after.length + unbuiltCount + 1
  return [
    ...warnings.slice(0, MAX_WARNINGS),
    new ConfigWarning({
      code: next.code,
      message: `And ${rest} more ${kind} from here on, not listed one by one.`,
      location: next.location,
      rest,
    }),
  ]
}
