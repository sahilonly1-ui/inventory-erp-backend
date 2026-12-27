import { Router } from 'express';
import { authController } from './auth.controller';
import { authenticate } from '../../middlewares/authenticate';
import { authorize } from '../../middlewares/authorize';
import { WILDCARD } from '../../constants/permissions';
import { validate } from '../../middlewares/validate';
import { authLimiter } from '../../middlewares/rateLimiter';
import {
  loginSchema,
  refreshSchema,
  logoutSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  startTwoStepSchema,
  confirmTwoStepSchema,
  requiredSchema,
} from './auth.validator';

const router = Router();

router.post('/login', authLimiter, validate(loginSchema), authController.login);
router.post('/refresh', authLimiter, validate(refreshSchema), authController.refresh);
router.post('/logout', validate(logoutSchema), authController.logout);
router.post('/forgot-password', authLimiter, validate(forgotPasswordSchema), authController.forgotPassword);
router.post('/reset-password', authLimiter, validate(resetPasswordSchema), authController.resetPassword);

router.post('/change-password', authLimiter, authenticate, validate(changePasswordSchema), authController.changePassword);
router.get('/me', authenticate, authController.me);

router.post('/two-step/start', authLimiter, authenticate, validate(startTwoStepSchema), authController.startTwoStep);
router.post('/two-step/confirm', authLimiter, authenticate, validate(confirmTwoStepSchema), authController.confirmTwoStep);
// Administrators only: who has set it up, whether everyone must, and help for a lost phone.
router.get('/security', authenticate, authorize(WILDCARD), authController.securityOverview);
router.put('/security', authenticate, authorize(WILDCARD), validate(requiredSchema), authController.setRequired);
router.delete('/two-step/:id', authenticate, authorize(WILDCARD), authController.resetTwoStep);

export default router;
