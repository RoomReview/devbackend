import { Router } from 'express';
import { object, string } from 'zod';
import { authenticate } from '@/middleware/auth.middleware';
import { validateRequest } from '@/middleware/validation.middleware';
import * as paymentController from '@/controllers/payment.controller';
import { SubscriptionChangeDto } from '@/dto/subscription.dto';

const router = Router();

router.get('/subscription/plans', paymentController.getSubscriptionPlans);
router.get('/orders', authenticate, paymentController.getOrderHistory);
router.get('/checkout/:sessionId', authenticate, paymentController.confirmCheckout);
router.get('/billing', authenticate, paymentController.getBilling);
router.patch('/subscription', authenticate, validateRequest({ body: SubscriptionChangeDto }), paymentController.updateSubscription);
router.post(
  '/subscription/promo-code',
  authenticate,
  validateRequest({ body: object({ promoCode: string().trim().min(1).max(80) }) }),
  paymentController.validateSubscriptionPromoCode,
);
router.post('/subscription/checkout', authenticate, paymentController.createSubscriptionCheckout);
router.post('/reports/:reportId/checkout', authenticate, paymentController.createCheckout);

export default router;
