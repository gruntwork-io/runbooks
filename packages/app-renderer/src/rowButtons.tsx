import { Struct } from "effect"
import { type ReactNode, useLayoutEffect, useRef, useState } from "react"
import type { RowButton } from "@runbooks/ui/step-button"

type Given = Pick<RowButton, "label" | "press"> & { readonly off: boolean }
type GivenButtons = Readonly<Partial<Record<RowButton["does"], Given>>>
type Change = (change: (before: GivenButtons) => GivenButtons) => void

export interface RowButtons {
  readonly given: GivenButtons
  readonly rowButton: (button: RowButton) => ReactNode
}

export function useRowButtons(): RowButtons {
  const [given, setGiven] = useState<GivenButtons>({})
  return { given, rowButton: (button) => <InRow {...button} change={setGiven} /> }
}

function InRow({
  does,
  label,
  off = false,
  press,
  change,
}: RowButton & { readonly change: Change }) {
  const latest = useRef(press)
  useLayoutEffect(() => {
    latest.current = press
  }, [press])
  useLayoutEffect(() => {
    const button: Given = { label, off, press: () => latest.current() }
    change((before) => ({ ...before, [does]: button }))
    return () => change((before) => Struct.omit(before, [does]))
  }, [change, does, label, off])
  return null
}
