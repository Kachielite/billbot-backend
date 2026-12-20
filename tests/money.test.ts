import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { container } from 'tsyringe';
import { addExpense, addTab, api, db, makeTab, makeUser, pay, startApp, stopApp } from './helpers';

before(startApp);
after(stopApp);

const trio = () => Promise.all([makeUser('Ada'), makeUser('Bayo'), makeUser('Chi')]);
const expenseCount = async (poolId: string) =>
  (await db.query('SELECT count(*)::int n FROM expenses WHERE pool_id=$1', [poolId])).rows[0].n;

describe('recording a payment', () => {
  test('works without proof', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const res = await pay(b, a, poolId, 500);
    assert.equal(res.status, 201);
    assert.equal(res.body.proof_url, null);
  });

  test('refuses a repeat while the first is awaiting confirmation', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    await pay(b, a, poolId, 500);
    const again = await pay(b, a, poolId, 500);
    assert.equal(again.status, 400);
    assert.match(again.body.message, /waiting/i);
  });

  test('refuses simultaneous double taps', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const all = await Promise.all([1, 2, 3].map(() => pay(b, a, poolId, 500)));
    assert.equal(all.filter((r) => r.status === 201).length, 1);
  });

  test('refuses more than is owed', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const res = await pay(b, a, poolId, 900);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /500/);
  });

  test('allows the remainder after a partial payment', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    assert.equal((await pay(b, a, poolId, 200)).status, 201);
    assert.equal((await pay(b, a, poolId, 300)).status, 201);
  });
});

describe('confirming a payment', () => {
  test('clears debts two people owe each other once they are even', async () => {
    const [a, b] = await trio();
    const { poolId, groupId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    await addExpense(b, poolId, 400);
    const paid = await pay(b, a, poolId, 300);
    await api(a, 'POST', `/settlements/${paid.body.id}/confirm`);
    const open = await db.query(
      'SELECT 1 FROM expense_splits s JOIN expenses e ON e.id=s.expense_id WHERE e.pool_id=$1 AND NOT s.settled',
      [poolId],
    );
    assert.equal(open.rowCount, 0);
    const tabs = await api(a, 'GET', `/groups/${groupId}/pools`);
    assert.equal(tabs.body.items[0].activity_status, 'settled');
  });

  test('credits the person who was actually paid', async () => {
    const [a, b, c] = await trio();
    const { poolId } = await makeTab([a, b, c]);
    const owes = (amount: number) => ({ splits: [{ userId: c.id, amount }] });
    await addExpense(b, poolId, 50, owes(50));
    await addExpense(a, poolId, 100, owes(100));
    const paid = await pay(c, a, poolId, 100);
    await api(a, 'POST', `/settlements/${paid.body.id}/confirm`);
    const { body } = await api(c, 'GET', `/pools/${poolId}/balances`);
    assert.deepEqual(
      body.balances.map((x: any) => [x.to.id, x.amount]),
      [[b.id, 50]],
    );
  });

  test('counts only once when confirmed twice at the same time', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const paid = await pay(b, a, poolId, 200);
    const res = await Promise.all(
      [1, 2, 3].map(() => api(a, 'POST', `/settlements/${paid.body.id}/confirm`)),
    );
    assert.equal(res.filter((r) => r.status < 300).length, 1);
    const { body } = await api(b, 'GET', `/pools/${poolId}/balances`);
    assert.equal(body.outstanding, 300);
  });
});

describe('tab status', () => {
  test('a tab where everyone is already even is settled, not ongoing', async () => {
    const [a, b] = await trio();
    const { poolId, groupId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    await addExpense(b, poolId, 1000);
    const tabs = await api(a, 'GET', `/groups/${groupId}/pools`);
    assert.equal(tabs.body.items[0].activity_status, 'settled');
    const group = await api(a, 'GET', `/groups/${groupId}`);
    assert.equal(group.body.active_pool_count, 0);
  });

  test('total_paid is what the member really paid', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    await addExpense(a, poolId, 1000);
    const { body } = await api(a, 'GET', `/pools/${poolId}/balances`);
    const me = body.member_summary.find((m: any) => m.user.id === a.id);
    assert.equal(me.total_paid, 1000);
    assert.equal(me.net_balance, 500);
  });
});

describe('adding an expense', () => {
  test('a rejected custom split leaves nothing behind', async () => {
    const [a, b, c] = await trio();
    const { poolId } = await makeTab([a, b]);
    const res = await addExpense(a, poolId, 100, { splits: [{ userId: c.id, amount: 100 }] });
    assert.equal(res.status, 400);
    assert.equal(await expenseCount(poolId), 0);
  });

  test('equal shares add up to the exact total', async () => {
    const [a, b, c] = await trio();
    const { poolId } = await makeTab([a, b, c]);
    const { body } = await addExpense(a, poolId, 100);
    const { rows } = await db.query(
      'SELECT sum(amount) total FROM expense_splits WHERE expense_id=$1',
      [body.id],
    );
    assert.equal(rows[0].total, '100.00');
  });
});

test('outsiders cannot list a group’s expenses', async () => {
  const [a, b, c] = await trio();
  const { poolId, groupId } = await makeTab([a, b]);
  await addExpense(a, poolId, 100);
  assert.equal((await api(c, 'GET', `/groups/${groupId}/expenses`)).status, 403);
  assert.equal((await api(b, 'GET', `/groups/${groupId}/expenses`)).status, 200);
});

describe('recurring bills', () => {
  const due = async (expenseId: string, at: string) =>
    db.query('UPDATE expenses SET next_occurrence_at=$2 WHERE id=$1', [expenseId, at]);
  const run = async () => {
    const { RecurringExpenseScheduler } =
      await import('../src/modules/expenses/expenses.scheduler');
    await container.resolve(RecurringExpenseScheduler).process();
  };
  const copies = async (id: string) =>
    (
      await db.query(
        'SELECT e.id, p.name FROM expenses e JOIN expense_pools p ON p.id=e.pool_id WHERE recurrence_parent_id=$1',
        [id],
      )
    ).rows;
  const monthly = { isRecurring: true, recurrenceFrequency: 'monthly' };

  test('a bill from a month tab goes into the current month’s tab', async () => {
    const [a, b] = await trio();
    const { poolId, groupId } = await makeTab([a, b], 'April Expenses', new Date('2026-04-30'));
    await addTab(groupId, [a, b], 'OCTOBER EXPENSES', new Date('2026-10-18'));
    const { body } = await addExpense(a, poolId, 100, monthly);
    await due(body.id, '2026-10-30T12:00:00Z');
    await run();
    assert.deepEqual(
      (await copies(body.id)).map((c) => c.name),
      ['OCTOBER EXPENSES'],
    );
  });

  test('the month’s tab is created when missing, with the same people', async () => {
    const [a, b] = await trio();
    const { poolId, groupId } = await makeTab([a, b], 'April Expenses', new Date('2026-04-30'));
    const { body } = await addExpense(a, poolId, 100, monthly);
    await due(body.id, '2026-11-30T12:00:00Z');
    await run();
    assert.deepEqual(
      (await copies(body.id)).map((c) => c.name),
      ['November Expenses'],
    );
    const tabs = await api(b, 'GET', `/groups/${groupId}/pools`);
    assert.equal(tabs.body.items.length, 2);
  });

  test('a bill in an ordinary tab stays there', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b], 'Maya’s flat');
    const { body } = await addExpense(a, poolId, 100, monthly);
    await due(body.id, '2026-11-30T12:00:00Z');
    await run();
    assert.deepEqual(
      (await copies(body.id)).map((c) => c.name),
      ['Maya’s flat'],
    );
  });

  test('everyone else is told about the new charge', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    const { body } = await addExpense(a, poolId, 100, monthly);
    await due(body.id, '2026-11-30T12:00:00Z');
    await run();
    const [copy] = await copies(body.id);
    const { rows } = await db.query(
      "SELECT user_id FROM notifications WHERE metadata->>'expense_id'=$1",
      [copy.id],
    );
    assert.deepEqual(
      rows.map((r) => r.user_id),
      [b.id],
    );
  });

  test('a custom split is kept', async () => {
    const [a, b] = await trio();
    const { poolId } = await makeTab([a, b]);
    const { body } = await addExpense(a, poolId, 100, {
      ...monthly,
      splits: [
        { userId: a.id, amount: 30 },
        { userId: b.id, amount: 70 },
      ],
    });
    await due(body.id, '2026-11-30T12:00:00Z');
    await run();
    const [copy] = await copies(body.id);
    const { rows } = await db.query(
      'SELECT owed_by, amount FROM expense_splits WHERE expense_id=$1 ORDER BY amount',
      [copy.id],
    );
    assert.deepEqual(rows, [
      { owed_by: a.id, amount: '30.00' },
      { owed_by: b.id, amount: '70.00' },
    ]);
  });
});
