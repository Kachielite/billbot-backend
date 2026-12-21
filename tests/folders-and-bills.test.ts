import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { container } from 'tsyringe';
import {
  addExpense,
  addTab,
  api,
  db,
  makeTab,
  makeUser,
  pay,
  startApp,
  stopApp,
  TestUser,
} from './helpers';

before(startApp);
after(stopApp);

const trio = () => Promise.all([makeUser('Ada'), makeUser('Bayo'), makeUser('Chi')]);
const month = (d: Date) =>
  d.toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const folders = async (u: TestUser, groupId: string) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (await api(u, 'GET', `/groups/${groupId}/pools`)).body.items as any[];

describe('changing a folder', () => {
  test('its maker and whoever runs the group can, nobody else', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b, c]);
    const made = await api(b, 'POST', `/groups/${groupId}/pools`, {
      name: 'Party',
      memberIds: [a.id, b.id, c.id],
    });
    const path = `/pools/${made.body.id}`;
    assert.equal((await api(b, 'PUT', path, { name: 'Big party' })).status, 200);
    assert.equal((await api(a, 'PUT', path, { name: 'Bigger party' })).status, 200);
    assert.equal((await api(c, 'PUT', path, { name: 'No' })).status, 403);
    assert.equal((await api(c, 'DELETE', path)).status, 403);
    const listed = (await folders(a, groupId)).find((f) => f.id === made.body.id);
    assert.equal(listed.name, 'Bigger party');
    assert.equal(listed.created_by, b.id);
    assert.deepEqual([...listed.member_ids].sort(), [a.id, b.id, c.id].sort());
  });

  test('people can be added, and removed unless they share an expense in it', async () => {
    const [a, b, c] = await trio();
    const { groupId } = await makeTab([a, b, c]);
    const trip = await addTab(groupId, [a, b], 'Trip');
    const set = (who: TestUser[]) =>
      api(a, 'PUT', `/pools/${trip}`, { memberIds: who.map((u) => u.id) });
    assert.equal((await set([a, b, c])).status, 200);
    await addExpense(a, trip, 100, {
      splits: [
        { userId: a.id, amount: 50 },
        { userId: b.id, amount: 50 },
      ],
    });
    assert.equal((await set([a, b])).status, 200);
    const refused = await set([a]);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /Bayo/);
    const stranger = await makeUser('Zed');
    assert.equal((await set([a, b, stranger])).status, 400);
    const listed = (await folders(a, groupId)).find((f) => f.id === trip);
    assert.deepEqual([...listed.member_ids].sort(), [a.id, b.id].sort());
  });
});

describe('deleting a folder', () => {
  test('puts its expenses in their month and changes nothing anyone owes', async () => {
    const [a, b] = await trio();
    const { groupId } = await makeTab([a, b], 'Old trip');
    const trip = await addTab(groupId, [a, b], 'Trip');
    const { body: now } = await addExpense(a, trip, 100);
    const { body: old } = await addExpense(b, trip, 60);
    const past = new Date();
    past.setUTCMonth(past.getUTCMonth() - 4, 10);
    await db.query('UPDATE expenses SET created_at=$1 WHERE id=$2', [past, old.id]);
    const owed = (await api(a, 'GET', `/groups/${groupId}/balances`)).body;
    assert.equal((await api(a, 'DELETE', `/pools/${trip}`)).status, 200);
    assert.deepEqual((await api(a, 'GET', `/groups/${groupId}/balances`)).body, owed);
    const left = await folders(a, groupId);
    assert.ok(!left.some((f) => f.id === trip));
    const { body } = await api(a, 'GET', `/groups/${groupId}/expenses`);
    const nameOf = (id: string) =>
      left.find((f) => f.id === body.items.find((e: { id: string }) => e.id === id).pool_id).name;
    assert.equal(nameOf(now.id), month(new Date()));
    assert.equal(nameOf(old.id), month(past));
  });

  test('keeps past payments and the history', async () => {
    const [a, b] = await trio();
    const { groupId } = await makeTab([a, b], 'Old trip');
    const trip = await addTab(groupId, [a, b], 'Trip');
    await addExpense(a, trip, 100);
    const paid = await pay(b, a, trip, 50);
    assert.equal((await api(a, 'DELETE', `/pools/${trip}`)).status, 400);
    assert.equal((await api(a, 'POST', `/settlements/${paid.body.id}/confirm`)).status, 200);
    const count = async () =>
      (await api(a, 'GET', `/users/me/activities?group_id=${groupId}`)).body.items.length;
    const before = await count();
    assert.ok(before > 0);
    assert.equal((await api(a, 'DELETE', `/pools/${trip}`)).status, 200);
    assert.equal((await api(a, 'GET', `/groups/${groupId}/settlements`)).body.length, 1);
    assert.equal(await count(), before);
  });

  test('a month with expenses stays, an empty one can go', async () => {
    const [a, b] = await trio();
    const { groupId, poolId } = await makeTab([a, b], month(new Date()));
    const { body: expense } = await addExpense(a, poolId, 100);
    assert.equal((await api(a, 'DELETE', `/pools/${poolId}`)).status, 400);
    await api(a, 'DELETE', `/pools/${poolId}/expenses/${expense.id}`);
    assert.equal((await api(a, 'DELETE', `/pools/${poolId}`)).status, 200);
    assert.deepEqual(await folders(a, groupId), []);
  });
});

describe('changing a repeating bill', () => {
  const setUp = async () => {
    const [a, b, c] = await trio();
    const { groupId, poolId } = await makeTab([a, b, c], 'Home');
    const { body: bill } = await addExpense(b, poolId, 90, {
      description: 'Rent',
      isRecurring: true,
      recurrenceFrequency: 'monthly',
    });
    const path = `/pools/${poolId}/expenses/${bill.id}`;
    return { a, b, c, groupId, poolId, bill, path };
  };
  const runDue = async (id: string) => {
    await db.query(
      "UPDATE expenses SET next_occurrence_at = now() - interval '1 minute' WHERE id=$1",
      [id],
    );
    const { RecurringExpenseScheduler } =
      await import('../src/modules/expenses/expenses.scheduler');
    await container.resolve(RecurringExpenseScheduler).process();
    const { rows } = await db.query('SELECT * FROM expenses WHERE recurrence_parent_id=$1', [id]);
    return rows;
  };

  test('counts from the next one, even after someone has paid', async () => {
    const { a, b, c, poolId, bill, path } = await setUp();
    const paid = await pay(c, b, poolId, 30);
    await api(b, 'POST', `/settlements/${paid.body.id}/confirm`);
    const changed = await api(b, 'PATCH', `${path}/recurrence`, {
      amount: 200,
      paidBy: a.id,
      description: 'New rent',
      splits: [
        { userId: a.id, amount: 150 },
        { userId: c.id, amount: 50 },
      ],
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.amount, '90.00');
    assert.equal(changed.body.next_bill.amount, '200.00');
    assert.equal(changed.body.next_bill.paid_by, a.id);
    const [made] = await runDue(bill.id);
    assert.equal(made.amount, '200.00');
    assert.equal(made.paid_by, a.id);
    assert.equal(made.description, 'New rent');
    const { rows } = await db.query(
      'SELECT owed_by, amount FROM expense_splits WHERE expense_id=$1 ORDER BY amount',
      [made.id],
    );
    assert.deepEqual(rows, [
      { owed_by: c.id, amount: '50.00' },
      { owed_by: a.id, amount: '150.00' },
    ]);
  });

  test('how often and the end date can change', async () => {
    const { b, bill, path } = await setUp();
    const weekly = await api(b, 'PATCH', `${path}/recurrence`, { frequency: 'weekly' });
    const days = (Date.parse(weekly.body.next_occurrence_at) - Date.parse(bill.created_at)) / 864e5;
    assert.ok(Math.abs(days - 7) < 0.1);
    const end = new Date(Date.now() + 60 * 864e5).toISOString();
    const ended = await api(b, 'PATCH', `${path}/recurrence`, { endDate: end });
    assert.equal(ended.body.recurrence_end_date, end);
    assert.equal(ended.body.next_occurrence_at, weekly.body.next_occurrence_at);
    const early = new Date(Date.now() + 864e5).toISOString();
    assert.equal((await api(b, 'PATCH', `${path}/recurrence`, { endDate: early })).status, 400);
    const forever = await api(b, 'PATCH', `${path}/recurrence`, { endDate: null });
    assert.equal(forever.body.recurrence_end_date, null);
  });

  test('a new amount alone is shared the way it was', async () => {
    const { b, bill, path } = await setUp();
    await api(b, 'PATCH', `${path}/recurrence`, { amount: 120 });
    const [made] = await runDue(bill.id);
    const { rows } = await db.query('SELECT amount FROM expense_splits WHERE expense_id=$1', [
      made.id,
    ]);
    assert.deepEqual(
      rows.map((r) => r.amount),
      ['40.00', '40.00', '40.00'],
    );
  });

  test('whoever runs the group can change or stop it, other members cannot', async () => {
    const { a, c, path } = await setUp();
    assert.equal((await api(c, 'PATCH', `${path}/recurrence`, { amount: 5 })).status, 403);
    assert.equal((await api(c, 'DELETE', `${path}/recurrence`)).status, 403);
    assert.equal((await api(a, 'PATCH', `${path}/recurrence`, { amount: 100 })).status, 200);
    assert.equal((await api(a, 'DELETE', `${path}/recurrence`)).status, 200);
    assert.equal((await api(a, 'PATCH', `${path}/recurrence`, { amount: 5 })).status, 400);
  });

  test('is not added from an old copy if it was stopped a moment before', async () => {
    const { b, bill, path } = await setUp();
    await db.query('UPDATE expenses SET next_occurrence_at = now() WHERE id=$1', [bill.id]);
    const { RecurringExpenseScheduler } =
      await import('../src/modules/expenses/expenses.scheduler');
    const scheduler = container.resolve(RecurringExpenseScheduler);
    const { rows } = await db.query('SELECT * FROM expenses WHERE id=$1', [bill.id]);
    const old = {
      id: bill.id,
      poolId: rows[0].pool_id,
      amount: rows[0].amount,
      paidBy: rows[0].paid_by,
      currency: rows[0].currency,
      createdAt: rows[0].created_at,
      recurrenceFrequency: 'monthly',
      nextOccurrenceAt: rows[0].next_occurrence_at,
    };
    await api(b, 'DELETE', `${path}/recurrence`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await assert.rejects((scheduler as any).createInstance(old), /changed a moment ago/);
    const made = await db.query('SELECT 1 FROM expenses WHERE recurrence_parent_id=$1', [bill.id]);
    assert.equal(made.rows.length, 0);
  });

  test('refuses a split that does not add up, or someone from outside', async () => {
    const { a, b, path } = await setUp();
    const send = (body: object) => api(b, 'PATCH', `${path}/recurrence`, { ...body });
    assert.equal((await send({ amount: 100, splits: [{ userId: a.id, amount: 90 }] })).status, 400);
    const stranger = await makeUser('Zed');
    assert.equal((await send({ paidBy: stranger.id })).status, 400);
  });
});
