import PDFDocument from 'pdfkit';
import { appendInwardPages, type InwardReportData } from './md-inward-pdf';
import { appendPettyCashPages, type PettyCashReportData } from './md-petty-cash-pdf';

export interface MdDispatchKpiCard {
  label: string;
  value: string;
  sublabel: string;
  accentColor: string;
  valueColor?: string;
}

export interface MdDispatchAgeingRow {
  bucket: string;
  countLabel: string;
  valueLabel: string;
  pct: number;
  barColor: string;
  valueColor: string;
}

export interface MdDispatchDepartmentRow {
  department: string;
  open: number;
  critical: number;
  valueL: string;
}

export interface MdDispatchDecisionItem {
  bom: string;
  customer: string;
  days: string;
  valueL: string;
  action: string;
  meta: string;
}

export interface MdDispatchTodayBomRow {
  bomNumber: string;
  customerName: string;
  promisedDispatch: string;
  statusReason: string;
  tone: 'green' | 'amber' | 'blue';
}

export interface MdDispatchExceptionRow {
  bom: string;
  customer: string;
  placed: string;
  promise: string;
  days: number;
  rsL: string;
  statusReason: string;
  owner: string;
  revised: string;
  fails: number;
  md: boolean;
}

export interface MdDispatchTrendPoint {
  dateLabel: string;
  pct: number;
}

export interface MdDispatchReportData {
  companyTitle: string;
  companySubtitle: string;
  reportTitle: string;
  dateTimeLabel: string;
  isSample: boolean;
  todaySummaryHeading: string;
  todayCards: [MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard];
  perfCards: [MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard];
  perfFootnote: string;
  overdueCards: [MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard];
  attentionCards: [MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard];
  ageingRows: MdDispatchAgeingRow[];
  ageingTotalCount: string;
  ageingTotalValue: string;
  departmentRows: MdDispatchDepartmentRow[];
  departmentTotalOpen: number;
  departmentTotalCritical: number;
  departmentTotalValueL: string;
  decisions: MdDispatchDecisionItem[];
  tomorrowPlanned: number;
  tomorrowReady: number;
  tomorrowAtRisk: number;
  tomorrowBreakdown: string;
  tomorrowSummary: string;
  tomorrowNote: string;
  targetPct: number;
  trendPoints: MdDispatchTrendPoint[];
  todayBoms: MdDispatchTodayBomRow[];
  todayDispatchedCount: number;
  todayPendingCount: number;
  todayFutureCount: number;
  exceptionsPriorCount: number;
  exceptionsMissedTodayCount: number;
  exceptions: MdDispatchExceptionRow[];
}

const C = {
  navy: '#0D2B56',
  navyDark: '#0A254B',
  gold: '#D97706',
  goldBar: '#E59500',
  bg: '#FFFFFF',
  cardBg: '#FFFFFF',
  groupBg: '#F4F6F9',
  border: '#E2E8F0',
  line: '#E5E7EB',
  textDark: '#0F172A',
  textMuted: '#64748B',
  green: '#15803D',
  amber: '#B45309',
  red: '#B91C1C',
  blue: '#1D4ED8',
};

export function formatIstDateTimeLabel(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()} IST`;
}

export const SAMPLE_MD_DISPATCH_DATA: MdDispatchReportData = {
  companyTitle: 'VRMSTRUCTURES',
  companySubtitle: 'INDIA PRIVATE LIMITED',
  reportTitle: 'MD Daily Dispatch Control',
  dateTimeLabel: `${formatIstDateTimeLabel()} · Sample`,
  isSample: true,
  todaySummaryHeading: "Today's 40 new BOMs | 24 pending",
  todayCards: [
    { label: 'New BOM', value: '40', sublabel: 'Created today', accentColor: C.navy },
    { label: 'Dispatched', value: '16', sublabel: '40% of new', accentColor: C.green, valueColor: C.green },
    { label: 'Pending today', value: '8', sublabel: 'Due date missed', accentColor: C.red, valueColor: C.red },
    { label: 'Future', value: '16', sublabel: 'Not yet due', accentColor: C.blue, valueColor: C.blue },
  ],
  perfCards: [
    { label: 'Due today', value: '28', sublabel: '24 new + 4 earlier', accentColor: C.navy },
    { label: 'Plan achieved', value: '20', sublabel: '16 new + 4 earlier', accentColor: C.green, valueColor: C.green },
    { label: 'Missed', value: '8', sublabel: '28 minus 20', accentColor: C.red, valueColor: C.red },
    { label: 'Achievement', value: '71.4%', sublabel: 'Target 95%', accentColor: C.red, valueColor: C.red },
  ],
  perfFootnote: "Total dispatched: 24 BOM = 20 against today's plan + 4 earlier overdue cleared",
  overdueCards: [
    { label: 'Opening', value: '16', sublabel: 'Before today', accentColor: C.textDark },
    { label: 'Cleared', value: '4', sublabel: 'Backlog sent', accentColor: C.green, valueColor: C.green },
    { label: 'New misses', value: '8', sublabel: 'Due, not sent', accentColor: C.red, valueColor: C.red },
    { label: 'Closing', value: '20', sublabel: '16 - 4 + 8', accentColor: C.navy },
  ],
  attentionCards: [
    { label: 'Value at risk', value: 'Rs 32.50 L', sublabel: '20 open exceptions', accentColor: C.red, valueColor: C.red },
    { label: 'Critical, 7+ days', value: '6', sublabel: 'Oldest: 12 days', accentColor: C.navy },
    { label: 'Revised date failed', value: '3', sublabel: 'BOMs, not attempts', accentColor: C.navy },
    { label: 'MD decisions', value: '2', sublabel: 'Details on page 2', accentColor: C.navy },
  ],
  ageingRows: [
    { bucket: 'Due today, missed', countLabel: '8', valueLabel: '8.10', pct: 0.72, barColor: '#9A6300', valueColor: C.textDark },
    { bucket: '1-3 days', countLabel: '3', valueLabel: '2.80', pct: 0.3, barColor: '#B45309', valueColor: C.textDark },
    { bucket: '4-6 days', countLabel: '3', valueLabel: '4.40', pct: 0.3, barColor: '#C25E00', valueColor: C.textDark },
    { bucket: '7-14 days', countLabel: '6', valueLabel: '17.20', pct: 0.6, barColor: C.red, valueColor: C.red },
    { bucket: '15+ days', countLabel: '0', valueLabel: '0.00', pct: 0, barColor: C.red, valueColor: C.textMuted },
  ],
  ageingTotalCount: '20',
  ageingTotalValue: '32.50',
  departmentRows: [
    { department: 'Stores / Purchase', open: 7, critical: 1, valueL: '10.30' },
    { department: 'Packing', open: 5, critical: 1, valueL: '7.70' },
    { department: 'Accounts', open: 2, critical: 1, valueL: '5.80' },
    { department: 'Production', open: 2, critical: 1, valueL: '3.70' },
    { department: 'Logistics', open: 2, critical: 1, valueL: '2.40' },
    { department: 'Quality', open: 2, critical: 1, valueL: '2.60' },
  ],
  departmentTotalOpen: 20,
  departmentTotalCritical: 6,
  departmentTotalValueL: '32.50',
  decisions: [
    {
      bom: 'BOM-061',
      customer: 'Falcon Energy',
      days: '12 days late',
      valueL: 'Rs 3.80 L',
      action: 'Approve additional packing shift or alternate team',
      meta: 'Falcon Energy · Packing lead A · Revised 26 Dec',
    },
    {
      bom: 'BOM-062',
      customer: 'Globe Solar',
      days: '10 days late',
      valueL: 'Rs 4.50 L',
      action: 'Approve or reject credit release after review',
      meta: 'Globe Solar · Accounts lead B · Revised 25 Dec',
    },
  ],
  tomorrowPlanned: 25,
  tomorrowReady: 18,
  tomorrowAtRisk: 7,
  tomorrowBreakdown: 'Risks to clear before dispatch: Material 3, Payment 2, Production 1, Vehicle 1',
  tomorrowSummary: '18 ready (72%)',
  tomorrowNote: '7 listed risks + 18 ready earlier orders (sample).',
  targetPct: 95,
  trendPoints: [
    { dateLabel: '18 Dec', pct: 85 },
    { dateLabel: '19 Dec', pct: 90 },
    { dateLabel: '20 Dec', pct: 82 },
    { dateLabel: '21 Dec', pct: 95 },
    { dateLabel: '22 Dec', pct: 88 },
    { dateLabel: '23 Dec', pct: 78 },
    { dateLabel: '24 Dec', pct: 71.4 },
  ],
  todayDispatchedCount: 16,
  todayPendingCount: 8,
  todayFutureCount: 16,
  todayBoms: Array.from({ length: 24 }, (_, idx) => {
    const num = 101 + idx;
    if (idx % 3 === 0) {
      return {
        bomNumber: `BOM-${num}`,
        customerName: `Customer ${idx + 1}`,
        promisedDispatch: '24 Dec 2026',
        statusReason: 'Dispatched',
        tone: 'green' as const,
      };
    }
    if (idx % 3 === 1) {
      return {
        bomNumber: `BOM-${num}`,
        customerName: `Customer ${idx + 1}`,
        promisedDispatch: '24 Dec 2026',
        statusReason: 'Pending today / Material preparation',
        tone: 'amber' as const,
      };
    }
    return {
      bomNumber: `BOM-${num}`,
      customerName: `Customer ${idx + 1}`,
      promisedDispatch: '26 Dec 2026',
      statusReason: 'Future / Production pending',
      tone: 'blue' as const,
    };
  }),
  exceptionsPriorCount: 12,
  exceptionsMissedTodayCount: 8,
  exceptions: [
    { bom: 'BOM-061', customer: 'Falcon Energy', placed: '10 Dec', promise: '12 Dec', days: 12, rsL: '3.80', statusReason: 'Packing pending', owner: 'Packing lead A', revised: '26 Dec', fails: 2, md: true },
    { bom: 'BOM-062', customer: 'Globe Solar', placed: '11 Dec', promise: '14 Dec', days: 10, rsL: '4.50', statusReason: 'Payment pending', owner: 'Accounts lead B', revised: '25 Dec', fails: 1, md: true },
    { bom: 'BOM-063', customer: 'Helio Systems', placed: '11 Dec', promise: '15 Dec', days: 9, rsL: '2.10', statusReason: 'Production pending', owner: 'Production lead C', revised: '26 Dec', fails: 1, md: false },
    { bom: 'BOM-064', customer: 'Indigo Power', placed: '14 Dec', promise: '16 Dec', days: 8, rsL: '3.60', statusReason: 'Material preparation', owner: 'Stores lead D', revised: '25 Dec', fails: 0, md: false },
  ],
};

function fitText(doc: PDFKit.PDFDocument, text: string, maxWidth: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || doc.widthOfString(clean) <= maxWidth) return clean;
  let lo = 0;
  let hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (doc.widthOfString(clean.slice(0, mid) + '...') <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${clean.slice(0, lo).trimEnd()}...` : '';
}

function drawHeaderAndFooter(
  doc: PDFKit.PDFDocument,
  data: MdDispatchReportData,
  pageIndex?: number,
  totalPages?: number
) {
  const w = doc.page.width;
  const h = doc.page.height;

  doc.rect(0, 0, w, h).fill(C.bg);

  // Clean white header with left company & right report title
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(13).text(data.companyTitle, 34, 18, { lineBreak: false });
  doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5).text(data.companySubtitle, 34, 34, { lineBreak: false });

  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.5).text(data.reportTitle, w - 334, 19, { width: 300, align: 'right', lineBreak: false });
  doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(data.dateTimeLabel, w - 334, 33, { width: 300, align: 'right', lineBreak: false });

  // Gold + Navy accent rule
  doc.rect(34, 48, 92, 2.2).fill(C.goldBar);
  doc.rect(126, 48, w - 160, 1.5).fill(C.navy);

  // Footer
  doc.moveTo(34, h - 34).lineTo(w - 34, h - 34).strokeColor(C.line).lineWidth(0.75).stroke();
  const footerText = data.isSample
    ? 'Business CRM · Illustrative data only, not a live report'
    : 'Business CRM · Live dispatch & BOM control report';
  doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(footerText, 34, h - 25, { lineBreak: false });
  if (pageIndex !== undefined && totalPages !== undefined) {
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8).text(`${pageIndex} / ${totalPages}`, w - 94, h - 25, { width: 60, align: 'right', lineBreak: false });
  }
}

function splitStatusAndReason(statusReason: string, tone: 'green' | 'amber' | 'blue'): { status: string; reason: string } {
  if (statusReason.includes(' / ')) {
    const [left, ...rest] = statusReason.split(' / ');
    return { status: left.trim(), reason: rest.join(' / ').trim() };
  }
  if (tone === 'green') return { status: 'Dispatched', reason: statusReason === 'Dispatched' ? '' : statusReason };
  return { status: tone === 'blue' ? 'Future' : 'Pending today', reason: statusReason };
}

function parseNum(str: string): number {
  const n = Number(String(str || '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

export async function generateMdDispatchPdfBuffer(
  data: MdDispatchReportData,
  extra?: { inward?: InwardReportData | null; pettyCash?: PettyCashReportData | null }
): Promise<Buffer> {
  const rowsPerPage = 20;
  const bomChunks: MdDispatchTodayBomRow[][] = [];
  for (let i = 0; i < Math.max(1, data.todayBoms.length); i += rowsPerPage) {
    bomChunks.push(data.todayBoms.slice(i, i + rowsPerPage));
  }

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 0,
      autoFirstPage: false,
      bufferPages: true,
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const w = 841.89;
    const contentW = w - 68;

    // ==================== PAGE 1: Executive dashboard ====================
    doc.addPage();
    drawHeaderAndFooter(doc, data);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(18).text('Executive dashboard', 34, 62, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(9).text('Daily outcome, financial exposure and exceptions requiring action', 34, 85, { lineBreak: false });

    // Row 1: Dark Navy Hero Card (left) + Dispatch performance Card (right)
    const r1Y = 108;
    const r1H = 132;
    const heroW = 248;
    const perfW = contentW - heroW - 14;
    const perfX = 34 + heroW + 14;

    // Hero card
    doc.roundedRect(34, r1Y, heroW, r1H, 8).fill(C.navyDark);
    doc.fillColor('#CBD5E1').font('Helvetica-Bold').fontSize(9.5).text('Plan achievement today', 52, r1Y + 18, { lineBreak: false });
    const achValue = data.perfCards[0]?.value ?? '0%';
    const achNum = Math.max(0, Math.min(100, parseNum(achValue)));
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(34).text(achValue, 52, r1Y + 42, { lineBreak: false });

    const hBarX = 52;
    const hBarW = heroW - 36;
    const hBarY = r1Y + 90;
    doc.roundedRect(hBarX, hBarY, hBarW, 7, 3.5).fill('#284776');
    if (achNum > 0) {
      doc.roundedRect(hBarX, hBarY, Math.max(8, (hBarW * achNum) / 100), 7, 3.5).fill('#FFFFFF');
    }
    const targetTickX = hBarX + (hBarW * data.targetPct) / 100;
    doc.rect(targetTickX - 1, hBarY - 4, 2.5, 15).fill(C.goldBar);
    doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5).text(
      `${data.perfCards[1]?.value ?? '0'} ${data.perfCards[1]?.sublabel ?? 'due'}`.trim(),
      52,
      r1Y + 106,
      { lineBreak: false }
    );
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8.5).text(
      `Target ${data.targetPct}%`,
      52,
      r1Y + 106,
      { width: hBarW, align: 'right', lineBreak: false }
    );

    // Dispatch performance card
    doc.roundedRect(perfX, r1Y, perfW, r1H, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('Dispatch performance', perfX + 18, r1Y + 16, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(8.5).text('All order dates', perfX + perfW - 120, r1Y + 17, { width: 102, align: 'right', lineBreak: false });

    const pCols = data.perfCards.slice(0, 3);
    const pColW = (perfW - 36) / 3;
    pCols.forEach((c, idx) => {
      const cx = perfX + 18 + idx * pColW;
      doc.fillColor(c.valueColor ?? C.navy).font('Helvetica-Bold').fontSize(20).text(c.value, cx, r1Y + 38, { lineBreak: false });
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(8.5).text(c.label, cx, r1Y + 63, { lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(c.sublabel, cx, r1Y + 75, { lineBreak: false });
    });

    const achRatio = Math.max(0, Math.min(1, achNum / 100));
    const pBarW = perfW - 36;
    const pBarY = r1Y + 93;
    doc.roundedRect(perfX + 18, pBarY, pBarW, 7, 3.5).fill(C.red);
    if (achRatio > 0) {
      doc.roundedRect(perfX + 18, pBarY, Math.max(6, pBarW * achRatio), 7, 3.5).fill(C.green);
    }
    doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(8.5).text(data.perfFootnote, perfX + 18, r1Y + 109, { width: pBarW, lineBreak: false });

    // Row 2: Today's new BOMs (left) + Overdue movement (right)
    const r2Y = 254;
    const r2H = 128;
    const halfW = (contentW - 14) / 2;
    const r2RightX = 34 + halfW + 14;

    doc.roundedRect(34, r2Y, halfW, r2H, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text("Today's new BOMs", 52, r2Y + 16, { lineBreak: false });
    const pendingBadge = data.todaySummaryHeading.includes('|') ? data.todaySummaryHeading.split('|')[1].trim() : '';
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(8.5).text(pendingBadge, 34 + halfW - 130, r2Y + 17, { width: 112, align: 'right', lineBreak: false });

    const tColW = (halfW - 36) / 4;
    data.todayCards.forEach((c, idx) => {
      const cx = 52 + idx * tColW;
      doc.fillColor(c.valueColor ?? C.navy).font('Helvetica-Bold').fontSize(20).text(c.value, cx, r2Y + 40, { lineBreak: false });
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(8.5).text(c.label, cx, r2Y + 66, { lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5).text(c.sublabel, cx, r2Y + 78, { lineBreak: false });
    });

    // Stacked bar for Dispatched / Pending / Future
    const nDisp = parseNum(data.todayCards[1]?.value ?? '0');
    const nPend = parseNum(data.todayCards[2]?.value ?? '0');
    const nFut = parseNum(data.todayCards[3]?.value ?? '0');
    const nTot = Math.max(1, nDisp + nPend + nFut);
    const tBarW = halfW - 36;
    const tBarY = r2Y + 102;
    const wDisp = (tBarW * nDisp) / nTot;
    const wPend = (tBarW * nPend) / nTot;
    const wFut = Math.max(0, tBarW - wDisp - wPend);
    if (wDisp > 0) doc.rect(52, tBarY, wDisp, 7).fill(C.green);
    if (wPend > 0) doc.rect(52 + wDisp, tBarY, wPend, 7).fill(C.red);
    if (wFut > 0) doc.rect(52 + wDisp + wPend, tBarY, wFut, 7).fill(C.blue);

    // Overdue movement card (equation)
    doc.roundedRect(r2RightX, r2Y, halfW, r2H, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('Overdue movement', r2RightX + 18, r2Y + 16, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(8.5).text('End-of-day exceptions', r2RightX + halfW - 140, r2Y + 17, { width: 122, align: 'right', lineBreak: false });

    const isMovementEq = data.overdueCards[1]?.label?.toLowerCase().includes('cleared');
    const eqSymbols = isMovementEq ? ['-', '+', '='] : ['+', '=', '|'];
    data.overdueCards.forEach((c, idx) => {
      const cx = r2RightX + 18 + idx * tColW;
      doc.fillColor(c.valueColor ?? C.navy).font('Helvetica-Bold').fontSize(20).text(c.value, cx, r2Y + 46, { lineBreak: false });
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(7.5).text(fitText(doc, c.label, tColW - 8), cx, r2Y + 78, { lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(7).text(fitText(doc, c.sublabel, tColW - 8), cx, r2Y + 90, { lineBreak: false });
      if (idx < 3) {
        doc.fillColor(C.textMuted).font('Helvetica-Bold').fontSize(14).text(eqSymbols[idx], cx + tColW - 22, r2Y + 50, { width: 16, align: 'center', lineBreak: false });
      }
    });

    // Row 3: Management attention
    const r3Y = 396;
    const r3H = 128;
    doc.roundedRect(34, r3Y, contentW, r3H, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('Management attention', 52, r3Y + 18, { lineBreak: false });
    const aColW = (contentW - 36) / 4;
    data.attentionCards.forEach((c, idx) => {
      const cx = 52 + idx * aColW;
      doc.fillColor(c.valueColor ?? C.navy).font('Helvetica-Bold').fontSize(20).text(c.value, cx, r3Y + 50, { lineBreak: false });
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(8.5).text(c.label, cx, r3Y + 80, { lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(c.sublabel, cx, r3Y + 93, { lineBreak: false });
    });

    // ==================== PAGE 2: Management focus & next-day readiness ====================
    doc.addPage();
    drawHeaderAndFooter(doc, data);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(18).text('Management focus and next-day readiness', 34, 62, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(9).text('Prioritize by delay, value and accountability; act on decisions before tomorrow', 34, 85, { lineBreak: false });

    const leftX = 34;
    const colW = (contentW - 14) / 2;
    const rightX = leftX + colW + 14;

    // Top-left: Ageing and financial exposure
    doc.roundedRect(leftX, 108, colW, 174, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('Ageing and financial exposure', leftX + 16, 122, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5);
    doc.text('Delay', leftX + 16, 142, { lineBreak: false });
    doc.text('BOMs', leftX + colW - 120, 142, { width: 40, align: 'right', lineBreak: false });
    doc.text('Value (Rs L)', leftX + colW - 72, 142, { width: 56, align: 'right', lineBreak: false });
    doc.moveTo(leftX + 16, 154).lineTo(leftX + colW - 16, 154).strokeColor(C.line).lineWidth(0.7).stroke();

    let ay = 162;
    data.ageingRows.forEach((r) => {
      doc.fillColor(C.textDark).font('Helvetica').fontSize(8.5).text(r.bucket, leftX + 16, ay, { width: 95, lineBreak: false });
      const barX = leftX + 115;
      const barW = Math.max(60, colW - 245);
      const pctRatio = r.pct > 1 ? Math.min(1, r.pct / 100) : Math.max(0, Math.min(1, r.pct));
      doc.roundedRect(barX, ay + 1, barW, 8, 3).fill('#EEF2F6');
      if (pctRatio > 0) doc.roundedRect(barX, ay + 1, Math.min(barW, Math.max(8, barW * pctRatio)), 8, 3).fill(r.barColor);
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(8.5).text(String(r.countLabel).replace(/[^0-9]/g, ''), leftX + colW - 120, ay, { width: 40, align: 'right', lineBreak: false });
      doc.fillColor(r.valueColor).font('Helvetica-Bold').fontSize(8.5).text(String(r.valueLabel).match(/\d+(?:\.\d+)?/)?.[0] ?? '0.00', leftX + colW - 72, ay, { width: 56, align: 'right', lineBreak: false });
      ay += 19;
    });
    doc.moveTo(leftX + 16, 257).lineTo(leftX + colW - 16, 257).strokeColor(C.line).stroke();
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8.5).text('Total', leftX + 16, 263, { lineBreak: false });
    doc.text(String(data.ageingTotalCount).replace(/[^0-9]/g, ''), leftX + colW - 120, 263, { width: 40, align: 'right', lineBreak: false });
    doc.text(String(data.ageingTotalValue).match(/\d+(?:\.\d+)?/)?.[0] ?? '0.00', leftX + colW - 72, 263, { width: 56, align: 'right', lineBreak: false });

    // Top-right: Department accountability
    doc.roundedRect(rightX, 108, colW, 174, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('Department accountability', rightX + 16, 122, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5);
    doc.text('Department', rightX + 16, 142, { lineBreak: false });
    doc.text('Open', rightX + colW - 155, 142, { width: 40, align: 'right', lineBreak: false });
    doc.text('Critical', rightX + colW - 105, 142, { width: 40, align: 'right', lineBreak: false });
    doc.text('Value (Rs L)', rightX + colW - 68, 142, { width: 52, align: 'right', lineBreak: false });
    doc.moveTo(rightX + 16, 154).lineTo(rightX + colW - 16, 154).strokeColor(C.line).lineWidth(0.7).stroke();

    let dy = 161;
    data.departmentRows.slice(0, 6).forEach((d) => {
      doc.fillColor(C.textDark).font('Helvetica').fontSize(8.5).text(d.department, rightX + 16, dy, { width: 160, lineBreak: false });
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8.5).text(String(d.open), rightX + colW - 155, dy, { width: 40, align: 'right', lineBreak: false });
      doc.fillColor(C.textDark).font('Helvetica').fontSize(8.5).text(String(d.critical), rightX + colW - 105, dy, { width: 40, align: 'right', lineBreak: false });
      doc.text(d.valueL, rightX + colW - 68, dy, { width: 52, align: 'right', lineBreak: false });
      dy += 16;
    });
    doc.moveTo(rightX + 16, 257).lineTo(rightX + colW - 16, 257).strokeColor(C.line).stroke();
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8.5).text('Total', rightX + 16, 263, { lineBreak: false });
    doc.text(String(data.departmentTotalOpen), rightX + colW - 155, 263, { width: 40, align: 'right', lineBreak: false });
    doc.text(String(data.departmentTotalCritical), rightX + colW - 105, 263, { width: 40, align: 'right', lineBreak: false });
    doc.text(data.departmentTotalValueL, rightX + colW - 68, 263, { width: 52, align: 'right', lineBreak: false });

    // Middle-left: MD decision center
    doc.roundedRect(leftX, 294, colW, 128, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('MD decision center', leftX + 16, 308, { lineBreak: false });
    let my = 328;
    data.decisions.slice(0, 2).forEach((dec, idx) => {
      if (idx > 0) {
        doc.moveTo(leftX + 16, my - 4).lineTo(leftX + colW - 16, my - 4).strokeColor(C.line).lineWidth(0.5).stroke();
      }
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8.5).text(fitText(doc, dec.bom, colW - 110), leftX + 16, my, { lineBreak: false });
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8.5).text(dec.valueL, leftX + colW - 86, my, { width: 70, align: 'right', lineBreak: false });
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(8).text(fitText(doc, dec.action, colW - 108), leftX + 16, my + 13, { lineBreak: false });
      doc.fillColor(C.red).font('Helvetica-Bold').fontSize(7.5).text(dec.days, leftX + colW - 86, my + 13, { width: 70, align: 'right', lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5).text(fitText(doc, dec.meta, colW - 32), leftX + 16, my + 25, { lineBreak: false });
      my += 45;
    });

    // Middle-right: Tomorrow's dispatch readiness
    doc.roundedRect(rightX, 294, colW, 128, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text("Tomorrow's dispatch readiness", rightX + 16, 308, { lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(8.5).text(`${data.tomorrowPlanned} planned`, rightX + colW - 116, 309, { width: 100, align: 'right', lineBreak: false });
    const readyPct = data.tomorrowPlanned > 0 ? Math.round((data.tomorrowReady / data.tomorrowPlanned) * 100) : 0;
    doc.fillColor(C.green).font('Helvetica-Bold').fontSize(9.5).text(`${data.tomorrowReady} ready (${readyPct}%)`, rightX + 16, 333, { lineBreak: false });
    doc.fillColor(C.amber).font('Helvetica-Bold').fontSize(9.5).text(`${data.tomorrowAtRisk} at risk`, rightX + colW - 116, 333, { width: 100, align: 'right', lineBreak: false });
    doc.roundedRect(rightX + 16, 350, colW - 32, 8, 4).fill('#FCEFD5');
    if (readyPct > 0) doc.roundedRect(rightX + 16, 350, Math.max(8, ((colW - 32) * readyPct) / 100), 8, 4).fill(C.green);
    doc.fillColor(C.textDark).font('Helvetica').fontSize(8.5).text(data.tomorrowBreakdown, rightX + 16, 369, { width: colW - 32, lineBreak: false });
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(data.tomorrowNote, rightX + 16, 386, { width: colW - 32, lineBreak: false });

    // Bottom: 7-day plan achievement
    const trendY = 434;
    doc.roundedRect(34, trendY, contentW, 114, 8).fillAndStroke(C.cardBg, C.border);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(10.5).text('7-day plan achievement', 50, trendY + 13, { lineBreak: false });
    const latestPct = data.trendPoints[data.trendPoints.length - 1]?.pct ?? 0;
    const diffPp = (latestPct - data.targetPct).toFixed(1);
    doc.fillColor(C.amber).font('Helvetica-Bold').fontSize(8).text(`- - Target ${data.targetPct}%`, 34 + contentW - 255, trendY + 14, { width: 85, align: 'right', lineBreak: false });
    doc.fillColor(C.red).font('Helvetica-Bold').fontSize(8).text(
      `Latest: ${latestPct}% (${Number(diffPp) >= 0 ? '+' : ''}${diffPp} pp)`,
      34 + contentW - 165,
      trendY + 14,
      { width: 148, align: 'right', lineBreak: false }
    );

    const chartX = 76;
    const chartW = contentW - 84;
    const chartTop = trendY + 34;
    const chartH = 48;
    const targetLineY = chartTop + chartH * (1 - data.targetPct / 100);
    doc.save();
    doc.dash(4, { space: 3 });
    doc.moveTo(chartX, targetLineY).lineTo(chartX + chartW, targetLineY).strokeColor(C.goldBar).lineWidth(1).stroke();
    doc.undash();
    doc.restore();

    const pts = data.trendPoints.map((pt, i) => {
      const px = chartX + (data.trendPoints.length > 1 ? (i * chartW) / (data.trendPoints.length - 1) : chartW / 2);
      const py = chartTop + chartH * (1 - Math.max(0, Math.min(100, pt.pct)) / 100);
      return { ...pt, px, py };
    });
    if (pts.length > 1) {
      doc.moveTo(pts[0].px, pts[0].py);
      for (let i = 1; i < pts.length; i++) doc.lineTo(pts[i].px, pts[i].py);
      doc.strokeColor(C.navy).lineWidth(1.5).stroke();
    }
    pts.forEach((p, idx) => {
      const isLast = idx === pts.length - 1;
      doc.circle(p.px, p.py, 3).fill(isLast ? C.red : C.navy);
      doc.fillColor(isLast ? C.red : C.navy).font('Helvetica-Bold').fontSize(7.5).text(`${p.pct}%`, p.px - 18, p.py - 12, { width: 36, align: 'center', lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5).text(p.dateLabel, p.px - 22, trendY + 93, { width: 44, align: 'center', lineBreak: false });
    });

    // ==================== PAGES 3+: Today's BOM ====================
    bomChunks.forEach((chunk, chunkIdx) => {
      doc.addPage();
      drawHeaderAndFooter(doc, data);
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(18).text(
        chunkIdx === 0 ? "Today's BOM" : "Today's BOM, continued",
        34,
        62,
        { lineBreak: false }
      );
      const startRec = chunkIdx * rowsPerPage + 1;
      const endRec = chunkIdx * rowsPerPage + chunk.length;
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(8.5).text(
        `Grid 1 · Records ${startRec}–${endRec} of ${data.todayBoms.length}`,
        34,
        85,
        { lineBreak: false }
      );

      // Legend dots
      doc.circle(39, 108, 3).fill(C.green);
      doc.fillColor(C.green).font('Helvetica-Bold').fontSize(8.5).text(`${data.todayDispatchedCount} Dispatched`, 47, 104, { lineBreak: false });
      doc.circle(135, 108, 3).fill(C.red);
      doc.fillColor(C.red).font('Helvetica-Bold').fontSize(8.5).text(`${data.todayPendingCount} Pending today`, 143, 104, { lineBreak: false });
      doc.circle(245, 108, 3).fill(C.blue);
      doc.fillColor(C.blue).font('Helvetica-Bold').fontSize(8.5).text(`${data.todayFutureCount} Future commitments`, 253, 104, { lineBreak: false });

      // Minimalist hairline table
      const ty = 126;
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(8);
      doc.text('BOM number', 34, ty, { lineBreak: false });
      doc.text('Customer name', 175, ty, { lineBreak: false });
      doc.text('Promised dispatch', 390, ty, { lineBreak: false });
      doc.text('Status', 530, ty, { lineBreak: false });
      doc.text('Reason', 645, ty, { lineBreak: false });
      doc.moveTo(34, ty + 14).lineTo(w - 34, ty + 14).strokeColor(C.navy).lineWidth(1).stroke();

      let ry = ty + 19;
      chunk.forEach((row) => {
        const parsed = splitStatusAndReason(row.statusReason, row.tone);
        const dotColor = row.tone === 'green' ? C.green : row.tone === 'amber' ? C.red : C.blue;
        doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8).text(fitText(doc, row.bomNumber, 134), 34, ry, { lineBreak: false });
        doc.fillColor(C.textDark).font('Helvetica').text(fitText(doc, row.customerName, 206), 175, ry, { lineBreak: false });
        doc.text(fitText(doc, row.promisedDispatch, 128), 390, ry, { lineBreak: false });
        doc.circle(534, ry + 4, 2.5).fill(dotColor);
        doc.fillColor(dotColor).font('Helvetica-Bold').text(fitText(doc, parsed.status, 94), 542, ry, { lineBreak: false });
        doc.fillColor(C.textDark).font('Helvetica').text(fitText(doc, parsed.reason, w - 682), 645, ry, { lineBreak: false });
        doc.moveTo(34, ry + 15).lineTo(w - 34, ry + 15).strokeColor(C.line).lineWidth(0.5).stroke();
        ry += 20;
      });
    });

    // ==================== FINAL PAGES: Open dispatch exceptions ====================
    const cols = [
      { label: 'BOM', x: 38, w: 96 },
      { label: 'Customer', x: 138, w: 136 },
      { label: 'Placed', x: 278, w: 40 },
      { label: 'Promise', x: 322, w: 42 },
      { label: 'Days', x: 368, w: 28 },
      { label: 'Rs L', x: 400, w: 40 },
      { label: 'Status / reason', x: 444, w: 138 },
      { label: 'Owner', x: 586, w: 80 },
      { label: 'Revised', x: 670, w: 42 },
      { label: 'Fails', x: 716, w: 26 },
      { label: 'MD', x: 746, w: 58 },
    ];

    const startExceptionsPage = (continued: boolean) => {
      doc.addPage();
      drawHeaderAndFooter(doc, data);
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(18).text(
        continued ? 'Open dispatch exceptions, continued' : 'Open dispatch exceptions',
        34,
        62,
        { lineBreak: false }
      );
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(8.5).text(
        `Grid 2 · ${data.exceptions.length} open BOMs = ${data.exceptionsPriorCount} prior overdue + ${data.exceptionsMissedTodayCount} missed today. Sorted by original delay.`,
        34,
        85,
        { lineBreak: false }
      );
      const ey = 108;
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5);
      cols.forEach((c) => doc.text(c.label, c.x, ey, { lineBreak: false }));
      doc.moveTo(34, ey + 13).lineTo(w - 34, ey + 13).strokeColor(C.navy).lineWidth(1).stroke();
      return ey + 17;
    };

    const groups = [
      { title: 'Critical: 7+ days', rows: data.exceptions.filter((r) => r.days >= 7), color: C.red },
      { title: '4-6 days', rows: data.exceptions.filter((r) => r.days >= 4 && r.days <= 6), color: C.amber },
      { title: '1-3 days', rows: data.exceptions.filter((r) => r.days >= 1 && r.days <= 3), color: C.amber },
      { title: 'Missed today', rows: data.exceptions.filter((r) => r.days === 0), color: C.navy },
    ].filter((g) => g.rows.length > 0);

    let erY = startExceptionsPage(false);
    const maxY = doc.page.height - 52;

    const drawGroupBanner = (grp: { title: string; rows: MdDispatchExceptionRow[]; color: string }) => {
      const grpTotal = grp.rows.reduce((s, r) => s + parseNum(r.rsL), 0).toFixed(2);
      doc.rect(34, erY, contentW, 16).fill(C.groupBg);
      doc.fillColor(grp.color).font('Helvetica-Bold').fontSize(7.5).text(grp.title, 38, erY + 4, { lineBreak: false });
      doc.fillColor(C.textMuted).font('Helvetica').text(`${grp.rows.length} BOMs`, 138, erY + 4, { lineBreak: false });
      doc.fillColor(C.navy).font('Helvetica-Bold').text(grpTotal, cols[5].x, erY + 4, { lineBreak: false });
      erY += 17;
    };

    for (const grp of groups) {
      if (erY + 38 > maxY) {
        erY = startExceptionsPage(true);
      }
      drawGroupBanner(grp);

      for (const row of grp.rows) {
        doc.font('Helvetica').fontSize(7);
        const customerText = String(row.customer ?? '');
        const reasonText = String(row.statusReason ?? '');
        const ownerText = String(row.owner ?? '');
        const custW = cols[1].w - 8;
        const reasonW = cols[6].w - 6;
        const ownerW = cols[7].w - 6;
        const custH = doc.heightOfString(customerText, { width: custW, lineGap: 0.5 });
        const reasonH = doc.heightOfString(reasonText, { width: reasonW, lineGap: 0.5 });
        const ownerH = doc.heightOfString(ownerText, { width: ownerW, lineGap: 0.5 });
        const rowH = Math.max(16, Math.ceil(Math.max(custH, reasonH, ownerH)) + 5);

        if (erY + rowH > maxY) {
          erY = startExceptionsPage(true);
          drawGroupBanner(grp);
        }

        const textY = erY + 3.5;
        doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(7).text(fitText(doc, row.bom, cols[0].w - 4), cols[0].x, textY, { lineBreak: false });
        doc.fillColor(C.textDark).font('Helvetica').fontSize(7).text(customerText, cols[1].x, textY, { width: custW, lineGap: 0.5 });
        doc.text(fitText(doc, row.placed, cols[2].w - 4), cols[2].x, textY, { lineBreak: false });
        doc.text(fitText(doc, row.promise, cols[3].w - 4), cols[3].x, textY, { lineBreak: false });
        doc.fillColor(row.days >= 7 ? C.red : C.textDark).font('Helvetica-Bold').text(String(row.days), cols[4].x, textY, { lineBreak: false });
        doc.fillColor(C.textDark).font('Helvetica').text(fitText(doc, row.rsL, cols[5].w - 4), cols[5].x, textY, { lineBreak: false });
        doc.text(reasonText, cols[6].x, textY, { width: reasonW, lineGap: 0.5 });
        doc.text(ownerText, cols[7].x, textY, { width: ownerW, lineGap: 0.5 });
        doc.text(fitText(doc, row.revised, cols[8].w - 4), cols[8].x, textY, { lineBreak: false });
        doc.fillColor(row.fails > 0 ? C.red : C.textMuted).font(row.fails > 0 ? 'Helvetica-Bold' : 'Helvetica').text(String(row.fails), cols[9].x, textY, { lineBreak: false });
        if (row.md) {
          doc.roundedRect(cols[10].x, erY + 2.5, 42, 12, 3).fill(C.navy);
          doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(6.5).text('Decision', cols[10].x, erY + 5, { width: 42, align: 'center', lineBreak: false });
        } else {
          doc.fillColor(C.textMuted).font('Helvetica').fontSize(7).text('-', cols[10].x + 14, textY, { lineBreak: false });
        }
        doc.moveTo(34, erY + rowH - 0.5).lineTo(w - 34, erY + rowH - 0.5).strokeColor(C.line).lineWidth(0.5).stroke();
        erY += rowH;
      }
    }

    if (erY + 20 > maxY) {
      erY = startExceptionsPage(true);
    }
    doc.moveTo(34, erY + 1).lineTo(w - 34, erY + 1).strokeColor(C.navy).lineWidth(1).stroke();
    const totalAllL = data.exceptions.reduce((s, r) => s + parseNum(r.rsL), 0).toFixed(2);
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8).text(`Total: ${data.exceptions.length} open BOMs`, 38, erY + 5, { lineBreak: false });
    doc.text(totalAllL, cols[5].x, erY + 5, { lineBreak: false });

    // Always include Inward & GRN section (live data when available, explicit "No data for today" otherwise)
    if (extra?.inward) {
      appendInwardPages(doc, extra.inward);
    } else {
      appendInwardPages(doc, {
        companyTitle: data.companyTitle || 'VRMSTRUCTURES',
        reportTitle: 'MD Daily Inward & GRN Control Report',
        dateLabel: data.dateTimeLabel,
        todayInwardCount: 0,
        todayBillValue: 'Rs. 0',
        todayGrnPending: '00 / 00',
        previousGrnPending: 0,
        totalGrnPending: 0,
        pendingBillValue: 'Rs. 0',
        buckets: {
          today: { count: 0, value: 'Rs. 0' },
          d1_3: { count: 0, value: 'Rs. 0' },
          d4_7: { count: 0, value: 'Rs. 0' },
          d7Plus: { count: 0, value: 'Rs. 0' },
        },
        todayRows: [],
        pendingRows: [],
      });
    }

    // Always include Petty Cash & Expense Control section (live data when available, explicit "No data for today" otherwise)
    if (extra?.pettyCash) {
      appendPettyCashPages(doc, extra.pettyCash);
    } else {
      appendPettyCashPages(doc, {
        companyTitle: data.companyTitle || 'VRMSTRUCTURES',
        companySubtitle: data.companySubtitle || 'INDIA PRIVATE LIMITED',
        reportTitle: 'MD DAILY PETTY CASH & EXPENSE CONTROL',
        dateTimeLabel: data.dateTimeLabel,
        positionDateLabel: data.dateTimeLabel.split('|')[0]?.trim() || 'Today',
        openingCash: 'Rs. 0',
        cashInward: '+ Rs. 0',
        cashOutward: '- Rs. 0',
        closingCash: 'Rs. 0',
        physicalCash: 'Rs. 0',
        cashDifference: 'Rs. 0',
        monthLabel: new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'Asia/Kolkata' }).format(new Date()),
        monthOpening: 'Rs. 0',
        monthInwardMtd: 'Rs. 0',
        monthOutwardMtd: 'Rs. 0',
        monthClosing: 'Rs. 0',
        inwardRows: [],
        inwardTotal: 'Rs. 0',
        expenseSubtitle: 'No data for today',
        expenseRows: [],
        expenseTotalLabel: 'TOTAL POSTED  |  No data for today',
        expenseTotal: 'Rs. 0',
        mtdCategories: [],
        mtdTotalEntries: 0,
        mtdTotalAmount: 'Rs. 0',
        attentionLines: ['No data for today from HRMS petty cash endpoint.'],
      });
    }

    // Stamp accurate page numbers (i / N) across all buffered pages without triggering extra blank pages
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const pw = doc.page.width;
      const ph = doc.page.height;
      doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };
      doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(8).text(
        `${i + 1} / ${range.count}`,
        pw - 94,
        ph - 25,
        { width: 60, align: 'right', lineBreak: false }
      );
    }

    doc.end();
  });
}
