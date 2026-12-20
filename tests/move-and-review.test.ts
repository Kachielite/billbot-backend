import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  TestUser,
  addExpense,
  addTab,
  api,
  db,
  makeTab,
  makeUser,
  pay,
  startApp,
  stopApp,
} from './helpers';

before(startApp);
after(stopApp);

const trio = () => Promise.all([makeUser('Ada'), makeUser('Bayo'), makeUser('Chi')]);

describe('moving an expense to another folder', () => {
  test('changes the folder and nothing about the money', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'December 2026');
    const trip = await addTab(groupId, [a, b], 'Lagos trip');
    const { body: expense } = await addExpense(a, poolId, 1000);
    const before = (await api(a, 'GET', `/groups/${groupId}/balances`)).body;
    const moved = await api(a, 'PATCH', `/pools/${poolId}/expenses/${expense.id}`, {
      poolId: trip,
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.pool_id, trip);
    assert.deepEqual((await api(a, 'GET', `/groups/${groupId}/balances`)).body, before);
    assert.equal((await api(a, 'GET', `/pools/${poolId}/expenses`)).body.items.length, 0);
    assert.equal((await api(a, 'GET', `/pools/${trip}/expenses`)).body.items.length, 1);
  });

  test('still works after someone has paid towards it', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    const trip = await addTab(groupId, [a, b], 'Trip');
    const { body: expense } = await addExpense(a, poolId, 1000);
    const paid = await api(b, 'POST', `/groups/${groupId}/settlements`, {
      toUserId: a.id,
      amount: 200,
    });
    await api(a, 'POST', `/settlements/${paid.body.id}/confirm`);
    const path = `/pools/${poolId}/expenses/${expense.id}`;
    assert.equal((await api(a, 'PATCH', path, { poolId: trip })).status, 200);
    const left = (await api(a, 'GET', `/groups/${groupId}/balances`)).body.balances;
    assert.equal(left[0].amount, 300);
  });

  test('refuses other groups, missing people and strangers', async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b, c], 'October');
    const { body: expense } = await addExpense(a, poolId, 900);
    const path = `/pools/${poolId}/expenses/${expense.id}`;
    const elsewhere = await makeTab([a, b, c], 'October');
    assert.equal((await api(a, 'PATCH', path, { poolId: elsewhere.poolId })).status, 400);
    const small = await addTab(groupId, [a, b], 'Just us');
    const refused = await api(a, 'PATCH', path, { poolId: small });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /Chi isn’t in that folder/);
    const trip = await addTab(groupId, [a, b, c], 'Trip');
    assert.equal((await api(b, 'PATCH', path, { poolId: trip })).status, 403);
  });

  test('waits for a payment made from the old folder', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    const trip = await addTab(groupId, [a, b], 'Trip');
    const { body: expense } = await addExpense(a, poolId, 1000);
    assert.equal((await pay(b, a, poolId, 500)).status, 201);
    const path = `/pools/${poolId}/expenses/${expense.id}`;
    assert.equal((await api(a, 'PATCH', path, { poolId: trip })).status, 400);
  });
});

describe('sign-in for App Review', () => {
  const nobody = { id: '', token: '' };
  const email = 'review@example.com';
  const password = 'only-for-these-tests';
  const signIn = (body: Record<string, unknown>) => api(nobody, 'POST', '/auth/review', body);

  test('is closed until both settings are there', async () => {
    const { CONSTANTS } = await import('../src/common/configuration/constants');
    CONSTANTS.REVIEW_EMAIL = '';
    CONSTANTS.REVIEW_PASSWORD = '';
    assert.equal((await signIn({ email, password })).status, 404);
    CONSTANTS.REVIEW_EMAIL = email;
    CONSTANTS.REVIEW_PASSWORD = 'short';
    assert.equal((await signIn({ email, password: 'short' })).status, 404);
    CONSTANTS.REVIEW_PASSWORD = password;
  });

  test('refuses a wrong password or email', async () => {
    assert.equal((await signIn({ email, password: 'wrong-password' })).status, 401);
    assert.equal((await signIn({ email: 'a@b.co', password })).status, 401);
  });

  const open = async () => {
    const { user, token } = (await signIn({ email: 'Review@Example.com ', password })).body.data;
    return { id: user.id as string, token: token as string };
  };
  const groupsOf = async (user: TestUser) => (await api(user, 'GET', '/groups')).body.items;

  test('opens one account with plenty to try', async () => {
    const sam = await open();
    assert.equal((await open()).id, sam.id);
    const groups = await groupsOf(sam);
    assert.deepEqual(groups.map((g: { name: string }) => g.name).sort(), [
      'Dinner club',
      'Family',
      'Flatmates',
      'Lisbon trip',
    ]);

    const toSam: Array<{ id: string }> = [];
    const fromSam: unknown[] = [];
    const owed: Record<string, Array<[string, string, number]>> = {};
    for (const group of groups) {
      const path = `/groups/${group.id}`;
      for (const p of (await api(sam, 'GET', `${path}/settlements`)).body) {
        if (p.status !== 'pending_verification') continue;
        if (p.to_user === sam.id) toSam.push(p);
        if (p.from_user === sam.id) fromSam.push(p);
      }
      owed[group.name] = (await api(sam, 'GET', `${path}/balances`)).body.balances.map(
        (b: { from: { name: string }; to: { name: string }; amount: number }) => [
          b.from.name,
          b.to.name,
          b.amount,
        ],
      );
    }
    assert.equal(toSam.length, 2, 'two people wait for Sam to say yes');
    assert.equal(fromSam.length, 1, 'Sam waits for one person');
    assert.deepEqual(owed['Dinner club'], [], 'one group is all even');
    assert.ok(owed.Family.some(([from]) => from === 'Sam'));
    assert.ok(owed.Flatmates.every(([, to]) => to === 'Sam'));
    for (const p of toSam) {
      assert.equal((await api(sam, 'POST', `/settlements/${p.id}/confirm`)).status, 200);
    }
    const { rows: repeating } = await db.query(
      'SELECT next_occurrence_at > now() AS is_next FROM expenses WHERE created_by=$1 AND is_recurring',
      [sam.id],
    );
    assert.deepEqual(repeating, [{ is_next: true }], 'one bill repeats');
    assert.ok((await api(sam, 'GET', '/users/me/activities')).body.items.length > 10);
    const news = (await api(sam, 'GET', '/notifications')).body.items;
    assert.ok(news.length >= 4);

    const { rows } = await db.query(
      `SELECT count(*)::int n FROM expenses e JOIN expense_pools p ON p.id = e.pool_id
       JOIN groups g ON g.id = p.group_id WHERE g.created_by = $1 AND e.created_at > now()`,
      [sam.id],
    );
    assert.equal(rows[0].n, 0, 'nothing is dated in the future');
  });

  test('keeps what was done between sign-ins, and starts fresh after the account is deleted', async () => {
    const sam = await open();
    const trip = (await groupsOf(sam)).find((g: { name: string }) => g.name === 'Lisbon trip');
    assert.equal((await api(sam, 'DELETE', `/groups/${trip.id}`)).status, 200);
    assert.equal((await groupsOf(await open())).length, 3);
    assert.equal((await api(sam, 'DELETE', '/users/me')).status, 200);
    const fresh = await open();
    assert.notEqual(fresh.id, sam.id);
    assert.equal((await groupsOf(fresh)).length, 4);
    const { rows } = await db.query('SELECT count(*)::int n FROM users WHERE email=$1', [email]);
    assert.equal(rows[0].n, 1);
    await api(fresh, 'DELETE', '/users/me');
  });

  test('swaps the first, smaller sample for this one, but never touches a real person’s group', async () => {
    const sam = await makeUser('Sam');
    await db.query('UPDATE users SET email=$1 WHERE id=$2', [email, sam.id]);
    const ada = await makeUser('Ada');
    const { groupId } = await makeTab([sam, ada]);
    const names = async () =>
      (await groupsOf(await open())).map((g: { name: string }) => g.name).sort();
    assert.deepEqual(await names(), ['Family'], 'Ada has an email, so she is real');
    await db.query('UPDATE users SET email=NULL WHERE id=$1', [ada.id]);
    assert.equal((await names()).length, 4);
    const { rows } = await db.query('SELECT 1 FROM groups WHERE id=$1', [groupId]);
    assert.equal(rows.length, 0);
  });
});
