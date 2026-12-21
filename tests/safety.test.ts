import assert from 'node:assert/strict';
import { after, before, describe, mock, test } from 'node:test';
import appleSignin from 'apple-signin-auth';
import { TestUser, addExpense, api, db, makeTab, makeUser, startApp, stopApp } from './helpers';

before(startApp);
after(stopApp);

const trio = () => Promise.all([makeUser('Ada'), makeUser('Bayo'), makeUser('Chi')]);
const leave = (u: TestUser, groupId: string) =>
  api(u, 'DELETE', `/groups/${groupId}/members/${u.id}`);
const block = (u: TestUser, other: TestUser) =>
  api(u, 'POST', '/safety/blocks', { userId: other.id });
const notices = async (u: TestUser) =>
  (await api(u, 'GET', '/notifications')).body.items as Array<{ type: string }>;
const settle = () => new Promise((r) => setTimeout(r, 150));

describe('leaving a group', () => {
  test('anyone who is even can leave, and their old expenses stay', async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b, c]);
    await addExpense(a, poolId, 900, {
      splits: [
        { userId: a.id, amount: 450 },
        { userId: b.id, amount: 450 },
      ],
    });
    assert.equal((await leave(c, groupId)).status, 200);
    assert.equal((await api(c, 'GET', `/groups/${groupId}`)).status, 403);
    assert.equal((await api(a, 'GET', `/groups/${groupId}/expenses`)).body.items.length, 1);
  });

  test('waits until they are even', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 900);
    const refused = await leave(b, groupId);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /once you’re even/);
  });

  test('hands the group on when the only person running it leaves', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b, c]);
    assert.equal((await leave(a, groupId)).status, 200);
    const { rows } = await db.query(
      "SELECT 1 FROM group_members WHERE group_id=$1 AND role='admin'",
      [groupId],
    );
    assert.equal(rows.length, 1);
  });

  test('the last person deletes it instead', async () => {
    const a = await makeUser('Ada');
    const { groupId } = await makeTab([a]);
    assert.equal((await leave(a, groupId)).status, 400);
  });

  test('stops the bills they were paying', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    const { body } = await addExpense(b, poolId, 900, {
      splits: [{ userId: b.id, amount: 900 }],
      isRecurring: true,
      recurrenceFrequency: 'monthly',
    });
    assert.equal((await leave(b, groupId)).status, 200);
    const { rows } = await db.query('SELECT is_recurring FROM expenses WHERE id=$1', [body.id]);
    assert.equal(rows[0].is_recurring, false);
  });

  test('members still cannot remove each other', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b, c]);
    assert.equal((await api(b, 'DELETE', `/groups/${groupId}/members/${c.id}`)).status, 403);
  });
});

describe('blocking', () => {
  test('can be done, seen and undone', async () => {
    const [a, b] = await trio();
    await makeTab([a, b]);
    assert.equal((await block(a, b)).status, 201);
    assert.equal((await block(a, b)).status, 201);
    assert.deepEqual((await api(a, 'GET', '/safety/blocks')).body, [{ id: b.id, name: 'Bayo' }]);
    assert.deepEqual((await api(b, 'GET', '/safety/blocks')).body, []);
    assert.equal((await api(a, 'DELETE', `/safety/blocks/${b.id}`)).status, 200);
    assert.deepEqual((await api(a, 'GET', '/safety/blocks')).body, []);
  });

  test('only works on people you share a group with, and not yourself', async () => {
    const [a, b] = await trio();
    assert.equal((await block(a, b)).status, 404);
    assert.equal((await block(a, a)).status, 400);
  });

  test('stops their expense alerts and invites, but not payments', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    await block(a, b);
    await addExpense(b, poolId, 900);
    const theirs = await makeTab([b]);
    const email = `${a.id}@example.com`;
    await db.query('UPDATE users SET email=$1 WHERE id=$2', [email, a.id]);
    const invite = await api(b, 'POST', `/groups/${theirs.groupId}/invites`, {
      email,
    });
    assert.equal(invite.status, 201);
    assert.equal((await api(b, 'POST', `/groups/${groupId}/reminders/${a.id}`)).status, 200);
    await settle();
    assert.deepEqual(await notices(a), []);
    await addExpense(a, poolId, 2000);
    await api(b, 'POST', `/groups/${groupId}/settlements`, { toUserId: a.id, amount: 100 });
    await settle();
    assert.deepEqual(
      (await notices(a)).map((n) => n.type),
      ['settlement.submitted'],
    );
  });
});

describe('reporting', () => {
  test('saves the report', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    const { body: expense } = await addExpense(b, poolId, 900, { description: 'Rude words' });
    const sent = await api(a, 'POST', '/safety/reports', {
      groupId,
      userId: b.id,
      expenseId: expense.id,
      reason: 'offensive',
      details: 'Look at the name',
    });
    assert.equal(sent.status, 201);
    const { rows } = await db.query('SELECT * FROM reports WHERE reporter_id=$1', [a.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, b.id);
    assert.equal(rows[0].expense_id, expense.id);
  });

  test('refuses strangers, and people or expenses from elsewhere', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b]);
    const other = await makeTab([b, c]);
    const { body: expense } = await addExpense(c, other.poolId, 50);
    const send = (u: TestUser, body: object) =>
      api(u, 'POST', '/safety/reports', { groupId, reason: 'other', ...body });
    assert.equal((await send(c, { userId: a.id })).status, 403);
    assert.equal((await send(a, { userId: c.id })).status, 404);
    assert.equal((await send(a, { userId: b.id, expenseId: expense.id })).status, 404);
    assert.equal((await send(a, { userId: b.id, reason: 'nonsense' })).status, 400);
  });

  test('an expense left behind by someone who has gone can still be reported', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    const { body: expense } = await addExpense(b, poolId, 900, {
      splits: [{ userId: b.id, amount: 900 }],
    });
    assert.equal((await leave(b, groupId)).status, 200);
    const report = { groupId, userId: b.id, expenseId: expense.id, reason: 'spam' };
    assert.equal((await api(a, 'POST', '/safety/reports', report)).status, 201);
  });

  test('the email it sends is safe to open', async () => {
    const { buildReportEmail } = await import('../src/modules/safety/report-email');
    const html = buildReportEmail([['Details', '<img src=x onerror=alert(1)>']]);
    assert.ok(!html.includes('<img'));
  });
});

describe('deleting an account made with Apple', () => {
  const withKeys = async (on: boolean) => {
    const { CONSTANTS } = await import('../src/common/configuration/constants');
    CONSTANTS.APPLE_TEAM_ID = on ? 'TEAM' : '';
    CONSTANTS.APPLE_KEY_ID = on ? 'KEY' : '';
    CONSTANTS.APPLE_PRIVATE_KEY = on ? Buffer.from('a key').toString('base64') : '';
  };
  const appleUser = async () => {
    const user = await makeUser('Ada');
    await db.query('UPDATE users SET apple_id=$1 WHERE id=$2', [`apple-${user.id}`, user.id]);
    return user;
  };
  const pretend = (sub: string) => {
    mock.method(appleSignin, 'getClientSecret', () => 'secret');
    mock.method(appleSignin, 'getAuthorizationToken', async () => ({
      refresh_token: 'refresh',
      id_token: 'id',
    }));
    mock.method(appleSignin, 'verifyIdToken', async () => ({ sub }));
    return mock.method(appleSignin, 'revokeAuthorizationToken', async () => undefined);
  };
  const isGone = async (u: TestUser) =>
    (await db.query('SELECT apple_id FROM users WHERE id=$1', [u.id])).rows[0].apple_id === null;

  test('disconnects the app from their Apple account', async () => {
    await withKeys(true);
    const user = await appleUser();
    const revoke = pretend(`apple-${user.id}`);
    assert.equal((await api(user, 'GET', '/users/me')).body.asks_apple, true);
    assert.equal((await api(user, 'DELETE', '/users/me', { appleCode: 'code' })).status, 200);
    assert.equal(revoke.mock.calls[0].arguments[0], 'refresh');
    assert.ok(await isGone(user));
    mock.restoreAll();
  });

  test('leaves someone else’s Apple account alone, and still deletes', async () => {
    await withKeys(true);
    const user = await appleUser();
    const revoke = pretend('another-person');
    assert.equal((await api(user, 'DELETE', '/users/me', { appleCode: 'code' })).status, 200);
    assert.equal(revoke.mock.callCount(), 0);
    assert.ok(await isGone(user));
    mock.restoreAll();
  });

  test('still deletes when Apple does not answer', async () => {
    await withKeys(true);
    const user = await appleUser();
    pretend(`apple-${user.id}`);
    mock.method(appleSignin, 'getAuthorizationToken', async () => {
      throw new Error('down');
    });
    assert.equal((await api(user, 'DELETE', '/users/me', { appleCode: 'code' })).status, 200);
    assert.ok(await isGone(user));
    mock.restoreAll();
  });

  test('does not ask for Apple without a key, or for other accounts', async () => {
    await withKeys(false);
    assert.equal((await api(await appleUser(), 'GET', '/users/me')).body.asks_apple, false);
    await withKeys(true);
    const other = await makeUser('Bayo');
    assert.equal((await api(other, 'GET', '/users/me')).body.asks_apple, false);
    assert.equal((await api(other, 'DELETE', '/users/me')).status, 200);
    await withKeys(false);
  });
});
