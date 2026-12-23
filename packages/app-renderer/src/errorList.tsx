import { didYouMean, eachOnce, place, type ReloadHeld } from "@runbooks/core/protocol"
import { ScriptText } from "./scriptText.tsx"

export function ErrorList({
  errors,
  runbook,
}: {
  readonly errors: Extract<ReloadHeld, { readonly _tag: "Invalid" }>["errors"]
  readonly runbook: string
}) {
  return (
    <ul>
      {eachOnce(errors).map((error, index) => (
        <li key={index}>
          {`${place(error.location, runbook)}: `}
          <ScriptText text={error.message} />
          {didYouMean(error)}
        </li>
      ))}
    </ul>
  )
}
