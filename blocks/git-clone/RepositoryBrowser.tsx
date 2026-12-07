/**
 * GitClone's repository browser, today's (web/src/components/mdx/GitClone/
 * components/GitHubBrowser.tsx and GitLabBrowser.tsx) as one: a collapsed
 * button under the Git URL, which opens a panel of three searchable lists.
 * The account's organizations (GitHub) or groups and personal namespace
 * (GitLab), the repositories (projects) of the one picked, and the picked
 * repository's branches and tags. Picking a repository fills the Git URL
 * with its HTTPS URL and clears the Ref, and the Ref takes the
 * repository's default branch once the refs are listed; picking a ref
 * fills the Ref. It starts on the runbook's own URL's owner and repository,
 * which it leaves the form's values for.
 *
 * What it lists, the block's lookup lists (`lookup.ts`): the window holds no
 * credential. A list the lookup cut to the most it lists says so, and
 * typing asks the forge (`useSearched`). Each list is loaded when the panel
 * opens, and a list that fails says why under its box, never as an empty
 * list.
 *
 * A name a forge gives, which anyone with push access can set for a branch
 * or a tag, is drawn with each invisible character, tab and line break
 * marked (`markedOneLine`), in a list and in the box that holds the pick, so
 * none reorders or hides what is read. The form is filled with the name as
 * the forge gave it.
 */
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
} from "@runbooks/ui/command"
import type { Listing, Lookup } from "@runbooks/ui/lookup"
import { Popover, PopoverContent, PopoverTrigger } from "@runbooks/ui/popover"
import {
  type BrowseReply,
  type Forge,
  MAX_LISTED,
  type Owner,
  type Ref,
  type Repository,
} from "./browse.ts"
import { GitHubIcon, GitLabIcon } from "./forgeIcons.tsx"
import { useSearched } from "./useListing.ts"

/** What each forge calls its parts, as today's browsers do. */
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
} as const satisfies Record<Forge, Record<string, string>>

/** The path of `path` inside `owner`: a GitLab project's `platform/vpc` in `acme`, a GitHub repository's name. */
const insideOwner = (path: string, owner: Owner | undefined): string =>
  owner !== undefined && path.toLowerCase().startsWith(`${owner.path.toLowerCase()}/`)
    ? path.slice(owner.path.length + 1)
    : path

/** The deepest owner whose path holds `repository`, for GitLab, where a project is in a group of any depth. */
const holderOf = (owners: ReadonlyArray<Owner>, repository: string): Owner | undefined =>
  owners
    .filter(({ path }) => repository.toLowerCase().startsWith(`${path.toLowerCase()}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]

/** A request's search, which a request for the whole list has none of. */
const searching = (search: string | undefined) => (search === undefined ? {} : { search })

const ownersOf = (reply: BrowseReply) => (reply._tag === "Owners" ? reply : undefined)
const repositoriesOf = (reply: BrowseReply) => (reply._tag === "Repositories" ? reply : undefined)
const refsOf = (reply: BrowseReply) => (reply._tag === "Refs" ? reply : undefined)

/** The words under a list's box when it failed, and nothing otherwise. */
const failure = (listing: Listing<unknown>): ReactNode =>
  listing._tag === "Failed" ? <p className="mt-1 text-xs text-destructive">{listing.said}</p> : null

const DEFAULT_BADGE =
  "text-[10px] font-medium bg-info-muted text-info px-1.5 py-0.5 rounded-full leading-none shrink-0"

/**
 * One of the browser's lists: today's combobox, a button that opens a popover
 * of a search box and its items. The search narrows the loaded list as
 * it is typed, unless the forge narrows it (`onServer`).
 */
function Picker({
  label,
  trigger,
  disabled,
  searchPlaceholder,
  search,
  onSearch,
  onServer,
  children,
  open,
  onOpen,
}: {
  readonly label: string
  readonly trigger: ReactNode
  readonly disabled: boolean
  readonly searchPlaceholder: string
  readonly search: string
  readonly onSearch: (text: string) => void
  /** The forge narrows the list, so it is not filtered again here. */
  readonly onServer: boolean
  /** The list, its notes and its empty message, in the popover. */
  readonly children: ReactNode
  readonly open: boolean
  readonly onOpen: (open: boolean) => void
}) {
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  // A new search starts at the top of the list.
  useEffect(() => {
    if (open && list.current !== null) list.current.scrollTop = 0
  }, [open, search])
  return (
    <div>
      {/* Not Tailwind's `block`: the window's `.block` is a block's own frame, a card. */}
      <label id={`${id}-label`} className="mb-1 flex text-sm font-medium text-foreground">
        {label}
      </label>
      <Popover
        open={open}
        onOpenChange={(next) => {
          onOpen(next)
          if (!next) onSearch("")
        }}
      >
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            // A combobox is named by its author, not its content: the label, then what it holds.
            aria-labelledby={`${id}-label ${id}-value`}
            className="w-full justify-between font-normal bg-card border-input hover:bg-accent"
            disabled={disabled}
          >
            <span id={`${id}-value`} className="contents">
              {trigger}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="w-[350px] p-0"
          align="start"
          side="bottom"
          avoidCollisions={false}
        >
          <CommandRoot shouldFilter={!onServer}>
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

/** The note over a list the lookup cut: what it lists, and that typing searches them all. */
const CutNote = ({ children }: { readonly children: ReactNode }) => (
  <div className="px-3 py-2 text-xs text-muted-foreground">{children}</div>
)

const muted = (text: string) => <span className="text-muted-foreground">{text}</span>

export function RepositoryBrowser({
  forge,
  lookup,
  disabled,
  seed,
  onRepository,
  onRef,
}: {
  readonly forge: Forge
  readonly lookup: Lookup
  readonly disabled: boolean
  /** The repository the runbook's URL names, `owner/repository`, which the browser starts on. */
  readonly seed: string | undefined
  /** The person picked a repository: its HTTPS URL. */
  readonly onRepository: (url: string) => void
  /** The Ref is to be this: the repository's default branch, or the one picked, or none. */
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
  // The repository chosen, by its path, and the default branch to take once its refs are listed.
  const [repository, setRepository] = useState(seed ?? "")
  const [pickedDefault, setPickedDefault] = useState("")
  // The ref the person picked in the list, until they pick a repository again.
  const [chosenRef, setChosenRef] = useState<string | undefined>(undefined)

  const owners = useSearched(
    lookup,
    isOpen ? (search) => ({ _tag: "Owners", ...searching(search) }) : undefined,
    ownerSearch,
    ownersOf,
  )
  const listedOwners = owners.listing._tag === "Listed" ? owners.listing.value.owners : []
  // GitHub's owner is the first part of the path, and needs no list to name it; GitLab's is the deepest group that holds it.
  const seedOwner =
    seed === undefined ? undefined : seed.slice(0, Math.max(0, seed.lastIndexOf("/")))
  const seeded: Owner | undefined =
    seed === undefined || seedOwner === ""
      ? undefined
      : forge === "github"
        ? { id: 0, kind: "organization", path: seedOwner ?? "" }
        : holderOf(listedOwners, seed)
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

  // The default branch of a repository the person picked, once its refs are listed: a repository with no commits has none.
  const defaultListed =
    pickedDefault !== "" &&
    listedRefs.some(({ type, name }) => type === "branch" && name === pickedDefault)
  // The Ref the list shows: the person's pick, else the default branch the form was given.
  const selectedRef = chosenRef ?? (defaultListed ? pickedDefault : "")
  const takeDefault = useEffectEvent(() => onRef(pickedDefault))
  useEffect(() => {
    if (defaultListed) takeDefault()
  }, [defaultListed, repository])

  const pickOwner = (next: Owner) => {
    setPicked(next)
    setRepository("")
    setPickedDefault("")
    setChosenRef(undefined)
    setRepositorySearch("")
    setOwnerOpen(false)
    setOwnerSearch("")
  }
  const pickRepository = (next: Repository) => {
    setRepositoryOpen(false)
    setRepositorySearch("")
    onRepository(next.url)
    // Picking the repository it has keeps its ref.
    if (next.path.toLowerCase() === repository.toLowerCase()) return
    setRepository(next.path)
    setPickedDefault(next.defaultBranch ?? "")
    setChosenRef(undefined)
    // The previous repository's ref names a branch or tag of that one, not this.
    onRef("")
  }
  const pickRef = (name: string) => {
    setChosenRef(name)
    onRef(name)
  }

  const Icon = forge === "github" ? GitHubIcon : GitLabIcon
  const chosen = listedRepositories.find(
    (each) => each.path.toLowerCase() === repository.toLowerCase(),
  )
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        disabled={disabled}
        className={cn(
          "flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors cursor-pointer",
          disabled && "opacity-50 cursor-not-allowed",
        )}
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
              disabled={disabled || (owners.listing._tag === "Loading" && !owners.onServer)}
              searchPlaceholder={`Search ${words.owners}...`}
              search={ownerSearch}
              onSearch={setOwnerSearch}
              onServer={owners.onServer}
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
              disabled={
                disabled ||
                owner === undefined ||
                (repositories.listing._tag === "Loading" && !repositories.onServer)
              }
              searchPlaceholder={`Search ${words.repositories}...`}
              search={repositorySearch}
              onSearch={setRepositorySearch}
              onServer={repositories.onServer}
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
              disabled={disabled}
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

/** Today's Ref list (RefSelect.tsx): branches, then tags, the default branch badged. */
function RefPicker({
  refs,
  listing,
  selected,
  defaultBranch,
  disabled,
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
  readonly disabled: boolean
  readonly cut: boolean
  readonly onServer: boolean
  readonly search: string
  readonly onSearch: (text: string) => void
  readonly onSelect: (ref: string) => void
}) {
  const [open, setOpen] = useState(false)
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
        disabled={disabled || (listing._tag === "Loading" && !onServer)}
        searchPlaceholder="Search branches and tags..."
        search={search}
        onSearch={onSearch}
        onServer={onServer}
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
