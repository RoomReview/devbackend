import type { Request, Response } from 'express';
import type { ApiResponse } from '@/types';
import type { LocationScoreOverrides, LocationScoreParams, LocationScoreSave } from '@/dto/location-score.dto';
import * as service from '@/services/location-score.service';

const sendLocationScore = <T>(res: Response, data: T) => {
  const response: ApiResponse<T> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const searchLocations = async (req: Request, res: Response): Promise<void> => {
  sendLocationScore(res, await service.searchScoreLocations(req.params.kind as LocationScoreParams['kind'], req.query.q as string));
};

export const getLocation = async (req: Request, res: Response): Promise<void> => {
  sendLocationScore(res, await service.getLocationScore(req.params as LocationScoreParams));
};

export const previewLocation = async (req: Request, res: Response): Promise<void> => {
  const { overrides } = req.body as { overrides: LocationScoreOverrides };
  sendLocationScore(res, await service.previewLocationScore(req.params as LocationScoreParams, overrides));
};

export const saveLocation = async (req: Request, res: Response): Promise<void> => {
  sendLocationScore(res, await service.saveLocationScore(req.params as LocationScoreParams, req.body as LocationScoreSave));
};
