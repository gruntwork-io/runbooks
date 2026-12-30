import { Predicate } from "effect"

const tagOf = (status: unknown): unknown =>
  Predicate.isReadonlyObject(status) ? status["_tag"] : undefined

/** What the engine would answer for a view with these fields; nothing for a form inside a step. */
function answerOf(view: Readonly<Record<string, unknown>>): object | undefined {
  const { class: kind, status, actions, checkingSignIns: checking, waitsForSubmit } = view
  if (kind !== "task" && kind !== "form") return undefined
  const tag = tagOf(status)
  const offered = Array.isArray(actions) && actions.includes("run")
  const blocked = Predicate.isReadonlyObject(status) && tag === "Blocked" ? status["by"] : undefined
  if (tag === "Misconfigured") return { _tag: "Misconfigured" }
  if (kind === "task") {
    if (tag === "Running") return { _tag: "Running" }
    if (checking !== undefined && !offered)
      return {
        _tag: "Starting",
        checking,
        ...(blocked === undefined ? {} : { by: blocked }),
      }
    if (view["hidden"] === true) return { _tag: "Hidden" }
  }
  const by = blocked ?? waitsForSubmit
  if (by !== undefined) return { _tag: "Blocked", by }
  if (tag === "NeedsInput" || view["runNeedsInput"] === true)
    return {
      _tag: "NeedsInput",
      fields: Predicate.isReadonlyObject(status) ? (status["fields"] ?? []) : [],
    }
  if (offered) return { _tag: "Ready", ...(checking === undefined ? {} : { checking }) }
  return kind === "task" ? { _tag: "AlreadyDone" } : undefined
}

/** A fixture's view or summary as the engine sends it. A `canRun` the fixture states wins. */
export function withCanRun<F extends Readonly<Record<string, unknown>>>(fixture: F): F {
  if ("canRun" in fixture) return fixture
  const canRun = answerOf(fixture)
  return canRun === undefined ? fixture : { ...fixture, canRun }
}
