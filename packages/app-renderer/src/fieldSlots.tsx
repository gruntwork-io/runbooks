/**
 * Where a block's view draws inside its own form: under the field it
 * names, in that field's empty box, for a list the names it is chosen
 * from, and after a section of the form, outside the section's fold. The
 * form draws a mount after each
 * field (`SlotMount`) and after each section (`SectionMount`); the view's
 * slot for a field (`FieldSlot`, which the frame gives it as
 * `ViewProps.slot`) or for a section (`SectionSlot`, `ViewProps.sectionSlot`)
 * draws its node there through a portal, so it stays in the view's own
 * tree: its state, its context and its events are the view's, and the form
 * knows nothing of what it draws. A field's and a section's slots are
 * apart: a field and a section of one name do not share one.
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
  /** Each section's mount, once the form drew it. */
  readonly sectionMounts: ReadonlyMap<string, HTMLElement>
  /** Each field's placeholder a view set, in place of the field's own. */
  readonly placeholders: ReadonlyMap<string, string>
  /** The names a view gave for a list field to be chosen from: none for a field it gave none. */
  readonly options: ReadonlyMap<string, ReadonlyArray<string>>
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
    makeStore<Slots>({
      mounts: new Map(),
      sectionMounts: new Map(),
      placeholders: new Map(),
      options: new Map(),
    }),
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

/**
 * The names a view's slot gave for the list field `field` to be chosen
 * from, or undefined while it gave none. An empty list is a list: the
 * repository has none to choose from. The list is the view's, as given
 * (`ViewProps.slot`): it is not capped, deduplicated or marked here, so a
 * name is drawn through `markedOneLine`.
 */
export function useOptions(field: string): ReadonlyArray<string> | undefined {
  return useSlots()?.options.get(field)
}

/**
 * Drawn by a form after a field's box and its messages: where the view's
 * slot for the field appears. As `bare`, it is drawn in the form's own
 * grid, in place of a field the form leaves out: it takes no row until the
 * view draws in it, as a section's mount takes none.
 */
export function SlotMount({ field, bare }: { readonly field: string; readonly bare?: true }) {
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
    <div
      ref={setElement}
      data-field-slot={markedOneLine(field)}
      {...(bare === undefined ? {} : { className: "form-section-slot" })}
    />
  )
}

/**
 * What a view draws in the slot of the form's field `field`, which is
 * nothing until the form has drawn the field: `node` under it,
 * `placeholder` in its empty box, and for a list the `options` it is
 * chosen from (`useOptions`), while this is drawn. The store keeps
 * `options` as given: the view bounds them (`ViewProps.slot`).
 */
export function FieldSlot({
  field,
  node,
  placeholder,
  options,
}: {
  readonly field: string
  readonly node?: ReactNode
  readonly placeholder?: string
  readonly options?: ReadonlyArray<string>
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
  useEffect(() => {
    if (store === undefined || options === undefined) return
    store.set({ ...store.get(), options: withEntry(store.get().options, field, options) })
    return () => {
      store.set({ ...store.get(), options: withEntry(store.get().options, field, undefined) })
    }
  }, [store, field, options])
  return mount === undefined || node === undefined ? null : createPortal(node, mount)
}

/**
 * Drawn by a form after a section, outside its fold: where the view's slot
 * for the section appears whether the section is open or folded. It takes
 * no room until the view draws there.
 */
export function SectionMount({ section }: { readonly section: string }) {
  const store = useContext(SlotsContext)
  const [element, setElement] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (store === undefined || element === null) return
    store.set({
      ...store.get(),
      sectionMounts: withEntry(store.get().sectionMounts, section, element),
    })
    return () => {
      store.set({
        ...store.get(),
        sectionMounts: withEntry(store.get().sectionMounts, section, undefined),
      })
    }
  }, [store, section, element])
  return store === undefined ? null : (
    <div
      ref={setElement}
      className="form-section-slot"
      data-section-slot={markedOneLine(section)}
    />
  )
}

/**
 * What a view draws after the form's section `section`, outside its fold,
 * which is nothing until the form has drawn the section: `node`, while
 * this is drawn.
 */
export function SectionSlot({
  section,
  node,
}: {
  readonly section: string
  readonly node?: ReactNode
}) {
  const mount = useSlots()?.sectionMounts.get(section)
  return mount === undefined || node === undefined ? null : createPortal(node, mount)
}
