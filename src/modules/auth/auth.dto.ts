import { z } from 'zod';

export const GoogleAuthSchema = z.object({
  idToken: z.string().min(1, 'idToken is required'),
  /** The phone's currency, for a new account. */
  currency: z.string().max(5).nullable().optional(),
});
export type GoogleAuthDTO = z.infer<typeof GoogleAuthSchema>;

export const AppleAuthSchema = z.object({
  identityToken: z.string().min(1, 'identityToken is required'),
  fullName: z
    .object({
      givenName: z.string().nullable().optional(),
      familyName: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  email: z.string().email().nullable().optional(),
  currency: z.string().max(5).nullable().optional(),
});
export type AppleAuthDTO = z.infer<typeof AppleAuthSchema>;

export const ReviewAuthSchema = z.object({
  email: z.string().min(1).max(255),
  password: z.string().min(1).max(255),
});
export type ReviewAuthDTO = z.infer<typeof ReviewAuthSchema>;
