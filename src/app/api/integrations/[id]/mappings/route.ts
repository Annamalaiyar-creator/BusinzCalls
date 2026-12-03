import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import type { SupabaseClient } from '@supabase/supabase-js';

const TRANSFORMS = [
  'none',
  'lowercase',
  'uppercase',
  'trim',
  'phone_e164',
  'date_iso',
  'number',
  'boolean',
  'json',
];

async function loadIntegration(
  supabase: SupabaseClient,
  accountId: string,
  id: string
) {
  const { data } = await supabase
    .from('integrations')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
  return data;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const integration = await loadIntegration(supabase, accountId, id);
    if (!integration)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const { data, error } = await supabase
      .from('integration_field_mappings')
      .select('*')
      .eq('integration_id', id)
      .order('created_at', { ascending: true });
    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ mappings: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;
    const integration = await loadIntegration(supabase, accountId, id);
    if (!integration)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const body = await request.json().catch(() => null);
    const mappings: Record<string, unknown>[] | null = Array.isArray(
      body?.mappings
    )
      ? body.mappings
      : null;
    if (!mappings)
      return NextResponse.json(
        { error: 'mappings array required' },
        { status: 400 }
      );

    const rows = [];
    for (const m of mappings) {
      const internalField = String(m?.internal_field ?? '').trim();
      const externalField = String(m?.external_field ?? '').trim();
      if (!internalField || !externalField)
        return NextResponse.json(
          { error: 'Each mapping needs internal_field and external_field' },
          { status: 400 }
        );
      rows.push({
        internal_field: internalField,
        external_field: externalField,
        transform: TRANSFORMS.includes(String(m.transform))
          ? m.transform
          : 'none',
        default_value: m.default_value ?? null,
        required: !!m.required,
      });
    }

    // One transaction: a failed insert must not lose the existing mappings.
    const { error } = await supabase.rpc('replace_integration_mappings', {
      p_integration_id: id,
      p_mappings: rows,
    });
    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
