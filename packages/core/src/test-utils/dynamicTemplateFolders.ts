export const DYNAMIC_TEMPLATE = "templates/app"

export const DYNAMIC_SECRET = "tok-s3cret"

const SCOPES = [
  ["dyn1", "Plain1"],
  ["dyn2", "Plain2"],
  ["dyn3", "Plain3"],
  ["dynS", "Secrets"],
] as const

export const dynamicTemplateFolders = (
  fillers: number,
  { sensitive = true, text = "a\n" }: { readonly sensitive?: boolean; readonly text?: string } = {},
): Record<string, string> => {
  const config = [
    "variables:",
    "  - name: Secrets",
    "    type: list",
    `    default: [${DYNAMIC_SECRET}]`,
    ...(sensitive ? ["    sensitive: true"] : []),
    ...[1, 2, 3].flatMap((n) => [`  - name: Plain${n}`, "    type: list", `    default: [p${n}]`]),
    "  - name: Kind",
    "    type: string",
    "    default: zzzz",
    "skip_files:",
    '  - path: "subs/**"',
    "dependencies:",
    ...SCOPES.flatMap(([name, list]) => [
      `  - name: ${name}`,
      '    template-url: "{{ templateFolder }}/subs/{{ .Kind }}"',
      `    output-folder: ${name}`,
      `    for_each_reference: ${list}`,
    ]),
    "",
  ].join("\n")
  return {
    [`${DYNAMIC_TEMPLATE}/boilerplate.yml`]: config,
    [`${DYNAMIC_TEMPLATE}/a.txt`]: text,
    ...Object.fromEntries(
      Array.from({ length: fillers }, (_, i) => [
        `${DYNAMIC_TEMPLATE}/subs/a${String(i).padStart(4, "0")}/boilerplate.yml`,
        "variables: []\n",
      ]),
    ),
    [`${DYNAMIC_TEMPLATE}/subs/zzzz/boilerplate.yml`]: "variables: []\n",
    [`${DYNAMIC_TEMPLATE}/subs/zzzz/{{ .__each__ }}.txt`]: "n\n",
  }
}
