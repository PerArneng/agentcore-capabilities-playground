// OBO Authorization Server (custom OAuth2 / OIDC) — the heart of the OBO demo.
//
// Implements just enough of an OAuth2 authorization server for AgentCore Identity's
// On-Behalf-Of token exchange (RFC 7523 jwt-bearer; also accepts RFC 8693 token-exchange):
//   - GET  /.well-known/openid-configuration   OIDC discovery
//   - GET  /.well-known/jwks.json              public signing key (derived from KMS)
//   - POST /oauth2/token                       jwt-bearer grant -> mints a downstream token
//
// The inbound assertion is the end-user's Cognito JWT. We validate it against Cognito's
// JWKS, then mint a NEW token (signed by our KMS asymmetric key) scoped to the downstream
// resource, carrying the user's `sub` plus an `act` (actor) claim for the agent client.
//
// Zero npm deps: Node's built-in crypto + global fetch + the AWS SDK v3 baked into the
// nodejs20.x managed runtime.

import { KMSClient, SignCommand, GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { createPublicKey, createHash, verify as cryptoVerify } from 'node:crypto';

const REGION = process.env.AWS_REGION;
const KMS_KEY_ID = process.env.KMS_KEY_ID;
const CLIENT_ID = process.env.OBO_CLIENT_ID;
const CLIENT_SECRET_ARN = process.env.OBO_CLIENT_SECRET_ARN; // Secrets Manager secret holding the client_secret
const COGNITO_ISSUER = process.env.COGNITO_ISSUER; // https://cognito-idp.<r>.amazonaws.com/<poolId>
const DOWNSTREAM_AUDIENCE = process.env.DOWNSTREAM_AUDIENCE || 'agentcorecap-downstream';
const ALLOWED_SCOPE = process.env.ALLOWED_SCOPE || 'downstream/read';

const kms = new KMSClient({ region: REGION });
const sm = new SecretsManagerClient({ region: REGION });

let _clientSecret;
async function clientSecret() {
  if (_clientSecret) return _clientSecret;
  const { SecretString } = await sm.send(new GetSecretValueCommand({ SecretId: CLIENT_SECRET_ARN }));
  _clientSecret = SecretString;
  return _clientSecret;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (s) => Buffer.from(s, 'base64url');

// --- KMS-backed signing key (cached per warm container) ---------------------
let _kid;
let _publicJwk;

function kidFor(spkiDer) {
  return createHash('sha256').update(spkiDer).digest('base64url').slice(0, 16);
}

async function getPublicJwk() {
  if (_publicJwk) return { kid: _kid, jwk: _publicJwk };
  const { PublicKey } = await kms.send(new GetPublicKeyCommand({ KeyId: KMS_KEY_ID }));
  const der = Buffer.from(PublicKey);
  const jwk = createPublicKey({ key: der, format: 'der', type: 'spki' }).export({ format: 'jwk' });
  _kid = kidFor(der);
  _publicJwk = { kty: jwk.kty, n: jwk.n, e: jwk.e, use: 'sig', alg: 'RS256', kid: _kid };
  return { kid: _kid, jwk: _publicJwk };
}

async function signJwt(payload) {
  const { kid } = await getPublicJwk();
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const { Signature } = await kms.send(
    new SignCommand({
      KeyId: KMS_KEY_ID,
      Message: Buffer.from(signingInput),
      MessageType: 'RAW',
      SigningAlgorithm: 'RSASSA_PKCS1_V1_5_SHA_256',
    })
  );
  return `${signingInput}.${b64url(Signature)}`;
}

// --- Cognito assertion validation -------------------------------------------
let _cognitoJwks;
async function cognitoKeys() {
  if (_cognitoJwks) return _cognitoJwks;
  const res = await fetch(`${COGNITO_ISSUER}/.well-known/jwks.json`);
  _cognitoJwks = (await res.json()).keys;
  return _cognitoJwks;
}

async function verifyCognitoAssertion(jwt) {
  const [h, p, s] = jwt.split('.');
  if (!h || !p || !s) throw new Error('malformed assertion');
  const header = JSON.parse(fromB64url(h));
  const payload = JSON.parse(fromB64url(p));
  const key = (await cognitoKeys()).find((k) => k.kid === header.kid);
  if (!key) throw new Error('unknown assertion signing key');
  const pub = createPublicKey({ key, format: 'jwk' });
  const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${h}.${p}`), pub, fromB64url(s));
  if (!ok) throw new Error('bad assertion signature');
  if (payload.iss !== COGNITO_ISSUER) throw new Error('wrong issuer');
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) throw new Error('assertion expired');
  return payload;
}

// --- HTTP helpers ------------------------------------------------------------
const json = (status, body) => ({
  statusCode: status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});

function originOf(event) {
  const host = event.headers?.['x-forwarded-host'] || event.headers?.host;
  return `https://${host}`;
}

function parseForm(event) {
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString() : event.body || '';
  return Object.fromEntries(new URLSearchParams(raw));
}

async function checkClientAuth(event, form) {
  const auth = event.headers?.authorization || event.headers?.Authorization || '';
  let id, secret;
  if (auth.startsWith('Basic ')) {
    [id, secret] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
  } else {
    id = form.client_id;
    secret = form.client_secret;
  }
  return id === CLIENT_ID && secret === (await clientSecret());
}

// --- Handler -----------------------------------------------------------------
export const handler = async (event) => {
  const method = event.requestContext?.http?.method || 'GET';
  const path = event.rawPath || '/';
  const issuer = originOf(event);

  try {
    if (method === 'GET' && path.endsWith('/.well-known/openid-configuration')) {
      return json(200, {
        issuer,
        // AgentCore validates that an authorization_endpoint is present even for the
        // jwt-bearer / OBO token-exchange flow (which never redirects a user here).
        authorization_endpoint: `${issuer}/oauth2/authorize`,
        token_endpoint: `${issuer}/oauth2/token`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        grant_types_supported: [
          'urn:ietf:params:oauth:grant-type:jwt-bearer',
          'urn:ietf:params:oauth:grant-type:token-exchange',
        ],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        response_types_supported: ['token'],
        subject_types_supported: ['public'],
        scopes_supported: [ALLOWED_SCOPE],
        id_token_signing_alg_values_supported: ['RS256'],
      });
    }

    if (method === 'GET' && path.endsWith('/.well-known/jwks.json')) {
      const { jwk } = await getPublicJwk();
      return json(200, { keys: [jwk] });
    }

    if (method === 'POST' && path.endsWith('/oauth2/token')) {
      const form = parseForm(event);
      console.log('TOKEN_REQUEST', JSON.stringify({
        grant_type: form.grant_type,
        scope: form.scope,
        has_assertion: !!form.assertion,
        has_subject_token: !!form.subject_token,
        assertion_preview: (form.assertion || form.subject_token || '').slice(0, 20),
      }));
      if (!(await checkClientAuth(event, form))) {
        console.log('TOKEN_RESULT 401 invalid_client');
        return json(401, { error: 'invalid_client' });
      }

      const grant = form.grant_type;
      // jwt-bearer carries the inbound JWT as `assertion`; token-exchange as `subject_token`.
      const assertion =
        grant === 'urn:ietf:params:oauth:grant-type:jwt-bearer'
          ? form.assertion
          : grant === 'urn:ietf:params:oauth:grant-type:token-exchange'
            ? form.subject_token
            : null;
      if (!assertion) return json(400, { error: 'unsupported_grant_type' });

      if (!assertion) {
        console.log('TOKEN_RESULT 400 unsupported_grant_type', grant);
        return json(400, { error: 'unsupported_grant_type', error_description: `grant_type=${grant}` });
      }

      let user;
      try {
        user = await verifyCognitoAssertion(assertion);
      } catch (e) {
        console.log('TOKEN_RESULT 400 invalid_grant', String(e.message || e));
        return json(400, { error: 'invalid_grant', error_description: String(e.message || e) });
      }
      console.log('TOKEN_RESULT 200 sub=' + user.sub);

      const requested = (form.scope || ALLOWED_SCOPE).split(/\s+/).filter(Boolean);
      const granted = requested.includes(ALLOWED_SCOPE) ? ALLOWED_SCOPE : '';
      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({
        iss: issuer,
        sub: user.sub, // the END USER — this is what makes it on-behalf-of
        aud: DOWNSTREAM_AUDIENCE,
        scope: granted,
        act: { sub: CLIENT_ID }, // the actor (agent) — RFC 8693 actor claim
        client_id: CLIENT_ID,
        email: user.email,
        iat: now,
        exp: now + 300,
      });

      return json(200, {
        access_token: token,
        token_type: 'Bearer',
        expires_in: 300,
        scope: granted,
      });
    }

    return json(404, { error: 'not_found', path });
  } catch (err) {
    return json(500, { error: 'server_error', error_description: String(err?.message || err) });
  }
};
