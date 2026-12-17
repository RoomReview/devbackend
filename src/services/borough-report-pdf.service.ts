import { renderAreaReportPdf } from '@/services/report-pdf.service';
import { legacyScoreNote, scoreMethodology } from '@config/score-methodology';
import type { BoroughReportAnalytics } from '@/services/borough.service';

const categories = [
  { key: 'safety', label: 'Crime/Safety', color: '#EF4444' },
  { key: 'affordability', label: 'Affordability', color: '#3B82F6' },
  { key: 'transport', label: 'Transport', color: '#D97706' },
  { key: 'amenities', label: 'Amenities', color: '#10B981' },
  { key: 'health', label: 'Health', color: '#6366F1' },
  { key: 'education', label: 'Education', color: '#8B5CF6' },
] as const;

const textEntities: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', ':': '&#58;', '=': '&#61;',
};
const escapeText = (value: string) => value.replace(/[&<>"':=]/g, (character) => textEntities[character]);

const css = `
  .borough-report { font: 13px/1.55 Arial, sans-serif; color: #1A2B3C; overflow-wrap: anywhere; }
  .borough-report h1, .borough-report h2, .borough-report p { margin: 0; }
  .borough-report header { display: flex; align-items: center; justify-content: space-between; padding: 10px 4px 14px; border-bottom: 3px solid #8B0000; }
  .borough-report-wordmark { font-size: 22px; font-weight: 800; }
  .borough-report-wordmark span { color: #8B0000; }
  .borough-report-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 2px; }
  .borough-report header .borough-report-label { color: #526078; }
  .borough-report-hero { margin-top: 18px; border-radius: 22px; background: #0B132B; color: white; padding: 25px 28px; }
  .borough-report-hero .borough-report-label { color: #F1CFC8; }
  .borough-report-hero h1 { font-size: 40px; line-height: 1.12; margin-top: 6px; }
  .borough-report-hero p { max-width: 530px; color: #E5EAF5; margin-top: 11px; }
  .borough-report-card { border: 1px solid #E5DCD8; border-radius: 22px; padding: 21px 24px; margin-top: 16px; }
  .borough-report-card h2 { font-size: 16px; margin-bottom: 12px; }
  .borough-report-score-grid { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 20px; align-items: center; }
  .borough-report-ring { width: 119px; height: 119px; display: grid; place-items: center; margin: auto; border-radius: 50%; background: conic-gradient(#8B0000 var(--score), #EDE5E0 0); }
  .borough-report-ring-value { width: 99px; height: 99px; display: grid; place-content: center; text-align: center; border-radius: 50%; background: #fff; }
  .borough-report-ring-value strong { font-size: 33px; line-height: 1; }
  .borough-report-ring-value span { font-size: 11px; color: #526078; margin-top: 3px; }
  .borough-report-breakdown { padding: 0; margin: 0; list-style: none; }
  .borough-report-breakdown li { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 6px 0; border-bottom: 1px solid #EDE5E0; }
  .borough-report-breakdown li:last-child { border-bottom: 0; }
  .borough-report-dot { width: 8px; height: 8px; border-radius: 50%; }
  .borough-report-breakdown strong { font-variant-numeric: tabular-nums; }
  .borough-report-note { background: #F8EFEA; }
  .borough-report-note h2 { margin-bottom: 5px; }
  .borough-report-note p { color: #475569; }
  .borough-report-page + .borough-report-page { break-before: page; }
  .borough-report .borough-report-page-title { padding: 0 0 12px; border-bottom: 2px solid #8B0000; }
  .borough-report-page-title .borough-report-label { color: #8B0000; }
  .borough-report-page-title h2 { font-size: 29px; line-height: 1.2; margin-top: 4px; }
  .borough-report-page-title p, .borough-report-context { color: #526078; }
  .borough-report-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 16px; }
  .borough-report-kpi { padding: 11px 10px; border: 1px solid #E5DCD8; border-radius: 10px; background: #FBF7F5; }
  .borough-report-kpi span, .borough-report-kpi small { display: block; color: #526078; font-size: 9px; }
  .borough-report-kpi strong { display: block; font-size: 18px; line-height: 1.25; margin: 3px 0; }
  .borough-report-evidence { padding: 12px 16px; border-radius: 12px; break-inside: avoid; }
  .borough-report-evidence h2 { margin-bottom: 3px; }
  .borough-report-chart { width: 100%; height: auto; display: block; margin-top: 4px; }
  .borough-report-context { font-size: 10px; margin-top: 5px !important; }
  .borough-report-legend { display: flex; gap: 14px; color: #475569; font-size: 10px; }
  .borough-report-legend span::before { content: ''; display: inline-block; width: 16px; vertical-align: middle; margin-right: 5px; border-top: 2px solid #8B0000; }
  .borough-report-legend span + span::before { border-top: 2px dashed #315D70; }
  .borough-report-table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 11px; }
  .borough-report-table th, .borough-report-table td { padding: 4px 5px; border-bottom: 1px solid #EDE5E0; text-align: right; }
  .borough-report-table thead th { color: #475569; background: #F8F4F1; font-weight: 700; }
  .borough-report-table th:first-child, .borough-report-table td:first-child { text-align: left; }
  .borough-report-table tbody th { font-weight: 500; }
  .borough-report-table td { font-variant-numeric: tabular-nums; }
  .borough-report-card tr:last-child > * { border-bottom: 0; }
`;

interface BoroughReportSummary {
  name: string;
  description: string | null;
  score: number | null;
  breakdown: Record<string, number>;
  methodologyVersion?: number;
  analytics: BoroughReportAnalytics;
  analyticsDate: Date;
}

type ChartPoint = { period: number; label: string; value: number };
type QuarterlyData = BoroughReportAnalytics['priceTrend'];

const gbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 });
const compactGbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', notation: 'compact', maximumFractionDigits: 1 });
const decimal = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 });
const wholeNumber = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
const formatAmount = (value: number | null | undefined, format = decimal) =>
  value != null && Number.isFinite(value) ? format.format(value) : '—';
const percent = (value: number | undefined) => value != null && Number.isFinite(value) ? `${decimal.format(value)}%` : '—';
const quarterKey = (point: { year: number; quarter: number }) => point.year * 4 + point.quarter - 1;
const quarterLabel = (year: number, quarter: number) => `${year} Q${quarter}`;
const cleanSeries = (points: ChartPoint[]) => Array.from(new Map(
  points.filter(({ period, value }) => Number.isFinite(period) && Number.isFinite(value) && value >= 0)
    .map((point) => [point.period, point]),
).values()).sort((first, second) => first.period - second.period);
const quarterlySeries = (rows: QuarterlyData) => cleanSeries(rows.filter(({ value, quarter }) => value > 0 && quarter >= 1 && quarter <= 4)
  .map((row) => ({ period: quarterKey(row), label: quarterLabel(row.year, row.quarter), value: row.value })));

const renderChart = (label: string, name: string, borough: ChartPoint[], london: ChartPoint[], axisFormat: Intl.NumberFormat) => {
  if (!borough.length) return '<p class="borough-report-context">No borough trend is available.</p>';
  const plot = { left: 49, top: 13, width: 536, height: 118 };
  const firstPeriod = borough[0].period;
  const lastPeriod = borough.at(-1)!.period;
  const benchmark = london.filter(({ period }) => period >= firstPeriod && period <= lastPeriod);
  const values = [...borough, ...benchmark].map(({ value }) => value);
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const padding = Math.max((highest - lowest) * 0.08, highest * 0.015, 1);
  const floor = Math.max(0, lowest - padding);
  const ceiling = highest + padding;
  const x = (period: number) => plot.left + (firstPeriod === lastPeriod
    ? plot.width / 2 : plot.width * (period - firstPeriod) / (lastPeriod - firstPeriod));
  const y = (value: number) => plot.top + plot.height * (ceiling - value) / (ceiling - floor);
  const grid = [0, 1, 2, 3].map((index) => {
    const value = floor + (ceiling - floor) * index / 3;
    const height = y(value).toFixed(1);
    return `<path d="M${plot.left} ${height}h${plot.width}" stroke="#EDE5E0"/><text x="43" y="${height}" text-anchor="end" dominant-baseline="middle">${escapeText(axisFormat.format(value))}</text>`;
  }).join('');
  const axisLabels = [...new Set([0, Math.floor((borough.length - 1) / 2), borough.length - 1])]
    .map((index) => `<text x="${x(borough[index].period).toFixed(1)}" y="151" text-anchor="middle">${escapeText(borough[index].label)}</text>`).join('');
  const draw = (series: ChartPoint[], color: string, dashed: boolean) => {
    if (!series.length) return '';
    const coordinates = series.map((point) => `${x(point.period).toFixed(1)},${y(point.value).toFixed(1)}`).join(' ');
    const last = series.at(-1)!;
    return `<polyline points="${coordinates}" fill="none" stroke="${color}" stroke-width="2.3"${dashed ? ' stroke-dasharray="5 4"' : ''}/>
      <circle cx="${x(last.period).toFixed(1)}" cy="${y(last.value).toFixed(1)}" r="3" fill="${color}"/>`;
  };
  return `<svg class="borough-report-chart" viewBox="0 0 610 158" role="img" aria-label="${escapeText(label)}">
    <g fill="#526078" font-family="Arial, sans-serif" font-size="9.5">${grid}${axisLabels}</g>
    ${draw(benchmark, '#315D70', true)}${draw(borough, '#8B0000', false)}
  </svg><div class="borough-report-legend"><span>${escapeText(name)}</span>${benchmark.length ? '<span>London</span>' : ''}</div>`;
};

const renderTable = (headers: string[], values: string[][]) => `<table class="borough-report-table">
  <thead><tr>${headers.map((header) => `<th scope="col">${escapeText(header)}</th>`).join('')}</tr></thead>
  <tbody>${values.map(([label, ...cells]) => `<tr><th scope="row">${escapeText(label)}</th>${cells.map((cell) => `<td>${escapeText(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
</table>`;

const sectionHeading = (name: string, title: string) => `<header class="borough-report-page-title">
  <div><div class="borough-report-label">${escapeText(name)} borough report</div><h2>${escapeText(title)}</h2></div>
</header>`;
const evidenceCard = (title: string, body: string) =>
  `<section class="borough-report-card borough-report-evidence"><h2>${title}</h2>${body}</section>`;
const position = (values: number[], subject: number | undefined, direction: 'highest' | 'lowest') => {
  if (subject === undefined || values.length < 2 || !values.includes(subject)) return '—';
  const ahead = values.filter((value) => direction === 'highest' ? value > subject : value < subject).length;
  return `${ahead + 1} of ${values.length}`;
};

const educationIndicators = [
  { label: 'Total schools', format: wholeNumber, compare: false, percent: false },
  { label: 'Independent schools', format: wholeNumber, compare: false, percent: false },
  { label: 'Publicly funded primary schools', format: wholeNumber, compare: false, percent: false },
  { label: 'Publicly funded secondary schools', format: wholeNumber, compare: false, percent: false },
  { label: 'GCSE attainment 8', format: decimal, compare: true, percent: false },
  { label: 'KS2 expected standard', format: decimal, compare: true, percent: true },
  { label: 'Ofsted good or outstanding', format: decimal, compare: true, percent: true },
];

export const renderBoroughReportPdf = ({ name, description, score, breakdown, methodologyVersion, analytics, analyticsDate }: BoroughReportSummary) => {
  const summary = description?.trim() ?? '';
  const excerpt = summary.length > 520 ? `${summary.slice(0, 520).replace(/\s+\S*$/, '')}…` : summary;
  const currentMethodology = methodologyVersion === scoreMethodology.version;
  const rows = categories.filter(({ key }) => currentMethodology || key !== 'transport').map(({ key, label, color }) => {
    const value = breakdown[key];
    const weight = currentMethodology ? ` (${scoreMethodology.weights[key]}%)` : '';
    return `<li><span class="borough-report-dot" style="background:${color}"></span><span>${label}${weight}</span><strong>${value == null ? 'No data' : `${value}/100`}</strong></li>`;
  }).join('');
  const notes = currentMethodology ? scoreMethodology.notes : [legacyScoreNote];

  const prices = quarterlySeries(analytics.priceTrend);
  const londonPrices = quarterlySeries(analytics.londonPriceTrend);
  const rents = quarterlySeries(analytics.rentTrend);
  const londonRents = quarterlySeries(analytics.londonRentTrend);
  const crime = cleanSeries(analytics.crimeTrend.map((row) => ({
    period: row.year, label: String(row.year), value: row.totalCrimesPer1000,
  })));
  const londonCrime = cleanSeries(analytics.crimeTrend.flatMap((row) => row.londonAveragePer1000 == null ? [] : [{
    period: row.year, label: String(row.year), value: row.londonAveragePer1000,
  }]));
  const education = new Map(analytics.education.map(({ label, value }) => [label, value]));
  const londonEducation = new Map(analytics.londonEducation.map(({ label, value }) => [label, value]));
  const latestPrice = prices.at(-1);
  const latestRent = rents.at(-1);
  const latestCrime = crime.at(-1);
  const pricePeriod = latestPrice?.label.replace(' ', '');
  const educationPeriod = analytics.educationPeriod || 'Latest available';
  const rankedPrices = analytics.pricesAcrossLondon
    .filter(({ period, averagePrice }) => period === pricePeriod && averagePrice > 0)
    .sort((first, second) => second.averagePrice - first.averagePrice || first.boroughName.localeCompare(second.boroughName));
  const pricePosition = position(rankedPrices.map(({ averagePrice }) => averagePrice), latestPrice?.value, 'highest');
  const priceIndex = rankedPrices.findIndex(({ boroughName }) => boroughName.toLowerCase() === name.toLowerCase());
  const similarPrices = priceIndex < 0 ? [] : rankedPrices.slice(Math.max(0, priceIndex - 2), priceIndex + 3);
  const crimePosition = position(analytics.crimeAcrossLondon
    .filter(({ year, totalCrimesPer1000 }) => year === latestCrime?.period && totalCrimesPer1000 > 0)
    .map(({ totalCrimesPer1000 }) => totalCrimesPer1000), latestCrime?.value, 'lowest');
  const gcsePosition = position(analytics.educationAcrossLondon
    .filter(({ period, gcseAttainment8 }) => period === educationPeriod && gcseAttainment8 > 0)
    .map(({ gcseAttainment8 }) => gcseAttainment8), education.get('GCSE attainment 8'), 'highest');

  const kpis: Array<[string, string, string]> = [
    ['Average sale price', formatAmount(latestPrice?.value, gbp), latestPrice?.label ?? ''],
    ['Average rent per month', formatAmount(latestRent?.value, gbp), latestRent?.label ?? ''],
    ['Crimes per 1,000 residents', formatAmount(latestCrime?.value), latestCrime?.label ?? ''],
    ['Schools', formatAmount(education.get('Total schools'), wholeNumber), educationPeriod],
  ];
  const rentBreakdown = analytics.rentBySize.filter(({ rent }) => rent > 0 && Number.isFinite(rent));
  const marketsPage = (prices.length || rents.length) ? `<section class="borough-report-page buyer-report-allow-page-break">
    ${sectionHeading(name, 'Housing market')}
    ${evidenceCard('Average sale price', renderChart('Average sale price by quarter', name, prices, londonPrices, compactGbp))}
    ${evidenceCard('Average monthly rent', renderChart('Average monthly rent by quarter', name, rents, londonRents, compactGbp))}
    ${rentBreakdown.length ? evidenceCard('Monthly rent by property size', renderTable(
      ['Property size', latestRent?.label ?? 'Latest quarter'],
      rentBreakdown.map(({ type, rent }) => [type.replace('-bed', ' bed'), formatAmount(rent, gbp)]),
    )) : ''}
  </section>` : '';
  const crimeRows = analytics.crimeBreakdown
    .filter(({ label, value }) => label !== 'Total crimes per 1,000' && Number.isFinite(value))
    .sort((first, second) => second.value - first.value);
  const crimePage = (crime.length || crimeRows.length) ? `<section class="borough-report-page buyer-report-allow-page-break">
    ${sectionHeading(name, 'Crime and safety')}
    ${evidenceCard('Recorded crimes per 1,000 residents', renderChart('Annualised recorded crime rate by year', name, crime, londonCrime, decimal) +
      '<p class="borough-report-context">Rates are annualised by the source dataset.</p>')}
    ${crimeRows.length ? evidenceCard('Crime by category', `<p class="borough-report-context">Annualised rates per 1,000 residents${latestCrime ? ` · ${escapeText(latestCrime.label)}` : ''}.</p>` +
      renderTable(['Category', name, 'London'], crimeRows.map(({ label, value, comparisonValue }) => [
        label, formatAmount(value), formatAmount(comparisonValue),
      ]))) : ''}
  </section>` : '';
  const educationRows = educationIndicators.filter(({ label }) => education.has(label))
    .map((indicator) => {
      const value = (metric: number | undefined) => indicator.percent ? percent(metric) : formatAmount(metric, indicator.format);
      const boroughValue = education.get(indicator.label);
      const londonValue = indicator.label === 'Ofsted good or outstanding'
        ? education.get('Ofsted London average') ?? londonEducation.get(indicator.label)
        : indicator.compare ? londonEducation.get(indicator.label) : undefined;
      return [indicator.label, value(boroughValue), value(londonValue)];
    });
  const comparisonRows: string[][] = [
    ['Average sale price', formatAmount(latestPrice?.value, gbp), formatAmount(londonPrices.find((point) => point.period === latestPrice?.period)?.value, gbp), pricePosition, latestPrice?.label ?? '—'],
    ['Average monthly rent', formatAmount(latestRent?.value, gbp), formatAmount(londonRents.find((point) => point.period === latestRent?.period)?.value, gbp), '—', latestRent?.label ?? '—'],
    ['Crimes per 1,000', formatAmount(latestCrime?.value), formatAmount(londonCrime.find((point) => point.period === latestCrime?.period)?.value), crimePosition, latestCrime?.label ?? '—'],
    ['GCSE Attainment 8', formatAmount(education.get('GCSE attainment 8')), formatAmount(londonEducation.get('GCSE attainment 8')), gcsePosition, educationPeriod],
  ].filter((row) => row[1] !== '—');
  const comparisonPage = (educationRows.length || comparisonRows.length) ? `<section class="borough-report-page buyer-report-allow-page-break">
    ${sectionHeading(name, 'Education and London benchmarks')}
    ${educationRows.length ? evidenceCard('Education outcomes', `<p class="borough-report-context">Academic year ${escapeText(educationPeriod)}.</p>` +
      renderTable(['Measure', name, 'London'], educationRows)) : ''}
    ${comparisonRows.length ? evidenceCard('How the borough compares across London',
      renderTable(['Measure', name, 'London', 'Borough position', 'Period'], comparisonRows) +
      '<p class="borough-report-context">Positions cover boroughs with figures for the same period. Sale prices and GCSE scores rank highest first. Crime rates rank lowest first. GCSE Attainment 8 is a points score.</p>') : ''}
    ${similarPrices.length > 1 && latestPrice ? evidenceCard('Boroughs with similar sale prices',
      renderTable(['Borough', latestPrice.label], similarPrices.map(({ boroughName, averagePrice }) => [
        boroughName, formatAmount(averagePrice, gbp),
      ]))) : ''}
  </section>` : '';
  const asOf = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'Europe/London' }).format(analyticsDate);

  return renderAreaReportPdf({
    css,
    html: `<article class="buyer-report-document borough-report">
      <main>
        <section class="borough-report-page buyer-report-allow-page-break">
        <header><div class="borough-report-wordmark"><span>Room</span>Review</div><div class="borough-report-label">Borough report</div></header>
        <section class="borough-report-hero">
          <div class="borough-report-label">Borough overview</div>
          <h1>${escapeText(name)}</h1>
          ${excerpt ? `<p>${escapeText(excerpt)}</p>` : ''}
        </section>
        <div class="borough-report-kpis">${kpis.map(([label, value, period]) => `
          <div class="borough-report-kpi"><span>${label}</span><strong>${value}</strong>${period ? `<small>${escapeText(period)}</small>` : ''}</div>`).join('')}</div>
        <section class="borough-report-card">
          <h2>RoomReview Score</h2>
          <div class="borough-report-score-grid">
            <div class="borough-report-ring" style="--score:${score ?? 0}%">
              <div class="borough-report-ring-value"><strong>${score ?? '—'}</strong><span>${score == null ? 'Score unavailable' : 'out of 100'}</span></div>
            </div>
            <ul class="borough-report-breakdown">${rows}</ul>
          </div>
        </section>
        <section class="borough-report-card borough-report-note">
          <h2>Score methodology</h2>
          ${notes.map((note) => `<p>${note}</p>`).join('')}
          <p class="borough-report-context">Location data as available on ${escapeText(asOf)}. Individual measures reflect the periods shown.</p>
          ${marketsPage || crimePage || comparisonPage ? '' : '<p class="borough-report-context">No supporting location analytics are available for this borough.</p>'}
          <span class="buyer-report-pdf-attribution"></span>
        </section>
        </section>
        ${marketsPage}
        ${crimePage}
        ${comparisonPage}
      </main>
    </article>`,
  });
};
