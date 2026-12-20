import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { addExpense, addTab, api, db, makeTab, makeUser, pay, startApp, stopApp } from './helpers';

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

  test('opens one account with a group to try, and starts fresh after it is deleted', async () => {
    const first = (await signIn({ email: 'Review@Example.com ', password })).body.data;
    const again = (await signIn({ email, password })).body.data;
    assert.equal(first.user.id, again.user.id);
    const user = { id: first.user.id, token: first.token };
    const groups = (await api(user, 'GET', '/groups')).body.items;
    assert.equal(groups.length, 1);
    const path = `/groups/${groups[0].id}`;
    assert.equal((await api(user, 'GET', `${path}/expenses`)).body.items.length, 5);
    const { balances } = (await api(user, 'GET', `${path}/balances`)).body;
    assert.ok(balances.length > 0, 'there is something to pay');
    assert.equal((await api(user, 'DELETE', '/users/me')).status, 200);
    const fresh = (await signIn({ email, password })).body.data;
    assert.notEqual(fresh.user.id, user.id);
    const { rows } = await db.query('SELECT count(*)::int n FROM users WHERE email=$1', [email]);
    assert.equal(rows[0].n, 1);
  });
});
