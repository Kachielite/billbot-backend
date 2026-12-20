import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { addExpense, addTab, api, db, makeTab, makeUser, pay, startApp, stopApp } from './helpers';
import type { TestUser } from './helpers';

before(startApp);
after(stopApp);

const trio = () => Promise.all([makeUser('Ada'), makeUser('Bayo'), makeUser('Chi')]);
const payGroup = (from: TestUser, to: TestUser, groupId: string, amount: number) =>
  api(from, 'POST', `/groups/${groupId}/settlements`, { toUserId: to.id, amount });
const confirm = (u: TestUser, id: string) => api(u, 'POST', `/settlements/${id}/confirm`);
const balances = async (u: TestUser, groupId: string) =>
  (await api(u, 'GET', `/groups/${groupId}/balances`)).body.balances;
const addToGroup = (u: TestUser, groupId: string, body: Record<string, unknown>) =>
  api(u, 'POST', `/groups/${groupId}/expenses`, body);

describe('one payment for the whole group', () => {
  test('clears what is owed across every month', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    const november = await addTab(groupId, [a, b], 'November');
    await addExpense(a, poolId, 1000);
    await addExpense(a, november, 600);
    const paid = await payGroup(b, a, groupId, 800);
    assert.equal(paid.status, 201);
    assert.equal(paid.body.group_id, groupId);
    assert.equal((await balances(a, groupId))[0].amount, 800, 'counts only once confirmed');
    assert.equal((await confirm(a, paid.body.id)).status, 200);
    assert.deepEqual(await balances(a, groupId), []);
    const { rows } = await db.query(
      'SELECT count(*)::int n FROM expense_splits s JOIN expenses e ON e.id=s.expense_id WHERE e.pool_id = ANY($1) AND NOT s.settled',
      [[poolId, november]],
    );
    assert.equal(rows[0].n, 0);
  });

  test('a part payment leaves the rest, oldest month first', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    const november = await addTab(groupId, [a, b], 'November');
    await addExpense(a, poolId, 1000);
    await addExpense(a, november, 600);
    const paid = await payGroup(b, a, groupId, 600);
    await confirm(a, paid.body.id);
    assert.equal((await balances(a, groupId))[0].amount, 200);
    const october = await api(a, 'GET', `/pools/${poolId}/balances`);
    assert.deepEqual(october.body.balances, []);
  });

  test('months where they owe each other cancel out', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    const november = await addTab(groupId, [a, b], 'November');
    await addExpense(a, poolId, 1000);
    await addExpense(b, november, 400);
    assert.equal((await payGroup(b, a, groupId, 500)).status, 400, 'only 300 is owed overall');
    const paid = await payGroup(b, a, groupId, 300);
    await confirm(a, paid.body.id);
    assert.deepEqual(await balances(b, groupId), []);
  });

  test('a debt that runs through someone else is cleared', async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b, c], 'October');
    const split = (u: TestUser, amount: number) => ({ splits: [{ userId: u.id, amount }] });
    await addExpense(a, poolId, 500, split(b, 500));
    await addExpense(b, poolId, 500, split(c, 500));
    const paid = await payGroup(c, a, groupId, 500);
    assert.equal(paid.status, 201);
    await confirm(a, paid.body.id);
    assert.deepEqual(await balances(a, groupId), []);
  });

  test('refuses double taps, overpaying and outsiders', async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    await addExpense(a, poolId, 1000);
    assert.equal((await payGroup(b, a, groupId, 501)).status, 400);
    assert.equal((await payGroup(c, a, groupId, 100)).status, 403);
    const all = await Promise.all([1, 2, 3].map(() => payGroup(b, a, groupId, 500)));
    assert.equal(all.filter((r) => r.status === 201).length, 1);
  });

  test('the same debt cannot also be paid from a single tab in the old app', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    await addExpense(a, poolId, 1000);
    await payGroup(b, a, groupId, 500);
    assert.equal((await pay(b, a, poolId, 500)).status, 400);
    const other = await makeTab([a, b], 'October');
    await addExpense(a, other.poolId, 1000);
    await pay(b, a, other.poolId, 500);
    assert.equal((await payGroup(b, a, other.groupId, 500)).status, 400);
  });

  test('the group sees all its payments, outsiders see none', async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    await addExpense(a, poolId, 1000);
    await pay(b, a, poolId, 100);
    const whole = await payGroup(b, a, groupId, 200);
    const list = await api(a, 'GET', `/groups/${groupId}/settlements`);
    assert.equal(list.body.length, 2);
    assert.ok(list.body.every((s: { group_id: string }) => s.group_id === groupId));
    assert.equal((await api(c, 'GET', `/groups/${groupId}/settlements`)).status, 403);
    assert.equal((await api(c, 'GET', `/settlements/${whole.body.id}`)).status, 403);
  });

  test('saying no keeps the debt', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], 'October');
    await addExpense(a, poolId, 1000);
    const paid = await payGroup(b, a, groupId, 500);
    const no = await api(a, 'POST', `/settlements/${paid.body.id}/dispute`, { reason: 'Nothing' });
    assert.equal(no.status, 200);
    assert.equal((await balances(a, groupId))[0].amount, 500);
  });
});

describe('adding an expense to a group', () => {
  test('goes into this month’s folder, created when missing with everyone in it', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b, c], 'Trip');
    const first = await addToGroup(a, groupId, { amount: 900, description: 'Light' });
    assert.equal(first.status, 201);
    const second = await addToGroup(b, groupId, { amount: 300 });
    assert.equal(second.body.pool_id, first.body.pool_id);
    const { rows } = await db.query('SELECT name FROM expense_pools WHERE id=$1', [
      first.body.pool_id,
    ]);
    assert.match(rows[0].name, new RegExp(new Date().toLocaleString('en', { month: 'long' })));
    const people = await db.query('SELECT 1 FROM pool_members WHERE pool_id=$1', [
      first.body.pool_id,
    ]);
    assert.equal(people.rowCount, 3);
  });

  test('two people adding at once share one folder', async () => {
    const [a, b] = await trio();
    const { groupId } = await makeTab([a, b], 'Trip');
    const [x, y] = await Promise.all([
      addToGroup(a, groupId, { amount: 100 }),
      addToGroup(b, groupId, { amount: 100 }),
    ]);
    assert.ok(x.body.pool_id);
    assert.equal(x.body.pool_id, y.body.pool_id);
  });

  test('can be recorded for whoever actually paid', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b], 'Trip');
    const res = await addToGroup(b, groupId, { amount: 1000, paidBy: a.id });
    assert.equal(res.body.paid_by, a.id);
    assert.equal(res.body.created_by, b.id);
    const [owed] = await balances(a, groupId);
    assert.equal(owed.from.id, b.id);
    assert.equal(owed.to.id, a.id);
    assert.equal((await addToGroup(b, groupId, { amount: 10, paidBy: c.id })).status, 400);
    assert.equal((await addToGroup(c, groupId, { amount: 10 })).status, 403);
  });
});

describe('changing an expense', () => {
  const edit = (u: TestUser, poolId: string, id: string, body: Record<string, unknown>) =>
    api(u, 'PATCH', `/pools/${poolId}/expenses/${id}`, body);

  test('a new amount is split again', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    const { body: e } = await addExpense(a, poolId, 1000);
    const res = await edit(a, poolId, e.id, { amount: 600, description: 'Fuel' });
    assert.equal(res.status, 200);
    assert.equal(res.body.description, 'Fuel');
    assert.equal((await balances(a, groupId))[0].amount, 300);
  });

  test('a custom split keeps its people', async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b, c]);
    const splits = [a, b].map((u) => ({ userId: u.id, amount: 500 }));
    const { body: e } = await addExpense(a, poolId, 1000, { splits });
    await edit(a, poolId, e.id, { amount: 800 });
    const list = await balances(a, groupId);
    assert.equal(list.length, 1);
    assert.equal(list[0].amount, 400);
  });

  test('the money cannot change once someone has paid towards it', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    const { body: e } = await addExpense(a, poolId, 1000);
    const { body: p } = await pay(b, a, poolId, 100);
    await confirm(a, p.id);
    assert.equal((await edit(a, poolId, e.id, { amount: 600 })).status, 400);
    assert.equal((await edit(a, poolId, e.id, { description: 'Gas' })).status, 200);
  });

  test('only the payer or whoever added it can change or delete it', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b, c]);
    const { body: e } = await addToGroup(b, groupId, { amount: 900, paidBy: a.id });
    assert.equal((await edit(c, e.pool_id, e.id, { amount: 1 })).status, 403);
    assert.equal((await api(c, 'DELETE', `/pools/${e.pool_id}/expenses/${e.id}`)).status, 403);
    assert.equal((await api(b, 'DELETE', `/pools/${e.pool_id}/expenses/${e.id}`)).status, 200);
  });
});

test('a group with payments can be deleted', async () => {
  const [a, b] = await trio();
  const { groupId, poolId } = await makeTab([a, b]);
  await addExpense(a, poolId, 1000);
  await pay(b, a, poolId, 100);
  await payGroup(b, a, groupId, 100);
  assert.equal((await api(a, 'DELETE', `/groups/${groupId}`)).status, 200);
});

describe('people', () => {
  test('a reminder goes only to someone who owes you, once a day', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const remind = (u: TestUser, to: TestUser) =>
      api(u, 'POST', `/groups/${groupId}/reminders/${to.id}`);
    assert.equal((await remind(b, a)).status, 400);
    assert.equal((await remind(a, b)).status, 200);
    assert.equal((await remind(a, b)).status, 400);
    const { body } = await api(b, 'GET', '/notifications');
    const nudge = body.items.find((n: { type: string }) => n.type === 'general');
    assert.match(nudge.body, /500/);
    assert.equal(nudge.metadata.action, 'pay');
  });

  test('nobody is removed while money is still owed', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const remove = () => api(a, 'DELETE', `/groups/${groupId}/members/${b.id}`);
    assert.equal((await remove()).status, 400);
    const { body: p } = await payGroup(b, a, groupId, 500);
    await confirm(a, p.id);
    assert.equal((await remove()).status, 200);
    const left = await db.query('SELECT 1 FROM pool_members WHERE pool_id=$1 AND user_id=$2', [
      poolId,
      b.id,
    ]);
    assert.equal(left.rowCount, 0, 'future bills must not include them');
  });

  test('deleting an account removes the person but keeps the money right', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    assert.equal((await api(a, 'DELETE', '/users/me')).status, 200);
    assert.equal((await api(a, 'GET', '/users/me')).status, 401);
    const { rows } = await db.query('SELECT name, email FROM users WHERE id=$1', [a.id]);
    assert.equal(rows[0].email, null);
    assert.notEqual(rows[0].name, 'Ada');
    assert.equal((await balances(b, groupId))[0].amount, 500);
    const role = await db.query('SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2', [
      groupId,
      b.id,
    ]);
    assert.equal(role.rows[0].role, 'admin', 'someone must still run the group');
  });
});
