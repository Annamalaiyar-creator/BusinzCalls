import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getOutreachSettings,
  saveOutreachSettings,
  type OutreachEmailProvider,
} from '@/lib/outreach/service';

export async function GET() {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const settings = await getOutreachSettings(accountId);
      return NextResponse.json({ settings });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const settings = await saveOutreachSettings(accountId, {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        dailyWhatsappLimit:
          typeof body.dailyWhatsappLimit === 'number' ? body.dailyWhatsappLimit : undefined,
        dailyEmailLimit:
          typeof body.dailyEmailLimit === 'number' ? body.dailyEmailLimit : undefined,
        fromWhatsappConfigId:
          body.fromWhatsappConfigId === null
            ? null
            : typeof body.fromWhatsappConfigId === 'string'
              ? body.fromWhatsappConfigId
              : undefined,
        whatsappTemplateName:
          typeof body.whatsappTemplateName === 'string' ? body.whatsappTemplateName : undefined,
        whatsappTemplateLanguage:
          typeof body.whatsappTemplateLanguage === 'string' ? body.whatsappTemplateLanguage : undefined,
        emailProvider:
          body.emailProvider === 'resend' || body.emailProvider === 'smtp'
            ? (body.emailProvider as OutreachEmailProvider)
            : undefined,
        smtpHost: typeof body.smtpHost === 'string' ? body.smtpHost : undefined,
        smtpPort: typeof body.smtpPort === 'number' ? body.smtpPort : undefined,
        smtpUser: typeof body.smtpUser === 'string' ? body.smtpUser : undefined,
        smtpPass: typeof body.smtpPass === 'string' ? body.smtpPass : undefined,
        resendApiKey: typeof body.resendApiKey === 'string' ? body.resendApiKey : undefined,
        fromEmail: typeof body.fromEmail === 'string' ? body.fromEmail : undefined,
        fromName: typeof body.fromName === 'string' ? body.fromName : undefined,
        icpDescription: typeof body.icpDescription === 'string' ? body.icpDescription : undefined,
        offerPitch: typeof body.offerPitch === 'string' ? body.offerPitch : undefined,
      });

      return NextResponse.json({ settings });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
