import { required } from './deployment';

export interface LoginRequest {
  verifier: string;
  nonce: string;
}
export interface IdentityProvider {
  issuer: string;
  begin(state: string): Promise<LoginRequest & { url: URL }>;
  finish(callback: URL, state: string, login: LoginRequest): Promise<string>;
}

export async function discoverIdentityProvider(origin: string): Promise<IdentityProvider> {
  const oidc = await import('openid-client');
  const issuer = new URL(required('OIDC_ISSUER'));
  const clientId = required('OIDC_CLIENT_ID');
  const secret = required('OIDC_CLIENT_SECRET');
  const config = await oidc.discovery(issuer, clientId, secret, oidc.ClientSecretBasic(secret), {
    execute: [oidc.enableNonRepudiationChecks],
  });
  const redirectUri = new URL('/auth/callback', origin).href;

  return {
    issuer: config.serverMetadata().issuer,
    async begin(state) {
      const verifier = oidc.randomPKCECodeVerifier();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: 'openid',
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      return { verifier, nonce, url };
    },
    async finish(callback, state, login) {
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        pkceCodeVerifier: login.verifier,
        expectedState: state,
        expectedNonce: login.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims?.sub) throw new Error('The identity provider did not return a subject.');
      return claims.sub;
    },
  };
}
