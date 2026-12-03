import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { AuthPanel } from '@/components/layout/auth-panel';
import { BrandMark } from '@/components/layout/brand-mark';

// Shared metadata for auth pages (login / signup / forgot-password).
// None of these should be indexed — they'd compete with the marketing
// landing in SERPs and offer nothing to a searcher who hasn't already
// signed up. Each page still gets its own <title> via its own
// metadata.title override below the route group layout.
export const metadata: Metadata = {
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
    },
  },
};

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="bg-card grid min-h-dvh lg:grid-cols-2">
      <main className="flex flex-col px-6 py-8 sm:px-10">
        <div className="flex items-center gap-3 text-lg font-semibold tracking-tight lg:hidden">
          <BrandMark />
          BusinzCalls
        </div>
        <div className="flex flex-1 items-center justify-center py-10">
          {children}
        </div>
      </main>
      <AuthPanel />
    </div>
  );
}
