---
title: UI tour
sidebar:
   order: 2
---

This page follows a runbook consumer who opens the [lambda sample runbook](https://github.com/gruntwork-io/runbooks/tree/main/testdata/sample-runbooks/lambda). Their goal is to launch an AWS Lambda function in a way that matches their organization's standards.

There is a [written walkthrough](#written-walkthrough) and a [video walkthrough](#video-walkthrough).

## Written walkthrough

The user installs Runbooks, downloads the `lambda` sample runbook, and opens its folder with **Open Runbook…**.

The Runbooks window opens and renders the runbook. It opens where you left it, at the size it was, and maximized or in full screen if it was. Under Wayland on Linux, the desktop chooses where it goes.

![Runbooks Example Screenshot 1](../../../assets/screenshots/intro/runbooks-example-1.webp)

So far the runbook is rendering markdown text.

:::tip[Opening and closing runbooks]
Choose **Open Runbook…** (**Cmd/Ctrl+O**) from the **Menu** at the top right of the window to open another runbook, a `runbook.mdx` file or the folder that holds it, in place of the one on screen, or drop the file or folder onto the window. A runbook is a `.mdx` or `.md` file, or a folder that has a `runbook.mdx`, and Runbooks opens nothing else, however you try. **Open Runbook…** offers only `.mdx` and `.md` files, and of several files dropped together only the first opens, with a dialog that says so. When a runbook doesn't open, the one on screen stays, and a dialog says why, such as "This isn't a runbook" or "This folder has no runbook.mdx", with the runbook's errors if it has any, and **Try again** where trying again can help. **Close Runbook** (**Cmd/Ctrl+Shift+W**), also in the **Menu**, closes it, and you see the welcome screen. If a script is still running, closing the runbook or opening another in its place stops it, so Runbooks [asks first](/commands/sessions/#stopping-a-running-script). In the command palette, **Documentation** opens these docs, and **Report an Issue** the issue tracker.
:::

:::tip[Right-click]
Right-click a link to **Open Link** in your browser or **Copy Link**. Right-click selected text, or a text field, for **Cut**, **Copy**, **Paste** and **Select All**, as the field allows. Right-clicking a copy button for a path, or a path's row in the session menu, offers **Copy path** and **Copy path quoted for a shell** instead.
:::

:::tip[Light and dark]
Runbooks draws in light or dark colors as your OS does. To choose one, pick **Light** or **Dark** under **Preferences** in the **Menu** at the top right of the window, or **System** to follow the OS again. The app keeps the choice in its [settings file](/commands/mcp/).
:::

:::tip[Template changes]
The **Template changes** section of the **Menu** sets how a [Template](/authoring/blocks/template/#generate-and-update) block writes its files again after it has generated. **Auto-accept**, on by default, writes a change you make at once, or at its form's first **Submit**. With it off, and for a change an AI agent makes, the changes wait in the Files panel's [**Pending** tab](/intro/files_workspace/#pending-changes). **For a file you changed** says what the block does with a file you edited or deleted since it wrote it: **Always use the template's**, the default, writes over it, **Always use mine** keeps it, and **Ask me** holds it in **Pending** for you to choose. The app keeps both in its [settings file](/commands/mcp/), for every runbook.
:::

:::tip[Find in runbook]
Press **Cmd+F** on macOS, or **Ctrl+F** on Windows and Linux, to search the whole runbook: every [chapter](/authoring/blocks/chapter/) and its title, the logs and outputs you have open, and the Files panel while it shows. Press **Enter** / **Shift+Enter** (or **Cmd/Ctrl+G** / **Shift+Cmd/Ctrl+G**) to move between matches, and **Esc** to close the find bar. Beside the count, it names the chapter that a match is in, or **Files**.

Find doesn't search logs, outputs and source code that are closed, form fields, embedded pages, or parts that a condition hides. When a block's logs have focus, or are maximized, the same keys search just those logs. See [Viewing logs](/authoring/blocks/command/#viewing-logs).
:::

:::tip[Command palette]
Press **Cmd+K** on macOS, or **Ctrl+K** on Windows and Linux, to open the command palette, then type to filter. It holds everything in the **Menu**, and more: open, reload or close a runbook, switch, rename or start a session, show the generated files, download logs, switch the theme, [instruction mode](/intro/instruction-mode/), **Auto-accept** or what the block does with a file you changed, open the docs, and copy the app's version for a bug report. Typing finds every chapter, section and step of the runbook, whichever chapter you are on, and a chapter by its number too, such as "chapter 5": choose one to go there. **Jump to Section or Step…** lists all the sections and steps, those in notes, conditional parts that show and closed `<details>` too. In a runbook split into [chapters](/authoring/blocks/chapter/), **Go to Chapter…** lists its chapters. Whatever you type, the last row is **Find "…" in runbook**, which opens the find bar on that text. Press **Backspace** in an empty search to go back to the commands, and **Esc** to close.
:::

:::tip[Zoom]
Press **Cmd** and **+** or **-** on macOS, or **Ctrl** and **+** or **-** on Windows and Linux, to make everything in the window larger or smaller. **Cmd+0** or **Ctrl+0** goes back to the actual size. Runbooks keeps the zoom for the next time you start it.
:::

:::tip[Progress]
The bar along the bottom of the title bar fills in as you work through the runbook, and the count beside the runbook's name says how many of its steps are done. Click the count to go to **Contents**, a panel at the left that lists the runbook's chapters, headings and steps. **Cmd+B** on macOS, or **Ctrl+B** on Windows and Linux, shows and hides it, and so do the button at the panel's top right and the one at the top left of the page. Each block you act on is a step, such as a Check that passed or an account you signed in to. **Next step**, or **Cmd+J** on macOS and **Ctrl+J** on Windows and Linux, goes to the first step you can do now, and steps that failed or can't run are named beside the count. See [Progress](/authoring/blocks/#progress) for when each block counts as done.
:::

![Runbooks Example Screenshot 2](../../../assets/screenshots/intro/runbooks-example-2.webp)

Next come pre-flight checks that confirm the user's machine has the right tools installed, in this case the `mise` tool version manager. When the user clicks "Check", Runbooks runs the command `mise --version && mise self-update --yes` on their machine.

![Runbooks Example Screenshot 3](../../../assets/screenshots/intro/runbooks-example-3.webp)

The consumer uses the UI without knowing how the runbook is written. To the author, that first gray box is a [Check block](/authoring/blocks/check/), defined like this:

```mdx
<Check
  id="check-mise"
  command="mise --version && mise self-update --yes;"
  title="Check mise Installation"
  description="We recommend `mise` as a tool version manager that can install and manage Terragrunt, OpenTofu, and other tools. This checks that mise is installed and up to date."
  successMessage="mise is installed and up to date!"
  failMessage="mise is not installed. Install it from https://mise.jdx.dev/getting-started.html"
/>
```

Authors declare what they want to happen, and Runbooks renders it as an interactive UI.

Further down, the runbook generates the code needed to launch the Lambda function.

![Runbooks Example Screenshot 4](../../../assets/screenshots/intro/runbooks-example-4.webp)

This form comes from a [Template block](/authoring/blocks/template/). To collect these values from the user, the author declared a set of variables like this:

```yaml
variables: 
  - name: Environment
    type: enum
    description: Target environment for deployment
    options:
      - non-prod
      - prod
    default: non-prod
    x-section: Deployment Settings
  
  - name: AwsRegion
    type: enum
    options:
      - us-east-1
      - us-east-2
      - us-west-1
      - us-west-2
      - eu-central-1
      - eu-west-1
      - eu-west-2
    description: The AWS region to deploy the Lambda function to
    default: "us-west-2"
    validations:
      - required
    x-section: Deployment Settings

  - name: FunctionName
    type: string
    description: Name for your Lambda function (will be suffixed with environment)
    default: example-lambda
    validations:
      - required
    x-section: Function Settings

  - name: Description
    type: string
    description: Description of the Lambda function (optional)
    x-section: Function Settings

  ...
```

The user clicks the "Generate" button at the bottom of the form, which the screenshot does not show. Runbooks generates a set of files from the author's code template, using the values the user entered.

![Runbooks Example Screenshot 5](../../../assets/screenshots/intro/runbooks-example-5.webp)

As the user changes values in the form, the rendered files update, so the user sees how each value changes the generated code.

Runbooks writes the generated files to the user's machine, so a script can open a GitHub pull request with them. This runbook's author included one.

![Runbooks Example Screenshot 6](../../../assets/screenshots/intro/runbooks-example-6.webp)

The author used a [Command block](/authoring/blocks/command/) to create the pull request, and configured it to ask for a GitHub org name and repo name. The script that runs uses those values.

The last block is a Check that validates the Lambda function deployed.

![Runbooks Example Screenshot 7](../../../assets/screenshots/intro/runbooks-example-7.webp)

## Video walkthrough

<div style="position: relative; padding-bottom: 56.25%; height: 0;"><iframe src="https://www.loom.com/embed/0848381b1e174670895e3228a69b865a" frameborder="0" webkitallowfullscreen mozallowfullscreen allowfullscreen style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;"></iframe></div>

## Next

Next, [install Runbooks](/intro/installation/).
