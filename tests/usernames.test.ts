import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { TestUser, api, db, makeTab, makeUser, startApp, stopApp } from './helpers';

before(startApp);
after(stopApp);

const me = async (u: TestUser) => (await api(u, 'GET', '/users/me')).body;
const pick = (u: TestUser, username: string) => api(u, 'PUT', '/users/me', { username });
const invite = (u: TestUser, groupId: string, username: string) =>
  api(u, 'POST', `/groups/${groupId}/invites`, { username });
const settle = () => new Promise((r) => setTimeout(r, 150));

describe('usernames', () => {
  test('everyone gets one from their first name, and keeps it', async () => {
    const [a, b] = [await makeUser('Zainab Bello'), await makeUser('Zainab Obi')];
    assert.equal((await me(a)).username, 'zainab');
    assert.equal((await me(b)).username, 'zainab2');
    assert.equal((await me(a)).username, 'zainab');
  });

  test('works for names it can’t spell, short names, and two calls at once', async () => {
    const [a, b, c] = [await makeUser('李雷'), await makeUser('Jo'), await makeUser('Zoë Ünal')];
    assert.match((await me(a)).username, /^friend\d*$/);
    assert.match((await me(b)).username, /^[a-z0-9_]{3,20}$/);
    const both = await Promise.all([me(c), me(c)]);
    assert.equal(both[0].username, 'zoe');
    assert.equal(both[1].username, 'zoe');
  });

  test('can be changed, with or without the @ and capitals', async () => {
    const a = await makeUser('Kemi');
    const changed = await pick(a, '@Kemi_O');
    assert.equal(changed.status, 200);
    assert.equal(changed.body.username, 'kemi_o');
    assert.equal((await pick(a, 'kemi_o')).status, 200);
  });

  test('can’t be someone else’s, badly spelled, or ours', async () => {
    const [a, b] = [await makeUser('Tobi'), await makeUser('Femi')];
    await pick(a, 'tobi_a');
    const taken = await pick(b, 'TOBI_A');
    assert.equal(taken.status, 409);
    assert.match(taken.body.message, /taken/);
    for (const bad of ['ab', 'a b c', 'x'.repeat(21), 'ade!', 'support', 'all_even'])
      assert.equal((await pick(b, bad)).status, 400, bad);
  });

  test('goes when the account is deleted', async () => {
    const a = await makeUser('Sade');
    await pick(a, 'sade_x');
    await api(a, 'DELETE', '/users/me');
    assert.equal((await pick(await makeUser('Other'), 'sade_x')).status, 200);
  });
});

describe('inviting by username', () => {
  test('sends an invite they can accept, without giving away their email', async () => {
    const [a, b] = [await makeUser('Ada'), await makeUser('Bola')];
    await pick(b, 'bola_b');
    const { groupId } = await makeTab([a]);
    const sent = await invite(a, groupId, '@Bola_B');
    assert.equal(sent.status, 201);
    const listed = (await api(a, 'GET', `/groups/${groupId}/invites`)).body;
    assert.equal(listed[0].username, 'bola_b');
    assert.equal(listed[0].email, null);
    await settle();
    const { items } = (await api(b, 'GET', '/notifications')).body;
    const notice = items.find((n: { type: string }) => n.type === 'invite.received');
    const joined = await api(b, 'POST', `/groups/join/${notice.metadata.invite_token}`);
    assert.equal(joined.status, 200);
  });

  test('says so when nobody has it, or they are already in', async () => {
    const [a, b] = [await makeUser('Ada'), await makeUser('Bola')];
    await pick(b, 'bola_c');
    const { groupId } = await makeTab([a, b]);
    const nobody = await invite(a, groupId, 'nobody_here');
    assert.equal(nobody.status, 404);
    assert.match(nobody.body.message, /@nobody_here/);
    assert.equal((await invite(a, groupId, 'bola_c')).status, 409);
    assert.equal(
      (await db.query('SELECT 1 FROM invites WHERE group_id = $1', [groupId])).rowCount,
      0,
    );
  });

  test('only by someone running the group', async () => {
    const [a, b, c] = [await makeUser('Ada'), await makeUser('Bola'), await makeUser('Chi')];
    await pick(c, 'chi_c');
    const { groupId } = await makeTab([a, b]);
    assert.equal((await invite(b, groupId, 'chi_c')).status, 403);
  });

  test('a stranger who invites you can be blocked, and isn’t told', async () => {
    const [a, b] = [await makeUser('Ada'), await makeUser('Bola')];
    await pick(b, 'bola_d');
    const { groupId } = await makeTab([a]);
    const block = () => api(b, 'POST', '/safety/blocks', { userId: a.id });
    assert.equal((await block()).status, 404);
    await invite(a, groupId, 'bola_d');
    await settle();
    const first = (await api(b, 'GET', '/notifications')).body.items;
    assert.equal(first[0].metadata.invited_by, a.id);
    assert.equal((await block()).status, 201);
    assert.equal((await invite(a, groupId, 'bola_d')).status, 201);
    await settle();
    assert.equal((await api(b, 'GET', '/notifications')).body.items.length, 1);
  });
});
