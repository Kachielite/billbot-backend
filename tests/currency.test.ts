import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatMoney } from '../src/common/utils/currency';

test('money in messages is whole naira with commas, the same as in the app', () => {
  assert.equal(formatMoney('NGN', 9999.99), '₦10,000');
  assert.equal(formatMoney('NGN', '38000.00'), '₦38,000');
  assert.equal(formatMoney('NGN', 0), '₦0');
});
