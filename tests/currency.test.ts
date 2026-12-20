import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  formatMoney,
  getAllCurrencies,
  getCurrencyById,
  knownCurrency,
} from '../src/common/utils/currency';
import { addExpense, api, db, makeTab, makeUser, startApp, stopApp } from './helpers';

before(startApp);
after(stopApp);

describe('writing money', () => {
  test('naira is whole, with commas, the same as in the app', () => {
    assert.equal(formatMoney('NGN', 9999.99), '₦10,000');
    assert.equal(formatMoney('NGN', '38000.00'), '₦38,000');
    assert.equal(formatMoney('NGN', 0), '₦0');
  });

  test('currencies that use cents show them only when there are some', () => {
    assert.equal(formatMoney('USD', 12.5), '$12.50');
    assert.equal(formatMoney('USD', 1200), '$1,200');
    assert.equal(formatMoney('JPY', 1200), '¥1,200');
    assert.equal(formatMoney('AED', 30), 'AED\u00a030');
  });
});

describe('the list of currencies', () => {
  test('keeps the first four ids, which are saved in older apps', () => {
    assert.deepEqual(
      [1, 2, 3, 4].map((id) => getCurrencyById(id)?.code),
      ['NGN', 'KES', 'GHS', 'ZAR'],
    );
  });

  test('covers the world, with no code, id or symbol used twice', () => {
    const all = getAllCurrencies();
    assert.ok(all.length > 140);
    for (const key of ['id', 'code', 'symbol'] as const) {
      assert.equal(new Set(all.map((c) => c[key])).size, all.length, key);
    }
  });

  test('falls back to dollars when the phone gives nothing useful', () => {
    assert.equal(knownCurrency('gbp'), 'GBP');
    assert.equal(knownCurrency('XYZ'), 'USD');
    assert.equal(knownCurrency(undefined), 'USD');
  });
});

describe('each group has one currency', () => {
  const setMoney = (user: Parameters<typeof api>[0], id: number) =>
    api(user, 'PUT', '/users/me', { currency_id: id });
  const idOf = (code: string) => getAllCurrencies().find((c) => c.code === code)!.id;

  test('groups made before this stay in naira', async () => {
    const ada = await makeUser('Ada');
    const { groupId } = await makeTab([ada]);
    const { body } = await api(ada, 'GET', `/groups/${groupId}`);
    assert.equal(body.currency.code, 'NGN');
    assert.equal(body.balance.currency, '₦');
  });

  test('a new group uses its maker’s currency unless they pick another', async () => {
    const ada = await makeUser('Ada');
    assert.equal((await setMoney(ada, idOf('USD'))).body.currency.symbol, '$');
    const home = await api(ada, 'POST', '/groups', { name: 'Home' });
    assert.equal(home.body.currency.code, 'USD');
    const trip = await api(ada, 'POST', '/groups', { name: 'Trip', currency: 'EUR' });
    assert.equal(trip.body.currency.symbol, '€');
    assert.equal((await api(ada, 'POST', '/groups', { name: 'X', currency: 'XYZ' })).status, 400);
  });

  test('expenses, debts and payments all follow the group, not the person', async () => {
    const [ada, bayo] = await Promise.all([makeUser('Ada'), makeUser('Bayo')]);
    const { groupId, poolId } = await makeTab([ada, bayo]);
    await api(ada, 'PATCH', `/groups/${groupId}`, { currency: 'USD' });
    await setMoney(bayo, idOf('GBP'));
    const expense = await addExpense(ada, poolId, 25, { currency: '₦' });
    assert.equal(expense.body.currency, '$');
    const owed = await api(bayo, 'GET', `/groups/${groupId}/balances`);
    assert.deepEqual([owed.body.balances[0].amount, owed.body.balances[0].currency], [12.5, '$']);
    const pools = await api(bayo, 'GET', `/groups/${groupId}/pools`);
    assert.equal(pools.body.items[0].balance.currency, '$');
    const paid = await api(bayo, 'POST', `/groups/${groupId}/settlements`, {
      toUserId: ada.id,
      amount: 12.5,
    });
    assert.equal(paid.body.currency, '$');
    const { rows } = await db.query('SELECT currency FROM settlements WHERE id=$1', [paid.body.id]);
    assert.equal(rows[0].currency, 'USD');
    const tooMuch = await api(bayo, 'POST', `/groups/${groupId}/settlements`, {
      toUserId: ada.id,
      amount: 5,
    });
    assert.match(tooMuch.body.message, /\$12\.50/);
  });

  test('a group can’t change currency once it has expenses', async () => {
    const ada = await makeUser('Ada');
    const { groupId, poolId } = await makeTab([ada]);
    assert.equal((await api(ada, 'PATCH', `/groups/${groupId}`, { currency: 'KES' })).status, 200);
    await addExpense(ada, poolId, 100);
    const late = await api(ada, 'PATCH', `/groups/${groupId}`, { currency: 'USD' });
    assert.equal(late.status, 400);
    const same = await api(ada, 'PATCH', `/groups/${groupId}`, { currency: 'KES', name: 'Us' });
    assert.equal(same.status, 200, 'saving the same currency is fine');
  });
});
