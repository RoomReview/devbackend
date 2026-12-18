import assert from 'node:assert';
import { describe, it } from 'node:test';
import { scoreMethodology } from '@config/score-methodology.ts';
import { renderBoroughReportPdf } from '@/services/borough-report-pdf.service.ts';
import { renderAreaReportPdf } from './report-pdf.service.ts';

describe('report-pdf.service', () => {
  it('keeps compact report sections together without forcing page breaks', async () => {
    const pdf = await renderAreaReportPdf({
      postcode: 'BR1 1AB',
      html: '<div class="buyer-report-document"><header>RoomReview</header><main><section>Area summary</section><section>Transport</section></main></div>',
      css: 'section { height: 240px; }',
    });
    const pdfText = pdf.toString('latin1');
    const pageCount = pdfText.match(/\/Type\s*\/Page\b/g)?.length ?? 0;

    assert.strictEqual(pageCount, 1);
    assert.match(pdfText, /\/MediaBox\s*\[\s*0\s+0\s+594\.\d+\s+841\.\d+\s*\]/);
    assert.match(pdfText, /\/URI \(https:\/\/roomreview\.co\.uk\/?\)/);
  });

  it('adds one linked attribution to branded reports', async () => {
    const pdf = await renderAreaReportPdf({
      postcode: 'BR1 1AB',
      html: '<div class="buyer-report-document"><a href="https://roomreview.co.uk">Powered by RoomReview</a><main><section>Area summary</section></main></div>',
      css: '',
    });
    const pdfText = pdf.toString('latin1');

    assert.strictEqual((pdfText.match(/\/Subtype \/Link/g) ?? []).length, 1);
    assert.match(pdfText, /\/URI \(https:\/\/roomreview\.co\.uk\/?\)/);
  });

  it('uses the attribution inside the sources section without adding another footer', async () => {
    const pdf = await renderAreaReportPdf({
      postcode: 'BR1 1AB',
      html: '<div class="buyer-report-document"><main><section>Area summary</section><section>About this report <span class="buyer-report-pdf-attribution"></span></section></main></div>',
      css: 'section { height: 480px; }',
    });
    const pdfText = pdf.toString('latin1');

    assert.strictEqual((pdfText.match(/\/Type\s*\/Page\b/g) ?? []).length, 1);
    assert.strictEqual((pdfText.match(/\/Subtype \/Link/g) ?? []).length, 1);
  });

  it('flows long report sections across the required number of A4 pages', async () => {
    const pdf = await renderAreaReportPdf({
      postcode: 'BR1 1AB',
      html: '<div class="buyer-report-document"><header>RoomReview</header><main><section>Area summary</section><section>Transport</section></main></div>',
      css: 'section { height: 700px; }',
    });
    const pdfText = pdf.toString('latin1');
    const pageCount = pdfText.match(/\/Type\s*\/Page\b/g)?.length ?? 0;

    assert.strictEqual(pageCount, 2);
  });

  it('rejects active HTML content before rendering', async () => {
    await assert.rejects(
      renderAreaReportPdf({
        postcode: 'BR1 1AB',
        html: '<script>alert(1)</script>',
        css: '',
      }),
      { message: 'The report markup contains unsupported content' },
    );
  });

  it('renders the four-page borough report with housing, crime, and London benchmark data', async () => {
    const quarter = { year: 2026, quarter: 3 };
    const pdf = await renderBoroughReportPdf({
      name: 'Camden', description: 'Local housing, safety, and education.', score: 72,
      breakdown: { safety: 62, affordability: 41, transport: 88, amenities: 86, health: 76, education: 82 },
      methodologyVersion: scoreMethodology.version, analyticsDate: new Date('2026-12-17T00:00:00Z'),
      analytics: {
        priceTrend: [{ ...quarter, value: 750000 }], londonPriceTrend: [{ ...quarter, value: 550000 }],
        rentTrend: [{ ...quarter, value: 2400 }], londonRentTrend: [{ ...quarter, value: 1900 }], rentBySize: [],
        crimeTrend: [{ year: 2026, totalCrimesPer1000: 100, londonAveragePer1000: 85 }], crimeBreakdown: [],
        educationPeriod: '2025/26', education: [{ label: 'GCSE attainment 8', value: 55 }],
        londonEducation: [{ label: 'GCSE attainment 8', value: 51 }],
        pricesAcrossLondon: [{ period: '2026Q3', boroughName: 'Camden', averagePrice: 750000 }],
        crimeAcrossLondon: [], educationAcrossLondon: [],
      },
    });
    const contents = pdf.toString('latin1');
    assert.match(contents, /^%PDF-/);
    assert.equal((contents.match(/\/Type\s*\/Page\b/g) ?? []).length, 4);
    assert.match(contents, /\/URI \(https:\/\/roomreview\.co\.uk\/?\)/);
  });
});
