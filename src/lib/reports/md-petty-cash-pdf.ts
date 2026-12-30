import type PDFKit from 'pdfkit';

export interface PettyCashInwardRow {
  receipt: string;
  receivedDate: string;
  receivedFrom: string;
  receivedBy: string;
  amount: string;
}

export interface PettyCashExpenseRow {
  ref: string;
  expenseDate: string;
  entryDate: string;
  category: string;
  description: string;
  mode: string;
  amount: string;
  delayDays: number;
}

export interface PettyCashMtdCategoryRow {
  category: string;
  amount: string;
}

export interface PettyCashReportData {
  companyTitle: string;
  companySubtitle: string;
  reportTitle: string;
  dateTimeLabel: string;
  positionDateLabel: string;
  openingCash: string;
  cashInward: string;
  cashOutward: string;
  closingCash: string;
  physicalCash: string;
  cashDifference: string;
  monthLabel: string;
  monthOpening: string;
  monthInwardMtd: string;
  monthOutwardMtd: string;
  monthClosing: string;
  inwardRows: PettyCashInwardRow[];
  inwardTotal: string;
  expenseSubtitle: string;
  expenseRows: PettyCashExpenseRow[];
  expenseTotalLabel: string;
  expenseTotal: string;
  mtdCategories: PettyCashMtdCategoryRow[];
  mtdTotalEntries: number;
  mtdTotalAmount: string;
  attentionLines: string[];
}

const C = {
  navy: '#0D2B56',
  goldBar: '#E59500',
  border: '#E2E8F0',
  line: '#E5E7EB',
  textDark: '#0F172A',
  textMuted: '#64748B',
  green: '#15803D',
  greenBg: '#DCFCE7',
  amber: '#B45309',
  amberBg: '#FEF3C7',
  red: '#B91C1C',
  softBg: '#F8FAFC',
  cardBg: '#FFFFFF',
};

function fitText(doc: PDFKit.PDFDocument, text: string, maxW: number): string {
  const s = String(text ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/−/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (doc.widthOfString(s) <= maxW) return s;
  let out = s;
  while (out.length > 1 && doc.widthOfString(`${out}...`) > maxW) {
    out = out.slice(0, -1);
  }
  return `${out}...`;
}

function drawHeader(doc: PDFKit.PDFDocument, data: PettyCashReportData): number {
  const w = doc.page.width;
  doc.rect(0, 0, w, 58).fill(C.navy);
  doc.rect(0, 58, w, 4).fill(C.goldBar);
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(16).text(data.companyTitle || 'VRMSTRUCTURES', 28, 15, { lineBreak: false });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8).text(data.companySubtitle || 'INDIA PRIVATE LIMITED', 28, 37, { lineBreak: false });
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(12).text(data.reportTitle || 'MD DAILY PETTY CASH & EXPENSE CONTROL', w - 360, 15, { width: 332, align: 'right', lineBreak: false });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5).text(data.dateTimeLabel, w - 360, 36, { width: 332, align: 'right', lineBreak: false });
  return 74;
}

/**
 * Appends the MD Daily Petty Cash & Expense Control section to an existing PDFKit document.
 * Landscape A4 matching VRMSTRUCTURES_MD_Petty_Cash_and_Expense_Control.pdf.
 */
export function appendPettyCashPages(doc: PDFKit.PDFDocument, data: PettyCashReportData): void {
  doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
  const w = doc.page.width;
  const maxY = doc.page.height - 34;
  let y = drawHeader(doc, data);

  // Title strip
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(12.5).text('Petty cash position', 28, y, { lineBreak: false });
  doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(`${data.positionDateLabel}  |  Live HRMS ledger`, w - 260, y + 3, { width: 232, align: 'right', lineBreak: false });
  y += 20;

  // 6 KPI Cards
  const kpis = [
    { label: 'OPENING CASH', value: data.openingCash, accent: C.navy, vColor: C.navy },
    { label: 'CASH INWARD', value: data.cashInward, accent: C.green, vColor: C.green },
    { label: 'CASH OUTWARD', value: data.cashOutward, accent: C.red, vColor: C.red },
    { label: 'CLOSING CASH', value: data.closingCash, accent: C.navy, vColor: C.navy },
    { label: 'PHYSICAL CASH', value: data.physicalCash, accent: C.green, vColor: C.green },
    { label: 'CASH DIFFERENCE', value: data.cashDifference, accent: C.green, vColor: C.green },
  ];
  const gap = 8;
  const cardW = (w - 56 - gap * 5) / 6;
  for (let i = 0; i < kpis.length; i++) {
    const cx = 28 + i * (cardW + gap);
    doc.roundedRect(cx, y, cardW, 44, 5).fill(C.cardBg).strokeColor(C.border).lineWidth(0.7).stroke();
    doc.rect(cx, y + 6, 3, 32).fill(kpis[i].accent);
    doc.fillColor(C.textMuted).font('Helvetica-Bold').fontSize(6.2).text(kpis[i].label, cx + 10, y + 9, { width: cardW - 14, lineBreak: false });
    doc.fillColor(kpis[i].vColor).font('Helvetica-Bold').fontSize(12).text(fitText(doc, kpis[i].value, cardW - 14), cx + 10, y + 23, { width: cardW - 14, lineBreak: false });
  }
  y += 56;

  // Row 1: Grid 1 (Cash inward) + Month physical cash summary side by side
  const leftW = (w - 56) * 0.56;
  const rightW = (w - 56) - leftW - 14;
  const rightX = 28 + leftW + 14;

  const inwardBoxH = Math.max(92, 46 + Math.min(data.inwardRows.length, 6) * 16 + 18);
  doc.roundedRect(28, y, leftW, inwardBoxH, 6).fill(C.cardBg).strokeColor(C.border).lineWidth(0.7).stroke();
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.5).text(`Grid 1  |  Cash inward on ${data.positionDateLabel}`, 38, y + 10, { lineBreak: false });
  let iy = y + 28;
  doc.rect(36, iy, leftW - 16, 16).fill(C.navy);
  const g1Cols = [
    { label: 'Receipt', x: 40, w: 60 },
    { label: 'Received date', x: 100, w: 64 },
    { label: 'Received from', x: 164, w: 92 },
    { label: 'Received by', x: 256, w: 80 },
    { label: 'Amount', x: 336, w: leftW - 336 + 18 },
  ];
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(6.5);
  for (const c of g1Cols) {
    doc.text(c.label, c.x, iy + 5, { width: c.w, lineBreak: false });
  }
  iy += 16;
  if (data.inwardRows.length === 0) {
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5).text('No cash inward receipts on this date.', 42, iy + 8, { lineBreak: false });
    iy += 22;
  } else {
    for (const row of data.inwardRows.slice(0, 6)) {
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(6.8).text(fitText(doc, row.receipt, 56), g1Cols[0].x, iy + 4.5, { lineBreak: false });
      doc.font('Helvetica').text(fitText(doc, row.receivedDate, 60), g1Cols[1].x, iy + 4.5, { lineBreak: false });
      doc.text(fitText(doc, row.receivedFrom, 88), g1Cols[2].x, iy + 4.5, { lineBreak: false });
      doc.text(fitText(doc, row.receivedBy, 76), g1Cols[3].x, iy + 4.5, { lineBreak: false });
      doc.fillColor(C.green).font('Helvetica-Bold').text(fitText(doc, row.amount, g1Cols[4].w - 6), g1Cols[4].x, iy + 4.5, { width: g1Cols[4].w - 6, align: 'right', lineBreak: false });
      doc.moveTo(36, iy + 16).lineTo(28 + leftW - 8, iy + 16).strokeColor(C.line).lineWidth(0.4).stroke();
      iy += 16;
    }
  }
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(7.2).text(`TOTAL CASH INWARD  |  ${data.inwardRows.length} receipts`, 40, iy + 4, { lineBreak: false });
  doc.fillColor(C.green).text(fitText(doc, data.inwardTotal, 90), 28 + leftW - 102, iy + 4, { width: 90, align: 'right', lineBreak: false });

  // Right box: Month physical cash
  doc.roundedRect(rightX, y, rightW, inwardBoxH, 6).fill(C.cardBg).strokeColor(C.border).lineWidth(0.7).stroke();
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.5).text(`${data.monthLabel} physical cash`, rightX + 12, y + 10, { lineBreak: false });
  const mRows = [
    { label: `Opening - 01 ${data.monthLabel.slice(0, 3)}`, value: data.monthOpening, color: C.textDark, bold: false },
    { label: 'Cash inward - MTD', value: data.monthInwardMtd, color: C.green, bold: false },
    { label: 'Cash outward - MTD', value: data.monthOutwardMtd, color: C.red, bold: false },
    { label: `Closing - ${data.positionDateLabel}`, value: data.monthClosing, color: C.navy, bold: true },
  ];
  let my = y + 32;
  for (const mr of mRows) {
    doc.fillColor(mr.bold ? C.navy : C.textMuted).font(mr.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.8).text(mr.label, rightX + 12, my, { lineBreak: false });
    doc.fillColor(mr.color).font('Helvetica-Bold').text(fitText(doc, mr.value, 110), rightX + rightW - 122, my, { width: 110, align: 'right', lineBreak: false });
    my += 15;
  }

  y += inwardBoxH + 14;

  // Grid 2: Expense entries posted
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.5).text(`Grid 2  |  Expense entries posted on ${data.positionDateLabel}`, 28, y, { lineBreak: false });
  doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.5).text(fitText(doc, data.expenseSubtitle, 320), w - 348, y + 1.5, { width: 320, align: 'right', lineBreak: false });
  y += 14;

  const g2Defs: Array<[string, number]> = [
    ['Ref.', 48],
    ['Expense date', 64],
    ['Entry date', 64],
    ['Category', 120],
    ['Description', 238],
    ['Mode', 56],
    ['Amount', 95],
    ['Delay', 56],
  ];
  let gx = 28;
  const g2Cols = g2Defs.map(([label, cw]) => {
    const col = { label, x: gx, w: cw };
    gx += cw;
    return col;
  });
  const totalG2W = g2Defs.reduce((s, d) => s + d[1], 0);
  const drawG2Head = () => {
    doc.rect(28, y, totalG2W, 18).fill(C.navy);
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(6.6);
    g2Cols.forEach((c) => doc.text(c.label, c.x + 4, y + 5.5, { width: c.w - 8, lineBreak: false }));
    y += 18;
  };
  drawG2Head();

  if (data.expenseRows.length === 0) {
    doc.fillColor(C.textMuted).font('Helvetica').fontSize(7.8).text('No expense entries posted on this date.', 34, y + 8, { lineBreak: false });
    y += 24;
  } else {
    for (let i = 0; i < data.expenseRows.length; i++) {
      const r = data.expenseRows[i];
      if (y + 18 > maxY - 96) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
        y = drawHeader(doc, data);
        drawG2Head();
      }
      if (i % 2 === 1) {
        doc.rect(28, y, totalG2W, 17).fill(C.softBg);
      }
      const ty = y + 5;
      doc.fillColor(C.textDark).font('Helvetica-Bold').fontSize(6.8).text(fitText(doc, r.ref, g2Cols[0].w - 6), g2Cols[0].x + 4, ty, { lineBreak: false });
      doc.font('Helvetica').text(fitText(doc, r.expenseDate, g2Cols[1].w - 6), g2Cols[1].x + 4, ty, { lineBreak: false });
      doc.text(fitText(doc, r.entryDate, g2Cols[2].w - 6), g2Cols[2].x + 4, ty, { lineBreak: false });
      doc.text(fitText(doc, r.category, g2Cols[3].w - 6), g2Cols[3].x + 4, ty, { lineBreak: false });
      doc.text(fitText(doc, r.description, g2Cols[4].w - 6), g2Cols[4].x + 4, ty, { lineBreak: false });
      doc.text(fitText(doc, r.mode, g2Cols[5].w - 6), g2Cols[5].x + 4, ty, { lineBreak: false });
      doc.font('Helvetica-Bold').text(fitText(doc, r.amount, g2Cols[6].w - 8), g2Cols[6].x, ty, { width: g2Cols[6].w - 6, align: 'right', lineBreak: false });

      // Delay pill
      const delayed = r.delayDays > 0;
      doc.roundedRect(g2Cols[7].x + 8, y + 3, 38, 11, 3).fill(delayed ? C.amberBg : C.greenBg);
      doc.fillColor(delayed ? C.amber : C.green).font('Helvetica-Bold').fontSize(6.2).text(
        `${r.delayDays}d`,
        g2Cols[7].x + 8,
        y + 5.5,
        { width: 38, align: 'center', lineBreak: false }
      );
      doc.moveTo(28, y + 17).lineTo(28 + totalG2W, y + 17).strokeColor(C.line).lineWidth(0.4).stroke();
      y += 17;
    }
  }
  doc.rect(28, y, totalG2W, 18).fill('#EEF2F6');
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(7.2).text(fitText(doc, data.expenseTotalLabel, 500), 34, y + 5.5, { lineBreak: false });
  doc.text(fitText(doc, data.expenseTotal, 100), 28 + totalG2W - 110, y + 5.5, { width: 100, align: 'right', lineBreak: false });
  y += 28;

  // Row 3: Grid 3 (MTD expenses) + MD attention / reconciliation rule
  if (y + 92 > doc.page.height - 22) {
    doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
    y = drawHeader(doc, data);
  }
  const halfW = (w - 56 - 14) / 2;
  const g3H = 88;
  doc.roundedRect(28, y, halfW, g3H, 6).fill(C.cardBg).strokeColor(C.border).lineWidth(0.7).stroke();
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.2).text('Grid 3  |  MTD expenses', 38, y + 10, { lineBreak: false });
  let cy = y + 27;
  for (const cat of data.mtdCategories.slice(0, 4)) {
    doc.fillColor(C.textDark).font('Helvetica').fontSize(7.2).text(fitText(doc, cat.category, halfW - 130), 38, cy, { lineBreak: false });
    doc.font('Helvetica-Bold').text(fitText(doc, cat.amount, 100), 28 + halfW - 110, cy, { width: 100, align: 'right', lineBreak: false });
    cy += 12;
  }
  doc.moveTo(38, cy + 1).lineTo(28 + halfW - 10, cy + 1).strokeColor(C.line).lineWidth(0.5).stroke();
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(7.5).text(`TOTAL  |  ${data.mtdTotalEntries} entries`, 38, cy + 5, { lineBreak: false });
  doc.text(fitText(doc, data.mtdTotalAmount, 100), 28 + halfW - 110, cy + 5, { width: 100, align: 'right', lineBreak: false });

  // Right card: MD attention
  const ax = 28 + halfW + 14;
  doc.roundedRect(ax, y, halfW, g3H, 6).fill(C.cardBg).strokeColor(C.border).lineWidth(0.7).stroke();
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.2).text('MD attention / reconciliation rule', ax + 12, y + 10, { lineBreak: false });
  let ay = y + 27;
  for (const line of data.attentionLines.slice(0, 5)) {
    const highlight = line.toLowerCase().includes('late posting') || line.toLowerCase().includes('difference');
    doc.fillColor(highlight ? C.amber : C.textDark).font(highlight ? 'Helvetica-Bold' : 'Helvetica').fontSize(7).text(
      fitText(doc, line, halfW - 24),
      ax + 12,
      ay,
      { width: halfW - 24, lineBreak: false }
    );
    ay += 12;
  }
}
