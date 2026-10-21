/**
 * Stands in for @simplewebauthn/server in tests: a "device response" says which challenge it
 * signed, and { forged: true } fails the signature check.
 */

export const ORIGIN = 'https://questconquer-dev.web.app';

let nonce = 0;

export const fakeWebauthn = {
  origins: [ORIGIN],
  generateRegistrationOptions: async opts => ({ challenge: `reg-${++nonce}`, rp: { id: opts.rpID }, excludeCredentials: opts.excludeCredentials }),
  verifyRegistrationResponse: async ({ response, expectedChallenge }) => ({
    verified: response.challenge === expectedChallenge,
    registrationInfo: { credential: { id: response.id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] }, credentialDeviceType: 'singleDevice', credentialBackedUp: false }
  }),
  generateAuthenticationOptions: async opts => ({ challenge: `auth-${++nonce}`, allowCredentials: opts.allowCredentials }),
  verifyAuthenticationResponse: async ({ response, expectedChallenge, credential }) => {
    if (response.forged) throw new Error('Signature verification failed');
    return { verified: response.challenge === expectedChallenge && response.id === credential.id, authenticationInfo: { newCounter: credential.counter + 1 } };
  }
};
