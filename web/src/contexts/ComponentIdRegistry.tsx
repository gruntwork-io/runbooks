import { useAgentPresence } from "./useAgentBridge"
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
} from "react"
import type { ReactNode, RefObject } from "react"
import { normalizeBlockId } from "../lib/utils"
import { useRevealElement } from "./useRunbookChapters"

export type BlockComponentType =
  | "Command"
  | "Check"
  | "Finish"
  | "Prerequisites"
  | "Inputs"
  | "Template"
  | "TemplateInline"
  | "AwsAuth"
  | "GoogleAuth"
  | "AzureAuth"
  | "GitAuth"
  | "GitHubAuth"
  | "GitLabAuth"
  | "GitClone"
  | "GitPullRequest"
  | "GitHubPullRequest"
  | "GitLabMergeRequest"
  | "DirPicker"
  | "Iframe"
  | "Admonition"

interface ComponentRegistration {
  id: string
  normalizedId: string // ID with hyphens converted to underscores
  componentType: BlockComponentType
  instanceId: string // Unique per-render instance to track unmounts
  /** The block's outermost element, for links that scroll to it. */
  element: RefObject<HTMLElement | null> | undefined
}

/** A block on the page: its id as the runbook writes it, and its kind. */
interface PageBlock {
  id: string
  componentType: BlockComponentType
}

interface DuplicateInfo {
  /** Whether this is a duplicate (exact same ID or normalized collision) */
  isDuplicate: boolean
  /** Whether this is a normalized collision (different raw IDs but same normalized ID) */
  isNormalizedCollision: boolean
  /** The other component(s) this collides with */
  collidingComponents: ComponentRegistration[]
  /** The colliding ID (for normalized collisions, this is different from the current ID) */
  collidingId?: string | undefined
}

interface ComponentIdRegistryContextValue {
  registerComponent: (
    id: string,
    componentType: ComponentRegistration["componentType"],
    element: ComponentRegistration["element"],
  ) => string // Returns instanceId
  unregisterComponent: (instanceId: string) => void
  getDuplicateInfo: (id: string, instanceId: string) => DuplicateInfo
  /** The element of the block with this id, if one is rendered. */
  elementOf: (templateId: string) => HTMLElement | null
}

const ComponentIdRegistryContext = createContext<ComponentIdRegistryContextValue | undefined>(
  undefined,
)

/** Each registered block's id as written, keyed by its normalized id. */
const BlockIdsContext = createContext<ReadonlyMap<string, PageBlock>>(new Map())

/**
 * Provider that tracks all component IDs to detect duplicates.
 * Components register on mount and unregister on unmount.
 *
 * Detects both exact duplicates and normalized collisions:
 * - Exact: two components with id="foo"
 * - Normalized: one with id="create-account", another with id="create_account"
 *   (both normalize to "create_account" for Go template access)
 */
export function ComponentIdRegistryProvider({ children }: { children: ReactNode }) {
  const [registrations, setRegistrations] = useState<ComponentRegistration[]>([])
  const instanceCounter = useRef(0)
  // Use a ref to access current registrations in callbacks without causing re-renders
  const registrationsRef = useRef<ComponentRegistration[]>([])
  useLayoutEffect(() => {
    registrationsRef.current = registrations
  }, [registrations])

  const registerComponent = useCallback(
    (
      id: string,
      componentType: ComponentRegistration["componentType"],
      element: ComponentRegistration["element"],
    ): string => {
      const instanceId = `${componentType}-${id}-${++instanceCounter.current}`
      const normalizedId = normalizeBlockId(id)

      setRegistrations((prev) => [
        ...prev,
        { id, normalizedId, componentType, instanceId, element },
      ])

      return instanceId
    },
    [],
  )

  const unregisterComponent = useCallback((instanceId: string) => {
    setRegistrations((prev) => prev.filter((r) => r.instanceId !== instanceId))
  }, [])

  // Get detailed duplicate/collision info for a component
  const getDuplicateInfo = useCallback((id: string, instanceId: string): DuplicateInfo => {
    const normalizedId = normalizeBlockId(id)

    // Find all components with the same normalized ID (excludes self)
    const collisions = registrationsRef.current.filter(
      (r) => r.normalizedId === normalizedId && r.instanceId !== instanceId,
    )

    if (collisions.length === 0) {
      return {
        isDuplicate: false,
        isNormalizedCollision: false,
        collidingComponents: [],
      }
    }

    // Check if it's an exact duplicate or a normalized collision
    const exactDuplicates = collisions.filter((r) => r.id === id)
    const normalizedCollisions = collisions.filter((r) => r.id !== id)

    return {
      isDuplicate: true,
      isNormalizedCollision: normalizedCollisions.length > 0 && exactDuplicates.length === 0,
      collidingComponents: collisions,
      collidingId: normalizedCollisions[0]?.id,
    }
  }, [])

  const elementOf = useCallback((templateId: string): HTMLElement | null => {
    const normalizedId = normalizeBlockId(templateId)
    for (const r of registrationsRef.current) {
      if (r.normalizedId === normalizedId && r.element?.current) return r.element.current
    }
    return null
  }, [])

  // Memoize context value to prevent unnecessary re-renders
  const value = useMemo(
    () => ({
      registerComponent,
      unregisterComponent,
      getDuplicateInfo,
      elementOf,
    }),
    [registerComponent, unregisterComponent, getDuplicateInfo, elementOf],
  )

  // Separate from `value`, which stays stable, so only the components that
  // name blocks re-render when one registers.
  const blockIds = useMemo(
    () =>
      new Map(
        registrations.map((r) => [r.normalizedId, { id: r.id, componentType: r.componentType }]),
      ),
    [registrations],
  )

  return (
    <ComponentIdRegistryContext.Provider value={value}>
      <BlockIdsContext.Provider value={blockIds}>{children}</BlockIdsContext.Provider>
    </ComponentIdRegistryContext.Provider>
  )
}

interface PageBlocks {
  /**
   * A block's id as the runbook writes it (`create-account`), for the id a
   * template refers to it by (`create_account`). An id that no block on the
   * page has is returned as is.
   */
  asWritten: (templateId: string) => string
  /**
   * Whether a block on the page has this id. Undefined while no block has
   * registered: without a registry, and in the first render, since blocks
   * register in their effects.
   */
  isOnPage: (templateId: string) => boolean | undefined
  /** The kind of block on the page with this id, if one has it. */
  componentTypeOf: (templateId: string) => BlockComponentType | undefined
}

/** Looks up the blocks on the page by the id a template refers to them by. */
export function usePageBlocks(): PageBlocks {
  const blockIds = useContext(BlockIdsContext)
  return useMemo(
    () => ({
      asWritten: (templateId) => blockIds.get(normalizeBlockId(templateId))?.id ?? templateId,
      isOnPage: (templateId) =>
        blockIds.size === 0 ? undefined : blockIds.has(normalizeBlockId(templateId)),
      componentTypeOf: (templateId) => blockIds.get(normalizeBlockId(templateId))?.componentType,
    }),
    [blockIds],
  )
}

/**
 * Returns a function that scrolls the block with an id to the middle of the
 * view, for a link to it from a block that waits on it. A block in a hidden
 * chapter shows that chapter first.
 */
export function useRevealBlock(): (templateId: string) => void {
  const elementOf = useContext(ComponentIdRegistryContext)?.elementOf
  const revealElement = useRevealElement()
  return (templateId) => revealElement(elementOf?.(templateId))
}

/**
 * Hook to register a component and check for duplicate IDs.
 * Returns duplicate info including whether it's an exact duplicate or normalized collision.
 * A block passes its outermost element so that other blocks can link to it.
 */
export function useComponentIdRegistry(
  id: string,
  componentType: ComponentRegistration["componentType"],
  element?: RefObject<HTMLElement | null>,
) {
  const context = useContext(ComponentIdRegistryContext)
  // Every block an AI agent can see, controllable or not
  useAgentPresence(id, componentType, element)
  const instanceIdRef = useRef<string | null>(null)
  const [duplicateInfo, setDuplicateInfo] = useState<DuplicateInfo>({
    isDuplicate: false,
    isNormalizedCollision: false,
    collidingComponents: [],
  })

  // Extract functions to avoid depending on context object reference
  const registerComponent = context?.registerComponent
  const unregisterComponent = context?.unregisterComponent
  const getDuplicateInfoFn = context?.getDuplicateInfo

  // Register on mount, unregister on unmount
  useEffect(() => {
    if (!registerComponent || !unregisterComponent) return

    // Register this component
    instanceIdRef.current = registerComponent(id, componentType, element)

    return () => {
      if (instanceIdRef.current) {
        unregisterComponent(instanceIdRef.current)
      }
    }
  }, [registerComponent, unregisterComponent, id, componentType, element])

  // Check for duplicates after registration - use a small delay to allow all components to register
  useEffect(() => {
    if (!getDuplicateInfoFn || !instanceIdRef.current) return

    // Small timeout to let other components register first
    const timeoutId = setTimeout(() => {
      if (!instanceIdRef.current) return
      const info = getDuplicateInfoFn(id, instanceIdRef.current)
      setDuplicateInfo(info)
    }, 0)

    return () => clearTimeout(timeoutId)
  }, [getDuplicateInfoFn, id])

  // If no provider, don't enforce uniqueness
  if (!context) {
    return {
      isDuplicate: false,
      isNormalizedCollision: false,
      collidingId: undefined,
      duplicateInfo: [],
    }
  }

  return {
    isDuplicate: duplicateInfo.isDuplicate,
    isNormalizedCollision: duplicateInfo.isNormalizedCollision,
    collidingId: duplicateInfo.collidingId,
    duplicateInfo: duplicateInfo.collidingComponents,
  }
}
