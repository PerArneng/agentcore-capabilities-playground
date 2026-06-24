# AgentCore On-Behalf-Of (OBO) Showcase — Runbook & Lessons

> A self-contained AWS proof-of-concept for **Amazon Bedrock AgentCore Identity
> On-Behalf-Of (OBO) token exchange**, plus everything that went wrong building it.
> Purpose: understand the setup, replicate it from scratch, and avoid the gotchas.

---

## 0. TL;DR / Status

| | |
|---|---|
| **Goal** | An agent that calls a downstream API **as the signed-in user** via `ON_BEHALF_OF_TOKEN_EXCHANGE`, fully in AWS (no external SaaS). |
| ✅ **Proven working** | The OBO exchange itself, end-to-end, via the raw `bedrock-agentcore` API: Cognito user token → workload token → `GetResourceOauth2Token(ON_BEHALF_OF_TOKEN_EXCHANGE)` → custom authz server mints a user-scoped token → downstream returns the user's data. Negative control passes (raw Cognito token is rejected by the downstream). |
| ⚠️ **Blocked** | Doing the same OBO **declaratively through a managed Harness + Gateway**. The gateway reaches the exchange but fails (`"Token exchange failed"`) due to **AgentCore-internal preview gaps** (see Part 4). Not fixable from outside. |
| ➡️ **Recommended for a working agent** | A small **AgentCore Runtime (Strands) agent with an OBO tool** that makes the two proven API calls. The runtime role already has the needed permissions (the gateway role does not). |
| **Verdict** | OBO works on AgentCore. The *zero-code harness+gateway* path is not ready in `preview.16`. |

**Versions pinned (everything below is specific to these — preview behavior changes):**

| Tool | Version |
|---|---|
| `@aws/agentcore` | **`1.0.0-preview.16`** (harness/OBO are NOT in stable `0.20.2`) |
| aws-cli | `2.35.11` |
| aws-cdk (CLI) | `2.1126.0` · aws-cdk-lib `2.260.0` |
| node | `25.6.1` · uv `0.11.14` |
| Region / Account | `us-east-1` / `<ACCOUNT_ID>` |

**How to use this doc:** read **Part 1** for the mental model, follow **Part 2** to rebuild it,
and reach for **Part 3** (gotchas) when a step misbehaves. **Part 4** is the open AWS issue;
**Part 5** is reference material.

---

## Part 1 — Concepts (understand the setup)

### 1.1 The three "act as the user" flows that look alike

The single biggest source of confusion. AgentCore Identity has three different things that all
sound like "on behalf of the user":

| Flow | What it does | Consent? | This project |
|---|---|---|---|
| **OBO token exchange** (`ON_BEHALF_OF_TOKEN_EXCHANGE`) | Exchanges the inbound user JWT *directly* for a downstream-scoped token. RFC 8693 / RFC 7523. | **No** | ✅ This is the goal |
| **USER_FEDERATION** (3LO) | User clicks "Connect", consents at a SaaS (GitHub/Google), AgentCore vaults a token. | One-time | ❌ Different feature |
| **CLIENT_CREDENTIALS** (M2M) | Agent acts as *itself* (a service account). | n/a | ❌ (but it's the gateway's default — a trap) |

> **Gotcha that cost two pivots:** GitHub/Google "login with…" is `USER_FEDERATION`, **not** OBO
> token exchange. And the AgentCore Gateway's *default* outbound auth is `CLIENT_CREDENTIALS`.
> Neither is the token-exchange OBO from the AWS "On-behalf-of token exchange" docs.

### 1.2 The two identity legs

```
        INBOUND (who is the user?)                 OUTBOUND / OBO (act as the user)
        ──────────────────────────                 ────────────────────────────────
  Browser ──login──► COGNITO                  AgentCore Identity ──exchange──► AUTHZ SERVER
            ◄──Cognito JWT──                          ◄──user-scoped token──
                  │                                          │
                  ▼                                          ▼
        authenticates the user                  lets the agent call the DOWNSTREAM API
        INTO the agent (CUSTOM_JWT)              AS that user
```

- **Inbound = Cognito (OIDC).** Its only job: log the user in and issue a JWT the agent's
  `CUSTOM_JWT` authorizer validates. It must be OIDC (a `.well-known/openid-configuration`).
- **Outbound = OBO exchange.** AgentCore Identity takes the inbound user identity and exchanges
  it (no second login) for a token scoped to the **downstream**, via a credential provider that
  points at an **authorization server that supports the jwt-bearer / token-exchange grant**.
- **What links them:** the **workload access token** (`GetWorkloadAccessTokenForJWT`), which
  carries the user's identity from the inbound leg into the outbound exchange.

> **Why a *custom* authorization server?** OBO needs an authz server that implements RFC 7523
> (`urn:ietf:params:oauth:grant-type:jwt-bearer`) or RFC 8693 token-exchange. **Cognito cannot do
> this** — it can be the inbound IdP but not the OBO exchange server. So in a self-contained AWS
> setup you must build a tiny OAuth authz server. (Out-of-box OBO exists only for `MicrosoftOauth2`.)

### 1.3 Component map

| Component | Why it exists |
|---|---|
| **Cognito User Pool** | Inbound login → user JWT. |
| **Custom OAuth authz server** (API-GW-less Lambda + Function URL) | The OBO token issuer: OIDC discovery + JWKS + a jwt-bearer `/token` endpoint. Validates the inbound Cognito JWT and mints a downstream-scoped token signed by a **KMS** key. |
| **Downstream resource API** (Lambda + Function URL) | The protected resource. Validates the minted token (issuer/audience/scope) and returns user-scoped data. Rejects the raw Cognito token — that rejection is the OBO proof. |
| **AgentCore OAuth credential provider** | `CustomOauth2` + `onBehalfOfTokenExchangeConfig`, pointing at the authz server. Created via the **raw control-plane API** (the CLI doesn't model OBO). |
| **AgentCore Runtime / Harness** | The agent. Receives the user JWT (inbound `CUSTOM_JWT`) and drives the OBO call. |
| **AgentCore Gateway** (declarative path only) | Managed MCP front door exposing the downstream as a tool. *Intended* to perform the OBO exchange on its outbound call — but see Part 4. |

### 1.4 Decision log (why the design is what it is)

1. **Downstream: GitHub → self-contained AWS.** GitHub demonstrates `USER_FEDERATION` (consent),
   not the token-exchange OBO we wanted. Self-contained AWS removes external dependencies and
   shows the real feature.
2. **Self-contained ⇒ we must build a custom authz server.** Cognito can't be the OBO exchange
   server; nothing in AWS does jwt-bearer token exchange out of the box. So a small Lambda authz
   server is unavoidable.
3. **Harness vs Runtime+code.** A managed Harness is zero-code but can't run custom logic; the
   OBO exchange call (`GetResourceOauth2Token`) must be made *somewhere*. The declarative
   harness+gateway path *should* do it but is blocked (Part 4), so the reliable path is a small
   **Strands runtime tool**.

---

## Part 2 — Replication runbook (how to build it)

> Conventions: run `set -a && source .env && set +a` first. Region `us-east-1`. The AgentCore
> CLI needs **`AGENTCORE_PREVIEW=1`** in the env for harness features to synthesize.

### Step 0 — Prerequisites
- `npm i -g @aws/agentcore@preview` (confirm `agentcore --version` → `1.0.0-preview.16`).
- `aws sts get-caller-identity` works (SSO); `uv` and `node ≥ 20` installed.
- **Region must be AgentCore-supported.** `us-east-1` is safe. **All resources must live in the
  same region** so OIDC discovery URLs and ARNs resolve.
- `.env` holds `AWS_PROFILE`, `AWS_REGION=us-east-1`, `AWS_DEFAULT_REGION=us-east-1`, `AWS_ACCOUNT_ID`.

### Step 1 — Scaffold (local, free)
```bash
agentcore create --no-agent --project-name agentcorecap --language Python --build CodeZip --output-dir .
```
Then populate `agentcore/aws-targets.json` (the CDK app throws without a target; name it `default`):
```json
[ { "name": "default", "account": "<ACCOUNT_ID>", "region": "us-east-1" } ]
```

### Step 2 — Phase A: custom authz server + downstream (CDK)
This infra is **not** managed by `agentcore deploy` — it lives in a hand-added stack and is
deployed with the local CDK bin.

- Add `agentcore/cdk/lib/poc-support-stack.ts` and instantiate it in `agentcore/cdk/bin/cdk.ts`
  (one line; see Gotcha G3/G7). It provisions:
  - **Cognito**: User Pool, Hosted UI domain (`agentcorecap-obo-<account>`), app client
    (implicit + auth-code, no secret).
  - **KMS** asymmetric key (`RSA_2048`, `SIGN_VERIFY`) — signs downstream tokens; no private keys in code.
  - **Authz Lambda** (`lib/lambda/authz/index.mjs`, Function URL, Node 20, zero deps): serves
    `/.well-known/openid-configuration` (incl. `authorization_endpoint` — see G10), `/.well-known/jwks.json`
    (derived via `kms:GetPublicKey`), and `POST /oauth2/token` implementing the **jwt-bearer** grant
    (validate the Cognito assertion → mint a downstream token via `kms:Sign`).
  - **Downstream Lambda** (`lib/lambda/downstream/index.mjs`, Function URL): validates the token
    (issuer/audience/scope `downstream/read`) and returns `{onBehalfOf, actor, data}`. Rejects raw Cognito tokens.
  - A **Secrets Manager** secret for the OBO client secret.

Build & deploy (note: **use the local cdk bin**, see G4):
```bash
cd agentcore/cdk
npm run build
AGENTCORE_PREVIEW=1 ./node_modules/.bin/cdk bootstrap aws://<ACCOUNT_ID>/us-east-1   # one-time
AGENTCORE_PREVIEW=1 ./node_modules/.bin/cdk deploy AgentCore-agentcorecap-default-Support \
  --require-approval never --outputs-file support-outputs.json
```
**Capture outputs:** `UserPoolId`, `FrontendClientId`, `AuthzIssuer`, `AuthzDiscoveryUrl`,
`AuthzTokenEndpoint`, `DownstreamUrl`, `OboClientId`, `OboClientSecretArn`, `OboScope`,
`DownstreamAudience`.

**Smoke-test the authz server (no AgentCore yet):**
```bash
curl -s "$AUTHZ/.well-known/openid-configuration"   # OIDC metadata incl. authorization_endpoint
curl -s "$AUTHZ/.well-known/jwks.json"              # KMS-derived RSA public key
curl -s -o /dev/null -w "%{http_code}\n" "$DOWNSTREAM/me/data"   # 401 (no token) — good
```

### Step 3 — Phase A.5: OBO credential provider + standalone proof
The CLI does **not** model OBO, so create the provider with the raw control-plane API. Use
**`authorizationServerMetadata` explicitly** (not `discoveryUrl` — see G10). Script:
`scripts/create-obo-provider.sh` (idempotent — deletes then recreates):
```bash
aws bedrock-agentcore-control create-oauth2-credential-provider \
  --name agentcorecap-obo --credential-provider-vendor CustomOauth2 \
  --oauth2-provider-config-input '{ "customOauth2ProviderConfig": {
      "oauthDiscovery": { "authorizationServerMetadata": {
        "issuer": "<AUTHZ_ISSUER>",
        "authorizationEndpoint": "<AUTHZ_ISSUER>/oauth2/authorize",
        "tokenEndpoint": "<AUTHZ_ISSUER>/oauth2/token",
        "responseTypes": ["token"] } },
      "clientId": "agentcorecap-agent", "clientSecret": "<from secret>",
      "clientAuthenticationMethod": "CLIENT_SECRET_BASIC",
      "onBehalfOfTokenExchangeConfig": { "grantType": "JWT_AUTHORIZATION_GRANT" } } }'
```

**Create a test user + a workload identity, then run the proof:**
```bash
aws cognito-idp admin-create-user  --user-pool-id $POOL --username obo-tester@example.com --message-action SUPPRESS --user-attributes Name=email,Value=obo-tester@example.com Name=email_verified,Value=true
aws cognito-idp admin-set-user-password --user-pool-id $POOL --username obo-tester@example.com --password '<TEST_PASSWORD>' --permanent
aws bedrock-agentcore-control create-workload-identity --name agentcorecap-test-workload

IDTOKEN=$(aws cognito-idp initiate-auth --auth-flow USER_PASSWORD_AUTH --client-id $CLIENT \
  --auth-parameters USERNAME=obo-tester@example.com,PASSWORD='<TEST_PASSWORD>' --query 'AuthenticationResult.IdToken' --output text)
WAT=$(aws bedrock-agentcore get-workload-access-token-for-jwt --workload-name agentcorecap-test-workload --user-token "$IDTOKEN" --query workloadAccessToken --output text)
OBO=$(aws bedrock-agentcore get-resource-oauth2-token --resource-credential-provider-name agentcorecap-obo \
  --oauth2-flow ON_BEHALF_OF_TOKEN_EXCHANGE --scopes "downstream/read" --workload-identity-token "$WAT" --query accessToken --output text)
curl -s "$DOWNSTREAM/me/data" -H "Authorization: Bearer $OBO"     # 200 + user-scoped data  ✅
curl -s -o /dev/null -w "%{http_code}\n" "$DOWNSTREAM/me/data" -H "Authorization: Bearer $IDTOKEN"  # 403 ✅ (negative control)
```
**This is the "OBO definitely works" checkpoint.** If this passes, the identity machinery is correct.

### Step 4 — Phase B: harness + gateway (declarative path)
> ⚠️ This path is currently **blocked** (Part 4). Documented for completeness / future retry.

```bash
# credential as a project resource (gets reconfigured to OBO post-deploy)
agentcore add credential --name agentcorecap_obo_cred --type oauth \
  --discovery-url "$AUTHZ_DISCO" --client-id agentcorecap-agent --client-secret "$SECRET" --scopes "downstream/read"
# gateway (NOTE: hyphens only in gateway names; see G-names)
agentcore add gateway --name agentcorecap-gw --protocol-type MCP --authorizer-type CUSTOM_JWT \
  --discovery-url "$COGNITO_DISCO" --allowed-clients "$CLIENT" --allowed-audience "$CLIENT"
# downstream as an OpenAPI target
agentcore add gateway-target --name downstream --gateway agentcorecap-gw --type open-api-schema \
  --schema agentcore/schemas/downstream-openapi.json --outbound-auth oauth --credential-name agentcorecap_obo_cred
# harness (the agent)
agentcore add harness --name agentcorecap_h --model-provider bedrock \
  --model-id us.anthropic.claude-sonnet-4-5-20250929-v1:0 --api-format converse_stream --no-memory \
  --authorizer-type CUSTOM_JWT --discovery-url "$COGNITO_DISCO" --allowed-clients "$CLIENT" \
  --system-prompt "...call getMyData to fetch the signed-in user's records via OBO..."

AGENTCORE_PREVIEW=1 agentcore deploy --target default -y     # creates gateway, target, provider, harness
```
Then the **manual steps the CLI can't express**:
1. Reconfigure the deployed `agentcorecap_obo_cred` provider to OBO mode (rerun the raw create, see G10).
2. Set the gateway-target grant type to OBO (the CLI only sets `CLIENT_CREDENTIALS`, see G18):
   ```bash
   aws bedrock-agentcore-control update-gateway-target --gateway-identifier <gw> --target-id <tid> \
     --name downstream --target-configuration '<same openApiSchema s3 cfg>' \
     --credential-provider-configurations '[{"credentialProviderType":"OAUTH","credentialProvider":{"oauthCredentialProvider":{"providerArn":"<provider arn>","scopes":["downstream/read"],"grantType":"TOKEN_EXCHANGE"}}}]'
   ```
3. Gateway inbound auth must be `AWS_IAM` for the harness to reach it (see G19) — but the
   authorizer type **can't be updated in place**, so the gateway must be **replaced** (rename it, see G20).
4. Add the `agentcore_gateway` tool to the harness (resolves the gateway ARN), redeploy.

### Step 5 — Verify + observability
```bash
ACCESS=$(aws cognito-idp initiate-auth --auth-flow USER_PASSWORD_AUTH --client-id $CLIENT \
  --auth-parameters USERNAME=obo-tester@example.com,PASSWORD='<TEST_PASSWORD>' --query 'AuthenticationResult.AccessToken' --output text)  # NOTE: access token, see G16
AGENTCORE_PREVIEW=1 agentcore invoke --target default --bearer-token "$ACCESS" "Fetch my data records."
```
Enable **gateway logs** (off by default, see G22):
```bash
aws logs create-log-group --log-group-name /agentcorecap/gateway-app-logs
aws logs put-delivery-source --name agentcorecap-gw-src --resource-arn <gw-arn> --log-type APPLICATION_LOGS
aws logs put-delivery-destination --name agentcorecap-gw-dest \
  --delivery-destination-configuration destinationResourceArn=arn:aws:logs:us-east-1:<ACCOUNT_ID>:log-group:/agentcorecap/gateway-app-logs
aws logs create-delivery --delivery-source-name agentcorecap-gw-src --delivery-destination-arn <dest-arn>
```

### Step 6 — (Recommended) the reliable agent: Runtime + OBO tool
Instead of the gateway, give an AgentCore Runtime (Strands) agent a tool that runs the two
**proven** calls from Step 3 (`get_workload_access_token_for_jwt` →
`get_resource_oauth2_token(..., oauth2_flow="ON_BEHALF_OF_TOKEN_EXCHANGE")`) and calls the
downstream. The **runtime** execution role already has `GetWorkloadAccessTokenForJWT` +
`GetResourceOauth2Token` (the gateway role does not — see G21).

---

## Part 3 — Gotchas & lessons (the real value)

> Format: **Symptom → Cause → Fix → Why it bites.** Each tagged for cross-reference.

### Tooling / project setup
- **G1 — Harness/OBO commands don't exist.** *Symptom:* `add harness`, `export`, OBO config missing.
  *Cause:* you're on stable `0.20.2`. *Fix:* `npm i -g @aws/agentcore@preview`. *Bites:* the latest
  npm tag is the OLD stable; harness lives in the `1.0.0-preview` line.
- **G2 — Harness resources don't synthesize.** *Cause:* the vended CDK gates harness on
  `process.env.AGENTCORE_PREVIEW === '1'`. *Fix:* export `AGENTCORE_PREVIEW=1` for every
  `agentcore`/`cdk` call.
- **G3 — `agentcore deploy` ignores your extra CDK stack.** *Cause:* it deploys **only** the
  `AgentCore-<project>-<target>` stack (exact-name `PATTERN_MUST_MATCH`). *Fix:* deploy support
  infra separately: `./node_modules/.bin/cdk deploy AgentCore-agentcorecap-default-Support`.
- **G4 — `npx cdk` produces no output / no stacks.** *Cause:* npx resolution quirk in this env.
  *Fix:* call the local bin directly: `./node_modules/.bin/cdk …`.
- **G5 — CDK bootstrap required.** Asset-bearing stacks need `cdk bootstrap aws://<acct>/<region>` once.
- **G6 — `aws-targets.json` empty → synth throws.** *Fix:* add a target named `default`.
- **G7 — Lambda asset "file not found" at synth.** *Cause:* `tsc` compiles `.ts`→`dist/` but does
  **not** copy `.mjs` Lambda sources. *Fix:* point `Code.fromAsset` at the source tree
  (`path.join(__dirname,'..','..','lib','lambda',…)` from compiled `dist/lib/`).
- **G8 — `Fn::Select cannot select nonexistent value at index 2`.** Parsing a Function URL host
  `https://h/` with `Fn.split('://')` yields `["https","h/"]` (2 elements) → use **index 1**, then
  split on `/` and take index 0.

### Identity / OBO config
- **G9 — Gateway/credential names.** Gateway names allow **alphanumeric + hyphens only** (no
  underscores); harness/credential names allow underscores. Inconsistent — pick per-resource.
- **G10 — OBO provider: discovery caching + missing auth endpoint.** *Symptom:*
  `GetResourceOauth2Token` → `ValidationException: Credential Provider with no Authorization
  Endpoint information`, and editing the live discovery doc doesn't help. *Causes:* (a) AgentCore
  requires an `authorization_endpoint` even for jwt-bearer; (b) it **caches the discovery doc by
  URL**. *Fix:* pass **`authorizationServerMetadata` explicitly** in the provider config (issuer,
  authorizationEndpoint, tokenEndpoint, responseTypes) instead of `discoveryUrl`. Also: **don't**
  set `tokenEndpointAuthMethods` in the metadata — it conflicts with top-level
  `clientAuthenticationMethod` (`…is deprecated. Both cannot be provided together`).
- **G11 — Two grant-type fields, both matter.** The **provider's** `onBehalfOfTokenExchangeConfig.grantType`
  (`JWT_AUTHORIZATION_GRANT` or `TOKEN_EXCHANGE`) controls *how* the exchange is done with your authz
  server. The **gateway-target's** `grantType` controls *whether* the gateway does OBO at all
  (`TOKEN_EXCHANGE`) vs M2M (`CLIENT_CREDENTIALS`). Set both. Your custom authz server should accept
  both `urn:…:grant-type:jwt-bearer` and `urn:…:grant-type:token-exchange`.
- **G12 — OBO is invisible to the declarative CLI.** `add credential` only creates a
  `CustomOauth2` provider with **no** OBO config. You must (re)configure OBO via raw
  `bedrock-agentcore-control create-oauth2-credential-provider`. The CDK reads credential ARNs from
  `deployed-state.json`; re-creating the provider with the **same name** keeps the ARN stable so
  references still resolve.
- **G13 — OBO at runtime is a *two-call* sequence.** You must call
  `get-workload-access-token-for-jwt --user-token <inbound JWT>` **first** to get a user-bound
  workload token, then pass it to `get-resource-oauth2-token --oauth2-flow
  ON_BEHALF_OF_TOKEN_EXCHANGE --workload-identity-token <wat>`. Skipping the first call (or passing
  the wrong token) means no user subject and the exchange fails. *Bites:* the API names don't make
  the ordering obvious.
- **G14 — Sign downstream tokens with a KMS asymmetric key, not stored private keys.** The authz
  Lambda calls `kms:Sign` (`RSASSA_PKCS1_V1_5_SHA_256` → the raw signature *is* a valid JWT `RS256`
  signature) and the JWKS endpoint derives the public JWK from `kms:GetPublicKey`. No key material in
  code/templates, no custom resource. *Bites:* generating/storing RSA keys yourself (or per-Lambda
  ephemeral keys) breaks JWKS consistency across cold starts.
- **G15 — The downstream's *rejection* of the raw Cognito token is the actual OBO proof.** Make the
  downstream validate issuer = your authz server, audience = the downstream, and scope =
  `downstream/read`. A raw Cognito token then fails all three → `403`. Without that negative control
  you can't distinguish OBO from plain token-forwarding.

### Cognito / tokens
- **G16 — Inbound auth rejects your token.** *Symptoms:* with an **ID token** →
  `Claim 'client_id' value mismatch`; with an **access token** → `Bearer token missing required
  audience claim`. *Cause:* Cognito **access** tokens carry `client_id` (no `aud`); **ID** tokens
  carry `aud` (no `client_id`). A `CUSTOM_JWT` authorizer with both `allowedClients` **and**
  `allowedAudience` can't be satisfied by either. *Fix:* configure **`allowedClients` only** and
  invoke with the **access token**. (The access token is also what flows as the OBO subject.)

### Harness / Gateway
- **G17 — The harness can't run your code.** It's a managed, server-side agent (`invoke_harness`);
  its only outward reach is its fixed tool types (`agentcore_gateway`, `remote_mcp`,
  `agentcore_browser`, `agentcore_code_interpreter`, `inline_function`). Token-exchange OBO needs a
  caller that explicitly requests `oauth2Flow=ON_BEHALF_OF_TOKEN_EXCHANGE`, which the harness config
  cannot express — hence the gateway path (or a code runtime).
- **G18 — Gateway calls downstream as itself (M2M), not the user.** *Symptom:* your authz server
  receives `grant_type=client_credentials, has_assertion=false`. *Cause:* `add gateway-target`
  defaults the outbound grant to `CLIENT_CREDENTIALS` and exposes **no** grant-type flag. *Fix:*
  `update-gateway-target … grantType=TOKEN_EXCHANGE` via the raw API (Step 4.2). This was the key
  insight that moved the gateway from M2M to actually attempting OBO.
- **G19 — Harness→gateway `401 Unauthorized`.** *Cause:* the `agentcore_gateway` tool authenticates
  with the harness execution role via **SigV4** (`awsIam`) by default; a `CUSTOM_JWT` gateway rejects
  that. *Fix:* set **gateway inbound auth = `AWS_IAM`** (harness keeps `CUSTOM_JWT` inbound; the user
  identity still propagates via the workload token).
- **G20 — Can't change gateway authorizer in place.** *Symptom:* `update-gateway` →
  `Authorizer type cannot be updated for an existing gateway`. *Fix:* **replace** the gateway —
  rename it in `agentcore.json` (forces a new resource), redeploy, then re-add the harness tool
  (and re-apply the `TOKEN_EXCHANGE` target patch). Drop the harness's gateway tool first so it
  doesn't reference the soon-deleted ARN mid-deploy.
- **G21 — Gateway role missing `GetWorkloadAccessTokenForJWT`.** *Symptom (CloudTrail):* the gateway
  session role gets `AccessDenied` on `bedrock-agentcore:GetWorkloadAccessTokenForJWT`. *Cause:* the
  AgentCore gateway construct grants `GetWorkloadAccessToken` but **not** the `…ForJWT` variant that
  `TOKEN_EXCHANGE` OBO needs. *Partial fix:* an inline policy on the gateway role clears that
  specific denial — **but** a second internal blocker remains in `GetResourceOauth2Token`, and the
  inline policy is **wiped by the next `agentcore deploy`**. This is the core preview defect (Part 4).
  The **runtime** role *does* get `…ForJWT` — which is why the code-runtime path works.

### Observability / diagnosis
- **G22 — Gateways log nothing by default.** *Fix:* set up a **log delivery** (`put-delivery-source
  --log-type APPLICATION_LOGS` → `put-delivery-destination` → `create-delivery`) to a log group.
  Valid log types: `APPLICATION_LOGS`, `TRACES`, `USAGE_LOGS`. **`TRACES` can't go to CloudWatch**
  (X-Ray only — `Invalid destination type`).
- **G23 — `exceptionLevel=DEBUG` doesn't help much.** It makes the gateway return a slightly less
  generic message to the agent, but the APPLICATION_LOGS still only say `"Token exchange failed."` —
  no stack/cause. The real cause was only in CloudTrail.
- **G24 — CloudTrail lag is brutal.** Observed **25–50+ minutes** behind for `bedrock-agentcore`
  events. `GetWorkloadAccessTokenForJWT` is a **management** event (logged); `GetResourceOauth2Token`
  did **not** appear in CloudTrail at all. Plan diagnosis around this — don't trust "no events yet."
  Parse with `--output json` (the `--output text` + big `CloudTrailEvent` blobs parse unreliably).

### Bedrock
- **G25 — Model access form.** `us.anthropic.claude-sonnet-4-6` →
  `Model use case details have not been submitted for this account. Fill out the Anthropic use case
  details form`. *Fix:* either submit the Anthropic use-case form in the Bedrock console, or use a
  model that's already enabled. In this account `us.anthropic.claude-sonnet-4-5-20250929-v1:0` and
  `us.amazon.nova-*` worked; older Claude 3.x inference profiles returned `ResourceNotFound`.

### Process lessons
- **L1 — Prove the hard primitive in isolation first.** The raw-API OBO proof (Step 3) de-risked the
  entire identity stack before any agent wiring. Do the standalone exchange before the gateway.
- **L2 — "Proven via API" ≠ "proven in the agent."** Keep those columns separate in any status report.
- **L3 — When an AI advisor (e.g. Grok) suggests a fix, treat it as a hypothesis and verify against
  logs/tests.** Its `TOKEN_EXCHANGE`-on-the-target tip was correct and load-bearing; its "gateway does
  OBO automatically" and "AWS_IAM can't carry the user identity" claims were confidently wrong.
  Net-positive *because* every claim was checked against evidence.
- **L4 — Inline IAM/console patches on AgentCore-managed resources are temporary** — `agentcore
  deploy` re-syncs them away. Anything that must persist has to come from the construct/config.

---

## Part 4 — The open blocker (for AWS support / future retry)

**Symptom.** With a managed Harness (`CUSTOM_JWT` inbound) → Gateway (`AWS_IAM` inbound) → OpenAPI
target with `grantType=TOKEN_EXCHANGE` pointing at an OBO-configured `CustomOauth2` provider, invoking
the agent as a user reaches the tool call and the gateway attempts the exchange, but fails:
gateway `APPLICATION_LOGS` → `Executing tool … / An error occurred … / Token exchange failed.` The
custom authz server's token endpoint is **never called** — the failure is inside AgentCore Identity,
before any outbound request.

**Evidence (CloudTrail, `GetWorkloadAccessTokenForJWT`):**
- Pre-fix: the **gateway** session role → `AccessDenied` ×3 (missing `…ForJWT`).
- The **runtime** role → `SUCCESS` on every invoke (it has the permission).
- After adding `…ForJWT` to the gateway role + forcing a gateway refresh: the gateway's
  `AccessDenied` events **stop**, but the exchange **still** fails and a **second** blocker remains in
  `GetResourceOauth2Token` (which is not visible in CloudTrail and fails before calling the authz server).

**Conclusion.** The declarative harness+gateway OBO path has **layered preview gaps**: (1) the gateway
execution role lacks `GetWorkloadAccessTokenForJWT`, and (2) a further internal failure in the gateway's
`GetResourceOauth2Token(ON_BEHALF_OF_TOKEN_EXCHANGE)` step. Neither is fixable from outside the service
(an inline role policy is both insufficient and wiped on redeploy). **Ask AWS:** should the gateway
construct grant `…ForJWT`, and what configuration is required for a gateway target's `TOKEN_EXCHANGE`
to succeed against a custom `CustomOauth2` provider?

**Working alternative.** The Runtime + OBO tool path (Part 2, Step 6) avoids all of this — the runtime
role already has the needed permissions and the code calls the exchange directly.

---

## Part 5 — Reference / appendices

### Files in this project
| Path | Purpose |
|---|---|
| `agentcore/cdk/lib/poc-support-stack.ts` | Hand-added stack: Cognito + KMS + authz + downstream Lambdas. |
| `agentcore/cdk/lib/lambda/authz/index.mjs` | Custom OAuth authz server (OIDC discovery, JWKS via KMS, jwt-bearer `/token`). |
| `agentcore/cdk/lib/lambda/downstream/index.mjs` | Downstream resource validator (issuer/audience/scope; echoes `onBehalfOf`). |
| `agentcore/cdk/bin/cdk.ts` | CDK app entry; one hand-added `PocSupportStack` line. |
| `agentcore/schemas/downstream-openapi.json` | OpenAPI subset for the gateway target. |
| `agentcore/agentcore.json` | Project spec (credential, gateway, target, harness). |
| `app/agentcorecap_h/harness.json` | Harness config (model, inbound authorizer, gateway tool). |
| `scripts/create-obo-provider.sh` | Idempotent OBO credential-provider creator (raw API). |

### Resource names used (example deployment)
| Resource | Value |
|---|---|
| Cognito User Pool | `us-east-1_GwVqi5oYi` |
| Frontend app client | `5bu08i7a8r83vln93vu9lk7c7p` |
| Hosted UI domain | `agentcorecap-obo-<ACCOUNT_ID>` |
| Authz server (Function URL) | `https://gojae…lambda-url.us-east-1.on.aws` |
| Downstream (Function URL) | `https://voux…lambda-url.us-east-1.on.aws/me/data` |
| OBO client id / secret | `agentcorecap-agent` / `agentcorecap/obo-client-secret` |
| OBO scope / audience | `downstream/read` / `agentcorecap-downstream` |
| Credential provider(s) | `agentcorecap-obo` (standalone), `agentcorecap_obo_cred` (gateway) |
| Gateway | `agentcorecap-agentcorecap-gw-iam-…` (inbound `AWS_IAM`) |
| Harness / runtime | `agentcorecap_agentcorecap_h-…` / `harness_…` |
| Gateway role | `AgentCore-…-McpGatewayAgentcorecapGwI-…` |
| Test user | `obo-tester@example.com` / `<TEST_PASSWORD>` |
| Stacks | `AgentCore-agentcorecap-default` (managed) + `…-default-Support` (hand-added) |

### Minimal IAM the agent identity needs (the OBO actions)
```
bedrock-agentcore:GetWorkloadAccessTokenForJWT   # convert user JWT → user-bound workload token
bedrock-agentcore:GetResourceOauth2Token         # perform the OBO exchange via the provider
```
on `…:workload-identity-directory/default*` and `…:token-vault/default/oauth2credentialprovider/*`.
The **runtime** role gets `…ForJWT`; the **gateway** role does **not** (G21).

### Teardown
```bash
# AgentCore-managed resources (NOTE: there is no `agentcore destroy`; delete the CFN stack)
aws cloudformation delete-stack --stack-name AgentCore-agentcorecap-default
#   ...or: AGENTCORE_PREVIEW=1 ./node_modules/.bin/cdk destroy AgentCore-agentcorecap-default
# raw-API resources
aws bedrock-agentcore-control delete-oauth2-credential-provider --name agentcorecap-obo
aws bedrock-agentcore-control delete-oauth2-credential-provider --name agentcorecap_obo_cred
aws bedrock-agentcore-control delete-workload-identity --name agentcorecap-test-workload
# support stack + log deliveries
./node_modules/.bin/cdk destroy AgentCore-agentcorecap-default-Support
aws logs delete-delivery --id <id>; aws logs delete-delivery-source --name agentcorecap-gw-src
# Cognito Hosted UI domain + Secrets Manager secret if they linger
```

### Glossary
- **OBO / On-Behalf-Of** — agent acts using the *user's* identity downstream, not its own.
- **Workload identity / workload access token** — AgentCore's representation of a running agent;
  `…ForJWT` mints one that carries the inbound user's identity (the OBO subject).
- **`CUSTOM_JWT` authorizer** — validates inbound JWTs against an OIDC discovery URL + `allowedClients`/`allowedAudience`.
- **jwt-bearer grant (RFC 7523)** — `urn:ietf:params:oauth:grant-type:jwt-bearer`; present the inbound JWT as an assertion to mint a new token.
- **Token exchange (RFC 8693)** — `urn:ietf:params:oauth:grant-type:token-exchange`; exchange a subject token for a downstream-audience token.

---

*Status at time of writing: Phases A + A.5 complete and verified; Phase B (declarative
harness+gateway) blocked on the Part 4 preview defect; the Runtime+tool path is the recommended way
to ship a working OBO agent.*
