import { Router } from 'express';
import { object, string } from 'zod';
import { authenticate } from '@/middleware/auth.middleware';
import { validateRequest } from '@/middleware/validation.middleware';
import * as paymentController from '@/controllers/payment.controller';
import { SubscriptionChangeDto, SubscriptionUpgradeDto, SubscriptionUpgradePreviewDto } from '@/dto/subscription.dto';
import { rateLimit } from '@/middleware/rateLimit.middleware';
import type { AuthenticatedRequest } from '@/types';

const router = Router();

router.get('/subscription/plans', paymentController.getSubscriptionPlans);
router.get('/orders', authenticate, paymentController.getOrderHistory);
router.get('/checkout/:sessionId', authenticate, paymentController.confirmCheckout);
router.get('/billing', authenticate, paymentController.getBilling);
router.patch(
  '/subscription',
  authenticate,
  rateLimit({ name: 'subscription-changes', limit: 12, windowMs: 60_000, key: (req: AuthenticatedRequest) => req.user!.userId }),
  validateRequest({ body: SubscriptionChangeDto }),
  paymentController.updateSubscription,
);
router.post('/subscription/card', authenticate,
  rateLimit({ name: 'subscription-card', limit: 8, windowMs: 60_000, key: (req: AuthenticatedRequest) => req.user!.userId }),
  paymentController.createSubscriptionCardCheckout);
router.post('/subscription/card/confirm', authenticate,
  validateRequest({ body: object({ sessionId: string().regex(/^cs_(test|live)_[A-Za-z0-9]+$/).max(255) }).strict() }),
  paymentController.confirmSubscriptionCard);
router.post('/subscription/upgrade/preview', authenticate,
  validateRequest({ body: SubscriptionUpgradePreviewDto }), paymentController.previewSubscriptionUpgrade);
router.post('/subscription/upgrade', authenticate,
  rateLimit({ name: 'subscription-changes', limit: 12, windowMs: 60_000, key: (req: AuthenticatedRequest) => req.user!.userId }),
  validateRequest({ body: SubscriptionUpgradeDto }), paymentController.upgradeSubscription);
router.post(
  '/subscription/promo-code',
  authenticate,
  validateRequest({ body: object({ promoCode: string().trim().min(1).max(80) }) }),
  paymentController.validateSubscriptionPromoCode,
);
router.post('/subscription/checkout', authenticate, paymentController.createSubscriptionCheckout);
router.post('/reports/:reportId/checkout', authenticate, paymentController.createCheckout);

export default router;
