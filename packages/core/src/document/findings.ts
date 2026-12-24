import { said, saidBlock } from "../domain/boilerplate/said.ts"
import {
  type BlockErrorCode,
  byPlace,
  ConfigWarning,
  type ConfigWarningCode,
  firstWarnings,
  type RunbookErrorCode,
  type Span,
} from "./configError.ts"
import type { RunbookRead, Where } from "./facts.ts"
import { type FoundError, FoundErrors, type ListedErrors } from "./foundErrors.ts"

type Late = FoundError<RunbookRead>

/** Finds, once the runbook is read, a warning's suggestion, or what to say in place of one. */
type Search = (read: RunbookRead) => string | { readonly instead: string } | undefined

export interface ErrorDetail extends Pick<Late, "expected" | "received" | "suggestion"> {
  readonly block?: Where
  readonly prop?: string
  readonly file?: string
}
type InBlock = ErrorDetail & { readonly index: number }

export type Finding =
  | {
      readonly _tag: "Error"
      readonly code: RunbookErrorCode | BlockErrorCode
      readonly message: Late["message"]
      readonly span: Span
      readonly more?: ErrorDetail & { readonly index?: number }
    }
  | {
      readonly _tag: "Warning"
      readonly code: ConfigWarningCode
      readonly message: string
      readonly span: Span
      readonly block: Where | undefined
      readonly prop: string | undefined
      readonly suggestion?: string | Search | undefined
      readonly file?: string | undefined
    }
  | { readonly _tag: "Unbuilt"; readonly code: ConfigWarningCode; readonly count: number }

export function error(
  code: RunbookErrorCode,
  message: Late["message"],
  span: Span,
  more?: ErrorDetail,
): Finding
export function error(
  code: BlockErrorCode,
  message: Late["message"],
  span: Span,
  more: InBlock,
): Finding
export function error(
  code: RunbookErrorCode | BlockErrorCode,
  message: Late["message"],
  span: Span,
  more: ErrorDetail = {},
): Finding {
  return { _tag: "Error", code, message, span, more }
}

export const warning = (
  code: ConfigWarningCode,
  message: string,
  span: Span,
  block: Where | undefined,
  prop: string | undefined,
  suggestion?: string | Search,
  file?: string,
): Finding => ({ _tag: "Warning", code, message, span, block, prop, suggestion, file })

export class Findings {
  private readonly errors: FoundErrors<RunbookRead>
  private warnings: ConfigWarning[] = []
  private readonly searches = new Map<ConfigWarning, Search>()
  private readonly unbuilt = new Map<ConfigWarningCode, number>()
  private readonly runbook: string

  constructor(runbook: string) {
    this.runbook = runbook
    this.errors = new FoundErrors(runbook)
  }

  add(finding: Finding): void {
    switch (finding._tag) {
      case "Error": {
        const { block, prop, file, ...detail } = finding.more ?? {}
        this.errors.add({
          code: finding.code,
          message: finding.message,
          location: {
            file: file ?? this.runbook,
            span: finding.span,
            ...(block ? { block } : {}),
            ...(prop !== undefined ? { prop } : {}),
          },
          ...detail,
        })
        return
      }
      case "Warning": {
        const { code, message, span, block, prop, suggestion, file } = finding
        const built = new ConfigWarning({
          code,
          message,
          location: {
            file: file ?? this.runbook,
            span,
            ...(block === undefined ? {} : { block: saidBlock(block) }),
            ...(prop === undefined ? {} : { prop: said(prop) }),
          },
          ...(typeof suggestion === "string" ? { suggestion } : {}),
        })
        this.warnings.push(built)
        if (typeof suggestion === "function") this.searches.set(built, suggestion)
        return
      }
      case "Unbuilt":
        this.unbuilt.set(finding.code, (this.unbuilt.get(finding.code) ?? 0) + finding.count)
    }
  }

  withdraw(withdrawn: (warning: ConfigWarning) => boolean): void {
    this.warnings = this.warnings.filter((built) => !withdrawn(built))
  }

  has(code: RunbookErrorCode): boolean {
    return this.errors.find(code) !== undefined
  }

  hasErrorIn(index: number): boolean {
    return this.errors.hasErrorIn(index)
  }

  erroredSoFar(): ReadonlySet<number> {
    return this.errors.erroredSoFar()
  }

  refuses(): boolean {
    return this.errors.refuses()
  }

  listedErrors(read: RunbookRead): ListedErrors {
    return this.errors.list(read)
  }

  listedWarnings(read: RunbookRead): ReadonlyArray<ConfigWarning> {
    const sorted = [...this.warnings].sort(byPlace(this.runbook))
    return firstWarnings(sorted, this.unbuilt).map((built) => {
      const found = this.searches.get(built)?.(read)
      return found === undefined
        ? built
        : new ConfigWarning({
            code: built.code,
            location: built.location,
            ...(typeof found === "string"
              ? { message: built.message, suggestion: found }
              : { message: `${built.message} ${found.instead}` }),
          })
    })
  }
}
