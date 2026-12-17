import type { Request, Response } from 'express';
import type { AuthenticatedRequest, ApiResponse } from '@/types';
import * as paymentService from '@/services/payment.service';
import { subscriptionPlans } from '@/config/subscription-plans';
import type { SubscriptionChange, SubscriptionUpgrade } from '@/dto/subscription.dto';

export const getSubscriptionPlans = (_req: Request, res: Response): void => {
  const plans = Object.entries(subscriptionPlans).map(([id, plan]) => ({ id, ...plan }));
  const response: ApiResponse<typeof plans> = { success: true, statusCode: 200, data: plans, message: 'Subscription plans fetched successfully' };
  res.status(200).json(response);
};

export const createCheckout = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.createCheckout(req.params.reportId as string, req.user!.userId);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data, message: 'Checkout session created' };
  res.status(200).json(response);
};

export const getOrderHistory = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.getOrderHistory(req.user!.userId);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data, message: 'Order history fetched successfully' };
  res.status(200).json(response);
};

export const handleWebhook = async (req: Request, res: Response): Promise<void> => {
  const signature = req.headers['stripe-signature'];
  const value = Array.isArray(signature) ? signature[0] : signature;
  const data = await paymentService.handleWebhook(req.body as Buffer, value ?? '');
  res.status(200).json(data);
};

export const webhookStatus = async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json({
    success: true,
    statusCode: 200,
    message: 'Stripe webhook endpoint is ready; send Stripe events with POST',
  });
};

export const createSubscriptionCheckout = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const planId = typeof req.body?.planId === 'string' ? req.body.planId : undefined;
  const promoCode = typeof req.body?.promoCode === 'string' ? req.body.promoCode : undefined;
  const data = await paymentService.createSubscriptionCheckout(req.user!.userId, planId, promoCode);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data, message: 'Subscription checkout created' };
  res.status(200).json(response);
};

export const validateSubscriptionPromoCode = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.validateSubscriptionPromoCode(req.user!.userId, req.body.promoCode);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const getBilling = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.getBilling(req.user!.userId);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data, message: 'Billing status fetched successfully' };
  res.status(200).json(response);
};

export const updateSubscription = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.updateOwnedSubscription(req.user!.userId, req.body as SubscriptionChange);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const createSubscriptionCardCheckout = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.createSubscriptionCardCheckout(req.user!.userId);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const confirmSubscriptionCard = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.confirmSubscriptionCard(req.user!.userId, req.body.sessionId);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const previewSubscriptionUpgrade = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.previewSubscriptionUpgrade(req.user!.userId, req.body.planId, req.body.timing ?? 'renewal');
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const upgradeSubscription = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const requested = req.body as SubscriptionUpgrade;
  const data = await paymentService.upgradeSubscription(req.user!.userId, { ...requested, timing: requested.timing ?? 'renewal' });
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const confirmCheckout = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const data = await paymentService.confirmCheckout(req.params.sessionId as string, req.user!.userId);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data, message: 'Checkout status fetched successfully' };
  res.status(200).json(response);
};
