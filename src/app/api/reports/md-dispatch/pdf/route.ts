import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { generateMdDispatchPdfBuffer } from '@/lib/reports/md-dispatch-pdf';
import {
  fetchLiveInwardReportData,
  fetchLivePettyCashReportData,
  fetchMdDispatchReportData,
  getMdDispatchSettings,
  resolveReportDateIst,
} from '@/lib/reports/md-dispatch-service';

export async function GET() {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const settings = await getMdDispatchSettings(accountId);
      const { reportDateIst, displayReportDate, isPreviousDay } = resolveReportDateIst(
        settings.sendTimeIst
      );
      const [data, inward, pettyCash] = await Promise.all([
        fetchMdDispatchReportData(accountId, settings.crmEndpointPath, reportDateIst),
        fetchLiveInwardReportData(accountId, reportDateIst),
        fetchLivePettyCashReportData(reportDateIst),
      ]);
      const pdfData = {
        ...data,
        dateTimeLabel: isPreviousDay
          ? `${displayReportDate} · Previous day report`
          : data.dateTimeLabel,
      };
      const pdf = await generateMdDispatchPdfBuffer(pdfData, { inward, pettyCash });
      const filename = `VRMSTRUCTURES_MD_Daily_Report_${reportDateIst}.pdf`;

      return new NextResponse(new Uint8Array(pdf), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        },
      });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('Refusing to send sample data')) {
      return NextResponse.json({ error: message }, { status: 502 });
    }
    return toErrorResponse(err);
  }
}
