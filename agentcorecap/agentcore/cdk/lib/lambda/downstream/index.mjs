// Downstream resource server — the protected API the agent reaches ON BEHALF OF the user.
//
// GET /me/data : validates the bearer OBO token (signed by our authz server's KMS key),
// requires scope `downstream/read`, and returns data scoped to the token's `sub`. It echoes
// the identity claims so the OBO chain is visible end-to-end in the chat answer.
//
// Crucially it REJECTS a raw Cognito token (wrong issuer/aud/scope) — only the exchanged
// OBO token works. That negative control is the proof this is real OBO.

import { KMSClient, GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

const REGION = process.env.AWS_REGION;
const KMS_KEY_ID = process.env.KMS_KEY_ID;
const EXPECTED_ISSUER = process.env.AUTHZ_ISSUER; // authz server origin
const EXPECTED_AUDIENCE = process.env.DOWNSTREAM_AUDIENCE || 'agentcorecap-downstream';
const REQUIRED_SCOPE = process.env.REQUIRED_SCOPE || 'downstream/read';

const kms = new KMSClient({ region: REGION });
const fromB64url = (s) => Buffer.from(s, 'base64url');

let _pub;
async function publicKey() {
  if (_pub) return _pub;
  const { PublicKey } = await kms.send(new GetPublicKeyCommand({ KeyId: KMS_KEY_ID }));
  _pub = createPublicKey({ key: Buffer.from(PublicKey), format: 'der', type: 'spki' });
  return _pub;
}

const json = (status, body) => ({
  statusCode: status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function verifyOboToken(jwt) {
  const [h, p, s] = jwt.split('.');
  if (!h || !p || !s) throw new Error('malformed token');
  const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${h}.${p}`), await publicKey(), fromB64url(s));
  if (!ok) throw new Error('bad signature');
  const claims = JSON.parse(fromB64url(p));
  if (EXPECTED_ISSUER && claims.iss !== EXPECTED_ISSUER) throw new Error('wrong issuer');
  if (claims.aud !== EXPECTED_AUDIENCE) throw new Error('wrong audience');
  if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) throw new Error('token expired');
  const scopes = (claims.scope || '').split(/\s+/).filter(Boolean);
  if (!scopes.includes(REQUIRED_SCOPE)) throw new Error('insufficient_scope');
  return claims;
}

export const handler = async (event) => {
  const path = event.rawPath || '/';
  if (!path.endsWith('/me/data')) return json(404, { error: 'not_found' });

  const auth = event.headers?.authorization || event.headers?.Authorization || '';
  if (!auth.startsWith('Bearer ')) return json(401, { error: 'missing_bearer_token' });

  let claims;
  try {
    claims = await verifyOboToken(auth.slice(7));
  } catch (e) {
    // 401/403 here on a raw Cognito token is the OBO negative-control proof.
    return json(403, { error: 'invalid_token', error_description: String(e.message || e) });
  }

  return json(200, {
    message: `Downstream data returned on behalf of user ${claims.sub}`,
    onBehalfOf: claims.sub,
    actor: claims.act?.sub,
    scope: claims.scope,
    email: claims.email,
    data: [
      { id: 1, item: `private record for ${claims.email || claims.sub}` },
      { id: 2, item: 'OBO token validated: issuer, audience, and scope all checked' },
    ],
  });
};
