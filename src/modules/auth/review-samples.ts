import crypto from 'crypto';
import { inject, injectable } from 'tsyringe';
import { and, eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import Database from '@/common/lib/database';
import { formatMoney } from '@/common/utils/currency';
import { splitEqually } from '@/common/utils/money';
import { nameForMonth } from '@/common/utils/month-tab';
import { ActivitySchema } from '@/modules/activities/activities.schema';
import { CategorySchema } from '@/modules/categories/categories.schema';
import { IExpenseRepository } from '@/modules/expenses/expenses.repository';
import { GroupMemberSchema, GroupSchema } from '@/modules/groups/groups.schema';
import { NotificationSchema } from '@/modules/notifications/notifications.schema';
import { ExpensePoolSchema, PoolMemberSchema } from '@/modules/pools/pools.schema';
import { SettlementSchema } from '@/modules/settlements/settlements.schema';
import { UserSchema } from '@/modules/users/users.schema';
import { IUserRepository } from '@/modules/users/users.repository';

interface Group {
  id: string;
  currency: string;
  people: string[];
}
interface Folder {
  id: string;
  name: string;
  group: Group;
}
/** Who paid, how much, what for, its category, when, and when it comes round again. */
type Bill = [paidBy: string, amount: number, what: string, slug: string, at: Date, next?: Date];

const DAY = 24 * 60 * 60 * 1000;

/** The made-up people, groups and payments that the App Review account starts with. */
@injectable()
export class ReviewSamples {
  constructor(
    @inject('IUserRepository') private userRepository: IUserRepository,
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject(Database) private db: Database,
  ) {}

  /** Swaps the first version of the sample, one Family group in naira, for the one below. */
  async replaceOld(me: string): Promise<void> {
    const groups = await this.db.client
      .select({ id: GroupSchema.id, name: GroupSchema.name, currency: GroupSchema.currency })
      .from(GroupSchema)
      .innerJoin(GroupMemberSchema, eq(GroupMemberSchema.groupId, GroupSchema.id))
      .where(and(eq(GroupSchema.createdBy, me), eq(GroupMemberSchema.userId, me)));
    const old = groups.find((g) => g.name === 'Family' && g.currency === 'NGN');
    if (groups.length !== 1 || !old) return;

    const members = await this.db.client
      .select({ id: UserSchema.id, name: UserSchema.name, email: UserSchema.email })
      .from(GroupMemberSchema)
      .innerJoin(UserSchema, eq(UserSchema.id, GroupMemberSchema.userId))
      .where(eq(GroupMemberSchema.groupId, old.id));
    const others = members.filter((m) => m.id !== me);
    // Made-up people have no email. Anyone who does is real, so leave their group alone
    if (others.some((m) => m.email)) return;

    await this.db.transaction(async () => {
      await this.db.client.delete(GroupSchema).where(eq(GroupSchema.id, old.id));
      await this.db.client.delete(NotificationSchema).where(eq(NotificationSchema.userId, me));
      await this.userRepository.update(me, { currency: 'USD' });
      await this.add(me, new Map(others.map((m) => [m.name, m.id])));
    });
  }

  async add(me: string, known = new Map<string, string>()): Promise<void> {
    const person = async (name: string) =>
      known.get(name) ?? (await this.userRepository.create({ id: uuidv4(), name })).id;
    const ada = await person('Ada');
    const chi = await person('Chi');
    const musa = await person('Musa');
    const tolu = await person('Tolu');
    const zee = await person('Zee');

    const now = new Date();
    const month = (ago: number, day = 1) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, day, 9));
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    /** Some days ago, but never before this month began. */
    const recent = (days: number) => new Date(Math.max(now.getTime() - days * DAY, monthStart));

    // Everyone paid up in the months before, and this month is still open
    const family = await this.group(me, 'Family', '🏠', '#1B7A48', 'USD', [me, ada, chi]);
    for (const ago of [5, 4, 3, 2, 1]) {
      const folder = await this.folder(family, nameForMonth([], month(ago)), month(ago));
      await this.bills(folder, [
        [me, 45, 'Internet', 'internet', month(ago, 3)],
        [chi, 60 + ago * 4.5, 'Light bill', 'electricity', month(ago, 8)],
        [ada, 110 + ((ago * 37) % 50), 'Groceries', 'groceries', month(ago, 14)],
        [me, 24.5, 'Water', 'water', month(ago, 20)],
      ]);
      await this.payUp(folder, month(ago, 27));
    }
    const thisMonth = await this.folder(family, nameForMonth([], recent(0)), new Date(monthStart));
    await this.bills(thisMonth, [
      [me, 45, 'Internet', 'internet', recent(9), month(-1, 3)],
      [ada, 32, 'Cooking gas', 'gas', recent(6)],
      [chi, 28.5, 'Birthday cake', 'gifts', recent(3)],
      [ada, 96.4, 'Groceries', 'groceries', recent(0.2)],
    ]);

    // Two people say they have paid, and one hasn't yet
    const flat = await this.group(me, 'Flatmates', '🍕', '#F5A823', 'USD', [me, musa, tolu, zee]);
    const before = await this.folder(flat, nameForMonth([], month(1)), month(1));
    await this.bills(before, [
      [me, 1200, 'Rent', 'rent', month(1, 2)],
      [tolu, 60, 'Cleaning', 'home_improvement', month(1, 11)],
      [musa, 78.2, 'Light bill', 'electricity', month(1, 16)],
    ]);
    await this.payUp(before, month(1, 26));
    const current = await this.folder(flat, nameForMonth([], recent(0)), new Date(monthStart));
    await this.bills(current, [
      [me, 1200, 'Rent', 'rent', recent(8)],
      [musa, 84.6, 'Light bill', 'electricity', recent(5)],
      [tolu, 60, 'Cleaning', 'home_improvement', recent(4)],
    ]);
    await this.payment(current, musa, me, 251.55, recent(1));
    await this.payment(current, zee, me, 150, recent(0.1));

    // Another currency, where Ada hasn't said yes to the payment yet
    const trip = await this.group(me, 'Lisbon trip', '✈️', '#145939', 'EUR', [me, ada, musa]);
    const weekend = await this.folder(trip, 'Long weekend', recent(7));
    await this.bills(weekend, [
      [ada, 240, 'Apartment', 'travel', recent(7)],
      [me, 42, 'Museum tickets', 'entertainment', recent(5)],
      [musa, 85.5, 'Seafood dinner', 'eating_out', recent(4)],
    ]);
    await this.payment(weekend, me, ada, 80.5, recent(0.5));

    // Nothing left to pay
    const club = await this.group(me, 'Dinner club', '🎉', '#C8F0D8', 'USD', [me, chi, tolu]);
    const dinners = await this.folder(club, nameForMonth([], month(1)), month(1));
    await this.bills(dinners, [
      [tolu, 72, 'Pizza night', 'eating_out', month(1, 6)],
      [me, 54, 'Sushi', 'eating_out', month(1, 21)],
    ]);
    await this.payUp(dinners, month(1, 25));
  }

  private async group(
    me: string,
    name: string,
    emoji: string,
    color: string,
    currency: string,
    people: string[],
  ): Promise<Group> {
    const id = uuidv4();
    await this.db.client.insert(GroupSchema).values({
      id,
      name,
      emoji,
      color,
      currency,
      inviteCode: crypto.randomBytes(5).toString('hex').toUpperCase(),
      createdBy: me,
    });
    await this.db.client.insert(GroupMemberSchema).values(
      people.map((userId) => ({
        groupId: id,
        userId,
        role: userId === me ? 'admin' : 'member',
      })),
    );
    return { id, currency, people };
  }

  private async folder(group: Group, name: string, createdAt: Date): Promise<Folder> {
    const id = uuidv4();
    await this.db.client
      .insert(ExpensePoolSchema)
      .values({ id, groupId: group.id, name, createdBy: group.people[0], createdAt });
    await this.db.client
      .insert(PoolMemberSchema)
      .values(group.people.map((userId) => ({ poolId: id, userId, joinedAt: createdAt })));
    return { id, name, group };
  }

  private async bills({ id: poolId, group }: Folder, bills: Bill[]): Promise<void> {
    const { currency, people } = group;
    for (const [paidBy, amount, description, slug, createdAt, next] of bills) {
      const [category] = await this.db.client
        .select({ id: CategorySchema.id })
        .from(CategorySchema)
        .where(eq(CategorySchema.slug, slug));
      const expense = {
        id: uuidv4(),
        poolId,
        paidBy,
        createdBy: paidBy,
        amount: amount.toFixed(2),
        currency,
        description,
        categoryId: category?.id ?? null,
        createdAt,
        ...(next && {
          isRecurring: true,
          recurrenceFrequency: 'monthly',
          nextOccurrenceAt: next,
        }),
      };
      await this.expenseRepository.createWithShares(expense, splitEqually(amount, people, paidBy));
      await this.log(paidBy, poolId, 'expense.created', createdAt, {
        expense_id: expense.id,
        amount: expense.amount,
        currency,
        description,
      });
    }
  }

  /** Everyone in the folder pays what they owe, and it is confirmed. */
  private async payUp(folder: Folder, at: Date): Promise<void> {
    const nets = await this.expenseRepository.getNetBalances({ poolId: folder.id });
    const cents = [...nets].map(([id, net]) => ({ id, left: Math.round(net * 100) }));
    for (const from of cents.filter((p) => p.left < 0)) {
      for (const to of cents.filter((p) => p.left > 0)) {
        const amount = Math.min(-from.left, to.left);
        if (amount <= 0) continue;
        from.left += amount;
        to.left -= amount;
        await this.payment(folder, from.id, to.id, amount / 100, at, true);
      }
    }
    await this.expenseRepository.settleAllSplits({ poolId: folder.id });
  }

  private async payment(
    folder: Folder,
    fromUser: string,
    toUser: string,
    value: number,
    createdAt: Date,
    isConfirmed = false,
  ): Promise<void> {
    const { currency, id: groupId, people } = folder.group;
    const id = uuidv4();
    const amount = value.toFixed(2);
    const confirmedAt = new Date(createdAt.getTime() + 60 * 60 * 1000);
    await this.db.client.insert(SettlementSchema).values({
      id,
      poolId: isConfirmed ? folder.id : null,
      groupId,
      fromUser,
      toUser,
      amount,
      currency,
      createdAt,
      ...(isConfirmed && { status: 'settled', confirmedAt }),
    });
    const about = { settlement_id: id, amount, currency };
    await this.log(fromUser, folder.id, 'settlement.submitted', createdAt, {
      ...about,
      to_user_id: toUser,
    });
    if (isConfirmed) {
      await this.log(toUser, folder.id, 'settlement.confirmed', confirmedAt, {
        ...about,
        from_user_id: fromUser,
      });
    }

    // The same messages the real thing sends, for the account's owner only
    const [me] = people;
    const isWaitingForMe = !isConfirmed && toUser === me;
    if (!isWaitingForMe && !(isConfirmed && fromUser === me)) return;
    await this.db.client.insert(NotificationSchema).values({
      id: uuidv4(),
      userId: me,
      type: isWaitingForMe ? 'settlement.submitted' : 'settlement.confirmed',
      title: isWaitingForMe ? 'Payment awaiting confirmation' : 'Your payment was confirmed',
      body: isWaitingForMe
        ? `You have a payment of ${formatMoney(currency, amount)} waiting for your confirmation.`
        : `Your payment of ${formatMoney(currency, amount)} has been confirmed.`,
      metadata: {
        action: isWaitingForMe ? 'confirm_settlement' : 'view_settlement',
        settlement_id: id,
        pool_id: isConfirmed ? folder.id : null,
        group_id: groupId,
        amount,
      },
      isRead: isConfirmed,
      createdAt: isConfirmed ? confirmedAt : createdAt,
    });
  }

  private async log(
    actorId: string,
    poolId: string,
    type: string,
    createdAt: Date,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.db.client
      .insert(ActivitySchema)
      .values({ id: uuidv4(), actorId, poolId, type, metadata, createdAt });
  }
}
