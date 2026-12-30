import type { GitProvider } from "@runbooks/core/domain/git/providers"
import {
  Check as Tick,
  ChevronDown,
  ChevronsUpDown,
  ChevronUp,
  GitBranch,
  Lock,
  Tag,
} from "lucide-react"
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { cn } from "@runbooks/ui/cn"
import {
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandRoot,
  NO_ROW,
} from "@runbooks/ui/command"
import { listPlace } from "@runbooks/ui/list-place"
import type { Listing, Lookup } from "@runbooks/ui/lookup"
import { Popover, PopoverContent, PopoverTrigger } from "@runbooks/ui/popover"
import { type BrowseReply, MAX_LISTED, type Owner, type Ref, type Repository } from "./browse.ts"
import { GitHubIcon, GitLabIcon } from "./forgeIcons.tsx"
import { useSearched } from "./useListing.ts"

const WORDS = {
  github: {
    browse: "Browse GitHub repositories",
    owner: "Organization",
    owners: "organizations",
    ownerOne: "organization",
    repository: "Repository",
    repositories: "repositories",
    noOwners: "No organizations found.",
    noRepositories: "No repositories found.",
    ownerFirst: "Select an organization first",
    unlisted: "Showing the first",
  },
  gitlab: {
    browse: "Browse GitLab projects",
    owner: "Group",
    owners: "groups",
    ownerOne: "group",
    repository: "Project",
    repositories: "projects",
    noOwners: "No groups found.",
    noRepositories: "No projects found.",
    ownerFirst: "Select a group first",
    unlisted: "Showing the most recently active",
  },
} as const satisfies Record<GitProvider, Record<string, string>>

const ICONS = { github: GitHubIcon, gitlab: GitLabIcon } as const satisfies Record<
  GitProvider,
  unknown
>

const insideOwner = (path: string, owner: Owner | undefined): string =>
  owner !== undefined && path.toLowerCase().startsWith(`${owner.path.toLowerCase()}/`)
    ? path.slice(owner.path.length + 1)
    : path

const holderOf = (owners: ReadonlyArray<Owner>, repository: string): Owner | undefined =>
  owners
    .filter(({ path }) => repository.toLowerCase().startsWith(`${path.toLowerCase()}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]

const seededOwner = (
  provider: GitProvider,
  path: string,
  listed: ReadonlyArray<Owner>,
  repository: string,
): Owner | undefined => {
  switch (provider) {
    case "github":
      return { id: 0, kind: "organization", path }
    case "gitlab":
      return holderOf(listed, repository)
    default: {
      const unhandled: never = provider
      return unhandled
    }
  }
}

const searching = (search: string | undefined) => (search === undefined ? {} : { search })

const ownersOf = (reply: BrowseReply) => (reply._tag === "Owners" ? reply : undefined)
const repositoriesOf = (reply: BrowseReply) => (reply._tag === "Repositories" ? reply : undefined)
const refsOf = (reply: BrowseReply) => (reply._tag === "Refs" ? reply : undefined)

const failure = (listing: Listing<unknown>): ReactNode =>
  listing._tag === "Failed" ? <p className="mt-1 text-xs text-destructive">{listing.said}</p> : null

const DEFAULT_BADGE =
  "text-[10px] font-medium bg-info-muted text-info px-1.5 py-0.5 rounded-full leading-none shrink-0"

/** The search field, the list at its tallest and the popover's borders. */
const FULL_HEIGHT = 338
const placeAt = (box: DOMRect) => {
  const { side, height } = listPlace(box, FULL_HEIGHT)
  // A list above the field has a fixed height, so its search field stays put as the rows change.
  return { side, style: side === "bottom" ? { maxHeight: height } : { height } }
}

function Picker({
  label,
  trigger,
  disabled,
  locked,
  searchPlaceholder,
  search,
  onSearch,
  onServer,
  ticked,
  children,
  open,
  onOpen,
}: {
  readonly label: string
  readonly trigger: ReactNode
  readonly disabled: boolean
  readonly locked: boolean
  readonly searchPlaceholder: string
  readonly search: string
  readonly onSearch: (text: string) => void
  readonly onServer: boolean
  readonly ticked: string | undefined
  readonly children: ReactNode
  readonly open: boolean
  readonly onOpen: (open: boolean) => void
}) {
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  // Chosen as the list opens: it would change sides as its rows do if Radix chose.
  const [place, setPlace] = useState<ReturnType<typeof placeAt>>()
  const change = (next: boolean) => {
    if (next && locked) return
    if (next && button.current !== null) setPlace(placeAt(button.current.getBoundingClientRect()))
    onOpen(next)
  }
  useEffect(() => {
    if (list.current !== null) list.current.scrollTop = 0
  }, [search])
  return (
    <div>
      <label id={`${id}-label`} className="mb-1 flex text-sm font-medium text-foreground">
        {label}
      </label>
      <Popover
        open={open && !locked}
        onOpenChange={(next) => {
          change(next)
          if (!next) onSearch("")
        }}
      >
        <PopoverTrigger asChild>
          <Button
            ref={button}
            variant="outline"
            role="combobox"
            aria-expanded={open}
            aria-labelledby={`${id}-label ${id}-value`}
            className="w-full justify-between font-normal bg-card border-input hover:bg-accent in-data-gray:cursor-not-allowed in-data-gray:bg-muted in-data-gray:text-muted-foreground in-data-gray:hover:bg-muted in-data-gray:hover:text-muted-foreground in-data-gray:active:translate-y-0 in-data-gray:active:shadow-none dark:in-data-gray:bg-muted dark:in-data-gray:hover:bg-muted in-data-gray:[&_span]:text-muted-foreground"
            aria-disabled={locked || undefined}
            disabled={disabled}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" || disabled) return
              event.preventDefault()
              change(true)
            }}
          >
            <span id={`${id}-value`} className="contents">
              {trigger}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          pressCover
          className="flex w-[350px] flex-col p-0"
          align="start"
          side={place?.side}
          avoidCollisions={false}
          style={place?.style}
        >
          <CommandRoot shouldFilter={!onServer} defaultValue={ticked ?? NO_ROW}>
            <CommandInput placeholder={searchPlaceholder} value={search} onValueChange={onSearch} />
            <CommandList ref={list} className="max-h-[300px]">
              {children}
            </CommandList>
          </CommandRoot>
        </PopoverContent>
      </Popover>
    </div>
  )
}

const CutNote = ({ children }: { readonly children: ReactNode }) => (
  <div className="px-3 py-2 text-xs text-muted-foreground">{children}</div>
)

const muted = (text: string) => <span className="text-muted-foreground">{text}</span>

function useOwedDefault({
  defaultListed,
  pickedDefault,
  chosenRef,
  repository,
  named,
  enteredRef,
  locked,
  onRef,
}: {
  readonly defaultListed: boolean
  readonly pickedDefault: string
  readonly chosenRef: string | undefined
  readonly repository: string
  readonly named: string | undefined
  readonly enteredRef: string | undefined
  readonly locked: boolean
  readonly onRef: (ref: string) => void
}) {
  const owesDefault = useRef(false)
  const refBefore = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (enteredRef === "") refBefore.current = undefined
  }, [enteredRef])
  useEffect(() => {
    if (defaultListed && chosenRef === undefined) owesDefault.current = true
  }, [defaultListed, repository, chosenRef])
  const takeOwedDefault = useEffectEvent(() => {
    if (!owesDefault.current || !defaultListed || locked) return
    if (repository.toLowerCase() !== named?.toLowerCase()) return
    if (enteredRef && enteredRef !== refBefore.current) return
    owesDefault.current = false
    onRef(pickedDefault)
  })
  useEffect(() => {
    takeOwedDefault()
  }, [defaultListed, repository, locked, named])
  return {
    repositoryChanged: () => {
      refBefore.current = enteredRef
    },
    refChosen: () => {
      owesDefault.current = false
    },
  }
}

export function RepositoryBrowser({
  forge,
  lookup,
  locked,
  seed,
  named,
  enteredRef,
  onRepository,
  onRef,
}: {
  readonly forge: GitProvider
  readonly lookup: Lookup
  readonly locked: boolean
  readonly seed: string | undefined
  readonly named: string | undefined
  readonly enteredRef: string | undefined
  readonly onRepository: (url: string) => void
  readonly onRef: (ref: string) => void
}) {
  const words = WORDS[forge]
  const [isOpen, setIsOpen] = useState(false)
  const [ownerOpen, setOwnerOpen] = useState(false)
  const [repositoryOpen, setRepositoryOpen] = useState(false)
  const [ownerSearch, setOwnerSearch] = useState("")
  const [repositorySearch, setRepositorySearch] = useState("")
  const [refSearch, setRefSearch] = useState("")
  const [picked, setPicked] = useState<Owner | undefined>(undefined)
  const [repository, setRepository] = useState(seed ?? "")
  const [pickedDefault, setPickedDefault] = useState("")
  const [chosenRef, setChosenRef] = useState<string | undefined>(undefined)
  const listUsed =
    ownerOpen || repositoryOpen || `${ownerSearch}${repositorySearch}${refSearch}` !== ""
  if (locked && listUsed) {
    setOwnerOpen(false)
    setRepositoryOpen(false)
    setOwnerSearch("")
    setRepositorySearch("")
    setRefSearch("")
  }

  const owners = useSearched(
    lookup,
    isOpen ? (search) => ({ _tag: "Owners", ...searching(search) }) : undefined,
    ownerSearch,
    ownersOf,
  )
  const listedOwners = owners.listing._tag === "Listed" ? owners.listing.value.owners : []
  const seedOwner =
    seed === undefined ? undefined : seed.slice(0, Math.max(0, seed.lastIndexOf("/")))
  const seeded =
    seed === undefined || seedOwner === ""
      ? undefined
      : seededOwner(forge, seedOwner ?? "", listedOwners, seed)
  const owner = picked ?? seeded

  const repositories = useSearched(
    lookup,
    isOpen && owner !== undefined
      ? (search) => ({ _tag: "Repositories", owner, ...searching(search) })
      : undefined,
    repositorySearch,
    repositoriesOf,
  )
  const listedRepositories =
    repositories.listing._tag === "Listed" ? repositories.listing.value.repositories : []

  const refs = useSearched(
    lookup,
    isOpen && repository !== ""
      ? (search) => ({ _tag: "Refs", path: repository, ...searching(search) })
      : undefined,
    refSearch,
    refsOf,
  )
  const listedRefs = refs.listing._tag === "Listed" ? refs.listing.value.refs : []

  const defaultListed =
    pickedDefault !== "" &&
    listedRefs.some(({ type, name }) => type === "branch" && name === pickedDefault)
  const selectedRef = chosenRef ?? (defaultListed ? pickedDefault : "")
  const owed = useOwedDefault({
    defaultListed,
    pickedDefault,
    chosenRef,
    repository,
    named,
    enteredRef,
    locked,
    onRef,
  })

  const pickOwner = (next: Owner) => {
    setOwnerOpen(false)
    setOwnerSearch("")
    if (next.path === owner?.path) return
    setPicked(next)
    setRepository("")
    setPickedDefault("")
    setChosenRef(undefined)
    setRepositorySearch("")
  }
  const pickRepository = (next: Repository) => {
    setRepositoryOpen(false)
    setRepositorySearch("")
    const same = next.path.toLowerCase() === repository.toLowerCase()
    const unnamed = next.path.toLowerCase() !== named?.toLowerCase()
    if (!same || unnamed) onRepository(next.url)
    if (same) {
      if (unnamed && selectedRef !== "") pickRef(selectedRef)
      return
    }
    setRepository(next.path)
    setPickedDefault(next.defaultBranch ?? "")
    setChosenRef(undefined)
    owed.repositoryChanged()
    onRef("")
  }
  const pickRef = (name: string) => {
    owed.refChosen()
    setChosenRef(name)
    onRef(name)
  }

  const Icon = ICONS[forge]
  const chosen = listedRepositories.find(
    (each) => each.path.toLowerCase() === repository.toLowerCase(),
  )
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => (locked ? undefined : setIsOpen(!isOpen))}
        aria-disabled={locked || undefined}
        className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors cursor-pointer in-data-gray:cursor-not-allowed in-data-gray:opacity-50 in-data-gray:hover:text-muted-foreground"
      >
        <Icon className="size-4" />
        <span>{words.browse}</span>
        {isOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
      </button>

      {isOpen && (
        <div className="mt-2 p-3 bg-muted border border-border rounded-md space-y-3">
          <div>
            <Picker
              label={words.owner}
              open={ownerOpen}
              onOpen={setOwnerOpen}
              locked={locked}
              disabled={owners.listing._tag === "Loading" && !owners.onServer}
              searchPlaceholder={`Search ${words.owners}...`}
              search={ownerSearch}
              onSearch={setOwnerSearch}
              onServer={owners.onServer}
              ticked={owner?.path}
              trigger={
                owners.listing._tag === "Loading" && !owners.onServer ? (
                  muted(`Loading ${words.owners}...`)
                ) : owner === undefined ? (
                  muted(`Select ${words.ownerOne}...`)
                ) : (
                  <span className="text-foreground truncate">{markedOneLine(owner.path)}</span>
                )
              }
            >
              {owners.listing._tag === "Loading" ? (
                <div className="py-6 text-center text-sm text-muted-foreground">Searching...</div>
              ) : (
                <CommandEmpty>{words.noOwners}</CommandEmpty>
              )}
              {owners.cut && (
                <CutNote>
                  Showing the first {MAX_LISTED} {words.owners}. Type to search all of them.
                </CutNote>
              )}
              {owners.listing._tag === "Listed" && (
                <CommandGroup>
                  {owners.listing.value.owners.map((each) => (
                    <CommandItem
                      key={`${each.kind}:${each.id}:${each.path}`}
                      value={each.path}
                      onSelect={() => pickOwner(each)}
                      className="flex items-center gap-2"
                    >
                      <Tick
                        className={cn(
                          "h-4 w-4 shrink-0",
                          owner?.path === each.path ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="text-foreground truncate">{markedOneLine(each.path)}</span>
                      {each.kind === "user" && (
                        <span className={cn(DEFAULT_BADGE, "ml-auto")}>personal</span>
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </Picker>
            {failure(owners.listing)}
          </div>

          <div>
            <Picker
              label={words.repository}
              open={repositoryOpen}
              onOpen={setRepositoryOpen}
              locked={locked}
              disabled={
                owner === undefined ||
                (repositories.listing._tag === "Loading" && !repositories.onServer)
              }
              searchPlaceholder={`Search ${words.repositories}...`}
              search={repositorySearch}
              onSearch={setRepositorySearch}
              onServer={repositories.onServer}
              ticked={chosen?.path}
              trigger={
                repositories.listing._tag === "Loading" && !repositories.onServer ? (
                  muted(`Loading ${words.repositories}...`)
                ) : repository !== "" ? (
                  <span className="flex items-center gap-2 truncate">
                    {chosen?.private === true && <Lock className="size-3 text-muted-foreground" />}
                    <span className="text-foreground">
                      {markedOneLine(insideOwner(repository, owner))}
                    </span>
                  </span>
                ) : (
                  muted(
                    owner === undefined
                      ? words.ownerFirst
                      : `Select ${words.repository.toLowerCase()}...`,
                  )
                )
              }
            >
              {repositories.listing._tag === "Loading" ? (
                <div className="py-6 text-center text-sm text-muted-foreground">Searching...</div>
              ) : (
                <CommandEmpty>{words.noRepositories}</CommandEmpty>
              )}
              {repositories.cut && (
                <CutNote>
                  {words.unlisted} {MAX_LISTED} {words.repositories}. Type to search all of them.
                </CutNote>
              )}
              {repositories.listing._tag === "Listed" && (
                <CommandGroup>
                  {repositories.listing.value.repositories.map((each) => (
                    <CommandItem
                      key={each.id}
                      value={each.path}
                      keywords={[insideOwner(each.path, owner)]}
                      onSelect={() => pickRepository(each)}
                      className="flex items-center gap-2"
                    >
                      <Tick
                        className={cn(
                          "h-4 w-4 shrink-0",
                          each.path.toLowerCase() === repository.toLowerCase()
                            ? "opacity-100"
                            : "opacity-0",
                        )}
                      />
                      {each.private && <Lock className="size-3 text-muted-foreground shrink-0" />}
                      <span className="text-foreground truncate">
                        {markedOneLine(insideOwner(each.path, owner))}
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </Picker>
            {failure(repositories.listing)}
          </div>

          {repository !== "" && (
            <RefPicker
              refs={listedRefs}
              listing={refs.listing}
              selected={selectedRef}
              defaultBranch={pickedDefault === "" ? chosen?.defaultBranch : pickedDefault}
              locked={locked}
              cut={refs.cut}
              onServer={refs.onServer}
              search={refSearch}
              onSearch={setRefSearch}
              onSelect={pickRef}
            />
          )}
        </div>
      )}
    </div>
  )
}

function RefPicker({
  refs,
  listing,
  selected,
  defaultBranch,
  locked,
  cut,
  onServer,
  search,
  onSearch,
  onSelect,
}: {
  readonly refs: ReadonlyArray<Ref>
  readonly listing: Listing<unknown>
  readonly selected: string
  readonly defaultBranch: string | undefined
  readonly locked: boolean
  readonly cut: boolean
  readonly onServer: boolean
  readonly search: string
  readonly onSearch: (text: string) => void
  readonly onSelect: (ref: string) => void
}) {
  const [open, setOpen] = useState(false)
  if (locked && open) setOpen(false)
  const branches = refs.filter((each) => each.type === "branch")
  const tags = refs.filter((each) => each.type === "tag")
  const selectedRef = refs.find((each) => each.name === selected)
  const isDefault = (each: Ref | undefined) =>
    each?.type === "branch" && each.name === defaultBranch
  const pick = (name: string) => {
    setOpen(false)
    onSearch("")
    onSelect(name)
  }
  return (
    <div>
      <Picker
        label="Ref"
        open={open}
        onOpen={setOpen}
        locked={locked}
        disabled={listing._tag === "Loading" && !onServer}
        searchPlaceholder="Search branches and tags..."
        search={search}
        onSearch={onSearch}
        onServer={onServer}
        ticked={selectedRef?.name}
        trigger={
          listing._tag === "Loading" && !onServer ? (
            muted("Loading refs...")
          ) : selected !== "" ? (
            <span className="flex items-center gap-2 truncate">
              {selectedRef?.type === "tag" ? (
                <Tag className="size-3 text-muted-foreground" />
              ) : (
                <GitBranch className="size-3 text-muted-foreground" />
              )}
              <span className="text-foreground">{markedOneLine(selected)}</span>
              {isDefault(selectedRef) && <span className={DEFAULT_BADGE}>default</span>}
            </span>
          ) : (
            muted("Select ref...")
          )
        }
      >
        {listing._tag === "Loading" ? (
          <div className="py-6 text-center text-sm text-muted-foreground">Searching...</div>
        ) : (
          <CommandEmpty>No branches or tags found.</CommandEmpty>
        )}
        {cut && (
          <CutNote>
            Showing the first {MAX_LISTED} branches and the first {MAX_LISTED} tags. Type to search
            all of them.
          </CutNote>
        )}
        {branches.length > 0 && (
          <CommandGroup heading="Branches">
            {branches.map((each) => (
              <CommandItem
                key={`branch-${each.name}`}
                value={each.name}
                onSelect={() => pick(each.name)}
                className="flex items-center gap-2"
              >
                <Tick
                  className={cn(
                    "h-4 w-4 shrink-0",
                    selected === each.name ? "opacity-100" : "opacity-0",
                  )}
                />
                <GitBranch className="size-3 text-muted-foreground shrink-0" />
                <span className="text-foreground truncate">{markedOneLine(each.name)}</span>
                {isDefault(each) && <span className={cn(DEFAULT_BADGE, "ml-auto")}>default</span>}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {tags.length > 0 && (
          <CommandGroup heading="Tags">
            {tags.map((each) => (
              <CommandItem
                key={`tag-${each.name}`}
                value={each.name}
                onSelect={() => pick(each.name)}
                className="flex items-center gap-2"
              >
                <Tick
                  className={cn(
                    "h-4 w-4 shrink-0",
                    selected === each.name ? "opacity-100" : "opacity-0",
                  )}
                />
                <Tag className="size-3 text-muted-foreground shrink-0" />
                <span className="text-foreground truncate">{markedOneLine(each.name)}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
      </Picker>
      {failure(listing)}
    </div>
  )
}
