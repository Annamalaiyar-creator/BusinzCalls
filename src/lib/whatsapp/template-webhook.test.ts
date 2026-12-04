import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { handleTemplateWebhookChange } from './template-webhook';

const CONFIG = { account_id: 'acc-1', user_id: 'admin-1' };

beforeEach(() => {
  h.query.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('handleTemplateWebhookChange — status update', () => {
  it('flips status to APPROVED and clears any rejection_reason', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: {
        event: 'APPROVED',
        message_template_id: 12345,
        message_template_name: 'order_confirmation',
        message_template_language: 'en_US',
      },
    });
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query.mock.calls[0][1]).toEqual(['APPROVED', null, '12345']);
  });

  it('persists the reason field on REJECTED', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: {
        event: 'REJECTED',
        message_template_id: 'TMPL_99',
        reason: 'Template uses non-compliant language.',
      },
    });
    expect(h.query.mock.calls[0][1]).toEqual([
      'REJECTED',
      'Template uses non-compliant language.',
      'TMPL_99',
    ]);
  });

  it('falls back to a generic reason when REJECTED has no `reason`', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: { event: 'REJECTED', message_template_id: '7' },
    });
    expect(h.query.mock.calls[0][1][1]).toBe('Rejected by Meta');
  });

  it.each(['FLAGGED', 'LIMIT_EXCEEDED', 'LOCKED', 'ARCHIVED', 'SOMETHING_NEW'])(
    'leaves the row untouched on %s, which is not a status we track',
    async (event) => {
      await handleTemplateWebhookChange({
        field: 'message_template_status_update',
        value: { event, message_template_id: '1' },
      });
      expect(h.query).not.toHaveBeenCalled();
    }
  );

  it('maps DELETED to PENDING_DELETION', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: { event: 'DELETED', message_template_id: '1' },
    });
    expect(h.query.mock.calls[0][1][0]).toBe('PENDING_DELETION');
  });

  it('normalises PENDING_REVIEW → PENDING', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: { event: 'PENDING_REVIEW', message_template_id: '1' },
    });
    expect(h.query.mock.calls[0][1][0]).toBe('PENDING');
  });

  it('logs and exits when meta_template_id is missing', async () => {
    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: { event: 'APPROVED' },
    });
    expect(h.query).not.toHaveBeenCalled();
  });
});

describe('handleTemplateWebhookChange — unknown template stub (#534)', () => {
  it('inserts a stub row for a 0-row status update when exactly one config matches the WABA', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] }) // update 0 rows
      .mockResolvedValueOnce({ rows: [CONFIG] }) // whatsapp_config
      .mockResolvedValueOnce({ rows: [] }); // insert stub

    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: {
        event: 'APPROVED',
        message_template_id: 555,
        message_template_name: 'created_in_meta',
        message_template_language: 'de',
      },
      wabaId: 'WABA-1',
    });

    expect(h.query).toHaveBeenCalledTimes(3);
    expect(h.query.mock.calls[2][0]).toContain('INSERT INTO public.message_templates');
    expect(h.query.mock.calls[2][1]).toEqual([
      'acc-1',
      'admin-1',
      '555',
      'created_in_meta',
      'de',
      '',
      'APPROVED',
      null,
      null,
    ]);
  });

  it('inserts nothing when no config matches the WABA id', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: {
        event: 'APPROVED',
        message_template_id: '557',
        message_template_name: 'orphan',
      },
      wabaId: 'WABA-NOBODY',
    });
    expect(h.query).toHaveBeenCalledTimes(2);
  });

  it('refuses to guess the tenant when several configs share the WABA id', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [CONFIG, { account_id: 'acc-2', user_id: 'admin-2' }],
      });

    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: {
        event: 'APPROVED',
        message_template_id: '558',
        message_template_name: 'shared',
      },
      wabaId: 'WABA-1',
    });
    expect(h.query).toHaveBeenCalledTimes(2);
  });

  it('retries the update once when the stub insert hits a unique violation', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [CONFIG] })
      .mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), { code: '23505' })
      )
      .mockResolvedValueOnce({ rows: [{ id: 'row-raced' }] });

    await handleTemplateWebhookChange({
      field: 'message_template_status_update',
      value: {
        event: 'PAUSED',
        message_template_id: '561',
        message_template_name: 'raced',
      },
      wabaId: 'WABA-1',
    });
    expect(h.query).toHaveBeenCalledTimes(4);
  });
});

describe('handleTemplateWebhookChange — quality & components', () => {
  it('sets quality_score from new_quality_score', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_quality_update',
      value: {
        message_template_id: '99',
        previous_quality_score: 'GREEN',
        new_quality_score: 'YELLOW',
      },
    });
    expect(h.query.mock.calls[0][1]).toEqual(['YELLOW', '99']);
  });

  it('stores null for unrecognised quality scores', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ id: 'row-1' }] });
    await handleTemplateWebhookChange({
      field: 'message_template_quality_update',
      value: {
        message_template_id: '99',
        new_quality_score: 'PURPLE',
      },
    });
    expect(h.query.mock.calls[0][1]).toEqual([null, '99']);
  });

  it('treats components update as an info-log no-op', async () => {
    await handleTemplateWebhookChange({
      field: 'message_template_components_update',
      value: { message_template_id: '5', message_template_name: 'x' },
    });
    expect(h.query).not.toHaveBeenCalled();
  });
});
