import { Request, Response } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { BadRequestError, UnauthorizedError } from '../../common/errors';
import { isProd } from '../../config/env';
import { prisma } from '../../config/prisma';
import { writeAudit } from '../../common/audit.service';
import { forgetUserAccess } from '../../middlewares/authenticate';
import { authService } from './auth.service';
import * as security from './security.service';
import { RequestContext } from './auth.dto';

const ctx = (req: Request): RequestContext => ({
  ip: req.ip ?? null,
  userAgent: req.get('user-agent') ?? null,
});

export const authController = {
  login: asyncHandler(async (req: Request, res: Response) => {
    const { email, password, code } = req.body;
    const result = await authService.login(email, password, ctx(req), code);
    ok(res, result);
  }),

  refresh: asyncHandler(async (req: Request, res: Response) => {
    const tokens = await authService.refresh(req.body.refreshToken);
    ok(res, tokens);
  }),

  logout: asyncHandler(async (req: Request, res: Response) => {
    await authService.logout(req.body.refreshToken);
    ok(res, { message: 'Logged out' });
  }),

  forgotPassword: asyncHandler(async (req: Request, res: Response) => {
    const token = await authService.forgotPassword(req.body.email);
    // Generic response prevents account enumeration. Token surfaced only in dev.
    ok(res, {
      message: 'If the account exists, a reset link has been sent',
      ...(isProd ? {} : { devToken: token }),
    });
  }),

  resetPassword: asyncHandler(async (req: Request, res: Response) => {
    await authService.resetPassword(req.body.token, req.body.newPassword);
    ok(res, { message: 'Password updated' });
  }),

  changePassword: asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    ok(res, { message: 'Password changed', ...(await authService.changePassword(req.user.id, req.body.currentPassword, req.body.newPassword)) });
    forgetUserAccess(req.user.id);
  }),

  // Two-step sign-in
  startTwoStep: asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await security.startTwoStep(req.user.id, req.body.password, req.body.code));
  }),
  confirmTwoStep: asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    const done = await security.confirmTwoStep(req.user, req.body.code);
    await writeAudit(prisma, { userId: req.user.id, action: 'UPDATE', entityName: 'users', entityId: req.user.id, newValue: { event: 'TWO_STEP_ON' }, ipAddress: req.ip ?? null });
    forgetUserAccess(req.user.id);
    ok(res, done);
  }),
  securityOverview: asyncHandler(async (_req: Request, res: Response) => { ok(res, await security.overview()); }),
  setRequired: asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    await security.setRequired(req.user.id, req.body.required);
    await writeAudit(prisma, { userId: req.user.id, action: 'UPDATE', entityName: 'users', entityId: req.user.id, newValue: { event: 'TWO_STEP_REQUIRED', required: req.body.required }, ipAddress: req.ip ?? null });
    forgetUserAccess();
    ok(res, await security.overview());
  }),
  resetTwoStep: asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    if (req.params.id === req.user.id) throw new BadRequestError('For your own account use Sign-in security, with a recovery code if the phone is lost');
    await security.clearTwoStep(req.params.id);
    await writeAudit(prisma, { userId: req.user.id, action: 'UPDATE', entityName: 'users', entityId: req.params.id, newValue: { event: 'TWO_STEP_RESET' }, ipAddress: req.ip ?? null });
    forgetUserAccess(req.params.id);
    ok(res, await security.overview());
  }),

  me: asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await authService.me(req.user.id));
  }),
};
