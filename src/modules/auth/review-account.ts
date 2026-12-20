import crypto from 'crypto';
import { inject, injectable } from 'tsyringe';
import { v4 as uuidv4 } from 'uuid';
import { CONSTANTS } from '@/common/configuration/constants';
import { ResourceNotFoundException, UnAuthorizedException } from '@/common/exception';
import Database from '@/common/lib/database';
import { IUser } from '@/modules/users/users.interface';
import { IUserRepository } from '@/modules/users/users.repository';
import { ReviewSamples } from './review-samples';

const MIN_PASSWORD_LENGTH = 12;

const isSame = (a: string, b: string): boolean => {
  const hash = (text: string) => crypto.createHash('sha256').update(text).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

/**
 * The one account that signs in with a password, for Apple's App Review team. They can't use
 * someone's Google or Apple account. It only exists while REVIEW_EMAIL and REVIEW_PASSWORD are set,
 * and only ever sees made-up people and groups.
 */
@injectable()
export class ReviewAccount {
  constructor(
    @inject('IUserRepository') private userRepository: IUserRepository,
    @inject(ReviewSamples) private samples: ReviewSamples,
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
      await this.samples.replaceOld(existing.id);
      return { user: existing, isNewUser: false };
    }
    return { user: await this.create(expected), isNewUser: true };
  }

  private create(email: string): Promise<IUser> {
    return this.db.transaction(async () => {
      const me = await this.userRepository.create({ id: uuidv4(), name: 'Sam', email });
      await this.samples.add(me.id);
      return me;
    });
  }
}
