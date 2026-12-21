import { inject, injectable } from 'tsyringe';
import { IExpenseRepository } from '@/modules/expenses/expenses.repository';
import { IPoolRepository } from '@/modules/pools/pools.repository';
import { IGroupRepository } from '@/modules/groups/groups.repository';
import NotificationService, {
  INotificationService,
} from '@/modules/notifications/notifications.service';
import { INotificationRepository } from '@/modules/notifications/notifications.repository';
import { IGeneralResponse } from '@/common/types/interface';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerException,
  ResourceNotFoundException,
} from '@/common/exception';
import logger from '@/common/lib/logger';
import { ROUNDING_TOLERANCE } from '@/common/utils/money';
import { formatMoney, getCurrencySymbol } from '@/common/utils/currency';

export interface IBalanceEntry {
  from: { id: string; name: string };
  to: { id: string; name: string };
  amount: number;
  currency: string;
}

export interface IMemberSummary {
  user: { id: string; name: string };
  /** Everything this member has paid for, settled or not. */
  total_paid: number;
  /** What they still owe others. */
  total_owed: number;
  net_balance: number;
}

export interface IBalanceResult {
  balances: IBalanceEntry[];
  member_summary: IMemberSummary[];
  total_amount: number;
  amount_collected: number;
  outstanding: number;
}

export interface IUserBalanceSummary {
  total_owed: number;
  total_owed_to_me: number;
  currency: string;
}

export interface IBalanceService {
  getPoolBalances(poolId: string, userId: string): Promise<IBalanceResult>;
  getGroupBalances(groupId: string, userId: string): Promise<IBalanceResult>;
  getUserBalanceSummary(userId: string): Promise<IUserBalanceSummary>;
  remind(groupId: string, fromUser: string, debtor: string): Promise<IGeneralResponse<null>>;
}

@injectable()
class BalanceService implements IBalanceService {
  constructor(
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject('IPoolRepository') private poolRepository: IPoolRepository,
    @inject('IGroupRepository') private groupRepository: IGroupRepository,
    @inject(NotificationService) private notificationService: INotificationService,
    @inject('INotificationRepository') private notificationRepository: INotificationRepository,
  ) {}

  async getPoolBalances(poolId: string, userId: string): Promise<IBalanceResult> {
    logger.info(`Calculating balances for pool ${poolId}, requested by user ${userId}`);
    try {
      const pool = await this.poolRepository.findById(poolId);
      if (!pool) {
        logger.warn(`Pool not found: ${poolId}`);
        throw new ResourceNotFoundException('Pool not found.');
      }

      const member = await this.poolRepository.getMember(poolId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of pool ${poolId}`);
        throw new ForbiddenException('You are not a member of this pool.');
      }

      const members = await this.poolRepository.getMembers(poolId);
      const memberMap = new Map(members.map((m) => [m.userId, m]));

      const [expenses, splits] = await Promise.all([
        this.expenseRepository.findAllByPool(poolId),
        this.expenseRepository.getSplitsByPool(poolId),
      ]);

      logger.info(
        `Computing balances from ${expenses.length} expense(s) and ${splits.length} split(s) for pool ${poolId}`,
      );

      // For each split with remaining balance (excluding payer's own): credit payer, debit debtor.
      const expensePaidByMap = new Map(expenses.map((e) => [e.id, e.paidBy]));
      const totals = new Map<string, { paid: number; owed: number }>();
      for (const m of members) {
        totals.set(m.userId, { paid: 0, owed: 0 });
      }

      for (const split of splits) {
        const remaining = parseFloat(split.amountRemaining);
        if (split.settled || !split.owedBy || remaining < 0.01) continue;
        const paidBy = expensePaidByMap.get(split.expenseId);
        if (!paidBy || split.owedBy === paidBy) continue;

        if (totals.has(paidBy)) totals.get(paidBy)!.paid += remaining;
        if (totals.has(split.owedBy)) totals.get(split.owedBy)!.owed += remaining;
      }

      // Member summaries
      const spent = new Map<string, number>();
      for (const e of expenses) {
        if (e.paidBy) spent.set(e.paidBy, (spent.get(e.paidBy) ?? 0) + parseFloat(e.amount));
      }
      const member_summary: IMemberSummary[] = [];
      const nets = new Map<string, number>();

      for (const [uid, t] of totals) {
        const m = memberMap.get(uid);
        if (!m) continue;
        const net = t.paid - t.owed;
        nets.set(uid, net);
        member_summary.push({
          user: { id: uid, name: m.name },
          total_paid: spent.get(uid) ?? 0,
          total_owed: t.owed,
          net_balance: net,
        });
      }

      const group = await this.groupRepository.findById(pool.groupId);
      const currency = getCurrencySymbol(group?.currency ?? 'NGN');

      // Simplify debts using greedy algorithm
      const balances = this.simplifyDebts(nets, memberMap, currency);
      const total_amount = expenses.reduce((sum, e) => sum + parseFloat(e.amount), 0);
      const outstanding = Math.round(balances.reduce((sum, b) => sum + b.amount, 0) * 100) / 100;
      const amount_collected = Math.max(0, total_amount - outstanding);

      logger.info(
        `Balance calculation complete for pool ${poolId}: ${balances.length} balance entry/entries`,
      );
      return { balances, member_summary, total_amount, amount_collected, outstanding };
    } catch (error) {
      if (error instanceof ResourceNotFoundException || error instanceof ForbiddenException)
        throw error;
      logger.error(`Error calculating balances for pool ${poolId}: ${error}`);
      throw new InternalServerException('Failed to calculate balances.');
    }
  }

  async getGroupBalances(groupId: string, userId: string): Promise<IBalanceResult> {
    logger.info(`Calculating balances for group ${groupId}, requested by user ${userId}`);
    try {
      const group = await this.groupRepository.findById(groupId);
      if (!group) {
        logger.warn(`Group not found: ${groupId}`);
        throw new ResourceNotFoundException('Group not found.');
      }

      const member = await this.groupRepository.getMember(groupId, userId);
      if (!member) {
        logger.warn(`User ${userId} is not a member of group ${groupId}`);
        throw new ForbiddenException('You are not a member of this group.');
      }

      const membersMap = await this.groupRepository.getMembersForGroups([groupId]);
      const members = membersMap.get(groupId) ?? [];
      const memberMap = new Map(members.map((m) => [m.user_id, m]));

      const [expenses, splits] = await Promise.all([
        this.expenseRepository.findAllByGroup(groupId),
        this.expenseRepository.getSplitsByGroup(groupId),
      ]);

      logger.info(
        `Computing group balances from ${expenses.length} expense(s) and ${splits.length} split(s) for group ${groupId}`,
      );

      // For each split with remaining balance (excluding payer's own): credit payer, debit debtor.
      const expensePaidByMap = new Map(expenses.map((e) => [e.id, e.paidBy]));
      const totals = new Map<string, { paid: number; owed: number }>();
      for (const m of members) {
        totals.set(m.user_id, { paid: 0, owed: 0 });
      }

      for (const split of splits) {
        const remaining = parseFloat(split.amountRemaining);
        if (split.settled || !split.owedBy || remaining < 0.01) continue;
        const paidBy = expensePaidByMap.get(split.expenseId);
        if (!paidBy || split.owedBy === paidBy) continue;

        if (totals.has(paidBy)) totals.get(paidBy)!.paid += remaining;
        if (totals.has(split.owedBy)) totals.get(split.owedBy)!.owed += remaining;
      }

      const spent = new Map<string, number>();
      for (const e of expenses) {
        if (e.paidBy) spent.set(e.paidBy, (spent.get(e.paidBy) ?? 0) + parseFloat(e.amount));
      }
      const member_summary: IMemberSummary[] = [];
      const nets = new Map<string, number>();

      for (const [uid, t] of totals) {
        const m = memberMap.get(uid);
        if (!m) continue;
        const net = t.paid - t.owed;
        nets.set(uid, net);
        member_summary.push({
          user: { id: uid, name: m.name },
          total_paid: spent.get(uid) ?? 0,
          total_owed: t.owed,
          net_balance: net,
        });
      }

      const currency = getCurrencySymbol(group.currency);
      const poolMemberMap = new Map(
        members.map((m) => [m.user_id, { userId: m.user_id, name: m.name }]),
      );
      const balances = this.simplifyDebts(nets, poolMemberMap, currency);
      const total_amount = expenses.reduce((sum, e) => sum + parseFloat(e.amount), 0);
      const outstanding = Math.round(balances.reduce((sum, b) => sum + b.amount, 0) * 100) / 100;
      const amount_collected = Math.max(0, total_amount - outstanding);

      logger.info(
        `Group balance calculation complete for group ${groupId}: ${balances.length} balance entry/entries`,
      );
      return { balances, member_summary, total_amount, amount_collected, outstanding };
    } catch (error) {
      if (error instanceof ResourceNotFoundException || error instanceof ForbiddenException)
        throw error;
      logger.error(`Error calculating balances for group ${groupId}: ${error}`);
      throw new InternalServerException('Failed to calculate group balances.');
    }
  }

  async getUserBalanceSummary(userId: string): Promise<IUserBalanceSummary> {
    logger.info(`Fetching balance summary for user ${userId}`);
    try {
      const [owedByMe, owedToMe] = await Promise.all([
        this.expenseRepository.getOwedByUserPerCounterparty(userId),
        this.expenseRepository.getOwedToUserPerCounterparty(userId),
      ]);

      // Net per counterparty before summing — prevents mutual debts from inflating both sides.
      // e.g. Joel owes Rene 12,500 AND Rene owes Joel 12,500 → net 0, neither appears in summary.
      const counterparties = new Set([...owedByMe.keys(), ...owedToMe.keys()]);
      let totalOwed = 0;
      let totalOwedToMe = 0;

      for (const cp of counterparties) {
        const net = (owedToMe.get(cp) ?? 0) - (owedByMe.get(cp) ?? 0);
        if (net > 0.01) totalOwedToMe += net;
        else if (net < -0.01) totalOwed += Math.abs(net);
      }

      totalOwed = Math.round(totalOwed * 100) / 100;
      totalOwedToMe = Math.round(totalOwedToMe * 100) / 100;

      logger.info(
        `Balance summary for user ${userId}: owed=${totalOwed}, owed to me=${totalOwedToMe}`,
      );
      return {
        total_owed: totalOwed,
        total_owed_to_me: totalOwedToMe,
        currency: getCurrencySymbol('NGN'),
      };
    } catch (error) {
      logger.error(`Error calculating balance summary for user ${userId}: ${error}`);
      throw new InternalServerException('Failed to calculate balance summary.');
    }
  }

  async remind(groupId: string, fromUser: string, debtor: string): Promise<IGeneralResponse<null>> {
    const { balances } = await this.getGroupBalances(groupId, fromUser);
    const debt = balances.find((b) => b.from.id === debtor && b.to.id === fromUser);
    if (!debt) throw new BadRequestException("They don't owe you anything in this group.");

    const today = new Date().toISOString().slice(0, 10);
    const key = `nudge:${groupId}:${fromUser}:${debtor}:${today}`;
    if (await this.notificationRepository.hasReminderBeenSent(key)) {
      throw new BadRequestException(`You already reminded ${debt.from.name} today.`);
    }
    await this.notificationRepository.markReminderSent(key);

    const group = await this.groupRepository.findById(groupId);
    const amount = formatMoney(group?.currency ?? 'NGN', debt.amount);
    await this.notificationService.notify(
      debtor,
      'general',
      `Time to pay ${debt.to.name}`,
      `You owe ${debt.to.name} ${amount}.`,
      { action: 'pay', group_id: groupId, to_user: fromUser, amount: debt.amount.toString() },
      fromUser,
    );
    return { success: true, message: 'Reminder sent.', data: null };
  }

  private simplifyDebts(
    nets: Map<string, number>,
    memberMap: Map<string, { userId: string; name: string }>,
    currency: string,
  ): IBalanceEntry[] {
    const creditors: Array<{ id: string; amount: number }> = [];
    const debtors: Array<{ id: string; amount: number }> = [];

    for (const [id, net] of nets) {
      if (net > ROUNDING_TOLERANCE) creditors.push({ id, amount: net });
      else if (net < -ROUNDING_TOLERANCE) debtors.push({ id, amount: -net });
    }

    // Sort descending by amount
    creditors.sort((a, b) => b.amount - a.amount);
    debtors.sort((a, b) => b.amount - a.amount);

    const result: IBalanceEntry[] = [];

    let ci = 0;
    let di = 0;

    while (ci < creditors.length && di < debtors.length) {
      const c = creditors[ci];
      const d = debtors[di];
      const settled = Math.min(c.amount, d.amount);

      result.push({
        from: { id: d.id, name: memberMap.get(d.id)?.name || d.id },
        to: { id: c.id, name: memberMap.get(c.id)?.name || c.id },
        amount: Math.round(settled * 100) / 100,
        currency,
      });

      c.amount -= settled;
      d.amount -= settled;

      if (c.amount < 0.01) ci++;
      if (d.amount < 0.01) di++;
    }

    return result;
  }
}

export default BalanceService;
