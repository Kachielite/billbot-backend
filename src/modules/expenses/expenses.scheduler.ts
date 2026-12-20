import { inject, injectable } from 'tsyringe';
import { v4 as uuidv4 } from 'uuid';
import { IExpenseRepository } from './expenses.repository';
import { IPoolRepository } from '@/modules/pools/pools.repository';
import { WebhookDispatcher } from '@/modules/webhooks/webhooks.dispatcher';
import { RecurrenceFrequency } from './expenses.enum';
import { computeNextOccurrence } from './expenses.service';
import { IExpense } from './expenses.interface';
import { IPool } from '@/modules/pools/pools.interface';
import NotificationService, {
  INotificationService,
} from '@/modules/notifications/notifications.service';
import Database from '@/common/lib/database';
import logger from '@/common/lib/logger';
import { getCurrencySymbol } from '@/common/utils/currency';
import { ROUNDING_TOLERANCE, splitEqually } from '@/common/utils/money';
import { monthOfTab, renameTabForMonth } from '@/common/utils/month-tab';

const SCHEDULER_INTERVAL_MS = 60 * 60 * 1000; // check every hour
const MONTH_TAB_WINDOW_MS = 60 * 24 * 60 * 60 * 1000; // tells this November's tab from last year's

@injectable()
export class RecurringExpenseScheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject('IPoolRepository') private poolRepository: IPoolRepository,
    @inject(WebhookDispatcher) private webhookDispatcher: WebhookDispatcher,
    @inject(NotificationService) private notificationService: INotificationService,
    @inject(Database) private db: Database,
  ) {}

  start(): void {
    if (this.timer) return;
    // Run immediately on boot, then on the interval
    this.process().catch((err) => logger.error(`Recurring expense scheduler error: ${err}`));
    this.timer = setInterval(() => {
      this.process().catch((err) => logger.error(`Recurring expense scheduler error: ${err}`));
    }, SCHEDULER_INTERVAL_MS);
    this.timer.unref(); // don't keep the process alive if nothing else is running
    logger.info('RecurringExpenseScheduler started.');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async process(): Promise<void> {
    const due = await this.expenseRepository.getDueRecurring();
    if (due.length === 0) return;

    logger.info(`RecurringExpenseScheduler: processing ${due.length} due expense(s).`);

    for (const template of due) {
      try {
        await this.createInstance(template);
      } catch (err) {
        logger.error(
          `RecurringExpenseScheduler: failed to generate instance for expense ${template.id}: ${err}`,
        );
      }
    }
  }

  private async createInstance(template: IExpense): Promise<void> {
    const { paidBy, recurrenceFrequency, nextOccurrenceAt, recurrenceEndDate } = template;
    if (!paidBy || !recurrenceFrequency || !nextOccurrenceAt) return;

    // Advance from the scheduled time (not from now) to prevent drift
    const nextAt = computeNextOccurrence(
      nextOccurrenceAt,
      recurrenceFrequency as RecurrenceFrequency,
    );
    const isStillActive = !recurrenceEndDate || nextAt <= recurrenceEndDate;

    // All or nothing, so a failure can neither lose a bill nor charge it twice
    const { instance, pool, members } = await this.db.transaction(async () => {
      await this.poolRepository.lock(template.poolId);
      const pool = await this.findTabFor(template, nextOccurrenceAt);
      const members = await this.poolRepository.getMembers(pool.id);
      const instance = await this.expenseRepository.createWithShares(
        {
          id: uuidv4(),
          poolId: pool.id,
          paidBy,
          amount: template.amount,
          currency: template.currency,
          description: template.description,
          categoryId: template.categoryId,
          recurrenceParentId: template.id,
        },
        await this.sharesFor(template, paidBy, members),
      );
      await this.expenseRepository.updateRecurring(template.id, {
        nextOccurrenceAt: isStillActive ? nextAt : null,
        isRecurring: isStillActive,
      });
      return { instance, pool, members };
    });

    this.webhookDispatcher.dispatch(pool.groupId, 'expense.created', {
      expense_id: instance.id,
      pool_id: pool.id,
      amount: template.amount,
      recurring: true,
      parent_id: template.id,
    });

    const amount = `${getCurrencySymbol(template.currency)}${parseFloat(template.amount).toLocaleString('en-NG')}`;
    for (const m of members) {
      if (m.userId === paidBy) continue;
      await this.notificationService.notify(
        m.userId,
        'expense.created',
        `Recurring bill in ${pool.name}`,
        `${template.description || 'A recurring bill'} (${amount}) was added.`,
        { expense_id: instance.id, pool_id: pool.id, group_id: pool.groupId },
      );
    }

    logger.info(
      `RecurringExpenseScheduler: created instance ${instance.id} from template ${template.id}. Next: ${isStillActive ? nextAt.toISOString() : 'none (ended)'}.`,
    );
  }

  /**
   * Bills usually stay in their own tab. But a bill set up in "April Expenses" belongs in
   * November's tab come November, so find that tab or create it with the same people.
   */
  private async findTabFor(template: IExpense, dueAt: Date): Promise<IPool> {
    const home = await this.poolRepository.findById(template.poolId);
    if (!home) throw new Error(`Tab ${template.poolId} not found`);
    if (monthOfTab(home.name) === null) return home;

    const { pools } = await this.poolRepository.findByGroup(home.groupId, 1000, 0);
    for (const pool of pools) {
      const isThisMonth =
        monthOfTab(pool.name) === dueAt.getUTCMonth() &&
        Math.abs(pool.createdAt.getTime() - dueAt.getTime()) < MONTH_TAB_WINDOW_MS;
      if (!isThisMonth || pool.status !== 'active') continue;
      if (await this.poolRepository.getMember(pool.id, template.paidBy as string)) return pool;
    }

    const created = await this.poolRepository.create({
      id: uuidv4(),
      groupId: home.groupId,
      name: renameTabForMonth(home.name, dueAt),
      createdBy: template.paidBy as string,
    });
    for (const m of await this.poolRepository.getMembers(home.id)) {
      await this.poolRepository.addMember(created.id, m.userId);
    }
    return created;
  }

  /** Repeats the original custom split, or splits equally among whoever is in the tab now. */
  private async sharesFor(
    template: IExpense,
    paidBy: string,
    members: Array<{ userId: string; joinedAt: Date }>,
  ): Promise<Array<{ userId: string; amount: string }>> {
    const [original, homeMembers] = await Promise.all([
      this.expenseRepository.getSplitsByExpense(template.id),
      this.poolRepository.getMembers(template.poolId),
    ]);
    const amounts = original.map((s) => parseFloat(s.amount));
    const included = new Set(original.map((s) => s.owedBy));
    const isEven = Math.max(...amounts) - Math.min(...amounts) <= ROUNDING_TOLERANCE;
    const wasEveryone = homeMembers
      .filter((m) => m.joinedAt <= template.createdAt)
      .every((m) => included.has(m.userId));
    const allStillHere = original.every((s) => members.some((m) => m.userId === s.owedBy));

    if (original.length > 0 && allStillHere && !(isEven && wasEveryone)) {
      return original.map((s) => ({ userId: s.owedBy as string, amount: s.amount }));
    }
    return splitEqually(
      parseFloat(template.amount),
      members.map((m) => m.userId),
      paidBy,
    );
  }
}
