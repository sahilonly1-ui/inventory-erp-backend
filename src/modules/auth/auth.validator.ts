import { z } from 'zod';

import { newPassword } from './password.policy';

export const loginSchema = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(1),
  code: z.string().max(40).optional(),   // from the authenticator app, or a recovery code
});

export const startTwoStepSchema = z.object({ password: z.string().min(1), code: z.string().max(40).optional() });
export const confirmTwoStepSchema = z.object({ code: z.string().min(6).max(12) });
export const requiredSchema = z.object({ required: z.boolean() });

export const refreshSchema = z.object({
  refreshToken: z.string().min(20),
});

export const logoutSchema = refreshSchema;

export const forgotPasswordSchema = z.object({
  email: z.string().email().toLowerCase(),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(20),
  newPassword,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword,
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
