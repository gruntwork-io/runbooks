/**
 * A task's next run (`ShownView.nextRun`), drawn in its frame above Run, so
 * the person reads what Run runs, as today's Command shows its script and
 * its environment variables before Run (web/src/components/mdx/_shared/
 * components/ScriptBlock.tsx, EnvVars.tsx, ValueChip.tsx):
 *
 * - each variable of the block's `env`, by name, its value in parts: the
 *   author's text as written, and each value it reads as a chip, the value
 *   a run started now gets. A reference that tells no value says why in
 *   words after its chip: a sensitive one is hidden, never its value; one
 *   with no value yet waits for a block, a link that scrolls to it
 *   (`BlockLink`), the block an output is of, or the form whose empty
 *   field holds the run (the status's `EmptyInput`); one with nothing
 *   there is missing; one too much to show is not shown; an output a person
 *   entered a value in place of (`EnterOutputs`) says it was typed, not
 *   given by its block. A variable a run would refuse for its size says so;
 * - each output it reads as the form's chip (`ValueChip`, templateValue.tsx),
 *   as today's EnvVars.tsx drew it with today's ValueChip: clicked, a box in
 *   its place takes a value to run with instead, which the engine keeps and
 *   the block no longer waits for; a password box that starts empty for a
 *   sensitive one, and for one its block hasn't given, which may be a
 *   secret, as the form's is. A chip with a value entered stays that box,
 *   with a reset that reads the output again. A waiting chip opens the box
 *   too, as today's did, where the form's links to the block: the words
 *   after it link to the block. None takes a value while the block runs,
 *   nor in an agent's request to run it;
 * - each script: an inline one's language, lines and text, in today's dark
 *   code box, capped in height so a long script doesn't push Run away; a
 *   file's source view (`sourceView.tsx`), folded as today's is, its
 *   language and lines in its head before it reads the file;
 * - each invisible character in a script (`INVISIBLE_CHARACTER`), counted
 *   above it from the engine's list (`NextRunScript.invisible` and
 *   `invisibleCut`), and marked in its text, where it is, by its code
 *   point (`scriptText.tsx`), every one, past the engine's list too: the
 *   character itself is never drawn, so one that reorders the text around
 *   it (Trojan Source) can't.
 *
 * The frame holds the next run's version in `data-next-run`: what a Run
 * sends, which the e2e tests wait on to change when nothing else drawn does.
 *
 * The script's text is the document's, which the version covers: an inline
 * one is its prop as written (`DocumentBlock.props`), a file's what the
 * session read (`GetScriptFiles`). A `{{ }}` in it is text.
 *
 * Reference states are a closed set: the switch names each one.
 */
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
import { tooLongToEnter } from "./following.ts"
import { type Chip, ValueChip } from "./templateValue.tsx"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
type Script = NextRun["scripts"][number]
type Variable = NextRun["env"][number]
type Part = Variable["parts"][number]
type Reference = Extract<Part, { readonly _tag: "Reference" }>
type Output = Extract<Reference["source"], { readonly _tag: "Output" }>

/** Enters `value` in place of `output`, or reads the output again (`null`). */
type OnOutput = (output: Pick<Output, "block" | "key">, value: string | null) => void

export function NextRunView({
  block,
  nextRun,
  status,
  onPage,
  onOutput,
}: {
  /** The block as the document has it, whose props hold an inline script as written. */
  readonly block: Configured
  readonly nextRun: NextRun
  /** The block's status, whose blockers name the form an empty field is in. */
  readonly status: BlockStatus | undefined
  /** The ids of the blocks the page draws a frame for, which a waiting value's link may scroll to. */
  readonly onPage: ReadonlySet<string>
  /** Takes a value typed in place of an output; absent where none may be typed. */
  readonly onOutput: OnOutput | undefined
}) {
  return (
    <div className="next-run" data-next-run={nextRun.version}>
      {nextRun.env.length === 0 ? null : (
        <Environment env={nextRun.env} status={status} onPage={onPage} onOutput={onOutput} />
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

/** The paths of the script files `nextRun` runs, whose source views it draws. */
export const filesOf = (nextRun: NextRun | undefined): ReadonlySet<string> =>
  new Set(
    (nextRun?.scripts ?? []).flatMap((script) =>
      script.source._tag === "File" ? [script.source.path] : [],
    ),
  )

/** The block's `env`, filled, as today's "Environment variables" list draws it. */
function Environment({
  env,
  status,
  onPage,
  onOutput,
}: {
  readonly env: NextRun["env"]
  readonly status: BlockStatus | undefined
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
            {/* A name the protocol took: letters, digits and _ (`EnvVariable`), so it holds no hidden character. */}
            <dt>{variable.name}</dt>
            <dd>
              {variable.parts.length === 0 ? <span className="next-run-empty">(empty)</span> : null}
              {variable.parts.map((part, index) =>
                part._tag === "Text" ? (
                  <ScriptText key={index} text={part.text} />
                ) : (
                  <ReferenceView
                    key={index}
                    reference={part}
                    status={status}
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

/** What a reference names, as its template does: a field's path, or `block.key`. */
const labelOf = (source: Reference["source"]): string =>
  source._tag === "Input" ? source.path.join(".") : `${source.block}.${source.key}`

/**
 * An output a next run reads as a chip (`ValueChip`): its look and what
 * it says on hover, from what it reads now.
 */
function outputChip(source: Output, state: Reference["state"]): Chip {
  const block = markedOneLine(source.block)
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
    // What is typed in its place goes in a password box, as the output may be a secret.
    case "Waiting":
      return {
        ...linked,
        look: "waiting",
        secret: true,
        description: `Waiting for ${block} to run.`,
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

/**
 * A value the variable reads, as a chip, and what it reads now in words,
 * after a space a screen reader reads, when that is no value. A value not
 * shown for its size says a run gets it, but in a variable too large for
 * a process, which says no run does. An output's chip takes a value in
 * its place (`outputChip`); a field's is typed in its form.
 */
function ReferenceView({
  reference: { source, state },
  status,
  onPage,
  onOutput,
  runGetsIt,
}: {
  readonly reference: Reference
  readonly status: BlockStatus | undefined
  readonly onPage: ReadonlySet<string>
  readonly onOutput: OnOutput | undefined
  /** Whether a run gets the variable: none does one too large for a process (`tooLarge`). */
  readonly runGetsIt: boolean
}) {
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
          chip={outputChip(source, state)}
          disabled={onOutput === undefined}
          onPage={onPage}
          refuse={(value) => tooLongToEnter([{ block: source.block, key: source.key, value }])}
          onEnter={(value) => onOutput?.(source, value)}
          onReset={() => onOutput?.(source, null)}
        />
        {words(outputSays(source, state, status, onPage, runGetsIt))}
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
      {/* The protocol has a value entered only in place of an output (`EnvPart`). */}
      {words(state._tag === "Entered" ? undefined : says(source, state, status, onPage, runGetsIt))}
    </>
  )
}

/** What an output's reference reads now in words, when that is no value. */
function outputSays(
  source: Output,
  state: Reference["state"],
  status: BlockStatus | undefined,
  onPage: ReadonlySet<string>,
  runGetsIt: boolean,
): ReactNode {
  if (state._tag !== "Entered") return says(source, state, status, onPage, runGetsIt)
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

/** What a reference that reads no value entered reads now in words, when that is no value. */
function says(
  source: Reference["source"],
  state: Exclude<Reference["state"], { readonly _tag: "Entered" }>,
  status: BlockStatus | undefined,
  onPage: ReadonlySet<string>,
  runGetsIt: boolean,
): ReactNode {
  switch (state._tag) {
    case "Shown":
      return undefined
    case "Hidden":
      return "hidden: it is sensitive"
    case "Waiting":
      return <WaitsFor source={source} status={status} onPage={onPage} />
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

/** Why a value is not shown: its size. A run gets it, but in a variable too large for a process. */
const skipped = (runGetsIt: boolean): string =>
  runGetsIt
    ? "not shown: too much to show before a run, but a run gets it"
    : "not shown: too much to show before a run"

/**
 * What a value with none yet waits for: the block an output is of, or the
 * form whose empty field the block's status says it waits for. A field the
 * status names no form for waits for a value, with no link.
 */
function WaitsFor({
  source,
  status,
  onPage,
}: {
  readonly source: Reference["source"]
  readonly status: BlockStatus | undefined
  readonly onPage: ReadonlySet<string>
}) {
  if (source._tag === "Output")
    return (
      <>
        waits for <BlockLink block={source.block} onPage={onPage} />
      </>
    )
  const [field] = source.path
  const [form] =
    status?._tag === "Blocked"
      ? status.by.flatMap((blocker) =>
          blocker._tag === "EmptyInput" && blocker.input === field ? [blocker.block] : [],
        )
      : []
  return form === undefined ? (
    "waits for a value"
  ) : (
    <>
      waits for a value in <BlockLink block={form} onPage={onPage} />
    </>
  )
}

/** Whether `json` is an object, whose props a string names. */
const isObject = (json: unknown): json is { readonly [key: string]: unknown } =>
  typeof json === "object" && json !== null && !Array.isArray(json)

/** The text of the prop `prop` in `block`'s props as written, when it is text. */
function propText(block: Configured, prop: string): string | undefined {
  const text = isObject(block.props) ? block.props[prop] : undefined
  return typeof text === "string" ? text : undefined
}

/**
 * One script of the next run: an inline one's text, as today's draws it,
 * its code alone, or a file's language, lines and path, as today's
 * metadata line does, since its text is out of sight. Its source view is
 * at the block's foot (`sourceView.tsx`).
 */
function ScriptView({ block, script }: { readonly block: Configured; readonly script: Script }) {
  const { source, language, lines } = script
  switch (source._tag) {
    case "Prop": {
      const text = propText(block, source.prop)
      return (
        <div className="next-run-script">
          <InvisibleNote script={script} where="below" text={text} />
          {text === undefined ? null : (
            <ScriptCode text={text} language={language} className="next-run-code" label="Script" />
          )}
        </div>
      )
    }
    case "File":
      return (
        <div className="next-run-script">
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

/** How many invisible characters the script holds, as a warning over it: none, no note. */
function InvisibleNote({
  script,
  where,
  text,
}: {
  readonly script: Script
  /** Where the marks are: under the note, or in the file's source view. */
  readonly where: "below" | "in its source"
  /** The script's text, when the window draws it here: a file's is read only once opened. */
  readonly text?: string | undefined
}) {
  const [first] = script.invisible
  if (first === undefined) return null
  const total = script.invisible.length + (script.invisibleCut ?? 0)
  const what =
    total === 1
      ? "The script holds 1 invisible character, which draws as nothing or changes how the text around it reads."
      : `The script holds ${COUNT.format(total)} invisible characters, which draw as nothing or change how the text around them reads.`
  // More characters than marks can be drawn may still be marked whole: a run of one is one mark.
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
    <p className="next-run-invisible-note">
      <AlertTriangle aria-hidden="true" />
      <span>{`${what} ${marked}`}</span>
    </p>
  )
}
