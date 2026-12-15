import type { Request, Response } from 'express';
import type { ApiResponse } from '@/types';
import type { CreateSubscriptionPromo, UpdateSubscriptionPromo } from '@/dto/subscription-promo.dto';
import * as repository from '@/repositories/subscription-promo.repository';

export const list = async (_req: Request, res: Response): Promise<void> => {
  const data = await repository.listPromoCodes();
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const create = async (req: Request, res: Response): Promise<void> => {
  const data = await repository.createPromoCode(req.body as CreateSubscriptionPromo);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 201, data };
  res.status(201).json(response);
};

export const update = async (req: Request, res: Response): Promise<void> => {
  const data = await repository.updatePromoCode(req.params.id as string, req.body as UpdateSubscriptionPromo);
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};
