import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import { CONSTANTS } from '../src/common/configuration/constants';
import { TestUser, api, startApp, stopApp } from './helpers';

before(startApp);
after(stopApp);

test('takes Google sign-ins from both the old project and the new one', async () => {
  const saved = CONSTANTS.GOOGLE_CLIENT_ID;
  CONSTANTS.GOOGLE_CLIENT_ID = 'old-client, new-client';
  const verify = mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
    getPayload: () => ({ sub: 'g-1', email: 'g1@example.com', name: 'Ada' }),
  }));
  const nobody: TestUser = { id: '', token: '' };
  assert.equal((await api(nobody, 'POST', '/auth/google', { idToken: 'x' })).status, 200);
  const [{ audience }] = verify.mock.calls[0].arguments as unknown as [{ audience: string[] }];
  assert.ok(audience.includes('old-client') && audience.includes('new-client'));
  verify.mock.restore();
  CONSTANTS.GOOGLE_CLIENT_ID = saved;
});
