export interface ConnectionLabelInput {
  display_name?: string | null;
  display_phone_number?: string | null;
  phone_number_id?: string | null;
}

/**
 * Format a human-friendly WhatsApp connection label using verified Meta
 * display phone number and optional connection name. Never invents phone
 * numbers and avoids exposing raw internal Meta Phone Number IDs in UI.
 */
export function formatWhatsAppConnectionLabel(
  conn: ConnectionLabelInput
): string {
  const name = conn.display_name?.trim() || null;
  const phone = conn.display_phone_number?.trim() || null;

  if (name && phone) {
    return name === phone ? phone : `${name} (${phone})`;
  }
  if (phone) return phone;
  if (name) return name;
  return 'WhatsApp Account';
}

/**
 * Compact badge/chip label for tight spaces (Inbox list rows, mobile headers).
 */
export function formatWhatsAppCompactLabel(
  conn: ConnectionLabelInput
): string {
  const name = conn.display_name?.trim() || null;
  const phone = conn.display_phone_number?.trim() || null;

  if (name && phone) {
    return name === phone ? phone : `${name} · ${phone}`;
  }
  if (phone) return phone;
  if (name) return name;
  return 'WhatsApp';
}
