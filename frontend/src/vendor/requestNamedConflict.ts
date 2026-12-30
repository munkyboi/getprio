import type { NamedQueueServiceDraft } from './namedQueueSelectionDraft';

export function selectedNamedMembers(rows: NamedQueueServiceDraft[]): string[] {
  return rows.flatMap(row => row.courts.flatMap(resource => [
    ...(resource.resourceMemberId ? [resource.resourceMemberId] : []),
    ...resource.extras.flatMap(extra => extra.resourceMemberIds || []),
  ]));
}

export function hasParallelNamedConflict(rows: NamedQueueServiceDraft[], mode: 'parallel' | 'sequential'): boolean {
  if (mode !== 'parallel') return false;
  const members = selectedNamedMembers(rows);
  return new Set(members).size !== members.length;
}

export function isParallelNamedUnavailable(rows: NamedQueueServiceDraft[], mode: 'parallel' | 'sequential', memberId: string, selected: boolean): boolean {
  return mode === 'parallel' && !selected && selectedNamedMembers(rows).includes(memberId);
}
