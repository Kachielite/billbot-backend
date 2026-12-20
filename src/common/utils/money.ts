/** Differences this small are rounding left over from splitting, not real debt. */
export const ROUNDING_TOLERANCE = 0.05;

/**
 * Splits an amount equally, to the kobo. The payer absorbs the remainder so the
 * shares always add up to the exact total.
 */
export function splitEqually(
  amount: number,
  userIds: string[],
  payerId: string,
): Array<{ userId: string; amount: string }> {
  const total = Math.round(amount * 100);
  const share = Math.floor(total / userIds.length);
  const remainder = total - share * userIds.length;
  const absorber = userIds.includes(payerId) ? payerId : userIds[0];
  return userIds.map((userId) => ({
    userId,
    amount: ((userId === absorber ? share + remainder : share) / 100).toFixed(2),
  }));
}
