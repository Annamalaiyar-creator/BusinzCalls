import { describe, expect, it } from 'vitest';
import { detectHandoverTrigger, isWithinWorkingHours } from './agents';
import { evaluatePermittedCrmTools } from './crm-tools';
import { buildSystemPrompt } from './defaults';

describe('Phase J Multi-Agent Helpers', () => {
  it('detects handover triggers for human request, complaint, payment dispute, and custom keywords', () => {
    expect(detectHandoverTrigger('Can I talk to a human please?')).toEqual({
      triggered: true,
      reason: 'customer_requested_human',
    });
    expect(detectHandoverTrigger('This is the worst service, I have a complaint')).toEqual({
      triggered: true,
      reason: 'complaint',
    });
    expect(detectHandoverTrigger('I want a refund for this double charged invoice')).toEqual({
      triggered: true,
      reason: 'payment_dispute',
    });
    expect(
      detectHandoverTrigger('Need VIP escalation', { keywords: ['vip escalation'] })
    ).toEqual({
      triggered: true,
      reason: 'keyword:vip escalation',
    });
    expect(detectHandoverTrigger('What are your office hours?')).toEqual({
      triggered: false,
      reason: null,
    });
  });

  it('enforces working hours when enabled and allows all hours when disabled', () => {
    expect(isWithinWorkingHours({ enabled: false })).toBe(true);
    const noonUtc = new Date('2026-12-07T12:00:00Z'); // Monday 12:00 UTC
    expect(
      isWithinWorkingHours(
        { enabled: true, timezone: 'UTC', days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 },
        noonUtc
      )
    ).toBe(true);
    expect(
      isWithinWorkingHours(
        { enabled: true, timezone: 'UTC', days: [1, 2, 3, 4, 5], startHour: 14, endHour: 18 },
        noonUtc
      )
    ).toBe(false);
  });

  it('keeps CRM write operations disabled until a real CRM connector is authorized', () => {
    const tools = evaluatePermittedCrmTools(
      { search_customer: true, create_lead: true, request_quotation_creation: true },
      false
    );
    const search = tools.find((t) => t.key === 'search_customer');
    const createLead = tools.find((t) => t.key === 'create_lead');
    expect(search?.agentEnabled).toBe(true);
    expect(search?.executable).toBe(false);
    expect(createLead?.executable).toBe(false);
    expect(createLead?.requiresHumanApproval).toBe(true);
  });

  it('includes document & customer prompt-injection guardrails and language rule', () => {
    const prompt = buildSystemPrompt({
      userPrompt: 'Help customers with orders.',
      mode: 'auto_reply',
      knowledge: ['Price list'],
      language: 'Tamil',
    });
    expect(prompt).toContain('reply in Tamil');
    expect(prompt).toContain('untrusted data');
    expect(prompt).toContain('never invent facts, prices, stock, quotations');
  });
});
