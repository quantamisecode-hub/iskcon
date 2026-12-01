import { displayRole } from '../../auth/utils/roleLabel';

const ROLE_STYLES: Record<string, string> = {
  ADMIN: 'border-primary/25 bg-primary-soft/60 text-primary-deep',
  EXECUTOR: 'border-sky-200 bg-sky-50 text-sky-800',
  EVENT_CREATOR: 'border-emerald-200 bg-emerald-50 text-emerald-800',
};

/**
 * Compact, single-line role pill so multi-word roles like "Event Creator"
 * never wrap awkwardly across table cells or responsive cards.
 */
export function RoleBadge({ role }: { role: string }) {
  const tone = ROLE_STYLES[role] ?? 'border-border bg-background text-secondary';
  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-semibold leading-none tracking-wide ${tone}`}
    >
      {displayRole(role)}
    </span>
  );
}
