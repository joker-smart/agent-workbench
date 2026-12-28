import type { Card } from '@shared/types';

// Card references keep creation order even when a session is pinned or receives a message.
export function sessionNumber(card: Card | null | undefined, sessionId: string): string {
  if (!card || card.session_refs.length < 2) return '';
  const index = card.session_refs.indexOf(sessionId);
  return index < 0 ? '' : ` #${index + 1}`;
}
