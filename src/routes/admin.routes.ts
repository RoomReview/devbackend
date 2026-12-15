import { Router } from 'express';
import * as adminController from '@/controllers/admin.controller';
import { authenticate, authorize } from '@/middleware/auth.middleware';
import { validateRequest } from '@/middleware/validation.middleware';
import { ModerateReviewDto } from '@/dto/review.dto';
import { GrantReportCreditsDto } from '@/dto/admin.dto';
import { auditAdminAction } from '@/middleware/admin-audit.middleware';
import * as locationScoreController from '@/controllers/location-score.controller';
import * as subscriptionPromoController from '@/controllers/subscription-promo.controller';
import { CreateSubscriptionPromoDto, SubscriptionPromoParamsDto, UpdateSubscriptionPromoDto } from '@/dto/subscription-promo.dto';
import {
  LocationScoreKindDto, LocationScoreParamsDto, LocationScorePreviewDto, LocationScoreSaveDto, LocationScoreSearchDto,
} from '@/dto/location-score.dto';

const router = Router();
const locationScoreRouter = Router();

locationScoreRouter.use(authenticate, authorize('manage:locations'));
locationScoreRouter.get('/:kind', validateRequest({ params: LocationScoreKindDto, query: LocationScoreSearchDto }), locationScoreController.searchLocations);
locationScoreRouter.get('/:kind/:id', validateRequest({ params: LocationScoreParamsDto }), locationScoreController.getLocation);
locationScoreRouter.post('/:kind/:id/preview', validateRequest({ params: LocationScoreParamsDto, body: LocationScorePreviewDto }), locationScoreController.previewLocation);
locationScoreRouter.patch('/:kind/:id', validateRequest({ params: LocationScoreParamsDto, body: LocationScoreSaveDto }), auditAdminAction, locationScoreController.saveLocation);
router.use('/location-scores', locationScoreRouter);

const promoRouter = Router();
promoRouter.use(authenticate, authorize('manage:users'));
promoRouter.get('/', subscriptionPromoController.list);
promoRouter.post('/', validateRequest({ body: CreateSubscriptionPromoDto }), auditAdminAction, subscriptionPromoController.create);
promoRouter.patch('/:id', validateRequest({ params: SubscriptionPromoParamsDto, body: UpdateSubscriptionPromoDto }), auditAdminAction, subscriptionPromoController.update);
router.use('/promo-codes', promoRouter);

router.get('/overview', authenticate, authorize('view:users:all'), auditAdminAction, adminController.getOverview);
router.get('/users', authenticate, authorize('view:users:all'), auditAdminAction, adminController.getUsers);
router.post(
  '/report-credits',
  authenticate,
  authorize('manage:users'),
  auditAdminAction,
  validateRequest({ body: GrantReportCreditsDto }),
  adminController.grantReportCredits,
);
router.get('/audit-logs', authenticate, authorize('view:admin:audit-logs'), auditAdminAction, adminController.getAuditLogs);
router.get('/reviews', authenticate, authorize('manage:reviews'), auditAdminAction, adminController.getReviews);
router.delete('/reviews/:reviewId', authenticate, authorize('manage:reviews'), auditAdminAction, adminController.deleteReview);
router.patch(
  '/reviews/:reviewId/moderation',
  authenticate,
  authorize('manage:reviews'),
  auditAdminAction,
  validateRequest({ body: ModerateReviewDto }),
  adminController.moderateReview,
);
router.post('/users/:userId/cancel-subscription', authenticate, authorize('manage:users'), auditAdminAction, adminController.cancelUserSubscription);
router.patch('/users/:userId/ban', authenticate, authorize('manage:users'), auditAdminAction, adminController.toggleUserBan);

export default router;
