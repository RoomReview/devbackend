import { renderAreaReportPdf } from '@/services/report-pdf.service';
import { legacyScoreNote, scoreMethodology } from '@config/score-methodology';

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
`;

interface BoroughReportSummary {
  name: string;
  description: string | null;
  score: number | null;
  breakdown: Record<string, number>;
  methodologyVersion?: number;
}

export const renderBoroughReportPdf = ({ name, description, score, breakdown, methodologyVersion }: BoroughReportSummary) => {
  const summary = description?.trim() ?? '';
  const excerpt = summary.length > 520 ? `${summary.slice(0, 520).replace(/\s+\S*$/, '')}…` : summary;
  const currentMethodology = methodologyVersion === scoreMethodology.version;
  const rows = categories.filter(({ key }) => currentMethodology || key !== 'transport').map(({ key, label, color }) => {
    const value = breakdown[key];
    const weight = currentMethodology ? ` (${scoreMethodology.weights[key]}%)` : '';
    return `<li><span class="borough-report-dot" style="background:${color}"></span><span>${label}${weight}</span><strong>${value == null ? 'No data' : `${value}/100`}</strong></li>`;
  }).join('');
  const notes = currentMethodology ? scoreMethodology.notes : [legacyScoreNote];

  return renderAreaReportPdf({
    css,
    html: `<article class="buyer-report-document borough-report">
      <header><div class="borough-report-wordmark"><span>Room</span>Review</div><div class="borough-report-label">Borough report</div></header>
      <main>
        <section class="borough-report-hero">
          <div class="borough-report-label">Borough overview</div>
          <h1>${escapeText(name)}</h1>
          ${excerpt ? `<p>${escapeText(excerpt)}</p>` : ''}
        </section>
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
          <span class="buyer-report-pdf-attribution"></span>
        </section>
      </main>
    </article>`,
  });
};
