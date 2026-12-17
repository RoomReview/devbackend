import type { Response } from 'express';
import type { ApiResponse, AuthenticatedRequest } from '@/types';
import {
  getAdminAuditLogs,
  getAdminOverview,
  getAdminUsers,
  setUserActive,
} from '@/repositories/admin.repository';
import { ModerateReviewDto } from '@/dto/review.dto';
import {
  deleteReview as deleteReviewService,
  findReviewsForAdmin,
  moderateReview as moderateReviewService,
} from '@/services/review.service';
import { findUserByEmail, findUserById, getReviewNotificationRecipient } from '@/repositories/users.repository';
import { sendReviewModerationEmail } from '@/utils/email';
import logger from '@/utils/logger';
import { cancelSubscriptionAtPeriodEnd, endSubscriptionForBan } from '@/services/payment.service';
import { GrantReportCreditsDto } from '@/dto/admin.dto';
import {
  getReportCreditAccountUserId,
  grantAdminReportCredits,
} from '@/repositories/billing.repository';
import { EntityNotFoundError, UnauthorizedError } from '@/utils/custom-error';

export const getOverview = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await getAdminOverview();
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Administrative overview fetched successfully',
  };
  res.status(200).json(response);
};

export const getUsers = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await getAdminUsers();
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Administrative users fetched successfully',
  };
  res.status(200).json(response);
};

export const grantReportCredits = async (
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> => {
  const input = GrantReportCreditsDto.parse(req.body);
  const adminEmail = req.user?.email;
  if (!adminEmail) {
    throw new UnauthorizedError({
      message: 'Administrator authentication is required',
    });
  }

  const recipient = await findUserByEmail(input.email, { userId: true, email: true });
  if (!recipient) {
    throw new EntityNotFoundError({
      message: 'No user account was found for that email address.',
      code: 'ENTITY_NOT_FOUND',
    });
  }

  const creditAccountUserId = await getReportCreditAccountUserId(recipient.userId);
  const credited = await grantAdminReportCredits({
    userId: creditAccountUserId,
    credits: input.credits,
    adminEmail,
  });
  const creditAccount = creditAccountUserId === recipient.userId
    ? recipient
    : await findUserById(creditAccountUserId, { email: true });
  const data = {
    email: recipient.email,
    creditAccountEmail: creditAccount?.email ?? recipient.email,
    creditsAdded: input.credits,
    balance: credited.balance,
  };
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Report credits added successfully',
  };
  res.status(200).json(response);
};

export const getAuditLogs = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const requestedLimit = Number(req.query.limit) || 50;
  const limit = Math.min(Math.max(Math.floor(requestedLimit), 1), 100);
  const data = await getAdminAuditLogs(limit);
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Administrative audit log fetched successfully',
  };
  res.status(200).json(response);
};

export const getReviews = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await findReviewsForAdmin();
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Reviews fetched successfully',
  };
  res.status(200).json(response);
};

export const deleteReview = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const reviewId = String(req.params.reviewId ?? '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reviewId)) {
    res.status(400).json({ success: false, statusCode: 400, error: 'A valid review ID is required' });
    return;
  }

  const deleted = await deleteReviewService(reviewId);
  if (!deleted) {
    res.status(404).json({ success: false, statusCode: 404, error: 'Review not found' });
    return;
  }

  const response: ApiResponse<null> = {
    success: true,
    statusCode: 200,
    data: null,
    message: 'Review deleted successfully',
  };
  res.status(200).json(response);
};

export const moderateReview = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const reviewId = String(req.params.reviewId ?? '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reviewId)) {
    res.status(400).json({ success: false, statusCode: 400, error: 'A valid review ID is required' });
    return;
  }

  const input = ModerateReviewDto.parse(req.body);
  const data = await moderateReviewService(reviewId, input.status, input.rejection_reason);
  if (!data) {
    res.status(404).json({ success: false, statusCode: 404, error: 'Pending review not found' });
    return;
  }

  const recipient = await getReviewNotificationRecipient(data.author_id);
  const shouldNotify = input.status === 'APPROVED'
    ? recipient?.emailOnReviewApproved
    : recipient?.emailOnReviewRejected;
  let notificationWarning: string | undefined;
  if (recipient && shouldNotify) {
    try {
      await sendReviewModerationEmail(
        recipient.email,
        recipient.firstName,
        data.title,
        input.status,
        input.rejection_reason,
      );
    } catch (error) {
      notificationWarning = 'The review was updated, but its email notification could not be sent.';
      logger.error(
        { service: 'ReviewModeration', function: 'sendReviewModerationEmail' },
        notificationWarning,
        { reviewId, status: input.status, error },
      );
    }
  }

  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: notificationWarning
      ?? (input.status === 'APPROVED' ? 'Review approved and published' : 'Review rejected'),
  };
  res.status(200).json(response);
};

export const cancelUserSubscription = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await cancelSubscriptionAtPeriodEnd(String(req.params.userId), req.user!.userId);
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Subscription cancellation scheduled successfully',
  };
  res.status(200).json(response);
};

export const toggleUserBan = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const isActive = req.body.isActive === true;
  const userId = String(req.params.userId);
  if (!isActive) await endSubscriptionForBan(userId);
  const data = await setUserActive(userId, isActive);
  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: isActive ? 'User unbanned successfully' : 'User banned successfully',
  };
  res.status(200).json(response);
};
