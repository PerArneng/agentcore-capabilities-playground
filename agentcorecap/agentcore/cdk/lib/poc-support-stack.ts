import {
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as path from 'path';
import { Construct } from 'constructs';

const DOWNSTREAM_AUDIENCE = 'agentcorecap-downstream';
const OBO_SCOPE = 'downstream/read';
const OBO_CLIENT_ID = 'agentcorecap-agent';

/**
 * Hand-added support stack for the agentcorecap OBO showcase.
 *
 * This is NOT managed by the AgentCore CLI. `agentcore deploy` only deploys the
 * `AgentCore-<project>-<target>` stack (exact-name pattern match), so this stack
 * is deployed independently with `npx cdk deploy <stackName>`.
 *
 * Phase A contents (this file grows across phases):
 *   - Cognito User Pool + Hosted UI domain + frontend app client (INBOUND login).
 *   - (later) Backend Lambda + Function URL that invokes the deployed harness.
 *
 * The downstream/outbound side is GitHub (via AgentCore Identity USER_FEDERATION),
 * so there is no Cognito resource server / custom scope here — the Cognito token is
 * only used to authenticate the user INTO the agent (the harness CUSTOM_JWT authorizer).
 */
export interface PocSupportStackProps extends StackProps {
  /** Hosted UI domain prefix (must be globally unique within the region). */
  readonly hostedUiDomainPrefix: string;
  /** Local frontend origin used as the Cognito callback/logout URL during dev. */
  readonly localCallbackUrl: string;
}

export class PocSupportStack extends Stack {
  constructor(scope: Construct, id: string, props: PocSupportStackProps) {
    super(scope, id, props);

    // ── Inbound IdP: Cognito user pool ──────────────────────────────────────
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'agentcorecap-users',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      // PoC: allow clean teardown.
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Hosted UI domain (login page).
    userPool.addDomain('HostedUiDomain', {
      cognitoDomain: { domainPrefix: props.hostedUiDomainPrefix },
    });

    // Frontend app client: public SPA, no secret. Implicit + auth-code grants so a
    // static localhost page can complete login without a token-exchange backend.
    const frontendClient = userPool.addClient('FrontendClient', {
      userPoolClientName: 'agentcorecap-frontend',
      generateSecret: false,
      authFlows: { userSrp: true, userPassword: true },
      oAuth: {
        flows: { implicitCodeGrant: true, authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: [props.localCallbackUrl],
        logoutUrls: [props.localCallbackUrl],
      },
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      preventUserExistenceErrors: true,
    });

    // OIDC discovery URL for the harness/gateway CUSTOM_JWT authorizer.
    const discoveryUrl = Fn.join('', [
      'https://cognito-idp.',
      this.region,
      '.amazonaws.com/',
      userPool.userPoolId,
      '/.well-known/openid-configuration',
    ]);

    const hostedUiBaseUrl = Fn.join('', [
      'https://',
      props.hostedUiDomainPrefix,
      '.auth.',
      this.region,
      '.amazoncognito.com',
    ]);

    const cognitoIssuer = Fn.join('', [
      'https://cognito-idp.',
      this.region,
      '.amazonaws.com/',
      userPool.userPoolId,
    ]);

    // ── OBO signing key: KMS asymmetric (RSA-2048, SIGN/VERIFY) ──────────────
    // The authz server signs downstream tokens with kms:Sign; the JWKS endpoint
    // and the downstream resource server derive the public key via kms:GetPublicKey.
    // No private-key material in code or templates.
    const signingKey = new kms.Key(this, 'OboSigningKey', {
      description: 'agentcorecap OBO downstream-token signing key (RS256)',
      keySpec: kms.KeySpec.RSA_2048,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // OBO client credentials (the AgentCore credential provider authenticates to
    // the authz server with these). client_id is fixed; client_secret is generated.
    const oboClientSecret = new secretsmanager.Secret(this, 'OboClientSecret', {
      secretName: 'agentcorecap/obo-client-secret',
      description: 'client_secret the AgentCore OBO credential provider uses at the authz token endpoint',
      generateSecretString: { excludePunctuation: true, passwordLength: 40 },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const lambdaCommon = {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: Duration.seconds(15),
      memorySize: 256,
    };

    // ── OBO authorization server (custom OAuth2/OIDC) ────────────────────────
    const authzFn = new lambda.Function(this, 'AuthzServer', {
      ...lambdaCommon,
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lib', 'lambda', 'authz')),
      environment: {
        KMS_KEY_ID: signingKey.keyId,
        OBO_CLIENT_ID,
        OBO_CLIENT_SECRET_ARN: oboClientSecret.secretArn,
        COGNITO_ISSUER: cognitoIssuer,
        DOWNSTREAM_AUDIENCE,
        ALLOWED_SCOPE: OBO_SCOPE,
      },
    });
    signingKey.grant(authzFn, 'kms:Sign', 'kms:GetPublicKey');
    oboClientSecret.grantRead(authzFn);
    const authzUrl = authzFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    // Function URL is "https://<host>/"; derive a clean issuer "https://<host>".
    // Split on "://" -> ["https", "<host>/"] (index 1), then on "/" -> ["<host>", ""] (index 0).
    const authzOrigin = Fn.select(0, Fn.split('/', Fn.select(1, Fn.split('://', authzUrl.url))));
    const authzIssuer = Fn.join('', ['https://', authzOrigin]);

    // ── Downstream resource server (protected by the OBO token) ──────────────
    const downstreamFn = new lambda.Function(this, 'DownstreamApi', {
      ...lambdaCommon,
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lib', 'lambda', 'downstream')),
      environment: {
        KMS_KEY_ID: signingKey.keyId,
        AUTHZ_ISSUER: authzIssuer,
        DOWNSTREAM_AUDIENCE,
        REQUIRED_SCOPE: OBO_SCOPE,
      },
    });
    signingKey.grant(downstreamFn, 'kms:GetPublicKey');
    const downstreamUrl = downstreamFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    // ── Outputs (captured post-deploy to wire AgentCore resources) ──────────
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'FrontendClientId', { value: frontendClient.userPoolClientId });
    new CfnOutput(this, 'DiscoveryUrl', { value: discoveryUrl });
    new CfnOutput(this, 'HostedUiBaseUrl', { value: hostedUiBaseUrl });
    new CfnOutput(this, 'Region', { value: this.region });
    // Convenience: the Hosted UI login URL for the implicit flow (id+access token).
    new CfnOutput(this, 'LoginUrl', {
      value: Fn.join('', [
        hostedUiBaseUrl,
        '/login?client_id=',
        frontendClient.userPoolClientId,
        '&response_type=token&scope=openid+email+profile&redirect_uri=',
        encodeURIComponent(props.localCallbackUrl),
      ]),
    });

    // OBO infra outputs (captured to configure the AgentCore credential provider).
    new CfnOutput(this, 'AuthzIssuer', { value: authzIssuer });
    new CfnOutput(this, 'AuthzDiscoveryUrl', {
      value: Fn.join('', [authzIssuer, '/.well-known/openid-configuration']),
    });
    new CfnOutput(this, 'AuthzTokenEndpoint', { value: Fn.join('', [authzIssuer, '/oauth2/token']) });
    new CfnOutput(this, 'DownstreamUrl', { value: Fn.join('', [downstreamUrl.url, 'me/data']) });
    new CfnOutput(this, 'OboClientId', { value: OBO_CLIENT_ID });
    new CfnOutput(this, 'OboClientSecretArn', { value: oboClientSecret.secretArn });
    new CfnOutput(this, 'OboScope', { value: OBO_SCOPE });
    new CfnOutput(this, 'DownstreamAudience', { value: DOWNSTREAM_AUDIENCE });
  }
}
