import { enum as enum_, iso, number, object, record, string, type infer as Infer } from 'zod';
import { scoreCategoryNames } from '@config/score-methodology';

const kind = enum_(['borough', 'postcode']);
const overrides = record(enum_(scoreCategoryNames), number().min(0).max(100).nullable());

export const LocationScoreKindDto = object({ kind });
export const LocationScoreParamsDto = LocationScoreKindDto.extend({ id: string().min(1).max(128) });
export const LocationScoreSearchDto = object({ q: string().trim().min(1).max(80) });
export const LocationScorePreviewDto = object({ overrides }).strict();
export const LocationScoreSaveDto = LocationScorePreviewDto.extend({ revision: iso.datetime() });

export type LocationScoreParams = Infer<typeof LocationScoreParamsDto>;
export type LocationScoreOverrides = Infer<typeof overrides>;
export type LocationScoreSave = Infer<typeof LocationScoreSaveDto>;
