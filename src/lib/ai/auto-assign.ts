import { query } from '@/lib/db/pool';

export interface AssignableSalesperson {
  userId: string;
  fullName: string;
  email: string;
  department: string | null;
  branch: string | null;
  role: string;
}

const ASSIGN_DIRECTIVE_RE = /\[\[ASSIGN:\s*([^\]]+?)\s*\]\]/gi;

/**
 * Extract and strip any `[[ASSIGN: <name or email>]]` control directive from
 * the model's reply so customers never see it.
 */
export function parseAssignDirective(rawText: string): {
  cleanText: string;
  assignTarget: string | null;
} {
  let assignTarget: string | null = null;
  const cleanText = rawText
    .replace(ASSIGN_DIRECTIVE_RE, (_match, target: string) => {
      const trimmed = String(target ?? '').trim();
      if (trimmed && !assignTarget) assignTarget = trimmed;
      return '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanText, assignTarget };
}

export async function listAssignableSalespeople(
  accountId: string
): Promise<AssignableSalesperson[]> {
  try {
    const { rows } = await query<{
      user_id: string | null;
      full_name: string;
      email: string;
      department: string | null;
      branch: string | null;
      role: string;
    }>(
      `SELECT user_id, full_name, email, department, branch, role
       FROM public.workspace_employees
       WHERE account_id = $1
         AND is_active = true
         AND user_id IS NOT NULL
       ORDER BY full_name ASC
       LIMIT 50`,
      [accountId]
    );
    return rows
      .filter((r): r is typeof r & { user_id: string } => Boolean(r.user_id))
      .map((r) => ({
        userId: r.user_id,
        fullName: r.full_name,
        email: r.email,
        department: r.department,
        branch: r.branch,
        role: r.role,
      }));
  } catch {
    return [];
  }
}

export function buildAutoAssignSystemAddon(team: AssignableSalesperson[]): string {
  if (team.length === 0) return '';
  const list = team
    .map((m) => {
      const meta = [m.department, m.branch].filter(Boolean).join(', ');
      return `- ${m.fullName}${meta ? ` (${meta})` : ''} <${m.email}>`;
    })
    .join('\n');

  return [
    '---',
    'AUTOMATIC SALESPERSON ASSIGNMENT:',
    'Available team members on this workspace:',
    list,
    'If your instructions say this conversation should be assigned to a specific salesperson (or if you determine the right owner from the customer message), append EXACTLY `[[ASSIGN: Full Name]]` on the very last line of your reply using one of the names or emails above.',
    'Do NOT mention `[[ASSIGN: ...]]` to the customer. Assigning does NOT pause your reply — still answer the customer helpfully.',
  ].join('\n');
}

export function matchSalesperson(
  team: AssignableSalesperson[],
  target: string
): AssignableSalesperson | null {
  const q = target.trim().toLowerCase();
  if (!q) return null;

  // 1. Exact email or exact full name
  const exact = team.find(
    (m) => m.email.toLowerCase() === q || m.fullName.toLowerCase() === q
  );
  if (exact) return exact;

  // 2. Partial / first-name / substring match
  const partial = team.find(
    (m) =>
      m.fullName.toLowerCase().includes(q) ||
      q.includes(m.fullName.toLowerCase()) ||
      m.email.toLowerCase().split('@')[0] === q
  );
  return partial ?? null;
}

/**
 * Assign an unassigned conversation to the matched salesperson and notify them.
 * Only sets `assigned_agent_id` when it is currently NULL so it never overrides
 * a human agent who already owns the thread.
 */
export async function applyAiAutoAssignment(args: {
  accountId: string;
  conversationId: string;
  target: string;
  team: AssignableSalesperson[];
}): Promise<AssignableSalesperson | null> {
  const matched = matchSalesperson(args.team, args.target);
  if (!matched) return null;

  try {
    const res = await query<{ id: string }>(
      `UPDATE public.conversations
       SET assigned_agent_id = $2,
           updated_at = now()
       WHERE id = $1
         AND account_id = $3
         AND assigned_agent_id IS NULL
       RETURNING id`,
      [args.conversationId, matched.userId, args.accountId]
    );
    if (!res.rows[0]) return null;

    await query(
      `INSERT INTO public.notifications (account_id, user_id, type, title, body)
       VALUES ($1, $2, 'assignment', 'New conversation assigned by AI', $3)`,
      [
        args.accountId,
        matched.userId,
        `AI assigned an incoming conversation to you based on the number's routing instructions.`,
      ]
    ).catch(() => {});

    return matched;
  } catch {
    return null;
  }
}
