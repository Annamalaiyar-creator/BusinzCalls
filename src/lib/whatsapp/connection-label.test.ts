import { describe, expect, it } from 'vitest';
import {
  formatWhatsAppCompactLabel,
  formatWhatsAppConnectionLabel,
} from './connection-label';

describe('WhatsApp connection display labels (G1)', () => {
  it('shows name and verified display phone number together', () => {
    expect(
      formatWhatsAppConnectionLabel({
        display_name: 'Sales Primary',
        display_phone_number: '+91 98765 43210',
        phone_number_id: '1487438917778556',
      })
    ).toBe('Sales Primary (+91 98765 43210)');

    expect(
      formatWhatsAppCompactLabel({
        display_name: 'Sales Primary',
        display_phone_number: '+91 98765 43210',
        phone_number_id: '1487438917778556',
      })
    ).toBe('Sales Primary · +91 98765 43210');
  });

  it('shows verified display phone number when connection name is missing', () => {
    expect(
      formatWhatsAppCompactLabel({
        display_name: null,
        display_phone_number: '+91 98765 43210',
        phone_number_id: '1487438917778556',
      })
    ).toBe('+91 98765 43210');
  });

  it('never exposes raw Meta internal phone_number_id when metadata is missing', () => {
    expect(
      formatWhatsAppConnectionLabel({
        display_name: null,
        display_phone_number: null,
        phone_number_id: '1487438917778556',
      })
    ).toBe('WhatsApp Account');

    expect(
      formatWhatsAppCompactLabel({
        display_name: null,
        display_phone_number: null,
        phone_number_id: '1487438917778556',
      })
    ).toBe('WhatsApp');
  });
});
