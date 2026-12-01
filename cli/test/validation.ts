/**
 * Input validation for runbook test run.
 *
 * Parses MDX component blocks, validates their configuration, and validates
 * test input values against boilerplate variable schemas.
 */
import * as path from "node:path"
import { Effect, Result } from "effect"
import { FileSystem } from "../../src/services/FileSystem.ts"
import { parseBoilerplateConfig } from "../../src/domain/boilerplate/config.ts"
import {
  hiddenVariables,
  showWhenProblems,
  withHiddenDefaults,
} from "../../src/domain/boilerplate/showWhen.ts"
import { isTemplateString } from "../../src/domain/boilerplate/templateString.ts"
import {
  SHOW_WHEN_BLOCK_TARGET_TYPES,
  parseShowWhenBlock,
  type ShowWhenBlock,
} from "../../src/domain/exec/showWhenBlock.ts"
import { parseShowWhenOutput, type ShowWhenOutput } from "../../src/domain/exec/showWhenOutput.ts"
import { validateVariableValue } from "../../src/domain/boilerplate/validators.ts"
import { findComponents, type ParsedComponent } from "../../src/domain/registry/executable.ts"
import { parseMdx, stringProp, type MdxElement, type Props } from "../../src/mdx.ts"
import {
  unknownBlocks,
  unknownBlocksError,
  versionRequirementError,
} from "../../src/runbooks-version.ts"
import {
  TOOL_LIST_FENCE_HINT,
  extractToolList,
  hasTextOutsideToolList,
  parsePrerequisitesSpec,
} from "../../src/domain/prerequisites/spec.ts"
import type { BoilerplateConfig, BoilerplateVariable } from "../../src/types.ts"
import { AUTH_BLOCK_TYPES, BLOCK_TYPES, PR_BLOCK_TYPES } from "./blockTypes.ts"
import { errorMessage } from "../../src/errors/message.ts"
import { ioErrorMessage } from "../runtime.ts"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ValidationError {
  inputKey: string
  message: string
}

export interface ConfigError {
  componentType: string
  componentId: string
  message: string
}

export interface InputsBlockSchema {
  id: string
  variables: Map<string, BoilerplateVariable>
}

// ---------------------------------------------------------------------------
// Known block types
// ---------------------------------------------------------------------------

const KNOWN_BLOCK_TYPES = new Set<string>(BLOCK_TYPES)

// ---------------------------------------------------------------------------
// Auth block dependency types
// ---------------------------------------------------------------------------

/**
 * The props a Check, Command or Finish names its auth blocks with, in the
 * order the app merges their env vars (useScriptExecution). Where two set the
 * same var, the later one wins, so gitAuthId's GITHUB_TOKEN beats
 * githubAuthId's.
 */
const SCRIPT_AUTH_PROPS = [
  "awsAuthId",
  "githubAuthId",
  "gitAuthId",
  "googleAuthId",
  "azureAuthId",
] as const

const SCRIPT_BLOCK_TYPES = ["Check", "Command", "Finish"] as const

/**
 * A GitClone or pull request block signs in with one auth block: the one
 * gitAuthId names, or githubAuthId, its older name, when gitAuthId is unset.
 */
const GIT_AUTH_PROPS = ["gitAuthId", "githubAuthId"] as const

const GIT_BLOCK_TYPES = ["GitClone", ...PR_BLOCK_TYPES] as const

export interface AuthDependency {
  blockId: string
  authBlockId: string
  /** The prop that names the auth block. */
  prop: (typeof SCRIPT_AUTH_PROPS)[number]
}

// ---------------------------------------------------------------------------
// InputValidator
// ---------------------------------------------------------------------------

export class InputValidator {
  private schemas = new Map<string, InputsBlockSchema>()
  private configErrors: ConfigError[] = []
  private allComponents: ParsedComponent[] = []

  constructor(private runbookPath: string) {}

  /**
   * Parse and validate all components. Run before using other methods.
   * Fails for a runbook that can't be read or that the app refuses to show.
   */
  init() {
    return Effect.gen({ self: this }, function* () {
      const elements = yield* readRunbookElements(this.runbookPath)
      const runbookDir = path.dirname(this.runbookPath)

      // Detect unknown block types
      this.detectUnknownBlocks(elements)

      // Parse all component types
      const components: ParsedComponent[] = []
      components.push(...(yield* this.parseInputsBlocks(elements, runbookDir)))
      components.push(...this.parseRunBlocks(elements, "Check"))
      components.push(...this.parseRunBlocks(elements, "Command"))
      components.push(...this.parseRunBlocks(elements, "Finish"))
      components.push(...this.parseRunBlocks(elements, "Prerequisites"))
      components.push(...(yield* this.parseTemplateBlocks(elements, runbookDir)))
      components.push(...this.parseTemplateInlineBlocks(elements))
      for (const authType of AUTH_BLOCK_TYPES) {
        components.push(...this.parseAuthBlocks(elements, authType))
      }
      components.push(...this.parseAuthBlocks(elements, "GitClone"))
      for (const prType of PR_BLOCK_TYPES) {
        components.push(...this.parseAuthBlocks(elements, prType))
      }
      // Only an Iframe with an id can set outputs, so only those are steps.
      components.push(...findComponents(elements, "Iframe").filter((comp) => comp.hasExplicitId))

      // Sort by document position (each component's own offset in the source)
      components.sort((a, b) => a.index - b.index)

      this.validateShowWhenBlocks(components)

      this.allComponents = components
    })
  }

  getComponents(): ParsedComponent[] {
    return this.allComponents
  }

  getConfigErrors(): ConfigError[] {
    return this.configErrors
  }

  hasConfigErrors(): boolean {
    return this.configErrors.length > 0
  }

  getAllSchemas(): Map<string, InputsBlockSchema> {
    return this.schemas
  }

  getConfigError(componentType: string, componentId: string): string {
    for (const err of this.configErrors) {
      if (err.componentType === componentType && err.componentId === componentId) {
        return err.message
      }
    }
    return ""
  }

  /**
   * Validate test input values against discovered boilerplate schemas. A
   * variable that x-show-when hides isn't validated, as the form doesn't ask for it.
   */
  validateInputValues(inputs: Record<string, unknown>): ValidationError[] {
    const errors: ValidationError[] = []
    const hidden = this.hiddenInputs(inputs)

    for (const [key, value] of Object.entries(inputs)) {
      if (hidden.has(key)) continue
      const [inputsId, varName] = key.split(".", 2)
      if (inputsId === undefined || varName === undefined) continue

      const schema = this.schemas.get(inputsId)
      if (!schema) continue

      const variable = schema.variables.get(varName)
      if (!variable) continue

      errors.push(...validateValue(key, value, variable))
    }

    return errors
  }

  /**
   * The inputs with each variable that x-show-when hides set to its default,
   * as the form reports it: never a value set for a field nobody is asked for.
   */
  withHiddenDefaults(inputs: Record<string, unknown>): Record<string, unknown> {
    const result = { ...inputs }
    for (const [blockId, schema] of this.schemas) {
      const variables = [...schema.variables.values()]
      const values = this.blockValues(blockId, inputs)
      const hidden = hiddenVariables(variables, values)
      for (const [name, value] of Object.entries(withHiddenDefaults(variables, values, hidden))) {
        if (hidden.has(name)) result[`${blockId}.${name}`] = value
      }
    }
    return result
  }

  /** The keys ("blockId.VarName") of the inputs that x-show-when hides. */
  private hiddenInputs(inputs: Record<string, unknown>): Set<string> {
    const keys = new Set<string>()
    for (const [blockId, schema] of this.schemas) {
      const hidden = hiddenVariables(
        [...schema.variables.values()],
        this.blockValues(blockId, inputs),
      )
      for (const name of hidden) keys.add(`${blockId}.${name}`)
    }
    return keys
  }

  /** Block `blockId`'s values in `inputs`, by variable name. */
  private blockValues(blockId: string, inputs: Record<string, unknown>): Record<string, unknown> {
    const values: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(inputs)) {
      const [inputsId, name] = key.split(".", 2)
      if (inputsId === blockId && name !== undefined) values[name] = value
    }
    return values
  }

  /** Add a block's variables to its schema, and its x-show-when mistakes to the config errors. */
  private addVariables(
    schema: InputsBlockSchema,
    componentType: "Inputs" | "Template",
    cfg: BoilerplateConfig,
  ): void {
    for (const v of cfg.variables) {
      schema.variables.set(v.name, v)
    }
    for (const message of showWhenProblems(cfg.variables)) {
      this.configErrors.push({ componentType, componentId: schema.id, message })
    }
  }

  /**
   * Add a config error for each Check, Command or Finish whose `showWhenBlock`
   * isn't valid, or names no block with runs, or the block itself.
   */
  private validateShowWhenBlocks(components: readonly ParsedComponent[]): void {
    const targetTypes = new Set<string>(SHOW_WHEN_BLOCK_TARGET_TYPES)
    const targetIds = new Set(
      components
        .filter((comp) => comp.hasExplicitId && targetTypes.has(comp.type))
        .map((comp) => normalizeId(comp.id)),
    )
    for (const comp of components) {
      if (!(RUN_DEPENDENT_TYPES as readonly string[]).includes(comp.type)) continue
      const parsed = parseShowWhenBlock(comp.props.showWhenBlock)
      let message: string | null = null
      if (!parsed.ok) {
        message = parsed.error
      } else if (parsed.condition) {
        const { id } = parsed.condition
        if (normalizeId(id) === normalizeId(comp.id)) {
          message = "showWhenBlock can't name the block itself."
        } else if (!targetIds.has(normalizeId(id))) {
          message = `showWhenBlock names "${id}", but no Check, Command, Finish or Prerequisites block has that id.`
        }
      }
      if (message)
        this.configErrors.push({ componentType: comp.type, componentId: comp.id, message })
    }
  }

  // -----------------------------------------------------------------------
  // Component parsing
  // -----------------------------------------------------------------------

  private detectUnknownBlocks(elements: readonly MdxElement[]): void {
    const names = elements.map((element) => element.name)
    for (const blockType of unknownBlocks(names, KNOWN_BLOCK_TYPES)) {
      this.configErrors.push({
        componentType: blockType,
        componentId: "(unknown)",
        message: unknownBlocksError([blockType]),
      })
    }
  }

  private parseInputsBlocks(elements: readonly MdxElement[], runbookDir: string) {
    return Effect.gen({ self: this }, function* () {
      const components = findComponents(elements, "Inputs")
      const results: ParsedComponent[] = []

      for (const comp of components) {
        const errors = validateComponent(comp)
        if (errors.length > 0) {
          this.configErrors.push(...errors)
          results.push(comp)
          continue
        }

        if (this.schemas.has(comp.id)) continue

        const schema: InputsBlockSchema = { id: comp.id, variables: new Map() }

        const configPath = stringProp(comp.props, "path")
        if (configPath) {
          const boilerplatePath = resolveBoilerplatePath(runbookDir, configPath)
          yield* this.addBoilerplateVariables(schema, "Inputs", comp.id, boilerplatePath)
        } else {
          const yamlContent = comp.content.trim() ? extractInlineYAML(comp.content) : ""
          if (yamlContent === null) {
            this.configErrors.push({
              componentType: "Inputs",
              componentId: comp.id,
              message: MISSING_FENCE_MESSAGE,
            })
          } else if (yamlContent) {
            try {
              this.addVariables(schema, "Inputs", parseConfig(yamlContent))
            } catch (e: unknown) {
              this.configErrors.push({
                componentType: "Inputs",
                componentId: comp.id,
                message: `Failed to parse inline YAML: ${errorMessage(e)}`,
              })
            }
          }
        }

        this.schemas.set(comp.id, schema)
        results.push(comp)
      }

      return results
    })
  }

  private parseRunBlocks(
    elements: readonly MdxElement[],
    componentType: string,
  ): ParsedComponent[] {
    const components = findComponents(elements, componentType)
    for (const comp of components) {
      this.configErrors.push(...validateComponent(comp))
    }
    return components
  }

  private parseTemplateBlocks(elements: readonly MdxElement[], runbookDir: string) {
    return Effect.gen({ self: this }, function* () {
      const fs = yield* FileSystem
      const components = findComponents(elements, "Template")
      const results: ParsedComponent[] = []

      for (const comp of components) {
        const errors = validateComponent(comp)
        if (errors.length > 0) {
          this.configErrors.push(...errors)
          results.push(comp)
          continue
        }

        const templatePath = stringProp(comp.props, "path")
        const templateDir = path.join(runbookDir, templatePath)
        if (!(yield* fs.exists(templateDir))) {
          this.configErrors.push({
            componentType: "Template",
            componentId: comp.id,
            message: `Template directory not found: ${templatePath}`,
          })
          results.push(comp)
          continue
        }

        const boilerplatePath = resolveBoilerplatePath(runbookDir, templatePath)
        const schema: InputsBlockSchema = { id: comp.id, variables: new Map() }
        if (yield* this.addBoilerplateVariables(schema, "Template", comp.id, boilerplatePath)) {
          this.schemas.set(comp.id, schema)
        }

        results.push(comp)
      }

      return results
    })
  }

  /**
   * Add the variables of the boilerplate.yml at `boilerplatePath` to
   * `schema`. When it can't be read or parsed, this records a configuration
   * error for the block instead and returns false.
   */
  private addBoilerplateVariables(
    schema: InputsBlockSchema,
    componentType: "Inputs" | "Template",
    componentId: string,
    boilerplatePath: string,
  ) {
    return loadBoilerplateConfig(boilerplatePath).pipe(
      Effect.flatMap((config) =>
        Effect.try({
          try: () => this.addVariables(schema, componentType, config),
          catch: (e) => e,
        }),
      ),
      Effect.as(true),
      Effect.catch((e) =>
        Effect.sync(() => {
          this.configErrors.push({
            componentType,
            componentId,
            message: `Failed to load boilerplate config: ${ioErrorMessage(e)}`,
          })
          return false
        }),
      ),
    )
  }

  private parseTemplateInlineBlocks(elements: readonly MdxElement[]): ParsedComponent[] {
    const components = findComponents(elements, "TemplateInline")
    for (const comp of components) {
      this.configErrors.push(...validateComponent(comp))
    }
    return components
  }

  private parseAuthBlocks(
    elements: readonly MdxElement[],
    componentType: string,
  ): ParsedComponent[] {
    const components = findComponents(elements, componentType)
    for (const comp of components) {
      if (!comp.hasExplicitId) {
        this.configErrors.push({
          componentType,
          componentId: "(missing)",
          message: "The 'id' prop is required",
        })
      }
    }
    return components
  }
}

// ---------------------------------------------------------------------------
// Auth dependency parsing
// ---------------------------------------------------------------------------

/**
 * The auth blocks each block references, by block id, as the app reads them:
 * every one a Check, Command or Finish names, in the order their env vars
 * merge, and the one a GitClone or pull request block signs in with. A block
 * that references none has no entry.
 */
export const parseAuthDependencies = Effect.fnUntraced(function* (runbookPath: string) {
  const elements = yield* readRunbookElements(runbookPath)
  const deps = new Map<string, readonly AuthDependency[]>()
  const refsOf = (comp: ParsedComponent, props: readonly AuthDependency["prop"][]) =>
    props.flatMap((prop) => {
      const authBlockId = stringProp(comp.props, prop)
      return authBlockId ? [{ blockId: comp.id, authBlockId, prop }] : []
    })

  for (const blockType of SCRIPT_BLOCK_TYPES) {
    for (const comp of findComponents(elements, blockType)) {
      const refs = refsOf(comp, SCRIPT_AUTH_PROPS)
      if (comp.hasExplicitId && refs.length > 0) deps.set(comp.id, refs)
    }
  }
  for (const blockType of GIT_BLOCK_TYPES) {
    for (const comp of findComponents(elements, blockType)) {
      const refs = refsOf(comp, GIT_AUTH_PROPS).slice(0, 1)
      if (comp.hasExplicitId && refs.length > 0) deps.set(comp.id, refs)
    }
  }

  return deps
})

// ---------------------------------------------------------------------------
// Run dependency parsing
// ---------------------------------------------------------------------------

const RUN_DEPENDENT_TYPES = ["Check", "Command", "Finish"] as const

/**
 * The ids each Check, Command and Finish block names in its `dependsOn` prop,
 * by block id. A block without the prop has no entry.
 */
export const parseRunDependencies = Effect.fnUntraced(function* (runbookPath: string) {
  const elements = yield* readRunbookElements(runbookPath)
  const deps = new Map<string, string[]>()

  for (const blockType of RUN_DEPENDENT_TYPES) {
    for (const comp of findComponents(elements, blockType)) {
      const dependsOn = extractIdList(comp.props, "dependsOn")
      if (comp.hasExplicitId && dependsOn.length > 0) deps.set(comp.id, dependsOn)
    }
  }

  return deps
})

/**
 * The `showWhenBlock` condition of each Check, Command and Finish block that
 * has a valid one, by block id. A block with an invalid one gets a config
 * error from InputValidator instead.
 */
export const parseShowWhenBlocks = Effect.fnUntraced(function* (runbookPath: string) {
  const elements = yield* readRunbookElements(runbookPath)
  const conditions = new Map<string, ShowWhenBlock>()

  for (const blockType of RUN_DEPENDENT_TYPES) {
    for (const comp of findComponents(elements, blockType)) {
      const parsed = parseShowWhenBlock(comp.props.showWhenBlock)
      if (comp.hasExplicitId && parsed.ok && parsed.condition) {
        conditions.set(comp.id, parsed.condition)
      }
    }
  }

  return conditions
})

/** A <ShowWhen> block: its condition, and the span of the runbook it holds. */
export interface ShowWhenSpan {
  condition: ShowWhenOutput
  /** The offset of its opening tag. */
  start: number
  /** The offset just past its closing tag. */
  end: number
}

/**
 * The <ShowWhen> blocks with valid props, and the configuration errors of the
 * rest, as the app reports them: props it can't read, or an output of a block
 * no block on the page has.
 */
export const parseShowWhens = Effect.fnUntraced(function* (runbookPath: string) {
  const elements = yield* readRunbookElements(runbookPath)
  const ids = new Set(
    elements.map((element) => normalizeId(stringProp(element.props, "id"))).filter(Boolean),
  )
  const spans: ShowWhenSpan[] = []
  const errors: string[] = []
  for (const element of elements) {
    if (element.name !== "ShowWhen") continue
    const parsed = parseShowWhenOutput(element.props)
    if (!parsed.ok) {
      errors.push(parsed.error)
    } else if (!ids.has(normalizeId(parsed.condition.blockId))) {
      const { blockId, output } = parsed.condition
      errors.push(
        `<ShowWhen> reads the output "${output}" of block "${blockId}", but no block has that id.`,
      )
    } else {
      spans.push({ condition: parsed.condition, start: element.index, end: element.end })
    }
  }
  return { spans, errors }
})

// ---------------------------------------------------------------------------
// Template block parsing (for the test runner)
// ---------------------------------------------------------------------------

export interface TemplateInlineBlock {
  id: string
  content: string
  outputPath: string
  inputsId: string
  target: string
  generateFile: boolean
}

export interface TemplateBlock {
  id: string
  templatePath: string
  /** The blocks named by `inputsId`, in order (later ids override earlier ones). */
  inputsIds: string[]
  target: string
}

// Both maps come from findComponents, like the registry and InputValidator:
// fenced examples are skipped and the first block with an id wins, so a
// documented example can't replace the real block's content.

export const parseTemplateInlineBlocks = Effect.fnUntraced(function* (runbookPath: string) {
  const elements = yield* readRunbookElements(runbookPath)
  const blocks = new Map<string, TemplateInlineBlock>()

  for (const comp of findComponents(elements, "TemplateInline")) {
    if (!comp.hasExplicitId) continue
    blocks.set(comp.id, {
      id: comp.id,
      content: extractTemplateContent(comp.content),
      outputPath: stringProp(comp.props, "outputPath"),
      inputsId: stringProp(comp.props, "inputsId"),
      target: stringProp(comp.props, "target"),
      // The block writes its file for any truthy value: a bare `generateFile`,
      // `generateFile={true}`, and even `generateFile="false"`.
      generateFile: Boolean(comp.props.generateFile),
    })
  }

  return blocks
})

export const parseTemplateBlocks = Effect.fnUntraced(function* (runbookPath: string) {
  const elements = yield* readRunbookElements(runbookPath)
  const blocks = new Map<string, TemplateBlock>()

  for (const comp of findComponents(elements, "Template")) {
    const templatePath = stringProp(comp.props, "path")
    if (!comp.hasExplicitId || !templatePath) continue
    blocks.set(comp.id, {
      id: comp.id,
      templatePath,
      inputsIds: extractIdList(comp.props, "inputsId"),
      target: stringProp(comp.props, "target"),
    })
  }

  return blocks
})

/**
 * The ids a prop such as `inputsId` or `dependsOn` names, in order: one for
 * `inputsId="a"`, each string for `inputsId={["a", "b"]}`, none without the
 * prop.
 */
export function extractIdList(props: Props, propName: "inputsId" | "dependsOn"): string[] {
  const value = props[propName]
  const ids = Array.isArray(value) ? value : [value]
  return ids.filter((id): id is string => typeof id === "string" && id !== "")
}

/**
 * The blocks whose values a block's templates read as `.inputs`, in the order
 * the app merges them, a later block's value winning: each block its
 * `inputsId` names, then, for a Check or Command, the first <Inputs> with an
 * id nested in it. A Finish shows its children as next steps, not as a form.
 * A Template reads its own values, which start from those it imports.
 */
export function inputsIdsOf(block: ParsedComponent): string[] {
  if (block.type === "Template") return [block.id]
  const ids = extractIdList(block.props, "inputsId")
  if (block.type === "Check" || block.type === "Command") {
    // The elements of the block's content are the ones nested in it.
    const parsed = parseMdx(block.content)
    const nested = parsed.ok
      ? findComponents(parsed.elements, "Inputs").find((comp) => comp.hasExplicitId)
      : undefined
    if (nested) ids.push(nested.id)
  }
  return ids
}

/**
 * The JSX elements of the runbook at `runbookPath`, as the app reads them.
 * Fails for a runbook that can't be read, or that the app refuses to show:
 * one that requires another version of Runbooks, isn't valid MDX, or fails
 * remarkLiteralOnly.
 */
const readRunbookElements = Effect.fnUntraced(function* (runbookPath: string) {
  const fs = yield* FileSystem
  const content = yield* fs.readFile(runbookPath)
  const requirementError = versionRequirementError(content)
  if (requirementError) return yield* Effect.fail(new Error(requirementError))
  const parsed = parseMdx(content)
  if (!parsed.ok) {
    return yield* Effect.fail(
      new Error(`${path.basename(runbookPath)} is not a valid runbook: ${parsed.error}`),
    )
  }
  const elements: readonly MdxElement[] = parsed.elements
  return elements
})

// ---------------------------------------------------------------------------
// Component validation
// ---------------------------------------------------------------------------

function validateComponent(comp: ParsedComponent): ConfigError[] {
  const errors: ConfigError[] = []

  switch (comp.type) {
    case "Inputs":
      if (!comp.hasExplicitId) {
        errors.push({
          componentType: "Inputs",
          componentId: "(missing)",
          message: "The 'id' prop is required",
        })
      }
      if (!stringProp(comp.props, "path") && !comp.content.trim()) {
        errors.push({
          componentType: "Inputs",
          componentId: comp.id,
          message: "Either 'path' prop or inline YAML content is required",
        })
      }
      break

    case "Template":
      if (!comp.hasExplicitId) {
        errors.push({
          componentType: "Template",
          componentId: "(missing)",
          message: "The 'id' prop is required",
        })
      }
      if (!stringProp(comp.props, "path")) {
        errors.push({
          componentType: "Template",
          componentId: comp.id,
          message: "The 'path' prop is required",
        })
      }
      break

    case "TemplateInline":
      if (!comp.hasExplicitId) {
        errors.push({
          componentType: "TemplateInline",
          componentId: "(missing)",
          message: "The 'id' prop is required",
        })
      }
      if (!stringProp(comp.props, "outputPath")) {
        errors.push({
          componentType: "TemplateInline",
          componentId: comp.id,
          message: "The 'outputPath' prop is required",
        })
      }
      if (!comp.content.trim()) {
        errors.push({
          componentType: "TemplateInline",
          componentId: comp.id,
          message: "Template content is empty",
        })
      }
      break

    case "Check":
    case "Command":
    case "Finish":
      if (!comp.hasExplicitId) {
        errors.push({
          componentType: comp.type,
          componentId: comp.id,
          message: "The 'id' prop is required",
        })
      }
      break

    case "Prerequisites": {
      if (!comp.hasExplicitId) {
        errors.push({
          componentType: comp.type,
          componentId: comp.id,
          message: "The 'id' prop is required",
        })
      }
      const problem = toolListProblem(comp.content)
      if (problem) errors.push({ componentType: comp.type, componentId: comp.id, message: problem })
      break
    }
  }

  return errors
}

/**
 * What a <Prerequisites> block shows about its tool list, or null when the
 * list is valid (parseToolList in the block's component).
 */
function toolListProblem(content: string): string | null {
  const toolList = extractToolList(content)
  if (toolList === null || hasTextOutsideToolList(content)) {
    return `The block needs its tool list in a code fence. ${TOOL_LIST_FENCE_HINT}`
  }
  const parsed = parsePrerequisitesSpec(toolList)
  return parsed.ok ? null : `The tool list is invalid: ${parsed.error}`
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractTemplateContent(content: string): string {
  const codeFenceRe = /```[a-zA-Z]*\s*\n([\s\S]+?)```/
  const match = codeFenceRe.exec(content)
  if (match?.[1]) return match[1]
  return content.trim()
}

function resolveBoilerplatePath(runbookDir: string, templatePath: string): string {
  const fullPath = path.join(runbookDir, templatePath)
  if (templatePath.endsWith("boilerplate.yml")) {
    return fullPath
  }
  return path.join(fullPath, "boilerplate.yml")
}

const loadBoilerplateConfig = Effect.fnUntraced(function* (configPath: string) {
  const fs = yield* FileSystem
  return yield* parseBoilerplateConfig(yield* fs.readFile(configPath))
})

/** The Inputs block's error for unfenced inline YAML (extractYamlFromChildren). */
const MISSING_FENCE_MESSAGE =
  "Invalid inline boilerplate configuration format: please wrap your YAML content in a code fence (```yaml ... ```)"

/**
 * Returns the YAML inside an Inputs block's code fence, or null when the app
 * would reject the content as unfenced. The app reads any fence, whatever its
 * language hint. Without a fence, MDX turns YAML on its own lines into
 * paragraphs and lists, which the block rejects; only content on the same
 * line as the tags reaches it as plain text.
 */
function extractInlineYAML(content: string): string | null {
  const match = /```[^\n]*\n([\s\S]+?)```/.exec(content)
  if (match?.[1]) return match[1]
  return content.includes("\n") ? null : content.trim()
}

/**
 * Parse boilerplate YAML with the app's parser, so `required`, variable types
 * and `validations` are normalised exactly as the Inputs form sees them.
 */
function parseConfig(yamlContent: string): BoilerplateConfig {
  const result = Effect.runSync(Effect.result(parseBoilerplateConfig(yamlContent)))
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

/** A block id as templates name it, with hyphens turned into underscores. */
function normalizeId(id: string): string {
  return id.replace(/-/g, "_")
}

export function lowercaseFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1)
}

// ---------------------------------------------------------------------------
// Value validation
// ---------------------------------------------------------------------------

/**
 * Validate a test input value. The CLI checks the value's YAML type (enum
 * membership, int, bool) itself, since the form's widgets enforce those; the
 * `required` flag and `validations` rules go through the same
 * validateVariableValue the Inputs form uses.
 */
function validateValue(
  key: string,
  value: unknown,
  variable: BoilerplateVariable,
): ValidationError[] {
  const errors: ValidationError[] = []

  switch (variable.type) {
    case "enum": {
      // A linked value ({{ .outputs.git_auth.GIT_PROVIDER }}) becomes one of
      // the options only when the render resolves it, as the form shows it.
      if (isTemplateString(value)) break
      const strVal = String(value)
      if (variable.options && !variable.options.includes(strVal)) {
        errors.push({
          inputKey: key,
          message: `Value "${strVal}" not in enum options [${variable.options.join(", ")}]`,
        })
      }
      break
    }

    case "int":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push({ inputKey: key, message: `Expected integer, got ${typeof value}` })
      }
      break

    case "bool":
      if (typeof value !== "boolean") {
        errors.push({ inputKey: key, message: `Expected boolean, got ${typeof value}` })
      }
      break

    // No YAML type check of their own; validateVariableValue below covers them.
    case "string":
    case "float":
    case "list":
    case "map":
      break
  }

  const message = validateVariableValue(variable, value)
  if (message) {
    // Fuzzed inputs change on every run and are only printed after validation
    // passes, so name the failing value here (unless the variable is sensitive).
    errors.push({
      inputKey: key,
      message: variable.sensitive ? message : `${message} (got ${describeValue(value)})`,
    })
  }

  return errors
}

function describeValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
