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

interface Slots {
  readonly mounts: ReadonlyMap<string, HTMLElement>
  readonly sectionMounts: ReadonlyMap<string, HTMLElement>
  readonly placeholders: ReadonlyMap<string, string>
  readonly options: ReadonlyMap<string, ReadonlyArray<string>>
}

type SlotStore = Store<Slots> & { readonly set: (next: Slots) => void }

const SlotsContext = createContext<SlotStore | undefined>(undefined)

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

export function usePlaceholder(field: string, own: string | undefined): string | undefined {
  return useSlots()?.placeholders.get(field) ?? own
}

export function useOptions(field: string): ReadonlyArray<string> | undefined {
  return useSlots()?.options.get(field)
}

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
