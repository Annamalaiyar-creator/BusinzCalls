import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Privacy Policy — BusinzCalls',
};

export default function PrivacyPolicyPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-6 px-6 py-12 text-sm leading-relaxed">
      <h1 className="text-2xl font-semibold">BusinzCalls Privacy Policy</h1>
      <p className="text-muted-foreground">Effective Date: December 4, 2026</p>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">1. Information We Process</h2>
        <p>
          BusinzCalls processes WhatsApp Business Account identifiers, phone number metadata,
          customer messages, media attachments, and workspace user credentials solely to deliver
          the WhatsApp CRM, inbox, automation, and AI assistant services authorized by your
          organization.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">2. Official Meta Embedded Signup &amp; Coexistence</h2>
        <p>
          When you connect a WhatsApp Business number through Meta Embedded Signup or WhatsApp
          Business App Coexistence, BusinzCalls requests only the permissions required to manage
          and send WhatsApp messages (<code>whatsapp_business_management</code> and{' '}
          <code>whatsapp_business_messaging</code>). Access tokens are encrypted at rest using
          AES-256-GCM and are never exposed in client-side code.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">3. Data Isolation &amp; Security</h2>
        <p>
          Each workspace is isolated in PostgreSQL using Row-Level Security (RLS) and
          per-connection employee access controls. We never sell customer data or share it with
          third parties outside of the configured AI/messaging providers authorized by your
          workspace administrator.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">4. Data Deletion &amp; Disconnection</h2>
        <p>
          Workspace owners can disconnect a WhatsApp number at any time from Settings → WhatsApp
          without deregistering their mobile WhatsApp Business App. To request full data deletion,
          visit{' '}
          <a href="/data-deletion" className="text-primary underline">
            /data-deletion
          </a>{' '}
          or contact your workspace administrator.
        </p>
      </section>
    </main>
  );
}
