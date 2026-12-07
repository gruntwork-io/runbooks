/**
 * Where a block's view draws inside its own form: under the field it
 * names, and in that field's empty box. The form draws a mount after each
 * field (`SlotMount`); the view's slot for a field (`FieldSlot`, which the
 * frame gives it as `ViewProps.slot`) draws its node there through a
 * portal, so it stays in the view's own tree: its state, its context and
 * its events are the view's, and the form knows nothing of what it draws.
 * GitClone's repository browsers are drawn under its Git URL so, with the
 * URL its sign-in's host suggests in the box.
 */
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react"
import { createPortal } from "react-dom"
import { markedOneLine } from "@runbooks/core/protocol"
import { makeStore, type Store } from "./store.ts"

/** What the form's mounts and the views' slots have told each other, by field name. */
interface Slots {
  /** Each field's mount, once the form drew it. */
  readonly mounts: ReadonlyMap<string, HTMLElement>
  /** Each field's placeholder a view set, in place of the field's own. */
  readonly placeholders: ReadonlyMap<string, string>
}

type SlotStore = Store<Slots> & { readonly set: (next: Slots) => void }

const SlotsContext = createContext<SlotStore | undefined>(undefined)

/** `map` with `key` set to `value`, or taken out for undefined: the same map when that changes nothing. */
const withEntry = <V,>(
  map: ReadonlyMap<string, V>,
  key: string,
  value: V | undefined,
): ReadonlyMap<string, V> => {
  if (value === undefined ? !map.has(key) : map.get(key) === value) return map
  const next = new Map(map)
  if (value === undefined) next.delete(key)
  else next.set(key, value)
  return next
}

/** Holds the mounts of the form drawn inside it and the slots of the views that draw into them. */
export function FieldSlots({ children }: { readonly children: ReactNode }) {
  const [store] = useState<SlotStore>(() =>
    makeStore<Slots>({ mounts: new Map(), placeholders: new Map() }),
  )
  return <SlotsContext.Provider value={store}>{children}</SlotsContext.Provider>
}

const useSlots = (): Slots | undefined => {
  const store = useContext(SlotsContext)
  const subscribe = (listener: () => void) => store?.subscribe(listener) ?? (() => undefined)
  const read = () => store?.get()
  return useSyncExternalStore(subscribe, read, read)
}

/** The field's box's own placeholder, or the one a view's slot set for it. */
export function usePlaceholder(field: string, own: string | undefined): string | undefined {
  return useSlots()?.placeholders.get(field) ?? own
}

/** Drawn by a form after a field's box and its messages: where the view's slot for the field appears. */
export function SlotMount({ field }: { readonly field: string }) {
  const store = useContext(SlotsContext)
  const [element, setElement] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (store === undefined || element === null) return
    store.set({ ...store.get(), mounts: withEntry(store.get().mounts, field, element) })
    return () => {
      store.set({ ...store.get(), mounts: withEntry(store.get().mounts, field, undefined) })
    }
  }, [store, field, element])
  return store === undefined ? null : (
    <div ref={setElement} data-field-slot={markedOneLine(field)} />
  )
}

/**
 * What a view draws in the slot of the form's field `field`, which is
 * nothing until the form has drawn the field: `node` under it, and
 * `placeholder` in its empty box while this is drawn.
 */
export function FieldSlot({
  field,
  node,
  placeholder,
}: {
  readonly field: string
  readonly node?: ReactNode
  readonly placeholder?: string
}) {
  const store = useContext(SlotsContext)
  const mount = useSlots()?.mounts.get(field)
  useEffect(() => {
    if (store === undefined || placeholder === undefined) return
    store.set({
      ...store.get(),
      placeholders: withEntry(store.get().placeholders, field, placeholder),
    })
    return () => {
      store.set({
        ...store.get(),
        placeholders: withEntry(store.get().placeholders, field, undefined),
      })
    }
  }, [store, field, placeholder])
  return mount === undefined || node === undefined ? null : createPortal(node, mount)
}
