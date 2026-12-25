---
title: Markdown Support
---

Runbooks renders GitHub-flavored Markdown (GFM).

## Supported elements

### Headers

```markdown
# Header 1
## Header 2
### Header 3
#### Header 4
##### Header 5
###### Header 6
```

### Text formatting

```markdown
**Bold text**
*Italic text*
***Bold and italic***
~~Strikethrough~~
`Inline code`
```

### Lists

Unordered lists:
```markdown
- Item 1
- Item 2
  - Nested item
  - Another nested item
- Item 3
```

Ordered lists:
```markdown
1. First item
2. Second item
3. Third item
   1. Nested numbered item
```

Task lists:
```markdown
- [x] Completed task
- [ ] Incomplete task
- [ ] Another task
```

A tick you make on a task-list item is saved with the [session](/commands/sessions/#the-sessions-history), and comes back when you open the session again. Runbooks finds the item by its text, the heading above it and the text of the items it is nested under, so editing an item's text clears its tick, and so does moving it to another section or renaming that heading. Two items with the same text under the same heading keep their ticks in the order they are written. A tick counts toward no [progress](/authoring/blocks/#progress), and an agent can read it but not set it.

### Links

```markdown
[Link text](https://example.com)
[Link with title](https://example.com "Title text")
```

A link opens only an `http`, `https` or `mailto` address, or a [place in the runbook](#links-inside-the-runbook). A link to another address, such as `./notes.md`, shows as plain text with the address.

### Links inside the runbook

To link to another place in the runbook, write `#` and its name:

```markdown
If it fails, follow the [Rollback plan](#rollback-plan).
Go back to [the change](#open-change).
```

- **A heading:** its text in lower case, with hyphens for spaces, as on GitHub. Hyphens and underscores in the heading stay, and other punctuation goes. "Run create_key" is `#run-create_key`, and "What's new & why?" is `#whats-new--why`. If the same heading comes again, the second is `#check-it-1` and the third `#check-it-2`, counted through the whole runbook, other chapters and hidden parts included.
- **A step:** its `id`, such as `#open-change`.
- **A chapter:** its `id`, or its title written like a heading's. If the title shows a value, such as `Deploy {{ .inputs.AppName }}`, give the chapter an `id` and link to that: the title's name comes from what you wrote, not from what shows.
- **The top of the page:** `#top`.

A link to another chapter opens that chapter. If a heading and an `id` have the same name, the link goes to the heading. To go to the block instead, write `#runbook-block-` and its `id`, such as `#runbook-block-deploy`. If a heading or a block is inside a step and isn't on the page yet, such as in a `<Finish>` before it is done, the link goes to the step.

An `id` or `name` on an HTML element, such as `<a id="rollback">`, isn't a place you can link to, though it is on GitHub.

If two parts that show at different times have the same heading, such as one [ShowWhen](/authoring/blocks/showwhen/) for GitHub and one for GitLab, give the headings different words, and link to each inside its own part. With the same words, `#create-the-token` always means the first one, even while only the second shows.

A link that can't go anywhere shows as plain text:

- "Rollback plan (#rollbck-plan)": nothing in the runbook has that name. Look for these when you check your runbook: `runbooks validate` doesn't report them.
- "Rollback plan (not shown right now)": the place is in a part that a condition hides, such as a `<ShowWhen>`. It becomes a link when that part shows.

### Autolinks

URLs and email addresses are automatically converted to clickable links:

```markdown
Visit https://gruntwork.io for more info.
Contact support@example.com for help.
```

### Images

```markdown
![Alt text](./assets/image.png)
![Image with title](./assets/image.png "Image title")
```

Image paths must start with `./assets/`. Runbooks loads them from the `assets/` folder next to your runbook file. Any other relative path, such as `images/diagram.png` or `assets/diagram.png` without the leading `./`, won't load. To set an image's size, use an `<img>` tag with the same kind of path, for example `<img src="./assets/image.png" width="400" />`. See [Relative paths](/authoring/runbook-structure/#relative-paths) for video and audio.

### Code blocks

Inline code:
```markdown
Use the `npm install` command to install dependencies.
```

Code blocks with syntax highlighting:
````markdown
```bash
echo "Hello, world!"
```

```python
def hello():
    print("Hello, world!")
```

```javascript
console.log("Hello, world!");
```
````

Supported languages include bash, sh, shell, python, javascript, typescript, go, rust, java, terraform, hcl, yaml and json.

Point at a code block and a **Copy code** button shows at its top right. It copies the code with a line break after its last line. A character that draws as nothing, such as a zero-width joiner, shows as its code point in the block, and copying the block still copies the character.

### Blockquotes

```markdown
> This is a blockquote.
> It can span multiple lines.
>
> And have multiple paragraphs.
```

### Horizontal rules

```markdown
---
***
___
```

### Tables

```markdown
| Header 1 | Header 2 | Header 3 |
|----------|----------|----------|
| Cell 1   | Cell 2   | Cell 3   |
| Cell 4   | Cell 5   | Cell 6   |
```

With alignment:
```markdown
| Left-aligned | Center-aligned | Right-aligned |
|:-------------|:--------------:|--------------:|
| Left         | Center         | Right         |
```

### Footnotes

```markdown
Here is a sentence with a footnote.[^1]

[^1]: This is the footnote content.
```

Footnotes are collected and rendered at the bottom of the document.

## MDX features

MDX adds a few things on top of markdown.

### Mix markdown and JSX

```mdx
# My Runbook

Regular markdown text here.

<Admonition type="info" title="Note" description="This is a React component!" />

More markdown text.
```

### Literal values in props

Use `{...}` to pass a prop value that isn't a plain string, such as a number, a boolean, an array or an object:

```mdx
<Command id="build" command="make build" timeoutMs={300000} />

<AwsAuth id="prod-auth" title="Sign in to production" detectCredentials={[{ env: { prefix: 'PROD_' } }, 'env']} />
```

Runbooks never runs JavaScript from your `runbook.mdx`. The value inside `{...}` must be a literal: a string, number (but none too large to hold, such as `1e999`), boolean or `null`, a template string without `${...}` substitutions, or an array or object made only of those. You can also write `{/* comments */}`. `import` and `export` statements, JavaScript expressions such as `{new Date().toLocaleDateString()}`, and spread props such as `{...props}` are rejected with an error when the runbook opens. See the [execution security model](/security/execution-model/) for why.

### HTML

You can use HTML directly in markdown:

```mdx
<div style={{ color: "red" }}>
This text will be red.
</div>
```

MDX reads HTML as JSX, so it follows JSX's rules rather than HTML's:

- Close every element, including void elements such as `<br />`, `<hr />` and `<img ... />`. A bare `<br>` fails with "Expected a closing tag".
- Give `style` an object, as above. A string such as `style="color: red;"` fails when the runbook renders.
- Write comments as `{/* comment */}`. An HTML comment, `<!-- comment -->`, fails to compile.

Because Runbooks never runs JavaScript from your `runbook.mdx`, elements and props that load scripts, load or embed other documents or inject raw HTML are rejected with an error. These include `<script>`, `<iframe>`, `<object>`, `<embed>`, `<meta>`, `<base>`, `<link>`, custom elements such as `<my-widget>`, namespaced elements such as `<svg:script>`, `dangerouslySetInnerHTML`, `srcDoc` and `javascript:` URLs in props, links and images. A `<style>` element is rejected too, because its CSS would restyle the whole app window; use the `style` prop instead, which keeps the properties [below](#styles). See the [execution security model](/security/execution-model/) for the full list.

### Collapsible sections

A `<details>` element is a section the reader opens. Its `<summary>` is its heading, and the rest is its content. Write the `<summary>` on a line of its own, as on GitHub, or on the line of `<details>`. Either way, leave a blank line after the `<summary>`, so the content is read as markdown:

```mdx
<details><summary>Show the advanced options</summary>

Content, with **markdown** and blocks.

</details>
```

### Styles

The `style` prop keeps only the properties that change an element's own look inside its own box:

- `color`, `background` and `background-color`
- `font-family`, `font-size`, `font-style`, `font-weight` and `font-variant`
- `text-align`, `text-decoration`, `text-decoration-line`, `text-decoration-color`, `text-decoration-style`, `text-transform`, `white-space`, `word-break` and `overflow-wrap`
- `padding` and each side's, such as `padding-left`
- `border` and each side's, such as `border-left`, `border-width`, `border-style`, `border-color`, `border-radius` and `border-collapse`
- `width`, `min-width`, `max-width`, `height`, `min-height` and `max-height`
- `list-style-type`

Runbooks drops every other property without a warning, so it has no effect. That includes margins, `position` and its offsets, `display`, `float`, `transform`, `z-index`, `opacity`, `visibility`, `overflow`, outlines, shadows and custom properties such as `--color`.

An element that holds a block, at any depth, keeps none of its `style` and no `title`, since the block would take on its color or font, and the tooltip would show over the block. A table cell that holds a block keeps no `rowspan`, which would put the block beside the rows after it, where text running out of a later block could cover it. A list's `start` and a cell's `colspan` stay. A `<details>` that holds a block opens. A block's text is drawn as the page's text is, whatever wraps it: the same font, size, line height, weight and color, upright, aligned to the start, and wrapping at the block's edge. So a `<small>`, `<sub>`, `<pre>`, `<code>`, `<b>`, `<th>` or heading around a block changes none of it.

A link that holds a block isn't drawn as a link, so a click in the block follows nothing: the link's text shows, then its URL. Nor does Runbooks draw a `<u>`, `<ins>`, `<s>`, `<del>` or `<abbr>` that holds a block, since its line would run under or through all of the block's text, or a `<summary>`, which a click in the block would close. What each of them holds shows without it.

A block inside an element that shows no content of its own, `<br>`, `<hr>`, `<img>`, `<source>`, `<video>` or `<audio>`, is drawn right after that element. A `<video>` or `<audio>` keeps the `<source>` tags that hold no block, so it still plays. Runbooks doesn't create `<template>`, `<noscript>`, `<select>`, `<option>` or `<textarea>`: what you write inside one, a block too, shows as if the element weren't there.

Content wider than the runbook's column isn't cut off: scroll the window sideways to see it. That includes a block pushed aside by a wide table cell beside it, or by quotes or lists nested many levels deep around it.

A block is drawn above the markdown around it, and it cuts off its own markdown at its top and 4 pixels below its bottom, where the next block is drawn over it. So no markdown, inside a block or outside one, covers another block or takes a click on it, even text larger than its line, such as a big `font-size` inside a `<sup>`. A `<sup>` or `<sub>` raises or lowers its text within its line rather than moving its box, so it can't move a block either.

### Escaping special characters

To display a markdown character literally, escape it with a backslash:

```markdown
\* This won't be italic
\# This won't be a header
\`This won't be code\`
```

In MDX, `<` before a letter starts a tag and `{` starts an expression, so escape those too, or put them in inline code:

```mdx
Use the \<Inputs\> block to collect values.
Write `{{ .inputs.ProjectName }}` in a block's props to use the value.
```

Unescaped, `Use the <Inputs> block` fails with "Expected a closing tag for `<Inputs>`", and `{{ .inputs.ProjectName }}` fails with "Could not parse expression with acorn". Template expressions aren't resolved in prose. To show a value the user entered, use a block that resolves it, such as an [`<Admonition>`](/authoring/blocks/admonition/) with `inputsId`.

### Code blocks inside blocks

Blocks such as `<Inputs>` take a fenced code block as their content:

````mdx
<Inputs id="my-form">
```yaml
variables:
  - name: Example
    type: string
```
</Inputs>
````

To show a fenced block inside another fenced block, as this page does, give the outer fence more backticks than the inner one. Do not escape the inner backticks.

