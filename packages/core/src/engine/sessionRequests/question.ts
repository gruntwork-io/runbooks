import { type Choice, type Question, TaskFailed } from "@runbooks/blocks-core/contract"
import { Array as Arr, Effect, Function, Option } from "effect"
import { bugInRunbooks } from "../../errors/bug.ts"
import type { QuestionWords } from "../blockWords.ts"
import { type Answer, type ChoiceView, LIMITS, type QuestionView } from "../protocol.ts"
import type { RunAsked, Runnable, Slot } from "../session.ts"

export interface Met {
  readonly question: QuestionWords
  readonly choices: Arr.NonEmptyReadonlyArray<Choice<string>>
}

export interface Taken {
  readonly subject: string
  readonly choices: ReadonlyArray<string>
}

type QuestionVerdict =
  | { readonly _tag: "Clear" }
  | { readonly _tag: "TooLong"; readonly fails: TaskFailed }
  | { readonly _tag: "Ask"; readonly met: Met }
  | { readonly _tag: "NotOffered"; readonly offered: ReadonlyArray<string> }
  | { readonly _tag: "Unchecked" }
  | { readonly _tag: "Gone" }

export const questionHolds = (asked: RunAsked, verdict: QuestionVerdict): boolean => {
  switch (verdict._tag) {
    case "Clear":
      return asked.fails === undefined
    case "TooLong":
      return asked.fails !== undefined
    case "Ask":
    case "NotOffered":
    case "Unchecked":
    case "Gone":
      return false
    default:
      return Function.absurd(verdict)
  }
}

const answers = (taken: Taken | undefined, answer: Answer, met: Option.Option<Met>): boolean =>
  "ahead" in answer ||
  (taken?.subject === answer.subject &&
    Option.exists(met, ({ question }) => question.subject === answer.subject))

export const questionVerdict = (
  looked: Option.Option<Met> | "unchecked",
  answer: Answer | undefined,
  taken: Taken | undefined,
): QuestionVerdict => {
  const met = looked === "unchecked" ? Option.none<Met>() : looked
  if (Option.isSome(met) && met.value.question.subject.length > LIMITS.maxQuestionChars)
    return { _tag: "TooLong", fails: subjectTooLong(met.value.question.subject.length) }
  if (
    answer !== undefined &&
    !("ahead" in answer) &&
    Option.isSome(met) &&
    answers(taken, answer, met)
  ) {
    const offered = taken?.choices ?? []
    if (!offered.includes(answer.choice)) return { _tag: "NotOffered", offered }
    if (!met.value.choices.some(({ key }) => key === answer.choice))
      return { _tag: "Ask", met: met.value }
  }
  if (answer === undefined || !answers(taken, answer, met)) {
    if (Option.isSome(met)) return { _tag: "Ask", met: met.value }
    if (answer !== undefined) return { _tag: looked === "unchecked" ? "Unchecked" : "Gone" }
  }
  return { _tag: "Clear" }
}

export const choiceView = (choice: Choice<string>): ChoiceView => {
  const { key, label } = choice
  if (choice.personOnly !== true) return { key, label, does: choice.does }
  return {
    key,
    label,
    personOnly: true,
    ...(choice.destructive === true ? { destructive: true } : {}),
    ...(choice.effects === undefined ? {} : { effects: choice.effects }),
  }
}

export const choicesOf = (
  question: Question,
  offered: Arr.NonEmptyReadonlyArray<Choice<string>>,
): Effect.Effect<Arr.NonEmptyReadonlyArray<Choice<string>>> => {
  const named: ReadonlyArray<string> = question.choices
  const unknown = named.filter((key) => !offered.some((choice) => choice.key === key))
  if (unknown.length > 0)
    return bugInRunbooks(
      `a question offers ${unknown.map((key) => JSON.stringify(key)).join(", ")}, which its block has no choice for`,
    )
  const kept = offered.filter((choice) => named.includes(choice.key))
  return Arr.isReadonlyArrayNonEmpty(kept)
    ? Effect.succeed(kept)
    : bugInRunbooks("a question offers none of its block's choices")
}

export const repliesOnly = (slot: Slot, choice: string): boolean =>
  Option.exists(
    slot.runnable,
    ({ node }) =>
      node.block.question?.choices.some(
        (offered) => offered.key === choice && offered.effects?.includes("push") === true,
      ) === true,
  )

export const sameQuestion = (a: QuestionView, b: QuestionView): boolean =>
  a.subject === b.subject &&
  a.subjectLabel === b.subjectLabel &&
  a.heading === b.heading &&
  a.message === b.message &&
  a.origin === b.origin &&
  a.choices.length === b.choices.length &&
  a.choices.every((choice, i) => choice.key === b.choices[i]?.key)

const subjectTooLong = (length: number): TaskFailed =>
  new TaskFailed({
    message: `The block asked a question about a subject of ${length.toLocaleString("en-US")} characters, more than the ${LIMITS.maxQuestionChars.toLocaleString("en-US")} a question's subject may have, so nothing of the block's ran. A subject is never cut, as an answer names it.`,
    neverStarted: { why: "other" },
  })

export const personOnly = (slot: Slot, choice: string): boolean =>
  Option.exists(
    slot.runnable,
    ({ node }) =>
      node.block.question?.choices.some(
        (offered) => offered.key === choice && offered.personOnly === true,
      ) === true,
  )

export const choicesBy = (runnable: Runnable): ReadonlyArray<Choice<string>> =>
  runnable.node.block.question?.choices ?? []

export const offeredBy = (runnable: Runnable): ReadonlyArray<string> =>
  choicesBy(runnable).map(({ key }) => key)
