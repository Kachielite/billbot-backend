import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { TestUser, api, makeTab, makeUser, startApp, stopApp } from './helpers';

before(startApp);
after(stopApp);

const setRole = (u: TestUser, groupId: string, other: TestUser, body: object) =>
  api(u, 'PATCH', `/groups/${groupId}/members/${other.id}/role`, body);

describe('who runs a group', () => {
  test('someone running it can hand the job out and take it back', async () => {
    const [a, b] = await Promise.all([makeUser('Ada'), makeUser('Bayo')]);
    const { groupId } = await makeTab([a, b]);
    assert.equal((await setRole(b, groupId, b, { role: 'admin' })).status, 403);
    assert.equal((await setRole(a, groupId, b, { role: 'admin' })).status, 200);
    assert.equal((await setRole(b, groupId, a, { role: 'member' })).status, 200);
    assert.equal((await setRole(b, groupId, b, { role: 'member' })).status, 403);
  });

  test('only takes roles that exist', async () => {
    const [a, b] = await Promise.all([makeUser('Ada'), makeUser('Bayo')]);
    const { groupId } = await makeTab([a, b]);
    for (const body of [{ role: 'boss' }, {}])
      assert.equal((await setRole(a, groupId, b, body)).status, 400);
  });
});
