import {
  createScoreReport,
  findScoreReportById,
  findBoroughDownloadReport,
  updateScoreReport,
  requeueFailedScoreReport,
  deleteScoreReport,
  findScoreReportOwner,
  recoverScoreReportJobs,
  claimNextScoreReportJob,
  listScoreReportsForUser as listScoreReportsForUserRepository,
  softDeleteScoreReportForUser,
} from '@/repositories/score-report.repository';
import prisma from '@config/database';
import { findBoroughById } from '@/repositories/borough.repository';
import { findPostcodeById } from '@/repositories/postcode.repository';
import logger, { LogContext } from '@/utils/logger';
import { EntityNotFoundError, ValidationError } from '@/utils/custom-error';
import { ScoreStatus, type CreateScoreRequestDto, type ScorePreviewDto } from '@/dto/score.dto';
import { completeGeneratedReport } from '@/repositories/billing.repository';
import { findReportOrderForReport } from '@/repositories/report-order.repository';
import type { BoroughReportRequestDto } from '@/dto/borough.dto';
import { renderBoroughReportPdf } from '@/services/borough-report-pdf.service';
import { getBoroughReportAnalytics, type BoroughReportAnalytics } from '@/services/borough.service';
import { legacyScoreNote, scoreMethodology, scoreWeightText } from '@config/score-methodology';

const logContext: LogContext = {
  service: 'ScoreReportService',
  function: '',
};

const scoreCategories = [
  {
    name: 'safety',
    keys: ['crimeScore', 'crimeIndex', 'crimeRate'],
    max: 100,
    invert: true,
  },
  {
    name: 'affordability',
    keys: ['affordabilityScore', 'costOfLiving', 'medianRent', 'medianPrice'],
    max: 100,
    invert: true,
  },
  {
    name: 'transport',
    keys: ['transportScore'],
    max: 100,
    invert: false,
  },
  {
    name: 'amenities',
    keys: ['amenitiesScore', 'walkScore', 'leisureScore'],
    max: 10,
    invert: false,
  },
  {
    name: 'health',
    keys: ['healthScore', 'airQuality', 'greenSpace'],
    max: 100,
    invert: false,
  },
  {
    name: 'education',
    keys: ['educationScore', 'schoolScore'],
    max: 10,
    invert: false,
  },
] as const;

const normalizeMetric = (value: unknown, max = 100, invert = false): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (Number.isNaN(numeric)) return 0;
  const normalized = Math.max(0, Math.min(1, numeric / max));
  return invert ? 1 - normalized : normalized;
};

const getMetricValue = (metrics: Record<string, unknown>, keys: readonly string[]): number | undefined => {
  for (const key of keys) {
    const value = metrics[key];
    if (typeof value === 'number' && !Number.isNaN(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value.replace(/[^0-9.\-]+/g, ''));
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
};

const parseMetricNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const parsed = Number(value.replace(/[^0-9.\-]+/g, ''));
  return Number.isFinite(parsed) ? parsed : undefined;
};

const withDerivedScoreMetrics = (metrics: Record<string, unknown>): Record<string, unknown> => {
  const derived = { ...metrics };
  const rating = parseMetricNumber(metrics.rating);
  const averageRent = parseMetricNumber(metrics.avgRent);
  if (getMetricValue(derived, ['score', 'quality']) === undefined && rating !== undefined) {
    derived.score = Math.max(0, Math.min(100, rating * 20));
  }
  if (getMetricValue(derived, ['affordabilityScore', 'costOfLiving', 'medianRent', 'medianPrice']) === undefined && averageRent !== undefined) {
    derived.affordabilityScore = Math.max(0, Math.min(100, (averageRent / 4000) * 100));
  }
  return derived;
};

const calculateMetricsScore = (metrics: Record<string, unknown>): { score: number | null; breakdown: Record<string, number> } => {
  const breakdown: Record<string, number> = {};
  let weightedSum = 0;
  let totalWeight = 0;
  const rawTransport = metrics.transportScore;
  const transportScore = typeof rawTransport === 'number'
    || (typeof rawTransport === 'string' && /^\d+(?:\.\d+)?$/.test(rawTransport.trim()))
    ? Number(rawTransport)
    : NaN;
  const overrides = metrics.scoreOverrides as Record<string, unknown> | undefined;

  for (const category of scoreCategories) {
    const override = overrides?.[category.name];
    const metricValue = category.name === 'transport'
      ? transportScore
      : getMetricValue(metrics, category.keys);
    const hasSourceScore = metricValue !== undefined
      && (category.name !== 'transport' || (metricValue >= 0 && metricValue <= 100));
    const normalized = typeof override === 'number' && override >= 0 && override <= 100
      ? override
      : hasSourceScore ? normalizeMetric(metricValue, category.max, category.invert) * 100 : undefined;
    if (normalized === undefined) continue;

    breakdown[category.name] = Math.round(normalized);
    const weight = scoreMethodology.weights[category.name];
    weightedSum += normalized * weight;
    totalWeight += weight;
  }

  if (totalWeight > 0) return { score: Math.round(weightedSum / totalWeight), breakdown };
  const baselineMetric = getMetricValue(metrics, ['score', 'quality']);
  const score = baselineMetric === undefined ? null : Math.round(normalizeMetric(baselineMetric) * 100);
  return { score, breakdown };
};

const combineScores = (boroughScore: number | null, postcodeScore: number | null): number | null => {
  if (boroughScore === null && postcodeScore === null) return null;
  if (boroughScore !== null && postcodeScore !== null) {
    return Math.round(boroughScore * 0.55 + postcodeScore * 0.45);
  }
  return Math.round(boroughScore ?? postcodeScore ?? 0);
};

const buildReportPayload = (
  report: Awaited<ReturnType<typeof getScoreReportById>>,
  boroughName: string | null,
  postcodeCode: string | null,
  boroughScore: number | null,
  postcodeScore: number | null,
  scoreBreakdown: Record<string, unknown>,
) => ({
  summary: `RoomReview Score Report for ${report.name ?? boroughName ?? postcodeCode ?? report.scoreReportId}`,
  borough: boroughName,
  postcode: postcodeCode,
  scores: {
    boroughScore,
    postcodeScore,
    overallScore: combineScores(boroughScore, postcodeScore),
  },
  scoreBreakdown,
  scoreMethodology,
  createdAt: new Date().toISOString(),
});

const escapePdfText = (text: string) => {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
};

type PdfTextLine = { text: string; kind: 'title' | 'section' | 'body' | 'muted' };

const pdfTextStyles = {
  title: { font: 'F2', size: 20, color: '0.10 0.15 0.23', height: 30, maxChars: 46 },
  section: { font: 'F2', size: 11, color: '0.55 0.00 0.00', height: 23, maxChars: 70 },
  body: { font: 'F1', size: 10, color: '0.12 0.16 0.22', height: 15, maxChars: 92 },
  muted: { font: 'F1', size: 9, color: '0.35 0.39 0.44', height: 14, maxChars: 98 },
} as const;

const wrapPdfText = (text: string, maxChars: number): string[] => {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const wrapped: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > maxChars) {
      if (current) wrapped.push(current);
      current = '';
      for (let index = 0; index < word.length; index += maxChars) {
        wrapped.push(word.slice(index, index + maxChars));
      }
      continue;
    }

    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars) {
      wrapped.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }

  if (current) wrapped.push(current);
  return wrapped.length ? wrapped : [''];
};

const formatPdfLabel = (label: string) => label
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/[_-]+/g, ' ')
  .replace(/^\w/, (first) => first.toUpperCase());

const isPoliticalReportField = (key: string) =>
  /^(politic|politics|political|political landscape|political context|voting|voting data|governance|policy and governance context)$/i
    .test(formatPdfLabel(key));

const appendPdfValue = (lines: PdfTextLine[], label: string, value: unknown) => {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => appendPdfValue(lines, `${label} ${index + 1}`, item));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      if (isPoliticalReportField(key)) continue;
      appendPdfValue(lines, `${label} - ${formatPdfLabel(key)}`, nestedValue);
    }
    return;
  }
  lines.push({ text: `${label}: ${String(value)}`, kind: 'body' });
};

const buildPdfBuffer = (
  report: Awaited<ReturnType<typeof getScoreReportById>>,
  preparedForName = '',
): Buffer => {
  const reportData = typeof report.reportData === 'object' && report.reportData !== null && !Array.isArray(report.reportData)
    ? report.reportData as Record<string, unknown>
    : {};
  const reportScores = typeof reportData.scores === 'object' && reportData.scores !== null
    ? reportData.scores as Record<string, unknown>
    : {};
  const lines: PdfTextLine[] = [
    { text: 'RoomReview Score Report', kind: 'title' },
    { text: 'Report details', kind: 'section' },
    ...(preparedForName ? [{ text: `Prepared for: ${preparedForName}`, kind: 'body' as const }] : []),
    { text: `Report ID: ${report.scoreReportId}`, kind: 'muted' },
    { text: `Name: ${report.name ?? 'N/A'}`, kind: 'body' },
    { text: `Status: ${report.status}`, kind: 'body' },
    { text: `Created: ${new Date(report.createdAt).toLocaleDateString('en-GB')}`, kind: 'body' },
  ];

  if (report.description) lines.push({ text: `Description: ${report.description}`, kind: 'body' });

  const borough = reportData.borough;
  const postcode = reportData.postcode;
  if (borough || postcode) {
    lines.push({ text: 'Location', kind: 'section' });
    if (borough) lines.push({ text: `Borough: ${String(borough)}`, kind: 'body' });
    if (postcode) lines.push({ text: `Postcode: ${String(postcode)}`, kind: 'body' });
  }

  lines.push({ text: 'Scores', kind: 'section' });
  lines.push({ text: `Overall score: ${report.overallScore ?? reportScores.overallScore ?? 'N/A'}`, kind: 'body' });
  lines.push({ text: `Borough score: ${report.boroughScore ?? reportScores.boroughScore ?? 'N/A'}`, kind: 'body' });
  lines.push({ text: `Postcode score: ${report.postcodeScore ?? reportScores.postcodeScore ?? 'N/A'}`, kind: 'body' });
  lines.push({ text: 'Score methodology', kind: 'section' });
  const methodology = reportData.scoreMethodology as { version?: number } | undefined;
  const methodologyNotes = methodology?.version === scoreMethodology.version
    ? [scoreWeightText, ...scoreMethodology.notes]
    : [legacyScoreNote];
  for (const text of [...methodologyNotes, scoreMethodology.combinedScoreNote]) {
    lines.push({ text, kind: 'muted' });
  }

  const scoreBreakdown = report.scoreBreakdown ?? reportData.scoreBreakdown;
  if (scoreBreakdown && typeof scoreBreakdown === 'object') {
    lines.push({ text: 'Score breakdown', kind: 'section' });
    appendPdfValue(lines, 'Score', scoreBreakdown);
  }

  if (typeof reportData.summary === 'string' && reportData.summary.trim()) {
    lines.push({ text: 'Summary', kind: 'section' });
    lines.push({ text: reportData.summary, kind: 'body' });
  }

  const omittedReportDataKeys = new Set(['borough', 'postcode', 'scores', 'scoreBreakdown', 'scoreMethodology', 'summary', 'createdAt', 'purchaseRequired']);
  const additionalData = Object.fromEntries(Object.entries(reportData).filter(([key]) =>
    !omittedReportDataKeys.has(key) && !isPoliticalReportField(key)));
  if (Object.keys(additionalData).length) {
    lines.push({ text: 'Additional report data', kind: 'section' });
    for (const [key, value] of Object.entries(additionalData)) {
      appendPdfValue(lines, formatPdfLabel(key), value);
    }
  }

  return renderTextPdf(lines);
};

const renderTextPdf = (lines: PdfTextLine[]): Buffer => {
  const expandedLines = lines.flatMap((line) => {
    const style = pdfTextStyles[line.kind];
    return wrapPdfText(line.text, style.maxChars).map((text) => ({ ...line, text }));
  });
  const pages: PdfTextLine[][] = [[]];
  let usedHeight = 0;
  for (const line of expandedLines) {
    const lineHeight = pdfTextStyles[line.kind].height;
    if (usedHeight + lineHeight > 680) {
      pages.push([]);
      usedHeight = 0;
    }
    pages[pages.length - 1].push(line);
    usedHeight += lineHeight;
  }

  const pageObjectRefs = pages.map((_, index) => `${5 + index * 2} 0 R`).join(' ');
  const attributionAnnotationId = 5 + pages.length * 2;
  const objectStrings = [
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n',
    `2 0 obj<< /Type /Pages /Count ${pages.length} /Kids [${pageObjectRefs}] >>endobj\n`,
    '3 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n',
    '4 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>endobj\n',
  ];

  pages.forEach((page, pageIndex) => {
    const pageObjectId = 5 + pageIndex * 2;
    const contentObjectId = pageObjectId + 1;
    let y = 750;
    const commands = page.map((line) => {
      const style = pdfTextStyles[line.kind];
      const command = `${style.color} rg BT /${style.font} ${style.size} Tf 50 ${y} Td (${escapePdfText(line.text)}) Tj ET`;
      y -= style.height;
      return command;
    });
    if (pageIndex === pages.length - 1) {
      commands.push('0.12 0.16 0.22 rg BT /F2 9 Tf 50 50 Td (Powered by RoomReview) Tj ET');
    }
    commands.push(`0.45 0.48 0.52 rg BT /F1 8 Tf 50 30 Td (${pageIndex + 1} / ${pages.length}) Tj ET`);
    const stream = commands.join('\n');
    const streamBytes = Buffer.from(stream, 'utf8');
    objectStrings.push(
      `${pageObjectId} 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjectId} 0 R${pageIndex === pages.length - 1 ? ` /Annots [${attributionAnnotationId} 0 R]` : ''} >>endobj\n`,
      `${contentObjectId} 0 obj<< /Length ${streamBytes.length} >>stream\n${stream}\nendstream\nendobj\n`,
    );
  });
  objectStrings.push(
    `${attributionAnnotationId} 0 obj<< /Type /Annot /Subtype /Link /Rect [48 46 180 62] /Border [0 0 0] /A << /Type /Action /S /URI /URI (https://roomreview.co.uk) >> >>endobj\n`,
  );

  let offset = Buffer.byteLength('%PDF-1.1\n');
  const xrefEntries = ['0000000000 65535 f \n'];
  for (const objectString of objectStrings) {
    xrefEntries.push(`${offset.toString().padStart(10, '0')} 00000 n \n`);
    offset += Buffer.byteLength(objectString);
  }

  const xrefStart = offset;
  const xref = `xref\n0 ${objectStrings.length + 1}\n${xrefEntries.join('')}`;
  const trailer = `trailer<< /Size ${objectStrings.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.concat([
    Buffer.from('%PDF-1.1\n', 'utf8'),
    Buffer.from(objectStrings.join(''), 'utf8'),
    Buffer.from(xref, 'utf8'),
    Buffer.from(trailer, 'utf8'),
  ]);
};

export const calculateMetrics = (metrics: Record<string, unknown> = {}) => {
  const { score, breakdown } = calculateMetricsScore(withDerivedScoreMetrics(metrics));
  return { score, breakdown };
};

const calculateLocationScores = (
  boroughMetrics: Record<string, unknown>,
  hasPostcode: boolean,
  postcodeMetrics: Record<string, unknown> = boroughMetrics,
) => {
  const boroughResult = calculateMetrics(boroughMetrics);
  const postcodeResult = hasPostcode ? calculateMetrics(postcodeMetrics) : { score: null, breakdown: {} };

  return {
    boroughResult,
    postcodeResult,
    overallScore: combineScores(boroughResult.score, postcodeResult.score),
  };
};

export const _calculateMetricsScoreForTest = (metrics: Record<string, unknown>) => calculateMetricsScore(withDerivedScoreMetrics(metrics));
export const _calculateLocationScoresForTest = calculateLocationScores;
export const _buildPdfBufferForTest = buildPdfBuffer;

export const prepareBoroughDownloadReport = async (
  boroughId: string,
  userId: string,
  payment: BoroughReportRequestDto['payment'],
) => {
  const borough = await findBoroughById(boroughId);
  if (!borough) {
    throw new EntityNotFoundError({ message: 'Borough not found', code: 'ENTITY_NOT_FOUND' });
  }
  const hasSavedReport = await findBoroughDownloadReport(userId, boroughId);
  const analytics = hasSavedReport ? undefined : await getBoroughReportAnalytics(borough.name);

  return prisma.$transaction(async (tx) => {
    // Keep report creation and allowance consumption together across concurrent requests for the same borough.
    await tx.$queryRaw`
      SELECT true AS locked
      FROM pg_advisory_xact_lock(hashtextextended(${`borough-report:${userId}:${boroughId}`}, 0))
    `;
    const existing = await findBoroughDownloadReport(userId, boroughId, tx);
    if (existing) {
      if (payment === 'allowance' && existing.status !== ScoreStatus.READY) {
        const order = await findReportOrderForReport(existing.scoreReportId, userId, tx);
        if (order?.status !== 'PAID') {
          throw new ValidationError({
            message: 'A purchase was started for this borough report. Choose Buy for £4.50 to continue it.',
            code: 'VALIDATION_ERROR',
          });
        }
      }
      if (existing.deletedAt) {
        await tx.scoreReport.update({ where: { scoreReportId: existing.scoreReportId }, data: { deletedAt: null } });
      }
      return existing;
    }

    const { score, breakdown } = calculateMetrics((borough.metrics ?? {}) as Record<string, unknown>);
    const reportData = {
      reportType: 'borough', boroughName: borough.name, scoreMethodology, purchaseRequired: payment === 'purchase',
      ...(analytics ? { boroughAnalytics: analytics } : {}),
    };
    const report = await tx.scoreReport.create({
      data: {
        userId,
        boroughId,
        name: `Borough report for ${borough.name}`,
        description: borough.description,
        overallScore: score,
        boroughScore: score,
        scoreBreakdown: { borough: breakdown },
        reportData,
      },
    });
    if (payment === 'purchase') return report;
    const coveredByAllowance = await completeGeneratedReport(userId, report.scoreReportId, { status: ScoreStatus.READY }, tx);
    if (!coveredByAllowance) {
      throw new ValidationError({ message: 'You have no reports left in your allowance.', code: 'REPORT_ALLOWANCE_EXHAUSTED' });
    }
    return { ...report, status: ScoreStatus.READY };
  });
};

export const createScoreReportRequest = async (data: CreateScoreRequestDto, userId: string) => {
  if (!data.boroughId && !data.postcodeId) {
    throw new ValidationError({
      message: 'Either boroughId or postcodeId must be provided',
      code: 'VALIDATION_ERROR',
    });
  }

  const borough = data.boroughId ? await findBoroughById(data.boroughId) : null;
  if (data.boroughId && !borough) {
    throw new EntityNotFoundError({
      message: `Borough with ID ${data.boroughId} not found`,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  const postcode = data.postcodeId ? await findPostcodeById(data.postcodeId) : null;
  if (data.postcodeId && !postcode) {
    throw new EntityNotFoundError({
      message: `Postcode with ID ${data.postcodeId} not found`,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  if (data.purchase && (!data.postcodeId || !data.reportData)) {
    throw new ValidationError({ message: 'A postcode report is required for checkout', code: 'VALIDATION_ERROR' });
  }
  if (data.reportData?.reportType === 'borough') {
    throw new ValidationError({ message: 'Use the borough download to request a borough report', code: 'VALIDATION_ERROR' });
  }
  const reportData: Record<string, unknown> | undefined = data.reportData
    && { ...data.reportData, purchaseRequired: data.purchase === true };
  const reportMeta = typeof reportData?.meta === 'object' && reportData.meta !== null
    ? reportData.meta as Record<string, unknown>
    : {};
  const reportMetrics = typeof reportData?.metrics === 'object' && reportData.metrics !== null
    ? reportData.metrics as Record<string, unknown>
    : {};
  const overallScoreValue = reportMeta.overallScore ?? reportMetrics.score;
  const overallScore = typeof overallScoreValue === 'number' && Number.isFinite(overallScoreValue)
    ? overallScoreValue
    : undefined;

  const report = await createScoreReport({
    user: { connect: { userId } },
    borough: data.boroughId ? { connect: { boroughId: data.boroughId } } : undefined,
    postcode: data.postcodeId ? { connect: { postcodeId: data.postcodeId } } : undefined,
    name: data.name,
    description: data.description,
    status: ScoreStatus.WAITING,
    overallScore,
    scoreBreakdown: (reportData?.scoreBreakdown ?? reportData?.availableScoreCategories) as any,
    reportData: reportData as any,
  });
  if (reportData && !data.purchase) {
    const completed = await completeGeneratedReport(userId, report.scoreReportId, {
      status: ScoreStatus.READY,
      overallScore,
      scoreBreakdown: (reportData.scoreBreakdown ?? reportData.availableScoreCategories) as any,
      reportData: reportData as any,
      failureReason: null,
    });
    if (!completed) {
      await deleteScoreReport(report.scoreReportId);
      throw new ValidationError({
        message: 'A report credit is required to generate a report',
        code: 'REPORT_ALLOWANCE_EXHAUSTED',
      });
    }
    return await getScoreReportById(report.scoreReportId);
  }
  return data.purchase ? { scoreReportId: report.scoreReportId, status: report.status } : report;
};

export const getScoreReportOwner = (id: string) => findScoreReportOwner(id);

export const listScoreReportsForUser = async (userId: string, requestedPage = 1, requestedLimit = 5) => {
  const page = Number.isFinite(requestedPage) ? Math.max(1, Math.floor(requestedPage)) : 1;
  const limit = Number.isFinite(requestedLimit) ? Math.min(5, Math.max(1, Math.floor(requestedLimit))) : 5;
  const { reports, total } = await listScoreReportsForUserRepository(userId, (page - 1) * limit, limit);

  return {
    reports: reports.map(({ reportOrders, reportData, ...report }) => {
      const reportType = typeof reportData === 'object' && reportData !== null && !Array.isArray(reportData)
        ? (reportData as Record<string, unknown>).reportType
        : null;
      return {
        ...report,
        hasFullReport: reportType === 'buyer' || reportType === 'investor',
        ...(reportType === 'borough' ? { reportType } : {}),
        order: reportOrders[0] ?? null,
      };
    }),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const deleteUserScoreReport = async (scoreReportId: string, userId: string) => {
  const deleted = await softDeleteScoreReportForUser(scoreReportId, userId);
  if (!deleted) {
    throw new EntityNotFoundError({ message: 'Report not found', code: 'ENTITY_NOT_FOUND' });
  }
};

export const getScoreReportById = async (id: string) => {
  const report = await findScoreReportById(id);
  if (!report) {
    throw new EntityNotFoundError({
      message: `Score report with ID ${id} not found`,
      code: 'ENTITY_NOT_FOUND',
    });
  }
  return report;
};

export const calculateBoroughScore = async (boroughId: string) => {
  const borough = await findBoroughById(boroughId);
  if (!borough) {
    throw new EntityNotFoundError({ message: `Borough with ID ${boroughId} not found`, code: 'ENTITY_NOT_FOUND' });
  }
  const metrics = (borough as any).metrics as Record<string, unknown> ?? {};
  const { score, breakdown } = calculateMetrics(metrics);
  return { score, breakdown, name: (borough as any).name };
};

export const calculatePostcodeScore = async (postcodeId: string) => {
  const postcode = await findPostcodeById(postcodeId);
  if (!postcode) {
    throw new EntityNotFoundError({ message: `Postcode with ID ${postcodeId} not found`, code: 'ENTITY_NOT_FOUND' });
  }
  const metrics = (postcode as any).metrics as Record<string, unknown> ?? {};
  const { score, breakdown } = calculateMetrics(metrics);
  return { score, breakdown, code: (postcode as any).code };
};

const generateScoreReportNow = async (id: string) => {
  const report = await getScoreReportById(id);
  const storedData = report.reportData as Record<string, unknown> | null;
  if (storedData?.reportType === 'borough'
    || (storedData?.purchaseRequired === true && report.overallScore !== null
      && (storedData.reportType === 'buyer' || storedData.reportType === 'investor'))) {
    const ownerId = await findScoreReportOwner(id);
    if (!ownerId || !await completeGeneratedReport(ownerId, id, { status: ScoreStatus.READY, failureReason: null })) {
      throw new ValidationError({ message: 'A report credit or paid order is required to generate a report', code: 'VALIDATION_ERROR' });
    }
    return;
  }
  const postcode = report.postcodeId ? await findPostcodeById(report.postcodeId) : null;
  const boroughId = report.boroughId ?? (postcode as any)?.boroughId;
  const borough = boroughId ? await findBoroughById(boroughId) : null;

  const boroughMetrics = (borough ? (borough as any).metrics as Record<string, unknown> : {}) ?? {};
  const postcodeMetrics = (postcode ? (postcode as any).metrics as Record<string, unknown> : {}) ?? {};
  const { boroughResult, postcodeResult, overallScore } = calculateLocationScores(boroughMetrics, Boolean(postcode), postcodeMetrics);
  const scoreBreakdown = {
    borough: boroughResult.breakdown,
    postcode: postcodeResult.breakdown,
  };

  const boroughScore = boroughResult.score;
  const postcodeScore = postcodeResult.score;

  const reportData = storedData?.purchaseRequired === true ? { ...storedData, scoreMethodology } : buildReportPayload(
    report,
    borough?.name ?? null,
    (postcode as any)?.code ?? null,
    boroughScore,
    postcodeScore,
    scoreBreakdown,
  );

  const ownerId = await findScoreReportOwner(id);
  if (!ownerId) {
    throw new EntityNotFoundError({ message: 'Score report owner not found', code: 'ENTITY_NOT_FOUND' });
  }
  const completed = await completeGeneratedReport(ownerId, id, {
    status: ScoreStatus.READY,
    overallScore,
    boroughScore,
    postcodeScore,
    scoreBreakdown,
    reportData: reportData as any,
    failureReason: null,
  });
  if (!completed) {
    throw new ValidationError({
      message: 'A report credit or paid order is required to generate a report',
      code: 'VALIDATION_ERROR',
    });
  }
  return await getScoreReportById(id);
};

const processNextScoreReportJob = async () => {
  await recoverScoreReportJobs();
  const job = await claimNextScoreReportJob();
  if (!job) return false;

  logContext.function = 'processNextScoreReportJob';
  try {
    await generateScoreReportNow(job.scoreReportId);
  } catch (error) {
    logger.error(logContext, 'Background score report generation failed', { error, scoreReportId: job.scoreReportId });
    await updateScoreReport(job.scoreReportId, {
      status: ScoreStatus.FAILED,
      failureReason: error instanceof Error ? error.message : 'Unknown error',
    }).catch(() => null);
  }
  return true;
};

export const processScoreReportJobsOnce = async () => {
  while (await processNextScoreReportJob()) {
  }
};

const getScoreReportWorkerRetryDelayMs = (failureCount: number) =>
  Math.min(1000 * 2 ** Math.max(0, failureCount - 1), 30_000);

let scoreReportWorkerStarted = false;

export const startScoreReportWorker = async () => {
  if (scoreReportWorkerStarted) return;
  scoreReportWorkerStarted = true;
  let consecutivePollFailures = 0;

  const run = async () => {
    let retryDelayMs = 1000;
    logContext.function = 'startScoreReportWorker';
    try {
      await processScoreReportJobsOnce();
      consecutivePollFailures = 0;
    } catch (error) {
      consecutivePollFailures += 1;
      retryDelayMs = getScoreReportWorkerRetryDelayMs(consecutivePollFailures);
      logger.error(logContext, 'Score report worker poll failed; retry scheduled', {
        error,
        consecutiveFailures: consecutivePollFailures,
        retryDelayMs,
      });
    } finally {
      setTimeout(run, retryDelayMs).unref();
    }
  };

  void run();
};

export const enqueueScoreReportGeneration = async (id: string) => {
  const report = await getScoreReportById(id);
  if (report.status !== ScoreStatus.FAILED) {
    return report;
  }
  await requeueFailedScoreReport(id);
  return await getScoreReportById(id);
};

export const previewScoreReport = async (data: ScorePreviewDto) => {
  if (!data.boroughId && !data.postcodeId) {
    throw new ValidationError({
      message: 'Either boroughId or postcodeId must be provided',
      code: 'VALIDATION_ERROR',
    });
  }

  const postcode = data.postcodeId ? await findPostcodeById(data.postcodeId) : null;
  if (data.postcodeId && !postcode) {
    throw new EntityNotFoundError({
      message: `Postcode with ID ${data.postcodeId} not found`,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  const boroughId = data.boroughId ?? (postcode as any)?.boroughId;
  const borough = boroughId ? await findBoroughById(boroughId) : null;
  if (boroughId && !borough) {
    throw new EntityNotFoundError({
      message: `Borough with ID ${boroughId} not found`,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  const { boroughResult, postcodeResult, overallScore } = calculateLocationScores(
    ((borough as any)?.metrics as Record<string, unknown>) ?? {},
    Boolean(postcode),
    ((postcode as any)?.metrics as Record<string, unknown>) ?? {},
  );

  return {
    borough: (borough as any)?.name,
    postcode: (postcode as any)?.code,
    overallScore,
    scoreMethodology,
    boroughScore: boroughResult.score,
    postcodeScore: postcodeResult.score,
    scoreBreakdown: {
      borough: boroughResult.breakdown,
      postcode: postcodeResult.breakdown,
    },
    preview: {
      boroughMetrics: (borough as any)?.metrics,
      postcodeMetrics: (postcode as any)?.metrics,
    },
  };
};

export const generateScoreReportPdf = async (id: string, preparedForName = '') => {
  const report = await getScoreReportById(id);
  if (report.status !== ScoreStatus.READY) {
    throw new ValidationError({
      message: 'Score report must be READY before PDF generation',
      code: 'VALIDATION_ERROR',
    });
  }
  const reportData = report.reportData as Record<string, unknown> | null;
  if (reportData?.reportType === 'borough') {
    const breakdown = report.scoreBreakdown as { borough: Record<string, number> } | null;
    const name = typeof reportData.boroughName === 'string'
      ? reportData.boroughName
      : report.name?.replace(/^Borough report for /, '') ?? 'Borough';
    const snapshot = reportData.boroughAnalytics as BoroughReportAnalytics | undefined;
    return renderBoroughReportPdf({
      name,
      description: report.description,
      score: report.boroughScore,
      breakdown: breakdown?.borough ?? {},
      methodologyVersion: (reportData.scoreMethodology as { version?: number } | undefined)?.version,
      analytics: snapshot ?? await getBoroughReportAnalytics(name),
      analyticsDate: snapshot ? report.createdAt : new Date(),
    });
  }
  return buildPdfBuffer(report, preparedForName);
};

export const _getScoreReportWorkerRetryDelayMsForTest = getScoreReportWorkerRetryDelayMs;
