import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ update: vi.fn(), revoke: vi.fn(), audit: vi.fn() }));
vi.mock('../config/prisma', () => {
  const tx = { user: { update: db.update }, refreshToken: { updateMany: db.revoke }, auditLog: { create: db.audit } };
  return { prisma: { $executeRawUnsafe: async () => 1, $queryRawUnsafe: async (s: string) => (s.includes('FROM users') ? [{ email: 'x@b.c', fullName: 'A', passwordHash: 'old' }] : [{ oldPasswords: [] }]), $transaction: (fn: any) => fn(tx), user: { findFirst: async () => ({ id: 'u1', fullName: 'A', isActive: true, roles: [] }) } } };
});
vi.mock('../config/logger', () => ({ logger: { warn: () => {}, info: () => {}, error: () => {} } }));
import { userService } from '../modules/users/user.service';
import { updateUserSchema } from '../modules/users/user.validator';
import { verifyPassword } from '../utils/password.util';

describe('Reset Password on the Users page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.update.mockResolvedValue({ id: 'u1', email: 'a@b.c', fullName: 'A', isActive: true, createdAt: new Date(), roles: [] });
  });
  const body = { password: 'A-new-pass-123!' };

  it('accepts a password and refuses a short one or an empty request', () => {
    expect(updateUserSchema.parse(body)).toEqual(body);
    expect(updateUserSchema.safeParse({ password: 'short' }).success).toBe(false);
    expect(updateUserSchema.safeParse({}).success).toBe(false);
  });
  it('stores only a hash, ends sessions and keeps the password out of the audit log', async () => {
    await userService.update('u1', updateUserSchema.parse(body), 'admin', null, true);
    const data = db.update.mock.calls[0][0].data;
    expect(data.password).toBeUndefined();
    expect(await verifyPassword(data.passwordHash, body.password)).toBe(true);
    expect(db.revoke).toHaveBeenCalledOnce();
    expect(db.audit).toHaveBeenCalledOnce();
    expect(JSON.stringify(db.audit.mock.calls)).not.toContain(body.password);
  });
  it('is for administrators only', async () => {
    await expect(userService.update('u1', body, 'staff', null, false)).rejects.toThrow(/administrator/);
    expect(db.update).not.toHaveBeenCalled();
  });
  it('leaves the password and sessions alone for other edits', async () => {
    await userService.update('u1', { fullName: 'New name' }, 'staff', null, false);
    expect(db.update.mock.calls[0][0].data).not.toHaveProperty('passwordHash');
    expect(db.revoke).not.toHaveBeenCalled();
  });
});
