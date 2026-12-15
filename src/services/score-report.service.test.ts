import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  _buildPdfBufferForTest,
  _calculateLocationScoresForTest,
  _calculateMetricsScoreForTest,
  _getScoreReportWorkerRetryDelayMsForTest,
} from './score-report.service.ts';
import { scoreMethodology } from '@config/score-methodology.ts';

const boroughMetrics = {
  score: 75,
  crimeScore: 10,
  affordabilityScore: 20,
  transportScore: 80,
  amenitiesScore: 7,
  healthScore: 70,
  educationScore: 8,
};

describe('score-report.service (pure functions)', () => {
  it('backs off score report polling after transient failures and caps the delay', () => {
    assert.deepStrictEqual(
      [1, 2, 3, 4, 5, 6, 7].map(_getScoreReportWorkerRetryDelayMsForTest),
      [1000, 2000, 4000, 8000, 16000, 30000, 30000],
    );
  });

  it('should compute category-level normalized values', () => {
    const { score, breakdown } = _calculateMetricsScoreForTest(boroughMetrics);
    assert.strictEqual(typeof score, 'number');
    assert.deepStrictEqual(breakdown, {
      safety: 90,
      affordability: 80,
      transport: 80,
      amenities: 70,
      health: 70,
      education: 80,
    });
    assert.strictEqual(score, 79);
  });

  it('should reuse borough metrics when scoring a postcode', () => {
    const borough = _calculateLocationScoresForTest(boroughMetrics, true);

    assert.strictEqual(borough.postcodeResult.score, borough.boroughResult.score);
    assert.deepStrictEqual(borough.postcodeResult.breakdown, borough.boroughResult.breakdown);
    assert.strictEqual(borough.overallScore, borough.boroughResult.score);
  });

  it('should score postcode metrics independently from borough metrics', () => {
    const result = _calculateLocationScoresForTest(
      boroughMetrics,
      true,
      { crimeScore: 80, affordabilityScore: 90 },
    );

    assert.notStrictEqual(result.postcodeResult.score, result.boroughResult.score);
    assert.notDeepStrictEqual(result.postcodeResult.breakdown, result.boroughResult.breakdown);
    assert.strictEqual(result.overallScore, 50);
  });

  it('should use a provided baseline score when category metrics are missing', () => {
    const { score, breakdown } = _calculateMetricsScoreForTest({ score: 42 });

    assert.strictEqual(score, 42);
    assert.deepStrictEqual(breakdown, {});
  });

  it('should not invent a score when all scoring metrics are missing', () => {
    const { score, breakdown } = _calculateMetricsScoreForTest({ population: 1000 });

    assert.strictEqual(score, null);
    assert.deepStrictEqual(breakdown, {});
  });

  it('should not infer a transport score from a fare zone', () => {
    const { score, breakdown } = _calculateMetricsScoreForTest({
      trend: '3.8%',
      zones: 'Zone 1',
      rating: 4.7,
      avgRent: '£2,950',
      reviewCount: 8,
    });

    assert.strictEqual(typeof score, 'number');
    assert.ok((score ?? 0) > 0);
    assert.deepStrictEqual(breakdown, {
      affordability: 26,
    });
  });

  it('applies each category weight to the full score without an additional baseline blend', () => {
    const inputs = { crimeScore: 100, affordabilityScore: 100, transportScore: 0, amenitiesScore: 0, healthScore: 0, educationScore: 0, score: 100 };
    const highestInputs = { crimeScore: 0, affordabilityScore: 0, transportScore: 100, amenitiesScore: 10, healthScore: 100, educationScore: 10 };
    const expectedScores = [20, 20, 18, 16, 13, 13];
    assert.deepStrictEqual(Object.entries(highestInputs).map(([key, value]) =>
      _calculateMetricsScoreForTest({ ...inputs, [key]: value }).score), expectedScores);
  });

  it('uses recorded transport scores and redistributes missing or invalid input weights', () => {
    assert.deepStrictEqual(_calculateMetricsScoreForTest({ transportScore: '73' }), { score: 73, breakdown: { transport: 73 } });
    assert.deepStrictEqual(_calculateMetricsScoreForTest({ transportScore: 0 }), { score: 0, breakdown: { transport: 0 } });
    for (const transportScore of ['Zone 1', '', -1, 101, null]) {
      assert.deepStrictEqual(_calculateMetricsScoreForTest({ transportScore, healthScore: 90 }), { score: 90, breakdown: { health: 90 } });
    }
    assert.strictEqual(_calculateMetricsScoreForTest({ crimeScore: 20, transportScore: 0 }).score, 42);
  });

  it('should build a non-empty PDF buffer from a synthetic report', () => {
    const fakeReport: any = {
      scoreReportId: 'r-1',
      status: 'READY',
      name: 'Synthetic',
      description: 'For tests',
      overallScore: 88,
      boroughScore: 88,
      postcodeScore: 89,
      scoreBreakdown: { borough: { safety: 90 }, postcode: { safety: 95 } },
      reportData: {
        borough: 'Islington',
        postcode: 'N1 9GU',
        summary: 'Area score summary',
        politicalLandscape: { majority: 'Hidden political field' },
        localContext: { votingData: 'Hidden nested political field', transport: 'Local buses' },
        scoreBreakdown: { borough: { transport: 0, affordability: 44 } },
      },
    };

    const buf = _buildPdfBufferForTest(fakeReport, 'Admin User');
    assert.ok(Buffer.isBuffer(buf));
    assert.ok(buf.length > 0);
    // Basic PDF header check
    assert.strictEqual(buf.toString('utf8', 0, 8), '%PDF-1.1');
    const pdfText = buf.toString('utf8');
    assert.ok(pdfText.includes('Prepared for: Admin User'));
    assert.ok(pdfText.includes('Borough - Safety: 90'));
    assert.ok(pdfText.includes('55% borough and 45% postcode'));
    assert.ok(!pdfText.includes('Transport 18%'));
    const currentPdfText = _buildPdfBufferForTest({
      ...fakeReport,
      reportData: { ...fakeReport.reportData, scoreMethodology },
    }).toString('utf8');
    assert.ok(currentPdfText.includes('Transport 18%'));
    assert.ok(pdfText.includes('Local buses'));
    assert.ok(!pdfText.includes('Hidden political field'));
    assert.ok(!pdfText.includes('Hidden nested political field'));
    assert.ok(pdfText.includes('Report details'));
    assert.ok(pdfText.includes('Powered by RoomReview'));
    assert.ok(pdfText.includes('https://roomreview.co.uk'));
    assert.ok(!pdfText.includes('[object Object]'));
    assert.ok(!pdfText.includes('T*'));
  });
});
