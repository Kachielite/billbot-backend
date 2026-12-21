import { inject, injectable } from 'tsyringe';
import { v4 as uuidv4 } from 'uuid';
import { IExpenseRepository } from './expenses.repository';
import { IPoolRepository } from '@/modules/pools/pools.repository';
import { IGroupRepository } from '@/modules/groups/groups.repository';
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
import { formatMoney } from '@/common/utils/currency';
import { ROUNDING_TOLERANCE, splitEqually } from '@/common/utils/money';
import { isTabForMonth, monthOfTab, renameTabForMonth } from '@/common/utils/month-tab';

const SCHEDULER_INTERVAL_MS = 60 * 60 * 1000; // check every hour

@injectable()
export class RecurringExpenseScheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject('IPoolRepository') private poolRepository: IPoolRepository,
    @inject('IGroupRepository') private groupRepository: IGroupRepository,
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
    const { recurrenceFrequency, nextOccurrenceAt, recurrenceEndDate } = template;
    const { amount, paidBy, description, categoryId } = template.nextBill ?? template;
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
      // Someone may have stopped or changed it since the list was read. The next run will do
      const now = await this.expenseRepository.findById(template.id);
      if (
        !now?.isRecurring ||
        now.nextOccurrenceAt?.getTime() !== nextOccurrenceAt.getTime() ||
        now.nextBill?.at !== template.nextBill?.at
      ) {
        throw new Error('it was changed a moment ago');
      }
      const pool = await this.findTabFor(template, paidBy, nextOccurrenceAt);
      await this.addMissing(template, pool);
      const members = await this.poolRepository.getMembers(pool.id);
      const instance = await this.expenseRepository.createWithShares(
        {
          id: uuidv4(),
          poolId: pool.id,
          paidBy,
          // Kept so a report or a block still knows who set it up
          createdBy: template.createdBy,
          amount,
          currency: template.currency,
          description,
          categoryId,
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
      amount,
      recurring: true,
      parent_id: template.id,
    });

    const money = formatMoney(template.currency, amount);
    for (const m of members) {
      if (m.userId === paidBy) continue;
      await this.notificationService.notify(
        m.userId,
        'expense.created',
        `Recurring bill in ${pool.name}`,
        `${description || 'A recurring bill'} (${money}) was added.`,
        { expense_id: instance.id, pool_id: pool.id, group_id: pool.groupId },
        template.createdBy ?? paidBy,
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
  private async findTabFor(template: IExpense, paidBy: string, dueAt: Date): Promise<IPool> {
    const home = await this.poolRepository.findById(template.poolId);
    if (!home) throw new Error(`Tab ${template.poolId} not found`);
    if (monthOfTab(home.name) === null) return home;

    const { pools } = await this.poolRepository.findByGroup(home.groupId, 1000, 0);
    for (const pool of pools) {
      if (!isTabForMonth(pool, dueAt)) continue;
      if (await this.poolRepository.getMember(pool.id, paidBy)) return pool;
    }

    const created = await this.poolRepository.create({
      id: uuidv4(),
      groupId: home.groupId,
      name: renameTabForMonth(home.name, dueAt),
      createdBy: paidBy,
    });
    for (const m of await this.poolRepository.getMembers(home.id)) {
      await this.poolRepository.addMember(created.id, m.userId);
    }
    return created;
  }

  /** A changed bill can bring in people from the group who weren't in the folder yet. */
  private async addMissing(template: IExpense, pool: IPool): Promise<void> {
    if (!template.nextBill) return;
    const { paidBy, splits } = template.nextBill;
    for (const id of new Set([paidBy, ...splits.map((s) => s.userId)])) {
      if (await this.poolRepository.getMember(pool.id, id)) continue;
      if (await this.groupRepository.getMember(pool.groupId, id)) {
        await this.poolRepository.addMember(pool.id, id);
      }
    }
  }

  /** Repeats the original custom split, or splits equally among whoever is in the tab now. */
  private async sharesFor(
    template: IExpense,
    paidBy: string,
    members: Array<{ userId: string; joinedAt: Date }>,
  ): Promise<Array<{ userId: string; amount: string }>> {
    const { nextBill } = template;
    const [original, homeMembers] = await Promise.all([
      nextBill?.splits.map((s) => ({ owedBy: s.userId, amount: s.amount })) ??
        this.expenseRepository.getSplitsByExpense(template.id),
      this.poolRepository.getMembers(template.poolId),
    ]);
    const amounts = original.map((s) => parseFloat(s.amount));
    const included = new Set(original.map((s) => s.owedBy));
    const isEven = Math.max(...amounts) - Math.min(...amounts) <= ROUNDING_TOLERANCE;
    // Nobody was in the folder back then if the bill was moved into it later
    const setUpAt = nextBill ? new Date(nextBill.at) : template.createdAt;
    const then = homeMembers.filter((m) => m.joinedAt <= setUpAt);
    const wasEveryone = then.length > 0 && then.every((m) => included.has(m.userId));
    const allStillHere = original.every((s) => members.some((m) => m.userId === s.owedBy));

    if (original.length > 0 && allStillHere && !(isEven && wasEveryone)) {
      return original.map((s) => ({ userId: s.owedBy as string, amount: s.amount }));
    }
    return splitEqually(
      parseFloat((nextBill ?? template).amount),
      members.map((m) => m.userId),
      paidBy,
    );
  }
}
