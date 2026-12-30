import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { generateMdDispatchPdfBuffer } from '@/lib/reports/md-dispatch-pdf';
import {
  fetchLiveInwardReportData,
  fetchLivePettyCashReportData,
  fetchMdDispatchReportData,
  getIstDateAndTime,
  getMdDispatchSettings,
} from '@/lib/reports/md-dispatch-service';

export async function GET() {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const settings = await getMdDispatchSettings(accountId);
      const { dateIst } = getIstDateAndTime();
      const [data, inward, pettyCash] = await Promise.all([
        fetchMdDispatchReportData(accountId, settings.crmEndpointPath),
        fetchLiveInwardReportData(accountId, dateIst),
        fetchLivePettyCashReportData(dateIst),
      ]);
      const pdf = await generateMdDispatchPdfBuffer(data, { inward, pettyCash });
      const filename = `VRMSTRUCTURES_MD_Daily_Report_${dateIst}.pdf`;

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
