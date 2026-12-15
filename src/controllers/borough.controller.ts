import type { Request, Response } from 'express';
import type { ApiResponse, AuthenticatedRequest } from '@/types';
import * as boroughService from '@/services/borough.service';
import { generateScoreReportPdf, prepareBoroughDownloadReport } from '@/services/score-report.service';
import { assertPaidReportAccess, createCheckout } from '@/services/payment.service';
import { findBoroughDownloadReport } from '@/repositories/score-report.repository';
import { findReportOrderForReport } from '@/repositories/report-order.repository';
import { EntityNotFoundError } from '@/utils/custom-error';
import { ScoreStatus } from '@/dto/score.dto';
import type { BoroughReportRequestDto, CreateBoroughDto, UpdateBoroughDto } from '@/dto/borough.dto';

export const getAllBoroughs = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const page = Number(req.query.page) || 1;
  const limit = Number(req.query.limit) || 10;

  const { data, pagination } = await boroughService.getAllBoroughs(page, limit);

  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    pagination,
    message: 'Boroughs fetched successfully',
  };
  res.status(200).json(response);
};

export const getBoroughById = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const id = String(req.params.id);
  const data = await boroughService.getBoroughById(id);

  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Borough fetched successfully',
  };
  res.status(200).json(response);
};

export const getBoroughBySlug = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const slug = String(req.params.slug);
  const data = await boroughService.getBoroughBySlug(slug);

  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Borough fetched successfully by slug',
  };
  res.status(200).json(response);
};

export const requestBoroughReport = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const { payment } = req.body as BoroughReportRequestDto;
  const report = await prepareBoroughDownloadReport(String(req.params.id), userId, payment);
  const checkout = payment === 'purchase' && report.status !== ScoreStatus.READY
    ? await createCheckout(report.scoreReportId, userId)
    : null;
  const data = { scoreReportId: report.scoreReportId, status: report.status, checkoutUrl: checkout?.checkoutUrl ?? null };
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const getBoroughReportAccess = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const report = await findBoroughDownloadReport(userId, String(req.params.id));
  let data: { scoreReportId: string; status: ScoreStatus } | null = null;
  if (report?.status === ScoreStatus.READY) {
    await assertPaidReportAccess(report.scoreReportId, userId);
    data = { scoreReportId: report.scoreReportId, status: ScoreStatus.READY };
  } else if (report && (await findReportOrderForReport(report.scoreReportId, userId))?.status === 'PAID') {
    data = { scoreReportId: report.scoreReportId, status: report.status as ScoreStatus };
  }
  const response: ApiResponse<typeof data> = { success: true, statusCode: 200, data };
  res.status(200).json(response);
};

export const downloadBoroughReport = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const userId = req.user!.userId;
  const report = await findBoroughDownloadReport(userId, String(req.params.id));
  if (!report) {
    throw new EntityNotFoundError({ message: 'Borough report not found', code: 'ENTITY_NOT_FOUND' });
  }
  await assertPaidReportAccess(report.scoreReportId, userId);
  const pdf = await generateScoreReportPdf(report.scoreReportId);
  res.type('application/pdf').attachment('roomreview-borough-report.pdf').send(pdf);
};

export const createBorough = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const data = await boroughService.createNewBorough(req.body as CreateBoroughDto);

  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 201,
    data,
    message: 'Borough created successfully',
  };
  res.status(201).json(response);
};

export const updateBorough = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const id = String(req.params.id);
  const data = await boroughService.updateBoroughById(id, req.body as UpdateBoroughDto);

  const response: ApiResponse<typeof data> = {
    success: true,
    statusCode: 200,
    data,
    message: 'Borough updated successfully',
  };
  res.status(200).json(response);
};

export const deleteBorough = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const id = String(req.params.id);
  await boroughService.deleteBoroughById(id);

  const response: ApiResponse<null> = {
    success: true,
    statusCode: 200,
    message: 'Borough deleted successfully',
  };
  res.status(200).json(response);
};
