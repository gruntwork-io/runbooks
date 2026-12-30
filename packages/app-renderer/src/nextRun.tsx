import { Predicate } from "effect"
import { AlertTriangle, Link2 } from "lucide-react"
import { Fragment, type ReactNode, useId } from "react"
import {
  codePointName,
  type DocumentBlock,
  MAX_MARKS,
  markedOneLine,
  type NextRun,
} from "@runbooks/core/protocol"
import { BlockLink } from "./blockLink.tsx"
import type { BlockStatus } from "@runbooks/core/protocol"
import { ScriptCode, ScriptText, undrawnCharacters } from "./scriptText.tsx"
import { ScriptFacts } from "./sourceView.tsx"
import { heardName, sameStep } from "./stepName.ts"
import { tooLongToEnter, useDocument, useStepNames } from "./following.ts"
import { type Chip, ValueChip } from "./templateValue.tsx"

type Blocker = Extract<BlockStatus, { readonly _tag: "Blocked" }>["by"][number]
type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
type Script = NextRun["scripts"][number]
type Variable = NextRun["env"][number]
type Part = Variable["parts"][number]
type Reference = Extract<Part, { readonly _tag: "Reference" }>
type Output = Extract<Reference["source"], { readonly _tag: "Output" }>

type OnOutput = (output: Pick<Output, "block" | "key">, value: string | null) => void

export function NextRunView({
  block,
  nextRun,
  blockers,
  onPage,
  onOutput,
}: {
  readonly block: Configured
  readonly nextRun: NextRun
  readonly blockers: ReadonlyArray<Blocker>
  readonly onPage: ReadonlySet<string>
  readonly onOutput: OnOutput | undefined
}) {
  return (
    <div className="next-run" data-next-run={nextRun.version}>
      {nextRun.env.length === 0 ? null : (
        <Environment
          of={block.id}
          env={nextRun.env}
          blockers={blockers}
          onPage={onPage}
          onOutput={onOutput}
        />
      )}
      {nextRun.scripts.map((script) => (
        <ScriptView
          key={script.source._tag === "Prop" ? `prop ${script.source.prop}` : script.source.path}
          block={block}
          script={script}
        />
      ))}
    </div>
  )
}

export const filesOf = (nextRun: NextRun | undefined): ReadonlySet<string> =>
  new Set(
    (nextRun?.scripts ?? []).flatMap((script) =>
      script.source._tag === "File" ? [script.source.path] : [],
    ),
  )

function Environment({
  of,
  env,
  blockers,
  onPage,
  onOutput,
}: {
  readonly of: string | undefined
  readonly env: NextRun["env"]
  readonly blockers: ReadonlyArray<Blocker>
  readonly onPage: ReadonlySet<string>
  readonly onOutput: OnOutput | undefined
}) {
  const headingId = useId()
  return (
    <section className="next-run-env" aria-labelledby={headingId}>
      <p id={headingId} className="next-run-heading">
        Environment variables
      </p>
      <dl className="next-run-vars">
        {env.map((variable) => (
          <Fragment key={variable.name}>
            <dt>{variable.name}</dt>
            <dd>
              {variable.parts.length === 0 ? <span className="next-run-empty">(empty)</span> : null}
              {variable.parts.map((part, index) =>
                part._tag === "Text" ? (
                  <ScriptText key={index} text={part.text} />
                ) : (
                  <ReferenceView
                    key={index}
                    of={of}
                    reference={part}
                    blockers={blockers}
                    onPage={onPage}
                    onOutput={onOutput}
                    runGetsIt={variable.tooLarge === undefined}
                  />
                ),
              )}
              {variable.tooLarge === undefined ? null : (
                <span className="next-run-too-large">
                  {`Too large: ${variable.name} and its value come to ${BYTES.format(variable.tooLarge)} bytes, more than a process takes for one variable, so a run fails before it starts.`}
                </span>
              )}
            </dd>
          </Fragment>
        ))}
      </dl>
    </section>
  )
}

const BYTES = new Intl.NumberFormat("en-US")
const COUNT = BYTES

const labelOf = (source: Reference["source"]): string =>
  source._tag === "Input" ? source.path.join(".") : `${source.block}.${source.key}`

function outputChip(source: Output, state: Reference["state"], block: string): Chip {
  const linked: Chip = {
    look: "linked",
    label: labelOf(source),
    value: undefined,
    secret: false,
    description: `The output of ${block}.`,
    waitsFor: undefined,
    reset: `Use the output of ${block} again`,
    busy: false,
  }
  switch (state._tag) {
    case "Shown":
      return { ...linked, value: state.value }
    case "Hidden":
      return { ...linked, secret: true, description: `The output of ${block}. It is sensitive.` }
    case "Waiting":
      return {
        ...linked,
        look: "waiting",
        secret: true,
        description: `Waiting for ${block} to be done.`,
      }
    case "Missing":
      return { ...linked, look: "failed", description: `${block} gave no such output.` }
    case "Skipped":
      return { ...linked, description: `The output of ${block}, too much to show before a run.` }
    case "Entered":
      return {
        ...linked,
        look: "entered",
        value: state.value._tag === "Shown" ? state.value.value : undefined,
        secret: state.value._tag === "Hidden",
        description: `Entered by hand in place of the output of ${block}.`,
      }
    default: {
      const unhandled: never = state
      throw new Error(`The window has no words for the value ${JSON.stringify(unhandled)}.`)
    }
  }
}

function ReferenceView({
  of,
  reference: { source, state },
  blockers,
  onPage,
  onOutput,
  runGetsIt,
}: {
  readonly of: string | undefined
  readonly reference: Reference
  readonly blockers: ReadonlyArray<Blocker>
  readonly onPage: ReadonlySet<string>
  readonly onOutput: OnOutput | undefined
  readonly runGetsIt: boolean
}) {
  const nameOf = useStepNames()
  const words = (text: ReactNode) =>
    text === undefined ? null : (
      <>
        {" "}
        <span className="next-run-says">{text}</span>
      </>
    )
  if (source._tag === "Output")
    return (
      <>
        <ValueChip
          chip={outputChip(source, state, heardName(nameOf(source.block)))}
          disabled={onOutput === undefined}
          onPage={onPage}
          refuse={(value) => tooLongToEnter([{ block: source.block, key: source.key, value }])}
          onEnter={(value) => onOutput?.(source, value)}
          onReset={() => onOutput?.(source, null)}
        />
        {words(outputSays(of, source, state, blockers, onPage, runGetsIt))}
      </>
    )
  const label = labelOf(source)
  return (
    <>
      <span className="next-run-ref" data-state={state._tag} title={markedOneLine(label)}>
        <Link2 aria-hidden="true" />
        <span>
          {state._tag !== "Shown" ? (
            <ScriptText text={label} oneLine />
          ) : state.value === "" ? (
            <em>(empty)</em>
          ) : (
            <ScriptText text={state.value} />
          )}
        </span>
      </span>
      {words(
        state._tag === "Entered" ? undefined : says(of, source, state, blockers, onPage, runGetsIt),
      )}
    </>
  )
}

function outputSays(
  of: string | undefined,
  source: Output,
  state: Reference["state"],
  blockers: ReadonlyArray<Blocker>,
  onPage: ReadonlySet<string>,
  runGetsIt: boolean,
): ReactNode {
  if (state._tag !== "Entered") return says(of, source, state, blockers, onPage, runGetsIt)
  const { value } = state
  return (
    <>
      {value._tag === "Hidden"
        ? "hidden: it may be sensitive; "
        : value._tag === "Skipped"
          ? `${skipped(runGetsIt)}; `
          : ""}
      typed in place of the output of <BlockLink block={source.block} onPage={onPage} />
    </>
  )
}

function says(
  of: string | undefined,
  source: Reference["source"],
  state: Exclude<Reference["state"], { readonly _tag: "Entered" }>,
  blockers: ReadonlyArray<Blocker>,
  onPage: ReadonlySet<string>,
  runGetsIt: boolean,
): ReactNode {
  switch (state._tag) {
    case "Shown":
      return undefined
    case "Hidden":
      return "hidden: it is sensitive"
    case "Waiting":
      return <WaitsFor of={of} source={source} blockers={blockers} onPage={onPage} />
    case "Missing":
      return "missing: a run fails"
    case "Skipped":
      return skipped(runGetsIt)
    default: {
      const unhandled: never = state
      throw new Error(`The window has no words for the value ${JSON.stringify(unhandled)}.`)
    }
  }
}

const skipped = (runGetsIt: boolean): string =>
  runGetsIt
    ? "not shown: too much to show before a run, but a run gets it"
    : "not shown: too much to show before a run"

function WaitsFor({
  of,
  source,
  blockers,
  onPage,
}: {
  readonly of: string | undefined
  readonly source: Reference["source"]
  readonly blockers: ReadonlyArray<Blocker>
  readonly onPage: ReadonlySet<string>
}) {
  const blocks = useDocument()?.blocks ?? []
  const inThisStep = (other: string) => of !== undefined && sameStep(blocks, other, of)
  if (source._tag === "Output")
    return inThisStep(source.block) ? (
      "waits for the form in this step"
    ) : (
      <>
        waits for <BlockLink block={source.block} onPage={onPage} />
      </>
    )
  const [field] = source.path
  const [form] = blockers.flatMap((blocker) =>
    blocker._tag === "EmptyInput" && blocker.input === field ? [blocker.block] : [],
  )
  if (form === undefined) return "waits for a value"
  return inThisStep(form) ? (
    "waits for a value in the form in this step"
  ) : (
    <>
      waits for a value in <BlockLink block={form} onPage={onPage} />
    </>
  )
}

function propText(block: Configured, prop: string): string | undefined {
  const text = Predicate.isReadonlyObject(block.props) ? block.props[prop] : undefined
  return typeof text === "string" ? text : undefined
}

function ScriptView({ block, script }: { readonly block: Configured; readonly script: Script }) {
  const { source, language, lines } = script
  switch (source._tag) {
    case "Prop": {
      const text = propText(block, source.prop)
      return (
        <div className="next-run-script" data-testid="next-run-script">
          <InvisibleNote script={script} where="below" text={text} />
          {text === undefined ? null : (
            <ScriptCode text={text} language={language} className="next-run-code" label="Script" />
          )}
        </div>
      )
    }
    case "File":
      return (
        <div className="next-run-script" data-testid="next-run-script">
          <InvisibleNote script={script} where="in its source" />
          <ScriptFacts path={source.path} language={language} lines={lines} />
        </div>
      )
    default: {
      const unhandled: never = source
      throw new Error(`The window can't draw the script ${JSON.stringify(unhandled)}.`)
    }
  }
}

function InvisibleNote({
  script,
  where,
  text,
}: {
  readonly script: Script
  readonly where: "below" | "in its source"
  readonly text?: string | undefined
}) {
  const [first] = script.invisible
  if (first === undefined) return null
  const total = script.invisible.length + (script.invisibleCut ?? 0)
  const what =
    total === 1
      ? "The script holds 1 invisible character, which draws as nothing or changes how the text around it reads."
      : `The script holds ${COUNT.format(total)} invisible characters, which draw as nothing or change how the text around them reads.`
  const undrawn = total > MAX_MARKS && text !== undefined ? undrawnCharacters(text) : 0
  const upTo =
    total > MAX_MARKS && text === undefined
      ? `, up to the first ${COUNT.format(MAX_MARKS)} marks`
      : ""
  const name = codePointName(first.codePoint)
  const marked =
    total === 1
      ? `It is marked ${where} by its code point, ${name}.`
      : undrawn > 0
        ? `The first ${COUNT.format(MAX_MARKS)} marks are drawn ${where} by code point, such as ${name}. ${COUNT.format(undrawn)} more invisible ${undrawn === 1 ? "character" : "characters"} aren't drawn.`
        : `Each is marked ${where} by its code point, such as ${name}${upTo}.`
  return (
    <p className="next-run-invisible-note" data-testid="next-run-invisible-note">
      <AlertTriangle aria-hidden="true" />
      <span>{`${what} ${marked}`}</span>
    </p>
  )
}
