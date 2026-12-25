import PDFDocument from 'pdfkit';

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
  exceptions: MdDispatchExceptionRow[];
  exceptionsPriorCount: number;
  exceptionsMissedTodayCount: number;
}

const COLORS = {
  navy: '#0B3570',
  gold: '#F59E0B',
  bg: '#F4F7FB',
  white: '#FFFFFF',
  border: '#E2E8F0',
  textDark: '#0F172A',
  textMuted: '#64748B',
  green: '#15803D',
  greenBg: '#DCFCE7',
  amber: '#B45309',
  amberBg: '#FEF3C7',
  red: '#B91C1C',
  redBg: '#FEE2E2',
  blue: '#1D4ED8',
  blueBg: '#DBEAFE',
  purple: '#6D28D9',
  purpleBg: '#EDE9FE',
  stripBg: '#E6EFFA',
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
  return `${get('day')} ${get('month').toUpperCase()} ${get('year')} | ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()} IST`;
}

export const SAMPLE_MD_DISPATCH_DATA: MdDispatchReportData = {
  companyTitle: 'VRMSTRUCTURES',
  companySubtitle: 'INDIA PRIVATE LIMITED',
  reportTitle: 'MD DAILY DISPATCH CONTROL',
  dateTimeLabel: `${formatIstDateTimeLabel()} | SAMPLE`,
  isSample: true,
  todaySummaryHeading: "Today's 40 new BOMs | 24 pending",
  todayCards: [
    { label: 'NEW BOM', value: '40', sublabel: 'Created today', accentColor: COLORS.navy },
    { label: 'DISPATCHED', value: '16', sublabel: '40% of new BOMs', accentColor: COLORS.green, valueColor: COLORS.green },
    { label: 'PENDING TODAY', value: '8', sublabel: 'Due date missed', accentColor: COLORS.amber, valueColor: COLORS.amber },
    { label: 'FUTURE', value: '16', sublabel: 'Not yet due', accentColor: COLORS.blue, valueColor: COLORS.blue },
  ],
  perfCards: [
    { label: 'DUE TODAY', value: '28', sublabel: '24 new + 4 earlier', accentColor: COLORS.navy },
    { label: 'PLAN ACHIEVED', value: '20', sublabel: '16 new + 4 earlier', accentColor: COLORS.green, valueColor: COLORS.green },
    { label: 'MISSED', value: '8', sublabel: '28 minus 20', accentColor: COLORS.red, valueColor: COLORS.red },
    { label: 'ACHIEVEMENT', value: '71.4%', sublabel: 'Target 95%', accentColor: COLORS.red, valueColor: COLORS.red },
  ],
  perfFootnote: "Total dispatched: 24 BOM = 20 against today's plan + 4 earlier overdue cleared.",
  overdueCards: [
    { label: 'OPENING OVERDUE', value: '16', sublabel: 'Before today', accentColor: COLORS.textMuted, valueColor: COLORS.textMuted },
    { label: 'CLEARED', value: '4', sublabel: 'Backlog dispatched', accentColor: COLORS.green, valueColor: COLORS.green },
    { label: 'NEW MISSES', value: '8', sublabel: 'Due today, not sent', accentColor: COLORS.amber, valueColor: COLORS.amber },
    { label: 'CLOSING', value: '20', sublabel: '16 - 4 + 8', accentColor: COLORS.red, valueColor: COLORS.red },
  ],
  attentionCards: [
    { label: 'VALUE AT RISK', value: 'Rs 32.50 L', sublabel: '20 open exceptions', accentColor: COLORS.red, valueColor: COLORS.red },
    { label: 'CRITICAL 7+ DAYS', value: '6', sublabel: 'Oldest: 12 days', accentColor: COLORS.red, valueColor: COLORS.red },
    { label: 'REVISED FAILED', value: '3', sublabel: 'BOMs, not attempts', accentColor: COLORS.red, valueColor: COLORS.red },
    { label: 'MD DECISIONS', value: '2', sublabel: 'Details on page 2', accentColor: COLORS.purple, valueColor: COLORS.purple },
  ],
  ageingRows: [
    { bucket: 'Due today missed', countLabel: '8 BOM', valueLabel: 'Rs 8.10 L', pct: 0.72, barColor: '#9A6300', valueColor: '#9A6300' },
    { bucket: '1-3 days', countLabel: '3 BOM', valueLabel: 'Rs 2.80 L', pct: 0.28, barColor: '#B45309', valueColor: '#B45309' },
    { bucket: '4-6 days', countLabel: '3 BOM', valueLabel: 'Rs 4.40 L', pct: 0.28, barColor: '#C25E00', valueColor: '#C25E00' },
    { bucket: '7-14 days', countLabel: '6 BOM', valueLabel: 'Rs 17.20 L', pct: 0.55, barColor: COLORS.red, valueColor: COLORS.red },
    { bucket: '15+ days', countLabel: '0 BOM', valueLabel: 'Rs 0.00 L', pct: 0, barColor: COLORS.red, valueColor: COLORS.textMuted },
  ],
  ageingTotalCount: '20 BOM',
  ageingTotalValue: 'Rs 32.50 L',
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
      days: '12d',
      valueL: 'Rs 3.80 L',
      action: 'Approve additional packing shift or alternate team',
      meta: 'Packing lead A | Revised 26 Dec',
    },
    {
      bom: 'BOM-062',
      customer: 'Globe Solar',
      days: '10d',
      valueL: 'Rs 4.50 L',
      action: 'Approve or reject credit release after review',
      meta: 'Accounts lead B | Revised 25 Dec',
    },
  ],
  tomorrowPlanned: 25,
  tomorrowReady: 18,
  tomorrowAtRisk: 7,
  tomorrowBreakdown: 'Material 3 | Payment 2 | Production 1 | Vehicle 1',
  tomorrowSummary: '72% ready; clear 7 risks before dispatch.',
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

function drawHeaderAndFooter(
  doc: PDFKit.PDFDocument,
  data: MdDispatchReportData,
  pageIndex: number,
  totalPages: number
) {
  const w = doc.page.width;
  const h = doc.page.height;

  // Background
  doc.rect(0, 0, w, h).fill(COLORS.bg);

  // Navy header
  doc.rect(0, 0, w, 52).fill(COLORS.navy);
  // Gold accent line
  doc.rect(0, 52, w, 3).fill(COLORS.gold);

  // Left title
  doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(17).text(data.companyTitle, 30, 13, { lineBreak: false });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5).text(data.companySubtitle, 30, 34, { lineBreak: false });

  // Right title
  doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(10.5).text(data.reportTitle, w - 330, 14, { width: 300, align: 'right', lineBreak: false });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5).text(data.dateTimeLabel, w - 330, 31, { width: 300, align: 'right', lineBreak: false });

  // Footer
  const footerText = data.isSample
    ? 'BUSINZ CRM  /  Illustrative sample data — connect Businz CRM dispatch endpoint for live figures'
    : 'BUSINZ CRM  /  Live dispatch & BOM control report';
  doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(7.5).text(footerText, 30, h - 24, { lineBreak: false });
  doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(8).text(
    `${String(pageIndex).padStart(2, '0')} / ${String(totalPages).padStart(2, '0')}`,
    w - 90,
    h - 24,
    { width: 60, align: 'right', lineBreak: false }
  );
}

function drawKpiRow(
  doc: PDFKit.PDFDocument,
  heading: string,
  cards: [MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard, MdDispatchKpiCard],
  y: number
) {
  const xStart = 30;
  const totalW = doc.page.width - 60;
  const gap = 12;
  const cardW = (totalW - gap * 3) / 4;
  const cardH = 66;

  doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(10.5).text(heading, xStart, y, { lineBreak: false });
  const cardY = y + 17;

  cards.forEach((card, i) => {
    const x = xStart + i * (cardW + gap);
    doc.roundedRect(x, cardY, cardW, cardH, 6).fillAndStroke(COLORS.white, COLORS.border);
    // Left accent bar
    doc.rect(x + 1, cardY + 5, 3, cardH - 10).fill(card.accentColor);
    doc.fillColor(COLORS.textMuted).font('Helvetica-Bold').fontSize(7.5).text(card.label, x + 12, cardY + 10, { width: cardW - 20, lineBreak: false });
    doc.fillColor(card.valueColor ?? COLORS.navy).font('Helvetica-Bold').fontSize(20).text(card.value, x + 12, cardY + 23, { width: cardW - 20, lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(7.5).text(card.sublabel, x + 12, cardY + 48, { width: cardW - 20, lineBreak: false });
  });

  return cardY + cardH;
}

function drawPill(
  doc: PDFKit.PDFDocument,
  text: string,
  x: number,
  y: number,
  w: number,
  h: number,
  bg: string,
  fg: string
) {
  doc.roundedRect(x, y, w, h, 4).fill(bg);
  doc.fillColor(fg).font('Helvetica-Bold').fontSize(7.5).text(text, x + 6, y + 4.5, { width: w - 12, lineBreak: false });
}

export async function generateMdDispatchPdfBuffer(data: MdDispatchReportData): Promise<Buffer> {
  const rowsPerPage = 18;
  const bomChunks: MdDispatchTodayBomRow[][] = [];
  for (let i = 0; i < Math.max(1, data.todayBoms.length); i += rowsPerPage) {
    bomChunks.push(data.todayBoms.slice(i, i + rowsPerPage));
  }
  const totalPages = 3 + bomChunks.length; // Page 1 + Page 2 + bomChunks + Exceptions Page

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 0,
      autoFirstPage: false,
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // PAGE 1: Executive dashboard
    doc.addPage();
    drawHeaderAndFooter(doc, data, 1, totalPages);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(17).text('Executive dashboard', 30, 68, { lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(9).text('Daily outcome, financial exposure and exceptions requiring action', 30, 89, { lineBreak: false });

    let y = 112;
    y = drawKpiRow(doc, data.todaySummaryHeading, data.todayCards, y) + 12;
    y = drawKpiRow(doc, 'Dispatch performance | All order dates', data.perfCards, y) + 8;

    doc.roundedRect(30, y, doc.page.width - 60, 22, 5).fill(COLORS.stripBg);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(8.5).text(data.perfFootnote, 42, y + 7, { lineBreak: false });
    y += 32;

    y = drawKpiRow(doc, 'Overdue movement | End-of-day exceptions', data.overdueCards, y) + 12;
    drawKpiRow(doc, 'Management attention', data.attentionCards, y);

    // PAGE 2: Management focus & next-day readiness
    doc.addPage();
    drawHeaderAndFooter(doc, data, 2, totalPages);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(17).text('Management focus & next-day readiness', 30, 68, { lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(9).text('Prioritize by delay, value and accountability; act on decisions before tomorrow', 30, 89, { lineBreak: false });

    const leftX = 30;
    const colW = (doc.page.width - 74) / 2;
    const rightX = leftX + colW + 14;

    // Top-left card: Ageing and financial exposure
    doc.roundedRect(leftX, 110, colW, 172, 6).fillAndStroke(COLORS.white, COLORS.border);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(10.5).text('Ageing and financial exposure', leftX + 14, 122, { lineBreak: false });
    let ay = 144;
    data.ageingRows.forEach((r) => {
      doc.fillColor(COLORS.textDark).font('Helvetica').fontSize(8.5).text(r.bucket, leftX + 14, ay, { width: 92, lineBreak: false });
      const barX = leftX + 112;
      const barW = 110;
      doc.roundedRect(barX, ay + 1, barW, 8, 4).fill('#F1F5F9');
      if (r.pct > 0) {
        doc.roundedRect(barX, ay + 1, Math.max(8, barW * r.pct), 8, 4).fill(r.barColor);
      }
      doc.fillColor(COLORS.textDark).font('Helvetica-Bold').fontSize(8.5).text(r.countLabel, leftX + 232, ay, { width: 55, lineBreak: false });
      doc.fillColor(r.valueColor).font('Helvetica-Bold').fontSize(8.5).text(r.valueLabel, leftX + colW - 85, ay, { width: 70, align: 'right', lineBreak: false });
      ay += 21;
    });
    doc.moveTo(leftX + 14, 253).lineTo(leftX + colW - 14, 253).strokeColor(COLORS.border).stroke();
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(8.5).text(`TOTAL  ${data.ageingTotalCount}`, leftX + 14, 261, { lineBreak: false });
    doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(8.5).text(data.ageingTotalValue, leftX + colW - 85, 261, { width: 70, align: 'right', lineBreak: false });

    // Top-right card: Department accountability
    doc.roundedRect(rightX, 110, colW, 172, 6).fillAndStroke(COLORS.white, COLORS.border);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(10.5).text('Department accountability', rightX + 14, 122, { lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(7.5);
    doc.text('Department', rightX + 14, 142, { lineBreak: false });
    doc.text('Open', rightX + colW - 155, 142, { width: 40, align: 'right', lineBreak: false });
    doc.text('Critical', rightX + colW - 105, 142, { width: 40, align: 'right', lineBreak: false });
    doc.text('Value (L)', rightX + colW - 60, 142, { width: 45, align: 'right', lineBreak: false });
    let dy = 157;
    data.departmentRows.slice(0, 6).forEach((d) => {
      doc.fillColor(COLORS.textDark).font('Helvetica').fontSize(8.5).text(d.department, rightX + 14, dy, { width: 160, lineBreak: false });
      doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(8.5).text(String(d.open), rightX + colW - 155, dy, { width: 40, align: 'right', lineBreak: false });
      doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(8.5).text(String(d.critical), rightX + colW - 105, dy, { width: 40, align: 'right', lineBreak: false });
      doc.fillColor(COLORS.textDark).font('Helvetica').fontSize(8.5).text(d.valueL, rightX + colW - 60, dy, { width: 45, align: 'right', lineBreak: false });
      dy += 16;
    });
    doc.moveTo(rightX + 14, 253).lineTo(rightX + colW - 14, 253).strokeColor(COLORS.border).stroke();
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(8.5).text('TOTAL', rightX + 14, 261, { lineBreak: false });
    doc.text(String(data.departmentTotalOpen), rightX + colW - 155, 261, { width: 40, align: 'right', lineBreak: false });
    doc.fillColor(COLORS.red).text(String(data.departmentTotalCritical), rightX + colW - 105, 261, { width: 40, align: 'right', lineBreak: false });
    doc.fillColor(COLORS.navy).text(data.departmentTotalValueL, rightX + colW - 60, 261, { width: 45, align: 'right', lineBreak: false });

    // Middle-left card: MD decision center
    doc.roundedRect(leftX, 294, colW, 130, 6).fillAndStroke(COLORS.white, COLORS.border);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(10.5).text('MD decision center', leftX + 14, 306, { lineBreak: false });
    let my = 328;
    data.decisions.slice(0, 2).forEach((dec) => {
      drawPill(doc, dec.bom, leftX + 14, my, 58, 16, COLORS.purpleBg, COLORS.purple);
      doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(8.5).text(`${dec.customer}  |  ${dec.days}  |  ${dec.valueL}`, leftX + 80, my + 3, { lineBreak: false });
      doc.fillColor(COLORS.textDark).font('Helvetica-Bold').fontSize(8.5).text(dec.action, leftX + 14, my + 20, { width: colW - 28, lineBreak: false });
      doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(7.5).text(dec.meta, leftX + 14, my + 33, { width: colW - 28, lineBreak: false });
      my += 48;
    });

    // Middle-right card: Tomorrow's dispatch readiness
    doc.roundedRect(rightX, 294, colW, 130, 6).fillAndStroke(COLORS.white, COLORS.border);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(10.5).text("Tomorrow's dispatch readiness", rightX + 14, 306, { lineBreak: false });
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(16).text(`${data.tomorrowPlanned} planned`, rightX + 14, 326, { lineBreak: false });
    doc.fillColor(COLORS.green).font('Helvetica-Bold').fontSize(10).text(`${data.tomorrowReady} ready / ${data.tomorrowAtRisk} at risk`, rightX + colW - 165, 331, { width: 150, align: 'right', lineBreak: false });
    const readyRatio = data.tomorrowPlanned > 0 ? Math.min(1, data.tomorrowReady / data.tomorrowPlanned) : 0;
    doc.roundedRect(rightX + 14, 351, colW - 28, 10, 5).fill('#FEF3C7');
    if (readyRatio > 0) {
      doc.roundedRect(rightX + 14, 351, Math.max(10, (colW - 28) * readyRatio), 10, 5).fill(COLORS.green);
    }
    doc.fillColor('#9A6300').font('Helvetica-Bold').fontSize(8.5).text(data.tomorrowBreakdown, rightX + 14, 370, { lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(8).text(data.tomorrowSummary, rightX + 14, 386, { lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(7.5).text(data.tomorrowNote, rightX + 14, 400, { lineBreak: false });

    // Bottom card: 7-day plan achievement
    const trendY = 436;
    const trendW = doc.page.width - 60;
    doc.roundedRect(30, trendY, trendW, 118, 6).fillAndStroke(COLORS.white, COLORS.border);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(10.5).text('7-day plan achievement', 44, trendY + 11, { lineBreak: false });
    const latestPct = data.trendPoints[data.trendPoints.length - 1]?.pct ?? 0;
    const diffPp = (latestPct - data.targetPct).toFixed(1);
    doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(8.5).text(
      `Target ${data.targetPct}%  |  Latest: ${latestPct}% (${Number(diffPp) >= 0 ? '+' : ''}${diffPp} pp)`,
      30 + trendW - 260,
      trendY + 12,
      { width: 245, align: 'right', lineBreak: false }
    );

    const chartX = 72;
    const chartW = trendW - 84;
    const chartTop = trendY + 34;
    const chartH = 52;
    const targetLineY = chartTop + chartH * (1 - data.targetPct / 100);
    doc.moveTo(chartX, targetLineY).lineTo(chartX + chartW, targetLineY).strokeColor(COLORS.gold).lineWidth(1).stroke();

    const pts = data.trendPoints.map((pt, i) => {
      const px = chartX + (data.trendPoints.length > 1 ? (i * chartW) / (data.trendPoints.length - 1) : chartW / 2);
      const py = chartTop + chartH * (1 - Math.max(0, Math.min(100, pt.pct)) / 100);
      return { ...pt, px, py };
    });
    if (pts.length > 1) {
      doc.moveTo(pts[0].px, pts[0].py);
      for (let i = 1; i < pts.length; i++) doc.lineTo(pts[i].px, pts[i].py);
      doc.strokeColor(COLORS.navy).lineWidth(1.5).stroke();
    }
    pts.forEach((p, idx) => {
      const isLast = idx === pts.length - 1;
      doc.circle(p.px, p.py, 3.2).fill(isLast ? COLORS.red : COLORS.navy);
      doc.fillColor(isLast ? COLORS.red : COLORS.navy).font('Helvetica-Bold').fontSize(7.5).text(`${p.pct}%`, p.px - 18, p.py - 12, { width: 36, align: 'center', lineBreak: false });
      doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(7.5).text(p.dateLabel, p.px - 22, trendY + 95, { width: 44, align: 'center', lineBreak: false });
    });

    // PAGES 3+: Grid 1 | Today's BOM
    bomChunks.forEach((chunk, chunkIdx) => {
      const pageNum = 3 + chunkIdx;
      doc.addPage();
      drawHeaderAndFooter(doc, data, pageNum, totalPages);
      doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(17).text(
        chunkIdx === 0 ? "Grid 1 | Today's BOM" : "Grid 1 | Today's BOM - continued",
        30,
        68,
        { lineBreak: false }
      );
      const startRec = chunkIdx * rowsPerPage + 1;
      const endRec = chunkIdx * rowsPerPage + chunk.length;
      doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(8.5).text(
        `Records ${startRec}-${endRec} of ${data.todayBoms.length}`,
        30,
        89,
        { lineBreak: false }
      );

      drawPill(doc, `${data.todayDispatchedCount} DISPATCHED`, 30, 108, 130, 18, COLORS.greenBg, COLORS.green);
      drawPill(doc, `${data.todayPendingCount} PENDING TODAY`, 170, 108, 145, 18, COLORS.amberBg, COLORS.amber);
      drawPill(doc, `${data.todayFutureCount} FUTURE COMMITMENTS`, 325, 108, 170, 18, COLORS.blueBg, COLORS.blue);

      // Table header
      const ty = 136;
      const tw = doc.page.width - 60;
      doc.roundedRect(30, ty, tw, 22, 4).fill(COLORS.navy);
      doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(8);
      doc.text('BOM number', 40, ty + 7, { lineBreak: false });
      doc.text('Customer name', 170, ty + 7, { lineBreak: false });
      doc.text('Promised dispatch', 370, ty + 7, { lineBreak: false });
      doc.text('Status / reason', 520, ty + 7, { lineBreak: false });

      let ry = ty + 24;
      chunk.forEach((row, rIdx) => {
        if (rIdx % 2 === 1) {
          doc.rect(30, ry, tw, 21).fill('#F8FAFC');
        } else {
          doc.rect(30, ry, tw, 21).fill(COLORS.white);
        }
        doc.fillColor(COLORS.textDark).font('Helvetica-Bold').fontSize(8).text(row.bomNumber, 40, ry + 6, { width: 120, lineBreak: false });
        doc.font('Helvetica').text(row.customerName, 170, ry + 6, { width: 190, lineBreak: false });
        doc.text(row.promisedDispatch, 370, ry + 6, { width: 140, lineBreak: false });

        const pillColors =
          row.tone === 'green'
            ? { bg: COLORS.greenBg, fg: COLORS.green }
            : row.tone === 'amber'
              ? { bg: COLORS.amberBg, fg: COLORS.amber }
              : { bg: COLORS.blueBg, fg: COLORS.blue };
        drawPill(doc, row.statusReason, 520, ry + 3, tw - 500, 15, pillColors.bg, pillColors.fg);
        ry += 21;
      });
    });

    // FINAL PAGE: Grid 2 | Open dispatch exceptions
    doc.addPage();
    drawHeaderAndFooter(doc, data, totalPages, totalPages);
    doc.fillColor(COLORS.navy).font('Helvetica-Bold').fontSize(17).text('Grid 2 | Open dispatch exceptions', 30, 68, { lineBreak: false });
    doc.fillColor(COLORS.textMuted).font('Helvetica').fontSize(8.5).text(
      `${data.exceptions.length} open BOMs = ${data.exceptionsPriorCount} prior overdue + ${data.exceptionsMissedTodayCount} missed today. Sorted by original delay.`,
      30,
      89,
      { lineBreak: false }
    );

    drawPill(doc, '7+ DAYS CRITICAL', 30, 108, 120, 18, COLORS.redBg, COLORS.red);
    drawPill(doc, '4-6 DAYS', 160, 108, 100, 18, '#FFEDD5', '#C2410C');
    drawPill(doc, '0-3 DAYS / MISSED', 270, 108, 130, 18, COLORS.amberBg, COLORS.amber);
    drawPill(doc, 'MD DECISION', 410, 108, 110, 18, COLORS.purpleBg, COLORS.purple);

    const ey = 136;
    const ew = doc.page.width - 60;
    doc.roundedRect(30, ey, ew, 22, 4).fill(COLORS.navy);
    doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(7.5);
    const cols = [
      { label: 'BOM', x: 38, w: 68 },
      { label: 'Customer', x: 108, w: 105 },
      { label: 'Placed', x: 215, w: 50 },
      { label: 'Promise', x: 267, w: 52 },
      { label: 'Days', x: 322, w: 38 },
      { label: 'Rs L', x: 365, w: 42 },
      { label: 'Status / reason', x: 412, w: 120 },
      { label: 'Owner', x: 536, w: 98 },
      { label: 'Revised', x: 638, w: 52 },
      { label: 'Fails', x: 695, w: 40 },
      { label: 'MD', x: 740, w: 55 },
    ];
    cols.forEach((c) => doc.text(c.label, c.x, ey + 7, { width: c.w, lineBreak: false }));

    let erY = ey + 24;
    data.exceptions.slice(0, 18).forEach((row, rIdx) => {
      doc.rect(30, erY, ew, 20).fill(rIdx % 2 === 1 ? '#F8FAFC' : COLORS.white);
      doc.fillColor(COLORS.textDark).font('Helvetica-Bold').fontSize(7.5).text(row.bom, cols[0].x, erY + 6, { width: cols[0].w, lineBreak: false });
      doc.font('Helvetica').text(row.customer, cols[1].x, erY + 6, { width: cols[1].w, lineBreak: false });
      doc.text(row.placed, cols[2].x, erY + 6, { width: cols[2].w, lineBreak: false });
      doc.text(row.promise, cols[3].x, erY + 6, { width: cols[3].w, lineBreak: false });
      const dayColors = row.days >= 7 ? { bg: COLORS.redBg, fg: COLORS.red } : { bg: COLORS.amberBg, fg: COLORS.amber };
      drawPill(doc, String(row.days), cols[4].x, erY + 3, 28, 14, dayColors.bg, dayColors.fg);
      doc.fillColor(COLORS.textDark).font('Helvetica').fontSize(7.5).text(row.rsL, cols[5].x, erY + 6, { width: cols[5].w, lineBreak: false });
      doc.text(row.statusReason, cols[6].x, erY + 6, { width: cols[6].w, lineBreak: false });
      doc.text(row.owner, cols[7].x, erY + 6, { width: cols[7].w, lineBreak: false });
      doc.text(row.revised, cols[8].x, erY + 6, { width: cols[8].w, lineBreak: false });
      if (row.fails > 0) {
        drawPill(doc, String(row.fails), cols[9].x, erY + 3, 24, 14, COLORS.redBg, COLORS.red);
      } else {
        doc.fillColor(COLORS.textMuted).text('0', cols[9].x + 6, erY + 6, { lineBreak: false });
      }
      if (row.md) {
        drawPill(doc, 'MD', cols[10].x, erY + 3, 34, 14, COLORS.purpleBg, COLORS.purple);
      } else {
        doc.fillColor(COLORS.textMuted).text('-', cols[10].x + 10, erY + 6, { lineBreak: false });
      }
      erY += 20;
    });

    doc.end();
  });
}
