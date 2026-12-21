import { z } from 'zod';

const RESERVED = /^(admin|administrator|support|help|system|apple|all_?even.*|billbot.*)$/;
const isAllowed = (username: string) =>
  /^[a-z0-9_]{3,20}$/.test(username) && !RESERVED.test(username);

/** Takes "@Ada_O" as well as "ada_o". */
export const cleanUsername = (typed: string) => typed.trim().replace(/^@/, '').toLowerCase();

export const Username = z
  .string()
  .transform(cleanUsername)
  .refine((u) => /^[a-z0-9_]{3,20}$/.test(u), 'Use 3 to 20 letters, numbers or underscores.')
  .refine(isAllowed, 'That username isn’t available.');

/** "Zoë Ünal" gives zoe, then zoe2, zoe3 and so on, then random numbers. */
export function* usernamesFor(name: string): Generator<string> {
  const first = name.trim().split(/\s+/)[0].normalize('NFKD').toLowerCase();
  const base = first.replace(/[^a-z0-9]/g, '').slice(0, 14) || 'friend';
  for (let n = 1; ; n++) {
    const end = n === 1 ? '' : n <= 20 ? n : 1000 + Math.floor(Math.random() * 99000);
    if (isAllowed(`${base}${end}`)) yield `${base}${end}`;
  }
}

/** Postgres refused a value because someone else has it. */
export const isTaken = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return (e.code ?? e.cause?.code) === '23505';
};
