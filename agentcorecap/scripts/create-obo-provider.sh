#!/usr/bin/env bash
# Creates the AgentCore Identity OBO credential provider (CustomOauth2 +
# onBehalfOfTokenExchangeConfig JWT_AUTHORIZATION_GRANT) pointing at our custom
# authorization server. This is configured via the raw bedrock-agentcore-control
# API because the agentcore CLI does not model OBO token exchange declaratively.
#
# Idempotent-ish: deletes any existing provider of the same name first.
#
# Notes learned the hard way:
#   - AgentCore requires an authorization_endpoint even for the jwt-bearer/OBO flow.
#   - AgentCore CACHES the discovery document by URL, so we pass authorizationServerMetadata
#     EXPLICITLY rather than relying on discoveryUrl (avoids stale-cache failures).
#   - Do NOT set tokenEndpointAuthMethods in the metadata; use top-level
#     clientAuthenticationMethod (the former is deprecated and they conflict).
#
# Usage: scripts/create-obo-provider.sh
# Requires: AWS env (set -a && source .env && set +a), the support stack deployed.
set -euo pipefail

PROVIDER_NAME=${PROVIDER_NAME:-agentcorecap-obo}
STACK=${STACK:-AgentCore-agentcorecap-default-Support}
CLIENT_ID=${CLIENT_ID:-agentcorecap-agent}

# Resolve the authz issuer + client secret from the deployed support stack.
out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue|[0]" --output text; }

ISS=$(out AuthzIssuer)
SECRET=$(aws secretsmanager get-secret-value --secret-id agentcorecap/obo-client-secret --query SecretString --output text)

echo "Authz issuer: $ISS"
echo "Deleting any existing provider '$PROVIDER_NAME'..."
aws bedrock-agentcore-control delete-oauth2-credential-provider --name "$PROVIDER_NAME" >/dev/null 2>&1 || true
sleep 3

CONFIG=$(python3 -c "
import json,sys
iss,secret,cid=sys.argv[1],sys.argv[2],sys.argv[3]
print(json.dumps({'customOauth2ProviderConfig':{
 'oauthDiscovery':{'authorizationServerMetadata':{
   'issuer':iss,
   'authorizationEndpoint':iss+'/oauth2/authorize',
   'tokenEndpoint':iss+'/oauth2/token',
   'responseTypes':['token']}},
 'clientId':cid,'clientSecret':secret,
 'clientAuthenticationMethod':'CLIENT_SECRET_BASIC',
 'onBehalfOfTokenExchangeConfig':{'grantType':'JWT_AUTHORIZATION_GRANT'}}}))" "$ISS" "$SECRET" "$CLIENT_ID")

echo "Creating provider '$PROVIDER_NAME'..."
aws bedrock-agentcore-control create-oauth2-credential-provider \
  --name "$PROVIDER_NAME" \
  --credential-provider-vendor CustomOauth2 \
  --oauth2-provider-config-input "$CONFIG" \
  --query '{arn:credentialProviderArn,status:status}'
