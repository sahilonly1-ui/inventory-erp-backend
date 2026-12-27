import { z } from 'zod';

export const PASSWORD_MAX_AGE_DAYS = 365;
export const PASSWORD_RULE = 'Password needs at least 12 characters with a letter, a number and a special character such as ! or @';

/** The rule for every new password. Old ones keep working until an administrator requires the rule. */
export const newPassword = z.string().max(128)
  .refine(p => p.length >= 12 && /[A-Za-z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9\s]/.test(p), { message: PASSWORD_RULE });
