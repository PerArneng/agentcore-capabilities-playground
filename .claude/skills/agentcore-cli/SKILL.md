---
name: agentcore-cli
description: >-
  Use whenever working with the AWS Bedrock AgentCore CLI — the `agentcore` command (npm
  package `@aws/agentcore`) — to build, deploy, or operate AI agents on Amazon Bedrock
  AgentCore. Covers scaffolding projects (`agentcore create`), local dev (`agentcore dev`),
  deploying infra to AWS via CDK (`agentcore deploy`), invoking deployed agents
  (`agentcore invoke`), and adding/operating resources: runtimes, harnesses, memory,
  gateways and gateway-targets (MCP / Lambda / OpenAPI / Smithy / API Gateway / web-search /
  knowledge-base), credentials and OAuth/identity (inbound JWT auth and On-Behalf-Of token
  exchange), evaluators and online/batch evaluations, prompt/tool recommendations, A/B tests,
  insights, Cedar policies & guardrails, x402 payments, config bundles, datasets, and
  observability (logs, traces, status). Trigger this skill whenever the user mentions
  `agentcore`, AgentCore, Bedrock AgentCore, or an AgentCore harness / gateway / runtime /
  memory / evaluator, or wants to create, deploy, test, or debug an agent with this CLI —
  even if they don't name the exact subcommand. Not for general AWS CDK / Lambda / Bedrock
  work that doesn't involve the AgentCore CLI.
---

# AgentCore CLI (`agentcore`)

The `agentcore` CLI (npm `@aws/agentcore`) scaffolds, runs locally, deploys, and operates AI
agents on **Amazon Bedrock AgentCore**. A project is a directory of declarative JSON config
plus a generated CDK app; most commands edit that config, and `agentcore deploy` reconciles it
to AWS via CloudFormation. Use this skill to drive that workflow and to avoid the non-obvious
traps in the **Gotchas** section near the end — read that section before deploying or wiring
identity/gateways, because several behaviors are surprising.

## Setup

- **Prereqs:** Node.js ≥ 20; `uv` for Python agents; AWS credentials (SSO or keys) for the
  target account/region.
- **Install:** `npm install -g @aws/agentcore` (stable) or `npm install -g @aws/agentcore@preview`
  (preview — required for harness, OBO, and other newer features; see Gotchas).
- If an older Python `bedrock-agentcore-starter-toolkit` is installed it collides on the
  `agentcore` name — uninstall it (`pip/pipx/uv tool uninstall bedrock-agentcore-starter-toolkit`).
- Run bare `agentcore` for an interactive terminal UI; every command also runs non-interactively
  with flags (use `--help` on any command to discover flags — the CLI's `--help` is the source of
  truth and is more current than any prose).

## Core workflow

```bash
agentcore create            # scaffold a project (wizard, or flags like --project-name --no-agent)
cd <project>
agentcore dev               # run/iterate the agent locally before any AWS spend
agentcore add <resource>    # add agents, memory, gateways, credentials, evaluators, ... (edits config)
agentcore deploy            # reconcile config → AWS (CDK/CloudFormation)
agentcore invoke            # call the deployed agent
agentcore status | logs | traces   # observe
```

Rule of thumb: **`add`/`remove` only edit local config; nothing changes in AWS until
`agentcore deploy`.** Prefer scaffolding non-interactively for automation (`--help` lists the
`[non-interactive]` flags); bare interactive mode is best for first-time exploration.

## Project layout

```
<project>/
├── agentcore/
│   ├── agentcore.json      # project resources (agents, memory, gateways, credentials, harnesses, ...)
│   ├── aws-targets.json    # deployment targets: [{ name, account, region }]  — MUST be populated
│   ├── .env.local          # API keys / secrets (gitignored — never commit)
│   ├── .cli/deployed-state.json   # auto-managed deployed-resource ARNs (committed by default)
│   ├── .llm-context/*.ts   # READ-ONLY schema docs for the JSON files — consult before hand-editing
│   └── cdk/                # generated CDK app (TypeScript)
└── app/<AgentName>/        # agent code (main.py, pyproject.toml, model/) for code-based agents
```

When hand-editing `agentcore.json` / `aws-targets.json`, consult the matching `.llm-context/*.ts`
file for the schema and validation constraints, then `agentcore validate`.

## Command reference

Grouped by purpose. Run `agentcore <command> --help` for exact flags.

**Lifecycle:** `create` · `dev` · `deploy` · `invoke` · `package` (build artifacts without
deploying) · `validate` (check config) · `status` · `update` (self-update CLI).

**Resources (`add` / `remove`, then `deploy`):** `agent` · `memory` · `credential` (api-key or
oauth) · `gateway` + `gateway-target` · `runtime-endpoint` · `knowledge-base` · `config-bundle` ·
`dataset` · `evaluator` · `online-eval` · `online-insights` · `policy-engine` + `policy` ·
`payment-manager` + `payment-connector` · (preview) `harness` + `tool` + `skill`.

**Gateways & targets:** an MCP gateway fronts tools/APIs. `add gateway-target --type` supports
`mcp-server`, `lambda-function-arn`, `open-api-schema`, `smithy-model`, `api-gateway`,
`http-runtime`, and `connector` (managed `web-search` or `bedrock-knowledge-bases`). Inbound auth:
`--authorizer-type NONE|AWS_IAM|CUSTOM_JWT`. Outbound auth on a target: `--outbound-auth oauth|api-key|none`.

**Identity / auth:** `add credential --type oauth` stores OAuth/JWT creds in Secrets Manager.
Inbound user auth uses `CUSTOM_JWT` (an OIDC `--discovery-url` + `--allowed-clients`/
`--allowed-audience`). See Gotchas for On-Behalf-Of (OBO) — it is **not** exposed declaratively.

**Harness (preview):** a declarative agent = runtime + model + tools + skills + memory, no agent
code. `add harness`, `add tool --harness`, `add skill --harness`, `export harness` (emit a Strands
Python agent under `app/`; then read the generated `EXPORT_NOTES.md`).

**Observability:** `logs` (stream/search runtime logs) · `traces list` / `traces get` · `status` ·
`fetch access` (URLs + access info for deployed resources).

**Evaluation & quality:** `add evaluator` (LLM-as-a-judge) · `add online-eval` (continuous) ·
`run eval` / `run batch-evaluation` / `run recommendation` (optimize prompts & tool descriptions) ·
`evals history` · `view`/`pause`/`resume`/`stop`/`archive` for eval & insights jobs.

**Experiments:** `run ab-test` + `view`/`pause`/`resume`/`stop`/`promote`/`archive ab-test`
(traffic-split on a gateway, promote the winner into `agentcore.json`).

**Config bundles:** versioned runtime config as a separate resource — `add config-bundle`,
`cb versions` / `cb diff` / `cb create-branch`. Scaffold an agent with `--with-config-bundle` to wire it in.

**Policies & guardrails:** Cedar pre/post-call policies — `add policy-engine`, `add policy`
(form-based content filters / prompt-attack / sensitive-info redaction, or raw Cedar).

**Payments (preview):** x402 pay-per-call — `add payment-manager`, `add payment-connector`
(CoinbaseCDP / StripePrivy).

**Datasets:** `add dataset`, `dataset download` / `publish-version` / `remove-version`.

**Other:** `exec` (shell into a deployed container) · `import` (import a runtime/memory/toolkit) ·
`config` (global settings incl. telemetry opt-out: `agentcore config telemetry.enabled false`) ·
`feedback`.

## Gotchas & preview notes

These are non-obvious behaviors that reliably cost time. Check them before deploying or wiring
identity/gateways.

- **Preview vs stable.** Harness, OBO token exchange, and several newer features ship only in the
  **`@aws/agentcore@preview`** line (`1.0.0-preview.*`), **not** stable `0.20.2`. If `add harness`
  etc. are missing, install the preview. The vended CDK also gates harness synthesis on
  `AGENTCORE_PREVIEW=1` — export that env var for `agentcore`/`cdk` calls or the harness silently
  won't deploy. Pin the exact preview version; preview flags/behavior shift between builds — re-run
  `--help` if a command errors.
- **`agentcore deploy` deploys only its own stack.** It targets the `AgentCore-<project>-<target>`
  CloudFormation stack by exact name. Any CDK resources you hand-add in a *separate* stack are
  synthesized but **not** deployed by `agentcore deploy` — deploy those yourself with the project's
  local CDK bin (`./node_modules/.bin/cdk deploy <YourStack>`; `npx cdk` can misbehave in some envs).
- **`aws-targets.json` must have a target** (`[{name,account,region}]`) or the CDK app throws
  `No deployment targets configured`. The default target name is `default`.
- **Region support.** AgentCore is only in certain regions — keep Cognito/downstream/gateway/runtime
  all in the **same** region so OIDC discovery URLs and ARNs resolve.
- **On-Behalf-Of (OBO) is not declarative.** The CLI's credential/harness/gateway config exposes only
  `CLIENT_CREDENTIALS` and `USER_FEDERATION` grant types — **not** `ON_BEHALF_OF_TOKEN_EXCHANGE`.
  To do true OBO you configure the OAuth credential provider's `onBehalfOfTokenExchangeConfig` via the
  raw `aws bedrock-agentcore-control create-oauth2-credential-provider` API, set the gateway target's
  grant to `TOKEN_EXCHANGE` via raw `update-gateway-target` (the `add gateway-target` CLI only sets
  `CLIENT_CREDENTIALS`), and make the exchange call in agent code
  (`get-workload-access-token-for-jwt` → `get-resource-oauth2-token --oauth2-flow ON_BEHALF_OF_TOKEN_EXCHANGE`).
  The managed harness cannot run that call itself, and as of preview.16 the gateway path has IAM gaps —
  prefer a code runtime + tool for OBO.
- **Gateway authorizer type can't be changed in place** (`Authorizer type cannot be updated`).
  Switching `CUSTOM_JWT`↔`AWS_IAM` means **replacing** the gateway (rename it to force a new resource),
  then re-adding the harness tool that referenced it.
- **Cognito tokens for `CUSTOM_JWT`.** Cognito **access** tokens carry `client_id` (no `aud`); **id**
  tokens carry `aud` (no `client_id`). An authorizer requiring both can't be satisfied — configure
  `allowedClients` only and invoke with the **access** token.
- **Gateways log nothing by default.** Enable a CloudWatch log delivery
  (`aws logs put-delivery-source --log-type APPLICATION_LOGS …` → destination → `create-delivery`) to
  see gateway errors. `TRACES` go to X-Ray, not CloudWatch.
- **Bedrock model access.** Some Claude models require submitting the Anthropic use-case form for the
  account before they can be invoked (`Model use case details have not been submitted`). Verify model
  access first, or fall back to an already-enabled model.
- **Inline IAM/console patches on AgentCore-managed resources are wiped by the next `agentcore deploy`**
  — anything that must persist has to come from the config/construct.

## More

- Discover exact flags with `agentcore <command> --help` (authoritative, version-current).
- End-to-end samples: <https://github.com/awslabs/agentcore-samples>.
- A worked, self-contained **OBO token-exchange** example with deeper identity lessons lives in this
  repo at `agentcorecap/docs/agentcore-obo-runbook.md` (if present).
