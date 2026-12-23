import { describe, expect, it } from "bun:test"
import { dependencyFolders, elsewhereOf } from "./dependencies.ts"

const dependingOn = (...urls: ReadonlyArray<string>) =>
  [
    "variables: []",
    "dependencies:",
    ...urls.flatMap((url, n) => [
      `  - name: d${n}`,
      `    template-url: "${url}"`,
      `    output-folder: "./d${n}"`,
    ]),
  ].join("\n")

const named = (template: string, texts: Record<string, string>) =>
  dependencyFolders(template, new Map(Object.entries(texts))).map(String)

describe("an address no value could put in the runbook's folder", () => {
  it("is not judged by a part that holds either end of a {{ }}", () => {
    expect(elsewhereOf('{{ print "a/" .V }}.git')).toBeUndefined()
    expect(elsewhereOf("a/b.git")).toBeDefined()
  })
})

describe("a template's dependency folders", () => {
  it("are each relative template-url, or one from {{ templateFolder }}, joined to its config's folder", () => {
    expect(
      named("templates/unit", {
        "templates/unit/boilerplate.yml": dependingOn(
          "../src/python",
          "{{ templateFolder }}/../src/node",
          "{{templateFolder}}/../shared",
        ),
      }),
    ).toEqual(["templates/src/python", "templates/src/node", "templates/shared"])
  })

  it("leave out one in the template's own folder, which is read already, and one in a folder named", () => {
    expect(
      named("templates/unit", {
        "templates/unit/boilerplate.yml": dependingOn("./parts", "../src", "../src/inner"),
      }),
    ).toEqual(["templates/src"])
  })

  it("are named from a dependency with no name too", () => {
    const config = "dependencies:\n  - template-url: ../shared\n    output-folder: a\n"
    expect(named("templates/unit", { "templates/unit/boilerplate.yml": config })).toEqual([
      "templates/shared",
    ])
  })

  it("name nothing the render can't read as a local folder before it renders", () => {
    expect(
      named("templates/unit", {
        "templates/unit/boilerplate.yml": dependingOn(
          "{{ .Folder }}/x",
          "../{{ .Name }}",
          "../{{ outputFolder }}",
          "{{- templateFolder }}/x",
          "{{ templateFolder }}x",
          "{{- templateFolder }}/../x",
          "{{ templateFolder }}./x",
          "/srv/templates/x",
          "git::https://example.com/r.git",
          "github.com/o/r",
          "../my.templates/x",
        ),
      }),
    ).toEqual([])
  })

  it("name one that leaves the runbook's folder, so the engine refuses it", () => {
    expect(
      named("templates/unit", {
        "templates/unit/boilerplate.yml": dependingOn("../../../outside"),
      }),
    ).toEqual(["../outside"])
  })

  it("follow a dependency's own once its config is read, one inside the template's folder too, each once", () => {
    expect(
      named("templates/unit", {
        "templates/unit/boilerplate.yml": dependingOn("../src", "./parts"),
        "templates/src/boilerplate.yml": dependingOn("../unit", "../common"),
        "templates/unit/parts/boilerplate.yml": dependingOn("../../common", "../../extra"),
      }),
    ).toEqual(["templates/src", "templates/common", "templates/extra"])
  })

  it("read a template's boilerplate.yaml when it has no boilerplate.yml, and name nothing from a config that isn't YAML", () => {
    expect(
      named("t", { "t/boilerplate.yaml": dependingOn("../shared"), "u/boilerplate.yml": ":" }),
    ).toEqual(["shared"])
    expect(named("u", { "u/boilerplate.yml": "dependencies: [\n" })).toEqual([])
  })

  it("are named from a config whose variable has a type Boilerplate refuses, in it and in a dependency's, so the engine reads their files", () => {
    const badType = (config: string, type: string) =>
      config.replace("variables: []", `variables:\n  - name: a\n    type: ${type}`)
    expect(
      named("templates/unit", {
        "templates/unit/boilerplate.yml": badType(dependingOn("../src"), "String"),
        "templates/src/boilerplate.yml": badType(dependingOn("../lib"), "nonsense"),
      }),
    ).toEqual(["templates/src", "templates/lib"])
  })

  it("are named from a dependency entry whose variables hold a type Boilerplate refuses, and from the entries beside one that isn't a map", () => {
    const config = [
      "variables: []",
      "dependencies:",
      "  - name: a",
      '    template-url: "../one"',
      '    output-folder: "./a"',
      "    variables:",
      "      - name: x",
      "        type: Enum",
      "  - just text",
      "  - name: c",
      '    template-url: "../two"',
      '    output-folder: "./c"',
    ].join("\n")
    expect(named("templates/unit", { "templates/unit/boilerplate.yml": config })).toEqual([
      "templates/one",
      "templates/two",
    ])
  })

  it("name nothing from a config whose alias names a node that holds it, which the form can't read", () => {
    const holdingItself = [
      "variables: []",
      "dependencies:",
      "  - &dependency",
      "    name: a",
      '    template-url: "../src"',
      '    output-folder: "./a"',
      "    again: *dependency",
    ].join("\n")
    expect(named("templates/unit", { "templates/unit/boilerplate.yml": holdingItself })).toEqual([])
  })
})
