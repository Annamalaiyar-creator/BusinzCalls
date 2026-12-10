export function formatAccessTypeLabel(accessType: string | null | undefined): string {
  switch (accessType) {
    case 'free_trial':
      return 'Free Trial';
    case 'paid':
      return 'Paid / Manual Access';
    case 'complimentary':
      return 'Complimentary';
    case 'internal':
      return 'Internal';
    case 'unconfigured':
      return 'Unconfigured';
    default:
      return accessType ? accessType.replace(/_/g, ' ') : 'Unconfigured';
  }
}

export function formatEffectiveStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'pending_activation':
      return 'Pending Activation';
    case 'trial_active':
      return 'Trial Active';
    case 'trial_expiring_soon':
      return 'Trial Expiring Soon';
    case 'trial_grace_period':
      return 'Trial Grace Period';
    case 'trial_expired':
      return 'Trial Expired';
    case 'subscription_expired':
      return 'Subscription Expired';
    case 'paid_active':
      return 'Paid Active';
    case 'complimentary':
      return 'Complimentary';
    case 'internal':
      return 'Internal';
    case 'suspended':
      return 'Suspended';
    case 'cancelled':
      return 'Cancelled';
    default:
      return state ? state.replace(/_/g, ' ') : 'Unknown';
  }
}

export function formatTrialDurationLabel(days: number | null | undefined): string {
  if (days === null || days === undefined) return '—';
  return days === 1 ? '1 Day' : `${days} Days`;
}

export function formatStorageMb(mb: number | null | undefined): string {
  if (mb === null || mb === undefined) return '—';
  if (mb >= 1024) {
    const gb = (mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1);
    return `${gb} GB (${mb} MB)`;
  }
  return `${mb} MB`;
}

export const COUNTRY_OPTIONS = [
  { code: 'IN', name: 'India', dialPrefix: '+91', minDigits: 10, maxDigits: 10 },
  { code: 'US', name: 'United States', dialPrefix: '+1', minDigits: 10, maxDigits: 10 },
  { code: 'AE', name: 'United Arab Emirates', dialPrefix: '+971', minDigits: 9, maxDigits: 9 },
  { code: 'GB', name: 'United Kingdom', dialPrefix: '+44', minDigits: 10, maxDigits: 10 },
  { code: 'SG', name: 'Singapore', dialPrefix: '+65', minDigits: 8, maxDigits: 8 },
  { code: 'AU', name: 'Australia', dialPrefix: '+61', minDigits: 9, maxDigits: 9 },
] as const;

export const TIMEZONE_OPTIONS = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Asia/Dubai',
  'Asia/Singapore',
  'Australia/Sydney',
] as const;

export const CURRENCY_OPTIONS = ['INR', 'USD', 'AED', 'GBP', 'SGD', 'AUD', 'EUR'] as const;

export function isValidEmailFormat(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export function validateCountryPhone(phone: string, countryCodeOrName: string): string | null {
  const trimmed = phone.trim();
  if (!trimmed) return null; // optional unless required by caller
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return 'Mobile number must contain between 7 and 15 digits.';
  }
  const match = COUNTRY_OPTIONS.find(
    (c) => c.code === countryCodeOrName || c.name === countryCodeOrName
  );
  if (match && !trimmed.startsWith('+')) {
    if (digits.length < match.minDigits || digits.length > match.maxDigits) {
      return `For ${match.name}, enter ${match.minDigits} digits or include country code (${match.dialPrefix}).`;
    }
  }
  return null;
}
