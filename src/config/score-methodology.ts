export const scoreMethodology = {
  version: 2,
  weights: {
    safety: 20,
    affordability: 20,
    transport: 18,
    amenities: 16,
    health: 13,
    education: 13,
  },
  notes: [
    'Category scores are on a scale from 0 to 100. The available categories share the weight in proportion to their listed percentages.',
    'Transport uses a recorded score from 0 to 100. If no transport score is recorded, the remaining categories share its weight.',
    'If all category scores are missing, an available baseline score is used. With no baseline, the score is unavailable.',
  ],
  combinedScoreNote: 'When both location scores are available, the total combines 55% borough and 45% postcode. If only one is available, that score is used.',
} as const;

export type ScoreCategoryName = keyof typeof scoreMethodology.weights;
export const scoreCategoryNames = Object.keys(scoreMethodology.weights) as ScoreCategoryName[];

export const scoreWeightText = Object.entries(scoreMethodology.weights)
  .map(([category, weight]) => `${category[0].toUpperCase()}${category.slice(1)} ${weight}%`)
  .join(', ');

export const legacyScoreNote = 'Available safety, affordability, amenities, health and education measures are weighted. An available baseline contributes 12% when category scores are available.';
