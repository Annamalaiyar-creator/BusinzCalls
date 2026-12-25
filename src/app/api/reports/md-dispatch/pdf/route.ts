import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { generateMdDispatchPdfBuffer } from '@/lib/reports/md-dispatch-pdf';
import {
  fetchMdDispatchReportData,
  getIstDateAndTime,
  getMdDispatchSettings,
} from '@/lib/reports/md-dispatch-service';

export async function GET() {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const settings = await getMdDispatchSettings(accountId);
      const data = await fetchMdDispatchReportData(accountId, settings.crmEndpointPath);
      const pdf = await generateMdDispatchPdfBuffer(data);
      const { dateIst } = getIstDateAndTime();
      const filename = `VRMSTRUCTURES_MD_Daily_Dispatch_${dateIst}.pdf`;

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
    return toErrorResponse(err);
  }
}
