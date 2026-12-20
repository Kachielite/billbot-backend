import crypto from 'crypto';
import { inject, injectable } from 'tsyringe';
import { eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { CONSTANTS } from '@/common/configuration/constants';
import { ResourceNotFoundException, UnAuthorizedException } from '@/common/exception';
import Database from '@/common/lib/database';
import { splitEqually } from '@/common/utils/money';
import { nameForMonth } from '@/common/utils/month-tab';
import { CategorySchema } from '@/modules/categories/categories.schema';
import { IExpenseRepository } from '@/modules/expenses/expenses.repository';
import { GroupMemberSchema, GroupSchema } from '@/modules/groups/groups.schema';
import { ExpensePoolSchema, PoolMemberSchema } from '@/modules/pools/pools.schema';
import { IUser } from '@/modules/users/users.interface';
import { IUserRepository } from '@/modules/users/users.repository';

const MIN_PASSWORD_LENGTH = 12;

const isSame = (a: string, b: string): boolean => {
  const hash = (text: string) => crypto.createHash('sha256').update(text).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

/**
 * The one account that signs in with a password, for Apple's App Review team. They can't use
 * someone's Google or Apple account. It only exists while REVIEW_EMAIL and REVIEW_PASSWORD are set,
 * and only ever sees the made-up group created here.
 */
@injectable()
export class ReviewAccount {
  constructor(
    @inject('IUserRepository') private userRepository: IUserRepository,
    @inject('IExpenseRepository') private expenseRepository: IExpenseRepository,
    @inject(Database) private db: Database,
  ) {}

  async open(email: string, password: string): Promise<{ user: IUser; isNewUser: boolean }> {
    const expected = CONSTANTS.REVIEW_EMAIL.trim().toLowerCase();
    if (!expected || CONSTANTS.REVIEW_PASSWORD.length < MIN_PASSWORD_LENGTH) {
      throw new ResourceNotFoundException('Password sign-in is not available.');
    }
    const matches = [
      isSame(email.trim().toLowerCase(), expected),
      isSame(password, CONSTANTS.REVIEW_PASSWORD),
    ];
    if (matches.includes(false)) throw new UnAuthorizedException('Wrong email or password.');

    const existing = await this.userRepository.findByEmail(expected);
    if (existing) {
      // Never hand out a real person's account, whatever address was configured
      if (existing.googleId || existing.appleId) {
        throw new ResourceNotFoundException('Password sign-in is not available.');
      }
      return { user: existing, isNewUser: false };
    }
    return { user: await this.create(expected), isNewUser: true };
  }

  private create(email: string): Promise<IUser> {
    return this.db.transaction(async () => {
      const add = (name: string, address: string | null = null) =>
        this.userRepository.create({ id: uuidv4(), name, email: address, currency: 'NGN' });
      const me = await add('Sam', email);
      const ada = await add('Ada');
      const chi = await add('Chi');
      const ids = [me.id, ada.id, chi.id];

      const groupId = uuidv4();
      await this.db.client.insert(GroupSchema).values({
        id: groupId,
        name: 'Family',
        emoji: '🏠',
        color: '#1B7A48',
        inviteCode: crypto.randomBytes(5).toString('hex').toUpperCase(),
        createdBy: me.id,
      });
      await this.db.client
        .insert(GroupMemberSchema)
        .values(ids.map((userId, i) => ({ groupId, userId, role: i === 0 ? 'admin' : 'member' })));

      const now = new Date();
      const before = new Date(now);
      before.setUTCDate(0);
      const past = await this.addFolder(groupId, ids, before);
      await this.addExpense(past, ids, chi.id, 30000, 'Light bill', 'electricity', before);
      await this.addExpense(past, ids, me.id, 15000, 'Water', 'water', before);
      const current = await this.addFolder(groupId, ids, now);
      await this.addExpense(current, ids, me.id, 15000, 'Internet', 'internet', now);
      await this.addExpense(current, ids, ada.id, 22000, 'Cooking gas', 'gas', now);
      await this.addExpense(current, ids, ada.id, 38000, 'Groceries', 'groceries', now);
      return me;
    });
  }

  private async addFolder(groupId: string, people: string[], createdAt: Date): Promise<string> {
    const id = uuidv4();
    await this.db.client
      .insert(ExpensePoolSchema)
      .values({ id, groupId, name: nameForMonth([], createdAt), createdBy: people[0], createdAt });
    await this.db.client
      .insert(PoolMemberSchema)
      .values(people.map((userId) => ({ poolId: id, userId, joinedAt: createdAt })));
    return id;
  }

  private async addExpense(
    poolId: string,
    people: string[],
    paidBy: string,
    amount: number,
    description: string,
    slug: string,
    createdAt: Date,
  ): Promise<void> {
    const [category] = await this.db.client
      .select({ id: CategorySchema.id })
      .from(CategorySchema)
      .where(eq(CategorySchema.slug, slug));
    await this.expenseRepository.createWithShares(
      {
        id: uuidv4(),
        poolId,
        paidBy,
        createdBy: paidBy,
        amount: amount.toString(),
        currency: 'NGN',
        description,
        categoryId: category?.id ?? null,
        createdAt,
      },
      splitEqually(amount, people, paidBy),
    );
  }
}
