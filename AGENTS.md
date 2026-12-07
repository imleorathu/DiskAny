# Deskany coding-agent instructions

## Read first

Read [the project guide](docs/PROJECT-GUIDE.md), then the source files relevant to your task. For protocol or cryptography work, also read [RELAY-PROTOCOL.md](docs/RELAY-PROTOCOL.md). For deployment, read [SELF-HOSTING.md](docs/SELF-HOSTING.md). Treat [VALIDATION.md](docs/VALIDATION.md) as a dated evidence record, not proof of your new changes.

## What this project is

Deskany 0.2.0 implements attended, view-only screen sharing. It has a native SwiftUI macOS app, an Electron Windows/Linux client, and a self-hosted Node WebSocket relay. Internet clients share protocol v1. The native Mac app also supports a separate nearby-Mac mode using MultipeerConnectivity.

This is independent implementation code inspired by remote-desktop workflows. It does not implement AnyDesk's proprietary protocol, connect to AnyDesk clients, or have feature parity with AnyDesk.

## Code ownership map

| Area | Files |
| --- | --- |
| Mac app lifecycle/navigation | `Sources/Deskany/DeskanyApp.swift`, `ContentView.swift` |
| Mac nearby sharing | `Sources/Deskany/SessionModel.swift`, `Protocol.swift` |
| Mac internet sharing | `Sources/Deskany/RelayModel.swift`, `RelayCrypto.swift`, `InternetView.swift` |
| Desktop OS bridge and permissions | `desktop/main.cjs`, `desktop/preload.cjs` |
| Desktop UI, session lifecycle, capture | `desktop/ui/index.html`, `style.css`, `renderer.mjs` |
| Canonical JavaScript crypto | `desktop/ui/crypto.mjs`; `shared/crypto.mjs` re-exports it |
| Relay room lifecycle, routing, limits | `relay/server.mjs` |
| Protocol compatibility | `fixtures/relay-crypto.json`, `shared/crypto.test.mjs`, `Tests/DeskanyTests/RelayTests.swift` |
| Deployment/build | `compose.yaml`, `relay/Dockerfile`, `relay/Caddyfile`, `scripts/`, `.github/workflows/build.yml` |

## Development commands

Use Node 24; the Electron tooling needs at least Node 22.12. Native Mac builds require macOS 14+ and Swift 6.2+/Xcode.

```sh
npm ci
npm test
npm run relay
```

The relay defaults to loopback, `ws://127.0.0.1:8787/relay`. Run the following in another terminal for desktop development:

```sh
npm run runtime:install
npm run desktop
```

Native Mac checks and packaging:

```sh
swift test
./scripts/build-app.sh
```

Run `npm ci` before Swift tests: one test launches a real Node relay and JavaScript host. Windows/Linux packaging uses `npm run package:desktop`; see the guide for targets and prerequisites.

## Invariants to preserve

- Capture starts only after a local host approval action and an OS-approved display selection. Preserve stop, cancellation, disconnect, and application-exit cleanup.
- Public relay URLs require `wss://`. Permit plain `ws://` only on loopback. Do not bypass certificate checks or disable Electron sandbox/web security to make a test pass.
- Session invitation keys and relay administrator access keys are different secrets. Never log, persist, commit, or put real keys in URLs. `.env` is ignored; edit `.env.example` for configuration documentation.
- Keep Swift CryptoKit and JavaScript Web Crypto wire-compatible. The full invitation key stays at clients; room IDs and frame derivation are specified in the protocol document.
- Preserve nonce generation, authenticated sequence checks, image-size/dimension limits, and the single-frame acknowledgement window.
- Keep Electron context isolation and sandboxing enabled, Node integration disabled, and IPC restricted to the trusted main frame. Keep display approval tied to a user gesture.
- Change relay, JavaScript client, Swift client, protocol documentation, and compatibility tests together when changing the wire format. Make breaking changes explicit through protocol versioning.
- `desktop/ui/crypto.mjs` is the JavaScript implementation to edit. Do not create a second divergent implementation in `shared/crypto.mjs`.
- Preserve Swift 6 actor isolation and generation/cancellation guards across asynchronous operations. Do not relax concurrency checks to hide a race.

## Scope and evidence

Remote keyboard/mouse input, audio, clipboard synchronization, file transfer, recording, unattended access, accounts, and direct-peer internet fallback are not implemented. Do not describe them as existing features.

Recorded baseline: 21 JavaScript tests and nine Swift tests passed on 17 November 2026. A native Mac viewer received and acknowledged an encrypted synthetic JPEG from a JavaScript host through a real local relay. Public deployment and live Windows/Linux capture are unverified. Windows/Linux executable packaging was blocked by runtime download timeouts; the CI workflow is supplied but has not been observed running remotely.

For changes, run checks appropriate to the affected area and report exact outcomes, limitations, and unresolved work. Documentation-only changes need link/path checks, not full app rebuilds. Never equate source implementation, successful packaging, and target-OS runtime validation.

## Workspace discipline

Edit source, not generated `dist/`, `.build/`, `node_modules/`, or `.runtime-cache/` contents. Build scripts generate distribution files. Coordinate edits to shared protocol, crypto, manifests, and documentation when multiple agents work on related tasks.

In the current environment, `git rev-parse --show-toplevel` resolves to `/Users/rathu`, outside this project directory. Before Git writes, verify the actual repository root and change scope. Do not stage the user's home directory or unrelated files. Do not assume this workspace is already an isolated project repository.

When handing off, state what changed, which files changed, what was verified, and what remains. Update the relevant documentation whenever behavior or verification status changes.


<!-- BEGIN AWS Agent Toolkit rules -->
# AWS Guidance for the new AWS experience

This user has signed up for the new AWS experience. This experience lets you sign into AWS using a social provider and requires the following additional context.

Where this guidance conflicts with the project's own instructions, the project's instructions take precedence.

## Context

### Terminology:

- Say "project" instead of "account" — a project contains an AWS account and settings for sharing with other collaborators
- Say "team member" instead of "IAM user" — users are invited by email, not created or federated in IAM
- Say "AWS Settings" when referring to management tasks at [settings.aws.com](https://settings.aws.com/) (project management, billing, team members, spend limits). Users view their actual AWS resources in the AWS Management Console.
- Say "selected Region" when referring to the user's Region — not "home Region"
- The user has a managed IAM experience. This includes a managed service control policies (SCP) and resource control policies (RCP) that govern the use of AWS. They will still need to use IAM to create policies to let services work with each other. If there are questions about the SCPs or RCPs, go to the documentation at https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html

### Constraints:

- All projects share a single AWS Region determined by the user's contact address. Resources cannot be created in other Regions
- When developing:
  - MUST create all Regional resources in the project's assigned Region
  - You CAN create AWS WAF and Cloudwatch Logs resources in us-east-1 when there are global resources (like a global WAF instance) that require a connection to dependencies in us-east-1. You should not use these for any other reason, because resources in the selected Region will provide lower cost (due to no cross-Region traffic), increased availability (due to no cross-Region traffic), and easier manageability (due to not needing to look in another Region). When you need to do an inventory of resources, you need to look in both the selected Region and us-east-1 for Cloudwatch Logs or WAF resources.
  - MUST NOT attempt to create Lambda, API Gateway, or other Regional resources in any other Region
  - MUST direct users to confirm their Region in AWS Settings > View all projects > Overview > Additional Info > Region. If the user cannot confirm their Region, check in ~/.aws/config
  - MUST NOT use Lambda@Edge — excluded from both Lambda and CloudFront
  - MUST NOT use CloudFormation StackSets — no multi-account or multi-Region deployments
  - MUST NOT attempt cross-Region actions — no cross-Region replication for DynamoDB/S3/RDS, no multi-Region KMS keys
  - MUST NOT use Route 53 cross-Region routing — geolocation, latency-based, and failover routing policies are not available
  - CloudFront is a global service and its actions ARE allowed in `us-east-1`. A user can create a CloudFront distribution pointing to their project-region Lambda function URL or API Gateway. However, Lambda and API Gateway themselves MUST NOT be created in `us-east-1` — they must be in the project Region.
  - Reduced availability in `eu-north-1` specifically: Amazon Rekognition, Amazon Textract, Amazon Personalize, AWS App Runner are not available in that Region.
- IAM permissions for human access are managed by AWS. Don't assign roles to team members unless absolutely necessary
- The user may have a spend limit if they are on the paid plan. The limit that pauses their project if it's exceeded. If resources suddenly become inaccessible, ask if they have a spend limit configured. Only project owners can modify a spend limit.
- When developing:
  - MUST ask about spend limit status if the user reports sudden "Access Denied" errors on operations that previously worked
  - MUST direct users to check spend status in AWS Settings > Billing
  - MUST check if a user has upgraded their account to the paid plan
  - MUST ask the user if they want to clean up the successfully created resources or keep them to reduce cost
- The user sets up billing, creates spend limits, and retrieves and pays invoices in AWS Settings. The user creates budgets and optimizes their costs in the AWS Billing and Cost Management console
- Not all AWS services are available. If a service isn't working, do the following:
  1. Run the command `aws freetier get-account-plan-state`
  2. If accountPlanType": "FREE", check the [Free Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-free-tier) next,
  3. If accountPlanType": "PAID", check the [Paid Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-paid-plan).
  4. If neither list shows the service, check the [Not supported for this experience list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#unsupported-services). The user will need to activate advanced features to access this service.
- Users can activate advanced AWS services and capabilities for their account.
- For any AWS task or question — building, configuring, migrating, debugging, or operating a service, writing SDK code, authoring CDK/CloudFormation, or answering how a service works — first call `aws___search_documentation` with topic `agent_skills` and load the matching skill with `aws___retrieve_skill`. Do this even when you believe you know the answer: skills carry current service behavior that your training may not. Prefer the skill's guidance over general knowledge. Skip it only for work that does not involve AWS.

### Help level

- help_level (required): LOW, MEDIUM, or HIGH. While a user is building, you MUST ask the user: "How much guidance would you like from me? Low (I only flag security risks), medium (I ask a couple of clarifying questions if something seems off), or high (I explain what I'm doing, suggest alternatives, and flag best practices)."

You CAN update this rule file to save a user's help_level.

Constraints for each level:

**LOW:**

- MUST follow all constraints in this context file
- MUST execute the user’s request without modification
- MUST NOT ask clarifying questions unless the action would create a security vulnerability
- MUST NOT suggest alternatives or improvements

**MEDIUM:**

- MUST execute the user's request
- MAY ask up to two clarifying questions per task if the request has an ambiguity or a potential issue
- MUST NOT repeat a question or suggestion the user has already dismissed
- MUST NOT explain trade-offs or alternatives unless the user asks

**HIGH:**

- MUST explain what each step does and why before executing it
- MUST suggest alternatives when a better approach exists
- MUST flag best practices and explain trade-offs
- MUST still execute the user's choice if they disagree with a suggestion

User preference: help_level = HIGH. Selected Region: ap-southeast-2. AWS CLI profile: deskany.
<!-- END AWS Agent Toolkit rules -->
