import { inject, injectable } from 'tsyringe';
import { eq, and, lte, gte, gt, or, isNull, ne, sql, inArray, desc, SQL } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import Database from '@/common/lib/database';
import { ExpenseSchema, ExpenseSplitSchema } from './expenses.schema';
import { ExpensePoolSchema, PoolMemberSchema } from '@/modules/pools/pools.schema';
import { IExpense, IExpenseFilter, IExpenseSplit } from './expenses.interface';
import { ROUNDING_TOLERANCE } from '@/common/utils/money';

export interface IExpenseSplitWithCreditor extends IExpenseSplit {
  paidBy: string | null;
}

/** Where money is being worked out: one tab, or every tab in a group together. */
export type MoneyScope = { poolId: string } | { groupId: string };

type NewExpense = Parameters<IExpenseRepository['create']>[0];

export interface IExpenseRepository {
  /** Saves an expense with everyone's share. The payer's own share starts settled. */
  createWithShares(
    data: NewExpense,
    shares: Array<{ userId: string; amount: string }>,
  ): Promise<IExpense>;
  create(data: {
    id: string;
    poolId: string;
    paidBy: string;
    createdBy?: string | null;
    amount: string;
    currency: string;
    description?: string | null;
    categoryId?: string | null;
    receiptUrl?: string | null;
    isRecurring?: boolean;
    recurrenceFrequency?: string | null;
    recurrenceEndDate?: Date | null;
    recurrenceParentId?: string | null;
    nextOccurrenceAt?: Date | null;
    createdAt?: Date;
  }): Promise<IExpense>;
  update(
    id: string,
    data: Partial<Pick<IExpense, 'amount' | 'description' | 'categoryId' | 'paidBy' | 'poolId'>>,
  ): Promise<IExpense>;
  /** Throws away everyone's share and saves new ones. */
  replaceShares(
    expenseId: string,
    paidBy: string,
    shares: Array<{ userId: string; amount: string }>,
  ): Promise<void>;
  hasPaymentsWaiting(groupId: string, poolId?: string): Promise<boolean>;
  findById(id: string): Promise<IExpense | null>;
  findByPool(
    poolId: string,
    limit: number,
    offset: number,
    filter?: IExpenseFilter,
  ): Promise<{ expenses: IExpense[]; total: number }>;
  getActivityStatusByPools(
    poolIds: string[],
  ): Promise<Map<string, 'empty' | 'ongoing' | 'settled'>>;
  delete(id: string): Promise<void>;
  createSplit(data: {
    id: string;
    expenseId: string;
    owedBy: string;
    amount: string;
    settled?: boolean;
    settledAt?: Date | null;
  }): Promise<IExpenseSplit>;
  getSplitsByExpense(expenseId: string): Promise<IExpenseSplit[]>;
  getSplitsByExpenseIds(expenseIds: string[]): Promise<IExpenseSplit[]>;
  getSplitsByPool(poolId: string): Promise<IExpenseSplit[]>;
  markSplitSettled(splitId: string): Promise<void>;
  /** What each person is owed (positive) or owes (negative) overall. */
  getNetBalances(scope: MoneyScope): Promise<Map<string, number>>;
  settleAllSplits(scope: MoneyScope): Promise<void>;
  partiallySettleSplit(splitId: string, amount: number): Promise<void>;
  getUnsettledObligationSplits(
    scope: MoneyScope,
    owedBy: string,
  ): Promise<IExpenseSplitWithCreditor[]>;
  getDueRecurring(): Promise<IExpense[]>;
  updateRecurring(
    id: string,
    data: Partial<
      Pick<
        IExpense,
        | 'nextOccurrenceAt'
        | 'isRecurring'
        | 'recurrenceFrequency'
        | 'recurrenceEndDate'
        | 'nextBill'
      >
    >,
  ): Promise<void>;
  /** Nobody is left to pay for these once the person goes. */
  stopBillsPaidBy(userId: string, groupId: string): Promise<void>;
  /** Every expense in a folder, with only what's needed to move it. */
  datesInPool(poolId: string): Promise<Array<{ id: string; createdAt: Date }>>;
  /** People who paid for or share something in a folder. */
  peopleInPool(poolId: string): Promise<string[]>;
  findUpcomingRecurringForUser(
    userId: string,
    limit: number,
    offset: number,
  ): Promise<{ expenses: IExpense[]; total: number }>;
  findByGroup(
    groupId: string,
    limit: number,
    offset: number,
    filter?: IExpenseFilter,
  ): Promise<{ expenses: IExpense[]; total: number }>;
  findAllByPool(poolId: string): Promise<IExpense[]>;
  findAllByGroup(groupId: string): Promise<IExpense[]>;
  getSplitsByGroup(groupId: string): Promise<IExpenseSplit[]>;
  getOwedByUserPerCounterparty(userId: string): Promise<Map<string, number>>;
  getOwedToUserPerCounterparty(userId: string): Promise<Map<string, number>>;
  getGroupBalancesForUser(
    userId: string,
    groupIds: string[],
  ): Promise<Map<string, { totalOwed: number; totalOwedToMe: number }>>;
  getExpenseCountByPools(poolIds: string[]): Promise<Map<string, number>>;
  getPoolBalancesForUser(
    userId: string,
    poolIds: string[],
  ): Promise<Map<string, { totalOwed: number; totalOwedToMe: number }>>;
  getPoolStats(
    poolId: string,
  ): Promise<{ total_amount: number; amount_collected: number; outstanding: number }>;
  getTotalSpendByGroup(groupId: string): Promise<number>;
}

/**
 * SQL condition: does anyone in this tab still owe money overall?
 * Debts that cancel out (A owes B 100, B owes A 100) do not count.
 */
export function poolHasDebts(poolId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM (
      SELECT e.paid_by AS person, s.amount_remaining AS amount
      FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
      WHERE e.pool_id = ${poolId} AND NOT s.settled AND s.owed_by <> e.paid_by
      UNION ALL
      SELECT s.owed_by, -s.amount_remaining
      FROM expenses e JOIN expense_splits s ON s.expense_id = e.id
      WHERE e.pool_id = ${poolId} AND NOT s.settled AND s.owed_by <> e.paid_by
    ) debts
    GROUP BY person
    HAVING ABS(SUM(amount)) > ${sql.raw(String(ROUNDING_TOLERANCE))}
  )`;
}

function inScope(scope: MoneyScope): SQL {
  return 'poolId' in scope
    ? eq(ExpenseSchema.poolId, scope.poolId)
    : sql`${ExpenseSchema.poolId} IN (SELECT id FROM expense_pools WHERE group_id = ${scope.groupId})`;
}

@injectable()
class ExpenseRepositoryImpl implements IExpenseRepository {
  constructor(@inject(Database) private db: Database) {}

  async create(data: {
    id: string;
    poolId: string;
    paidBy: string;
    createdBy?: string | null;
    amount: string;
    currency: string;
    description?: string | null;
    categoryId?: string | null;
    receiptUrl?: string | null;
    isRecurring?: boolean;
    recurrenceFrequency?: string | null;
    recurrenceEndDate?: Date | null;
    recurrenceParentId?: string | null;
    nextOccurrenceAt?: Date | null;
    createdAt?: Date;
  }): Promise<IExpense> {
    const [row] = await this.db.client.insert(ExpenseSchema).values(data).returning();
    return row as unknown as IExpense;
  }

  async createWithShares(
    data: NewExpense,
    shares: Array<{ userId: string; amount: string }>,
  ): Promise<IExpense> {
    return this.db.transaction(async () => {
      const expense = await this.create(data);
      await this.saveShares(expense.id, data.paidBy, shares);
      return expense;
    });
  }

  private async saveShares(
    expenseId: string,
    paidBy: string,
    shares: Array<{ userId: string; amount: string }>,
  ): Promise<void> {
    for (const { userId, amount } of shares) {
      const isPayer = userId === paidBy;
      await this.createSplit({
        id: uuidv4(),
        expenseId,
        owedBy: userId,
        amount,
        settled: isPayer,
        settledAt: isPayer ? new Date() : null,
      });
    }
  }

  async replaceShares(
    expenseId: string,
    paidBy: string,
    shares: Array<{ userId: string; amount: string }>,
  ): Promise<void> {
    await this.db.client
      .delete(ExpenseSplitSchema)
      .where(eq(ExpenseSplitSchema.expenseId, expenseId));
    await this.saveShares(expenseId, paidBy, shares);
  }

  async update(
    id: string,
    data: Partial<Pick<IExpense, 'amount' | 'description' | 'categoryId' | 'paidBy' | 'poolId'>>,
  ): Promise<IExpense> {
    const [row] = await this.db.client
      .update(ExpenseSchema)
      .set(data)
      .where(eq(ExpenseSchema.id, id))
      .returning();
    return row as unknown as IExpense;
  }

  async hasPaymentsWaiting(groupId: string, poolId?: string): Promise<boolean> {
    const { rows } = await this.db.client.execute(
      sql`SELECT 1 FROM settlements WHERE group_id = ${groupId} AND status = 'pending_verification'
        ${poolId ? sql`AND pool_id = ${poolId}` : sql``} LIMIT 1`,
    );
    return rows.length > 0;
  }

  async findById(id: string): Promise<IExpense | null> {
    const rows = await this.db.client
      .select()
      .from(ExpenseSchema)
      .where(eq(ExpenseSchema.id, id))
      .limit(1);
    return (rows[0] as unknown as IExpense) ?? null;
  }

  async findByPool(
    poolId: string,
    limit: number,
    offset: number,
    filter?: IExpenseFilter,
  ): Promise<{ expenses: IExpense[]; total: number }> {
    const conditions = this.buildExpenseConditions(eq(ExpenseSchema.poolId, poolId), filter);

    const [countRow] = await this.db.client
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(ExpenseSchema)
      .where(conditions);

    const rows = await this.db.client
      .select()
      .from(ExpenseSchema)
      .where(conditions)
      .orderBy(desc(ExpenseSchema.createdAt))
      .limit(limit)
      .offset(offset);

    return { expenses: rows as unknown as IExpense[], total: countRow?.total ?? 0 };
  }

  async getActivityStatusByPools(
    poolIds: string[],
  ): Promise<Map<string, 'empty' | 'ongoing' | 'settled'>> {
    if (poolIds.length === 0) return new Map();

    const rows = await this.db.client
      .select({
        poolId: ExpensePoolSchema.id,
        hasExpenses: sql<number>`COUNT(DISTINCT ${ExpenseSchema.id})::int`,
        hasDebts: sql<boolean>`${poolHasDebts(sql`${ExpensePoolSchema.id}`)}`,
      })
      .from(ExpensePoolSchema)
      .leftJoin(ExpenseSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .where(inArray(ExpensePoolSchema.id, poolIds))
      .groupBy(ExpensePoolSchema.id);

    const map = new Map<string, 'empty' | 'ongoing' | 'settled'>();
    for (const r of rows) {
      const status = r.hasExpenses === 0 ? 'empty' : r.hasDebts ? 'ongoing' : 'settled';
      map.set(r.poolId, status);
    }
    return map;
  }

  async delete(id: string): Promise<void> {
    await this.db.client.delete(ExpenseSchema).where(eq(ExpenseSchema.id, id));
  }

  async createSplit(data: {
    id: string;
    expenseId: string;
    owedBy: string;
    amount: string;
    settled?: boolean;
    settledAt?: Date | null;
  }): Promise<IExpenseSplit> {
    const isSettled = data.settled ?? false;
    const [row] = await this.db.client
      .insert(ExpenseSplitSchema)
      .values({
        ...data,
        amountSettled: isSettled ? data.amount : '0',
        amountRemaining: isSettled ? '0' : data.amount,
      })
      .returning();
    return row as unknown as IExpenseSplit;
  }

  async getSplitsByExpense(expenseId: string): Promise<IExpenseSplit[]> {
    const rows = await this.db.client
      .select()
      .from(ExpenseSplitSchema)
      .where(eq(ExpenseSplitSchema.expenseId, expenseId));
    return rows as unknown as IExpenseSplit[];
  }

  async getSplitsByExpenseIds(expenseIds: string[]): Promise<IExpenseSplit[]> {
    if (expenseIds.length === 0) return [];
    const rows = await this.db.client
      .select()
      .from(ExpenseSplitSchema)
      .where(inArray(ExpenseSplitSchema.expenseId, expenseIds));
    return rows as unknown as IExpenseSplit[];
  }

  async getSplitsByPool(poolId: string): Promise<IExpenseSplit[]> {
    const rows = await this.db.client
      .select({ split: ExpenseSplitSchema })
      .from(ExpenseSplitSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(eq(ExpenseSchema.poolId, poolId));
    return rows.map((r) => r.split) as unknown as IExpenseSplit[];
  }

  async markSplitSettled(splitId: string): Promise<void> {
    const now = new Date();
    // Read current amount so we can set amount_settled = amount, amount_remaining = 0
    const [split] = await this.db.client
      .select({ amount: ExpenseSplitSchema.amount })
      .from(ExpenseSplitSchema)
      .where(eq(ExpenseSplitSchema.id, splitId))
      .limit(1);
    if (!split) return;
    await this.db.client
      .update(ExpenseSplitSchema)
      .set({ settled: true, settledAt: now, amountSettled: split.amount, amountRemaining: '0' })
      .where(eq(ExpenseSplitSchema.id, splitId));
  }

  async getNetBalances(scope: MoneyScope): Promise<Map<string, number>> {
    const splits = await this.db.client
      .select({
        owedBy: ExpenseSplitSchema.owedBy,
        paidBy: ExpenseSchema.paidBy,
        remaining: ExpenseSplitSchema.amountRemaining,
      })
      .from(ExpenseSplitSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(
        and(
          inScope(scope),
          eq(ExpenseSplitSchema.settled, false),
          ne(ExpenseSplitSchema.owedBy, ExpenseSchema.paidBy),
        ),
      );
    const nets = new Map<string, number>();
    for (const { owedBy, paidBy, remaining } of splits) {
      if (!owedBy || !paidBy) continue;
      nets.set(paidBy, (nets.get(paidBy) ?? 0) + parseFloat(remaining));
      nets.set(owedBy, (nets.get(owedBy) ?? 0) - parseFloat(remaining));
    }
    return nets;
  }

  async settleAllSplits(scope: MoneyScope): Promise<void> {
    await this.db.client
      .update(ExpenseSplitSchema)
      .set({
        settled: true,
        settledAt: new Date(),
        amountSettled: sql`${ExpenseSplitSchema.amount}`,
        amountRemaining: '0',
      })
      .where(
        and(
          eq(ExpenseSplitSchema.settled, false),
          inArray(
            ExpenseSplitSchema.expenseId,
            this.db.client
              .select({ id: ExpenseSchema.id })
              .from(ExpenseSchema)
              .where(inScope(scope)),
          ),
        ),
      );
  }

  async partiallySettleSplit(splitId: string, amount: number): Promise<void> {
    const now = new Date();
    const [split] = await this.db.client
      .select({
        amount: ExpenseSplitSchema.amount,
        amountSettled: ExpenseSplitSchema.amountSettled,
      })
      .from(ExpenseSplitSchema)
      .where(eq(ExpenseSplitSchema.id, splitId))
      .limit(1);
    if (!split) return;
    const newSettled = parseFloat(split.amountSettled) + amount;
    const newRemaining = parseFloat(split.amount) - newSettled;
    const fullySettled = newRemaining <= 0.01;
    await this.db.client
      .update(ExpenseSplitSchema)
      .set({
        amountSettled: newSettled.toFixed(2),
        amountRemaining: fullySettled ? '0' : newRemaining.toFixed(2),
        settled: fullySettled,
        settledAt: fullySettled ? now : null,
      })
      .where(eq(ExpenseSplitSchema.id, splitId));
  }

  async getUnsettledObligationSplits(
    scope: MoneyScope,
    owedBy: string,
  ): Promise<IExpenseSplitWithCreditor[]> {
    const rows = await this.db.client
      .select({ split: ExpenseSplitSchema, paidBy: ExpenseSchema.paidBy })
      .from(ExpenseSplitSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(
        and(
          inScope(scope),
          eq(ExpenseSplitSchema.owedBy, owedBy),
          eq(ExpenseSplitSchema.settled, false),
          ne(ExpenseSchema.paidBy, owedBy),
        ),
      )
      .orderBy(ExpenseSchema.createdAt);
    return rows.map((r) => ({
      ...(r.split as unknown as IExpenseSplit),
      paidBy: r.paidBy,
    }));
  }

  /**
   * Returns all active recurring expense templates whose next_occurrence_at is due now
   * and whose recurrence_end_date has not yet passed (or has no end date).
   */
  async getDueRecurring(): Promise<IExpense[]> {
    const now = new Date();
    const rows = await this.db.client
      .select()
      .from(ExpenseSchema)
      .where(
        and(
          eq(ExpenseSchema.isRecurring, true),
          lte(ExpenseSchema.nextOccurrenceAt, now),
          or(isNull(ExpenseSchema.recurrenceEndDate), gte(ExpenseSchema.recurrenceEndDate, now)),
        ),
      );
    return rows as unknown as IExpense[];
  }

  async updateRecurring(
    id: string,
    data: Partial<
      Pick<
        IExpense,
        | 'nextOccurrenceAt'
        | 'isRecurring'
        | 'recurrenceFrequency'
        | 'recurrenceEndDate'
        | 'nextBill'
      >
    >,
  ): Promise<void> {
    await this.db.client.update(ExpenseSchema).set(data).where(eq(ExpenseSchema.id, id));
  }

  async stopBillsPaidBy(userId: string, groupId: string): Promise<void> {
    await this.db.client.execute(
      sql`UPDATE expenses SET is_recurring = false, next_occurrence_at = NULL
        WHERE is_recurring AND (paid_by = ${userId} OR next_bill->>'paidBy' = ${userId})
          AND pool_id IN (SELECT id FROM expense_pools WHERE group_id = ${groupId})`,
    );
  }

  async datesInPool(poolId: string): Promise<Array<{ id: string; createdAt: Date }>> {
    return this.db.client
      .select({ id: ExpenseSchema.id, createdAt: ExpenseSchema.createdAt })
      .from(ExpenseSchema)
      .where(eq(ExpenseSchema.poolId, poolId));
  }

  async peopleInPool(poolId: string): Promise<string[]> {
    const { rows } = await this.db.client.execute(
      sql`SELECT paid_by AS id FROM expenses WHERE pool_id = ${poolId}
        UNION SELECT s.owed_by FROM expense_splits s JOIN expenses e ON e.id = s.expense_id
          WHERE e.pool_id = ${poolId}`,
    );
    return rows.map((r) => r.id as string).filter(Boolean);
  }

  async findUpcomingRecurringForUser(
    userId: string,
    limit: number,
    offset: number,
  ): Promise<{ expenses: IExpense[]; total: number }> {
    const now = new Date();

    const [countRow] = await this.db.client
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(ExpenseSchema)
      .innerJoin(PoolMemberSchema, eq(PoolMemberSchema.poolId, ExpenseSchema.poolId))
      .where(
        and(
          eq(PoolMemberSchema.userId, userId),
          eq(ExpenseSchema.isRecurring, true),
          gt(ExpenseSchema.nextOccurrenceAt, now),
          or(isNull(ExpenseSchema.recurrenceEndDate), gte(ExpenseSchema.recurrenceEndDate, now)),
        ),
      );

    const rows = await this.db.client
      .select({ expense: ExpenseSchema })
      .from(ExpenseSchema)
      .innerJoin(PoolMemberSchema, eq(PoolMemberSchema.poolId, ExpenseSchema.poolId))
      .where(
        and(
          eq(PoolMemberSchema.userId, userId),
          eq(ExpenseSchema.isRecurring, true),
          gt(ExpenseSchema.nextOccurrenceAt, now),
          or(isNull(ExpenseSchema.recurrenceEndDate), gte(ExpenseSchema.recurrenceEndDate, now)),
        ),
      )
      .orderBy(ExpenseSchema.nextOccurrenceAt)
      .limit(limit)
      .offset(offset);

    return {
      expenses: rows.map((r) => r.expense) as unknown as IExpense[],
      total: countRow?.total ?? 0,
    };
  }

  async getOwedByUserPerCounterparty(userId: string): Promise<Map<string, number>> {
    const rows = await this.db.client
      .select({
        creditor: ExpenseSchema.paidBy,
        amount: sql<string>`COALESCE(SUM(${ExpenseSplitSchema.amountRemaining}::numeric), '0')`,
      })
      .from(ExpenseSplitSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(
        and(
          eq(ExpenseSplitSchema.owedBy, userId),
          ne(ExpenseSchema.paidBy, userId),
          eq(ExpenseSplitSchema.settled, false),
        ),
      )
      .groupBy(ExpenseSchema.paidBy);

    const map = new Map<string, number>();
    for (const row of rows) {
      if (row.creditor) map.set(row.creditor, parseFloat(row.amount));
    }
    return map;
  }

  async getOwedToUserPerCounterparty(userId: string): Promise<Map<string, number>> {
    const rows = await this.db.client
      .select({
        debtor: ExpenseSplitSchema.owedBy,
        amount: sql<string>`COALESCE(SUM(${ExpenseSplitSchema.amountRemaining}::numeric), '0')`,
      })
      .from(ExpenseSplitSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(
        and(
          eq(ExpenseSchema.paidBy, userId),
          ne(ExpenseSplitSchema.owedBy, userId),
          eq(ExpenseSplitSchema.settled, false),
        ),
      )
      .groupBy(ExpenseSplitSchema.owedBy);

    const map = new Map<string, number>();
    for (const row of rows) {
      if (row.debtor) map.set(row.debtor, parseFloat(row.amount));
    }
    return map;
  }

  async findByGroup(
    groupId: string,
    limit: number,
    offset: number,
    filter?: IExpenseFilter,
  ): Promise<{ expenses: IExpense[]; total: number }> {
    const baseCondition = eq(ExpensePoolSchema.groupId, groupId);
    const conditions = this.buildExpenseConditions(baseCondition, filter);

    const [countRow] = await this.db.client
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(ExpenseSchema)
      .innerJoin(ExpensePoolSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .where(conditions);

    const rows = await this.db.client
      .select({ expense: ExpenseSchema })
      .from(ExpenseSchema)
      .innerJoin(ExpensePoolSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .where(conditions)
      .orderBy(desc(ExpenseSchema.createdAt))
      .limit(limit)
      .offset(offset);

    return {
      expenses: rows.map((r) => r.expense) as unknown as IExpense[],
      total: countRow?.total ?? 0,
    };
  }

  async findAllByPool(poolId: string): Promise<IExpense[]> {
    const rows = await this.db.client
      .select()
      .from(ExpenseSchema)
      .where(eq(ExpenseSchema.poolId, poolId));
    return rows as unknown as IExpense[];
  }

  async findAllByGroup(groupId: string): Promise<IExpense[]> {
    const rows = await this.db.client
      .select({ expense: ExpenseSchema })
      .from(ExpenseSchema)
      .innerJoin(ExpensePoolSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .where(eq(ExpensePoolSchema.groupId, groupId));
    return rows.map((r) => r.expense) as unknown as IExpense[];
  }

  async getSplitsByGroup(groupId: string): Promise<IExpenseSplit[]> {
    const rows = await this.db.client
      .select({ split: ExpenseSplitSchema })
      .from(ExpenseSplitSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .innerJoin(ExpensePoolSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .where(eq(ExpensePoolSchema.groupId, groupId));
    return rows.map((r) => r.split) as unknown as IExpenseSplit[];
  }

  async getGroupBalancesForUser(
    userId: string,
    groupIds: string[],
  ): Promise<Map<string, { totalOwed: number; totalOwedToMe: number }>> {
    if (groupIds.length === 0) return new Map();

    const rows = await this.db.client
      .select({
        groupId: ExpensePoolSchema.groupId,
        totalOwed: sql<string>`COALESCE(SUM(CASE WHEN ${ExpenseSplitSchema.owedBy} = ${userId} AND ${ExpenseSchema.paidBy} != ${userId} THEN ${ExpenseSplitSchema.amountRemaining}::numeric ELSE 0 END), '0')`,
        totalOwedToMe: sql<string>`COALESCE(SUM(CASE WHEN ${ExpenseSchema.paidBy} = ${userId} AND ${ExpenseSplitSchema.owedBy} != ${userId} THEN ${ExpenseSplitSchema.amountRemaining}::numeric ELSE 0 END), '0')`,
      })
      .from(ExpensePoolSchema)
      .innerJoin(ExpenseSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .innerJoin(ExpenseSplitSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(inArray(ExpensePoolSchema.groupId, groupIds))
      .groupBy(ExpensePoolSchema.groupId);

    const map = new Map<string, { totalOwed: number; totalOwedToMe: number }>();
    for (const row of rows) {
      map.set(row.groupId, {
        totalOwed: parseFloat(row.totalOwed),
        totalOwedToMe: parseFloat(row.totalOwedToMe),
      });
    }
    return map;
  }

  async getExpenseCountByPools(poolIds: string[]): Promise<Map<string, number>> {
    if (poolIds.length === 0) return new Map();

    const rows = await this.db.client
      .select({
        poolId: ExpenseSchema.poolId,
        count: sql<number>`COUNT(${ExpenseSchema.id})::int`,
      })
      .from(ExpenseSchema)
      .where(inArray(ExpenseSchema.poolId, poolIds))
      .groupBy(ExpenseSchema.poolId);

    const map = new Map<string, number>();
    for (const row of rows) {
      if (row.poolId) map.set(row.poolId, row.count);
    }
    return map;
  }

  async getPoolBalancesForUser(
    userId: string,
    poolIds: string[],
  ): Promise<Map<string, { totalOwed: number; totalOwedToMe: number }>> {
    if (poolIds.length === 0) return new Map();

    const rows = await this.db.client
      .select({
        poolId: ExpenseSchema.poolId,
        totalOwed: sql<string>`COALESCE(SUM(CASE WHEN ${ExpenseSplitSchema.owedBy} = ${userId} AND ${ExpenseSchema.paidBy} != ${userId} THEN ${ExpenseSplitSchema.amountRemaining}::numeric ELSE 0 END), '0')`,
        totalOwedToMe: sql<string>`COALESCE(SUM(CASE WHEN ${ExpenseSchema.paidBy} = ${userId} AND ${ExpenseSplitSchema.owedBy} != ${userId} THEN ${ExpenseSplitSchema.amountRemaining}::numeric ELSE 0 END), '0')`,
      })
      .from(ExpenseSchema)
      .innerJoin(ExpenseSplitSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
      .where(inArray(ExpenseSchema.poolId, poolIds))
      .groupBy(ExpenseSchema.poolId);

    const map = new Map<string, { totalOwed: number; totalOwedToMe: number }>();
    for (const row of rows) {
      if (row.poolId) {
        map.set(row.poolId, {
          totalOwed: parseFloat(row.totalOwed),
          totalOwedToMe: parseFloat(row.totalOwedToMe),
        });
      }
    }
    return map;
  }

  async getPoolStats(
    poolId: string,
  ): Promise<{ total_amount: number; amount_collected: number; outstanding: number }> {
    const [[totalRow], [outstandingRow]] = await Promise.all([
      this.db.client
        .select({ total: sql<string>`COALESCE(SUM(${ExpenseSchema.amount}::numeric), '0')` })
        .from(ExpenseSchema)
        .where(eq(ExpenseSchema.poolId, poolId)),
      this.db.client
        .select({
          total: sql<string>`COALESCE(SUM(${ExpenseSplitSchema.amountRemaining}::numeric), '0')`,
        })
        .from(ExpenseSplitSchema)
        .innerJoin(ExpenseSchema, eq(ExpenseSplitSchema.expenseId, ExpenseSchema.id))
        .where(and(eq(ExpenseSchema.poolId, poolId), eq(ExpenseSplitSchema.settled, false))),
    ]);

    const total_amount = parseFloat(totalRow?.total ?? '0');
    const outstanding = parseFloat(outstandingRow?.total ?? '0');
    return { total_amount, amount_collected: Math.max(0, total_amount - outstanding), outstanding };
  }

  async getTotalSpendByGroup(groupId: string): Promise<number> {
    const [row] = await this.db.client
      .select({ total: sql<string>`COALESCE(SUM(${ExpenseSchema.amount}::numeric), '0')` })
      .from(ExpenseSchema)
      .innerJoin(ExpensePoolSchema, eq(ExpenseSchema.poolId, ExpensePoolSchema.id))
      .where(eq(ExpensePoolSchema.groupId, groupId));
    return parseFloat(row?.total ?? '0');
  }

  private buildExpenseConditions(base: ReturnType<typeof eq>, filter?: IExpenseFilter) {
    const parts: ReturnType<typeof eq>[] = [base];

    if (filter?.from) parts.push(gte(ExpenseSchema.createdAt, filter.from) as never);
    if (filter?.to) parts.push(lte(ExpenseSchema.createdAt, filter.to) as never);

    if (filter?.status === 'pending') {
      parts.push(
        sql`EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = ${ExpenseSchema.id} AND s.settled = false)` as never,
      );
    } else if (filter?.status === 'settled') {
      parts.push(
        sql`NOT EXISTS (SELECT 1 FROM expense_splits s WHERE s.expense_id = ${ExpenseSchema.id} AND s.settled = false)` as never,
      );
    }

    return parts.length === 1 ? parts[0] : and(...(parts as Parameters<typeof and>));
  }
}

export default ExpenseRepositoryImpl;
