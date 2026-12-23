import type { CountedStep } from "@runbooks/core/protocol"

export function nextStepAfter(
  steps: ReadonlyArray<CountedStep>,
  last: number | undefined,
): CountedStep | undefined {
  const after = steps.findIndex(({ index }) => index === last)
  const left = ({ state }: CountedStep) => state !== "done"
  return steps.slice(after + 1).find(left) ?? steps.find(left)
}
