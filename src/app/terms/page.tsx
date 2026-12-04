import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Terms of Service — BusinzCalls',
};

export default function TermsOfServicePage() {
  return (
    <main className="mx-auto max-w-3xl space-y-6 px-6 py-12 text-sm leading-relaxed">
      <h1 className="text-2xl font-semibold">BusinzCalls Terms of Service</h1>
      <p className="text-muted-foreground">Effective Date: December 4, 2026</p>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">1. Authorized WhatsApp Usage</h2>
        <p>
          By connecting a WhatsApp Business Account to BusinzCalls, you confirm that you are
          authorized to represent the business and agree to comply with Meta Platforms&apos;
          WhatsApp Business Messaging Policy and Commerce Policy.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">2. Coexistence &amp; Token Lifecycle</h2>
        <p>
          WhatsApp Business App Coexistence is subject to Meta eligibility requirements and
          regional availability. OAuth access tokens expire on Meta&apos;s schedule (typically 60
          days) and must be reconnected by an authorized workspace owner or admin before expiry.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-medium">3. Customer Responsibility</h2>
        <p>
          You are responsible for obtaining customer opt-in consent before initiating outbound
          WhatsApp template or broadcast messages and for managing employee access within your
          workspace.
        </p>
      </section>
    </main>
  );
}
