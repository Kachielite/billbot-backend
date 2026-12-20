import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monthOfTab, renameTabForMonth } from '../src/common/utils/month-tab';

test('only tabs named after a month count as month tabs', () => {
  assert.equal(monthOfTab('APRIL EXPENSES '), 3);
  assert.equal(monthOfTab('June 2026'), 5);
  assert.equal(monthOfTab('May’s birthday'), null);
  assert.equal(monthOfTab('March to Abuja'), null);
});

test('renaming keeps the style of the original', () => {
  const january = new Date('2027-01-30');
  assert.equal(renameTabForMonth('APRIL EXPENSES ', january), 'JANUARY EXPENSES');
  assert.equal(renameTabForMonth('December 2026 bills', january), 'January 2027 bills');
});
