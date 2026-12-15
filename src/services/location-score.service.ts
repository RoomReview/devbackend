import prisma from '@config/database';
import { scoreCategoryNames, scoreMethodology } from '@config/score-methodology';
import type { LocationScoreOverrides, LocationScoreParams, LocationScoreSave } from '@/dto/location-score.dto';
import { calculateMetrics } from '@/services/score-report.service';
import { EntityNotFoundError, ValidationError } from '@/utils/custom-error';
import { getPostcodePrefixCandidates } from '@/utils/postcode';

const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&');

export const searchScoreLocations = async (kind: LocationScoreParams['kind'], query: string) => {
  if (kind === 'borough') {
    const rows = await prisma.borough.findMany({
      where: { name: { contains: escapeLike(query.trim()), mode: 'insensitive' } },
      orderBy: { name: 'asc' },
      take: 20,
      select: { boroughId: true, name: true },
    });
    return rows.map(({ boroughId, name }) => ({ id: boroughId, label: name }));
  }

  const rows = await prisma.postcode.findMany({
    where: {
      OR: getPostcodePrefixCandidates(query).map((prefix) => ({
        code: { startsWith: escapeLike(prefix), mode: 'insensitive' },
      })),
    },
    orderBy: { code: 'asc' },
    take: 20,
    select: { postcodeId: true, code: true, borough: { select: { name: true } } },
  });
  return rows.map(({ postcodeId, code, borough }) => ({ id: postcodeId, label: code, borough: borough?.name ?? null }));
};

const loadScoreLocation = async ({ kind, id }: LocationScoreParams) => {
  const row = kind === 'borough'
    ? await prisma.borough.findUnique({ where: { boroughId: id }, select: { name: true, metrics: true, updatedAt: true } })
    : await prisma.postcode.findUnique({ where: { postcodeId: id }, select: { code: true, metrics: true, updatedAt: true } });
  if (!row) throw new EntityNotFoundError({ message: 'Location not found', code: 'ENTITY_NOT_FOUND' });
  return {
    label: 'name' in row ? row.name : row.code,
    metrics: row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics) ? row.metrics : {},
    revision: row.updatedAt,
  };
};

const formatScoreLocation = ({ label, metrics, revision }: Awaited<ReturnType<typeof loadScoreLocation>>) => {
  const manual = metrics.scoreOverrides as Record<string, unknown> | undefined;
  const overrides = Object.fromEntries(scoreCategoryNames.map((category) => {
    const value = manual?.[category];
    return [category, typeof value === 'number' && value >= 0 && value <= 100 ? value : null];
  }));
  return {
    label,
    revision,
    overrides,
    sourceScores: calculateMetrics({ ...metrics, scoreOverrides: {} }).breakdown,
    result: calculateMetrics(metrics),
    methodology: scoreMethodology,
  };
};

export const getLocationScore = async (location: LocationScoreParams) =>
  formatScoreLocation(await loadScoreLocation(location));

export const previewLocationScore = async (location: LocationScoreParams, overrides: LocationScoreOverrides) => {
  const { metrics } = await loadScoreLocation(location);
  return calculateMetrics({ ...metrics, scoreOverrides: overrides });
};

export const saveLocationScore = async (location: LocationScoreParams, data: LocationScoreSave) => {
  const current = await loadScoreLocation(location);
  const previousRevision = new Date(data.revision);
  const metrics = { ...current.metrics, scoreOverrides: data.overrides };
  const updatedAt = new Date(Math.max(Date.now(), previousRevision.getTime() + 1));
  const update = { metrics, updatedAt };
  const updated = location.kind === 'borough'
    ? await prisma.borough.updateMany({ where: { boroughId: location.id, updatedAt: previousRevision }, data: update })
    : await prisma.postcode.updateMany({ where: { postcodeId: location.id, updatedAt: previousRevision }, data: update });
  if (updated.count === 0) {
    throw new ValidationError({ message: 'This location changed. Reload it before saving your edits.', code: 'VALIDATION_ERROR' });
  }
  return getLocationScore(location);
};
