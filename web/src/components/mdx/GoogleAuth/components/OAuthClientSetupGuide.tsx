import { GuideCommand, GuideLink, GuideSteps, SetupGuide } from "./MethodGuide"

const CONSOLE = {
  projectSelector: "https://console.cloud.google.com/projectselector2/home/dashboard",
  resourceManagerApi:
    "https://console.developers.google.com/apis/api/cloudresourcemanager.googleapis.com/overview",
  branding: "https://console.developers.google.com/auth/branding",
  clients: "https://console.developers.google.com/auth/clients",
  audience: "https://console.developers.google.com/auth/audience",
  dataAccess: "https://console.developers.google.com/auth/scopes",
} as const

export function OAuthClientSetupGuide({ scopes }: { scopes: string[] }) {
  return (
    <SetupGuide question="How do I create an OAuth client?">
      <GuideSteps>
        <ProjectSteps />
        <BrandingStep scopes={scopes} />
        <ClientSteps />
      </GuideSteps>
    </SetupGuide>
  )
}

function ProjectSteps() {
  return (
    <>
      <li>
        Open the <GuideLink href={CONSOLE.projectSelector}>project selector</GuideLink> and select a
        project you administer, or create one.
      </li>
      <li>
        Turn on the{" "}
        <GuideLink href={CONSOLE.resourceManagerApi}>Cloud Resource Manager API</GuideLink> for that
        project. Runbooks needs it to list your projects when you sign in.
      </li>
    </>
  )
}

function BrandingStep({ scopes }: { scopes: string[] }) {
  return (
    <li>
      Open <GuideLink href={CONSOLE.branding}>Branding</GuideLink> and fill in the form:
      <BrandingFields />
      Accept the policy and click <strong>Create</strong>.
      <ExternalAppSteps scopes={scopes} />
    </li>
  )
}

function BrandingFields() {
  return (
    <ul className="ml-4 list-disc space-y-0.5">
      <li>
        <strong>App name:</strong> a name you will recognize, e.g.{" "}
        <GuideCommand>Runbooks</GuideCommand>, <GuideCommand>Gruntwork LZ Runbooks</GuideCommand>,
        etc.
      </li>
      <li>
        <strong>User support email:</strong> your email
      </li>
      <li>
        <strong>Audience:</strong> Internal
      </li>
      <li>
        <strong>Contact information:</strong> your email
      </li>
    </ul>
  )
}

function ClientSteps() {
  return (
    <>
      <li>
        Open <GuideLink href={CONSOLE.clients}>Clients</GuideLink>, click{" "}
        <strong>Create client</strong>, choose <strong>Desktop app</strong>, enter a name, e.g.{" "}
        <GuideCommand>Runbooks desktop</GuideCommand>, and click <strong>Create</strong>.
      </li>
      <li>
        Download the JSON file from the dialog that opens and keep it somewhere safe. You cannot
        download it again.
      </li>
      <li>
        Return to Runbooks and select the file with{" "}
        <strong>Choose Desktop OAuth client JSON</strong>, or with <strong>Change</strong> if a file
        is already chosen.
      </li>
    </>
  )
}

function ExternalAppSteps({ scopes }: { scopes: string[] }) {
  return (
    <details>
      <summary className="cursor-pointer">If using an External OAuth app</summary>
      <p>Choose External only if your project is not in an organization. Then:</p>
      <GuideSteps>
        <li>
          Open <GuideLink href={CONSOLE.audience}>Audience</GuideLink>. Under{" "}
          <strong>Test users</strong>, add your own email. While the app is in{" "}
          <strong>Testing</strong>, only test users can sign in.
        </li>
        <DataAccessStep scopes={scopes} />
      </GuideSteps>
      <TestingLimits />
    </details>
  )
}

function TestingLimits() {
  return (
    <p>
      Google will warn you that the app is not verified. You can continue past the warning. While
      the app is in <strong>Testing</strong>, your sign-in expires after 7 days and you will need to
      sign in again.
    </p>
  )
}

function DataAccessStep({ scopes }: { scopes: string[] }) {
  return (
    <li>
      Open <GuideLink href={CONSOLE.dataAccess}>Data Access</GuideLink>, click{" "}
      <strong>Add or Remove Scopes</strong>, add these scopes and click <strong>Save</strong>:
      <ul aria-label="Scopes to add" className="ml-4 list-disc space-y-0.5">
        {scopes.map((scope) => (
          <li key={scope} className="font-mono text-xs break-all">
            {scope}
          </li>
        ))}
      </ul>
    </li>
  )
}
