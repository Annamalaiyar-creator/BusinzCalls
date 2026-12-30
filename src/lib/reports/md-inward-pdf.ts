import type PDFKit from 'pdfkit';

export interface InwardRow {
  vendor: string;
  poNo: string;
  poDate: string;
  received: string;
  billNo: string;
  productDetails: string;
  billValue: string;
  payment: string;
  grnStatus: string;
  ageDays: number;
  pendingReason: string;
  owner: string;
  targetDate: string;
}

export interface InwardReportData {
  companyTitle: string;
  reportTitle: string;
  dateLabel: string;
  todayInwardCount: number;
  todayBillValue: string;
  todayGrnPending: string;
  previousGrnPending: number;
  totalGrnPending: number;
  pendingBillValue: string;
  buckets: {
    today: { count: number; value: string };
    d1_3: { count: number; value: string };
    d4_7: { count: number; value: string };
    d7Plus: { count: number; value: string };
  };
  todayRows: InwardRow[];
  pendingRows: InwardRow[];
}

const C = {
  navy: '#0D2B56',
  goldBar: '#E59500',
  border: '#E2E8F0',
  line: '#E5E7EB',
  textDark: '#0F172A',
  textMuted: '#64748B',
  green: '#15803D',
  amber: '#B45309',
  red: '#B91C1C',
  blue: '#1D4ED8',
  softBg: '#F8FAFC',
  kpiBg: '#F8FAFC',
};

function fitText(doc: PDFKit.PDFDocument, text: string, maxW: number): string {
  const s = String(text ?? '').replace(/[^\x20-\x7E]/g, ' ').trim();
  if (doc.widthOfString(s) <= maxW) return s;
  let out = s;
  while (out.length > 1 && doc.widthOfString(`${out}...`) > maxW) {
    out = out.slice(0, -1);
  }
  return `${out}...`;
}

function drawHeader(doc: PDFKit.PDFDocument, data: InwardReportData): number {
  const w = doc.page.width;
  doc.rect(0, 0, w, 62).fill(C.navy);
  doc.rect(0, 62, w, 4).fill(C.goldBar);
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(17).text(data.companyTitle || 'VRMSTRUCTURES', 28, 16, { lineBreak: false });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(10).text(data.reportTitle || 'MD Daily Inward & GRN Control Report', 28, 39, { lineBreak: false });
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(10).text(data.dateLabel, w - 260, 18, { width: 232, align: 'right', lineBreak: false });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(8.5).text('Daily management review', w - 260, 39, { width: 232, align: 'right', lineBreak: false });
  return 78;
}

function drawTableHeader(doc: PDFKit.PDFDocument, y: number, cols: Array<{ label: string; x: number; w: number }>): number {
  const w = doc.page.width;
  doc.rect(28, y, w - 56, 20).fill(C.navy);
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(6.5);
  for (const col of cols) {
    doc.text(col.label, col.x + 2, y + 6.5, { width: col.w - 4, lineBreak: false });
  }
  return y + 20;
}

/**
 * Appends the MD Daily Inward & GRN Control Report section to an existing PDFKit document.
 * Landscape A4 (841.89 x 595.28) to cleanly fit all 13 columns matching VRM_Inward_latest.pdf.
 */
export function appendInwardPages(doc: PDFKit.PDFDocument, data: InwardReportData): void {
  doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
  const w = doc.page.width;
  const maxY = doc.page.height - 46;
  let y = drawHeader(doc, data);

  // 6 KPI Cards strip
  const kpis = [
    { label: 'TODAY INWARD', value: String(data.todayInwardCount).padStart(2, '0'), color: C.navy },
    { label: 'TODAY BILL VALUE', value: data.todayBillValue, color: C.navy },
    { label: 'TODAY GRN PENDING', value: data.todayGrnPending, color: C.red },
    { label: 'PREVIOUS GRN PENDING', value: String(data.previousGrnPending).padStart(2, '0'), color: C.red },
    { label: 'TOTAL GRN PENDING', value: String(data.totalGrnPending).padStart(2, '0'), color: C.red },
    { label: 'PENDING BILL VALUE', value: data.pendingBillValue, color: C.red },
  ];
  const cardGap = 6;
  const cardW = (w - 56 - cardGap * 5) / 6;
  for (let i = 0; i < kpis.length; i++) {
    const cx = 28 + i * (cardW + cardGap);
    doc.roundedRect(cx, y, cardW, 42, 4).fill(C.kpiBg).strokeColor(C.border).lineWidth(0.7).stroke();
    doc.fillColor(C.textMuted).font('Helvetica-Bold').fontSize(6.2).text(kpis[i].label, cx + 8, y + 8, { width: cardW - 14, lineBreak: false });
    doc.fillColor(kpis[i].color).font('Helvetica-Bold').fontSize(12.5).text(fitText(doc, kpis[i].value, cardW - 14), cx + 8, y + 21, { width: cardW - 14, lineBreak: false });
  }
  y += 50;

  // 4 Ageing buckets strip
  doc.roundedRect(28, y, w - 56, 20, 4).fill('#FFFDF5').strokeColor(C.border).lineWidth(0.6).stroke();
  const buckets = [
    { label: `Today: ${data.buckets.today.count} receipts | ${data.buckets.today.value}`, color: C.amber },
    { label: `1-3 days: ${data.buckets.d1_3.count} receipts | ${data.buckets.d1_3.value}`, color: C.amber },
    { label: `4-7 days: ${data.buckets.d4_7.count} receipts | ${data.buckets.d4_7.value}`, color: C.red },
    { label: `Above 7 days: ${data.buckets.d7Plus.count} receipts | ${data.buckets.d7Plus.value}`, color: C.red },
  ];
  const bw = (w - 56) / 4;
  doc.font('Helvetica-Bold').fontSize(7.2);
  buckets.forEach((b, idx) => {
    doc.fillColor(b.color).text(b.label, 36 + idx * bw, y + 6, { width: bw - 12, lineBreak: false });
  });
  y += 30;

  // 13 columns summing to 785pt (841.89 - 56)
  const colDefs: Array<[string, number]> = [
    ['Vendor', 96],
    ['PO no.', 42],
    ['PO date', 44],
    ['Received', 44],
    ['Bill no.', 74],
    ['Product details', 102],
    ['Bill value', 56],
    ['Payment', 40],
    ['GRN status', 52],
    ['Age (d)', 34],
    ['Pending reason', 84],
    ['Owner', 66],
    ['Target date', 51],
  ];
  let cx = 28;
  const cols = colDefs.map(([label, cw]) => {
    const col = { label, x: cx, w: cw };
    cx += cw;
    return col;
  });

  const renderSection = (title: string, rows: InwardRow[], emptyText: string) => {
    if (y + 52 > maxY) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = drawHeader(doc, data);
    }
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9.5).text(title, 28, y, { lineBreak: false });
    y += 14;
    y = drawTableHeader(doc, y, cols);

    if (rows.length === 0) {
      doc.fillColor(C.textMuted).font('Helvetica').fontSize(8).text(emptyText, 34, y + 8, { lineBreak: false });
      y += 26;
      return;
    }

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const rowH = 19;
      if (y + rowH > maxY) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
        y = drawHeader(doc, data);
        doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(9).text(`${title} (continued)`, 28, y, { lineBreak: false });
        y += 13;
        y = drawTableHeader(doc, y, cols);
      }
      if (i % 2 === 1) {
        doc.rect(28, y, w - 56, rowH).fill(C.softBg);
      }
      const ty = y + 6;
      doc.fontSize(6.5).font('Helvetica').fillColor(C.textDark);
      const vals: Array<{ txt: string; color?: string; bold?: boolean }> = [
        { txt: r.vendor, bold: true },
        { txt: r.poNo },
        { txt: r.poDate },
        { txt: r.received },
        { txt: r.billNo },
        { txt: r.productDetails },
        { txt: r.billValue, bold: true },
        { txt: r.payment, color: r.payment.toLowerCase().includes('paid') ? C.green : C.textDark },
        { txt: r.grnStatus, color: r.grnStatus.toLowerCase().includes('not') ? C.amber : C.green, bold: true },
        { txt: String(r.ageDays), color: r.ageDays >= 7 ? C.red : r.ageDays >= 1 ? C.amber : C.textDark, bold: true },
        { txt: r.pendingReason },
        { txt: r.owner },
        { txt: r.targetDate },
      ];
      vals.forEach((v, idx) => {
        doc.fillColor(v.color || C.textDark).font(v.bold ? 'Helvetica-Bold' : 'Helvetica');
        doc.text(fitText(doc, v.txt, cols[idx].w - 4), cols[idx].x + 2, ty, { width: cols[idx].w - 4, lineBreak: false });
      });
      doc.moveTo(28, y + rowH).lineTo(w - 28, y + rowH).strokeColor(C.line).lineWidth(0.4).stroke();
      y += rowH;
    }
    y += 12;
  };

  renderSection(
    `01  TODAY'S INWARD  |  ${data.todayRows.length} receipts`,
    data.todayRows,
    'No inward receipts recorded for this date.'
  );
  renderSection(
    `02  GRN PENDING REGISTER  |  ${data.pendingRows.length} receipts including today`,
    data.pendingRows,
    'All GRNs completed — zero pending receipts.'
  );

  // Control rule footer
  if (y + 20 <= doc.page.height - 20) {
    doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(7).text(
      'Control rule: Carry all open GRNs forward daily, including across month-end, until completed. Age = report date minus material receipt date.',
      28,
      y + 4,
      { width: w - 56, lineBreak: false }
    );
  }
}
