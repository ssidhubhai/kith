import { Message, Reaction, ConnectionState } from '../types';

export type RealtimeChannelStatus =
  | 'SUBSCRIBED'
  | 'TIMED_OUT'
  | 'CLOSED'
  | 'CHANNEL_ERROR'
  | 'CONNECTING';

/**
 * Single source of truth for connection state across the entire app.
 * Driven strictly by browser online state + Supabase configuration + Realtime channel state.
 */
export function resolveConnectionState(params: {
  isBrowserOnline: boolean;
  isSupabaseConfigured: boolean;
  realtimeStatus: RealtimeChannelStatus;
}): ConnectionState {
  if (!params.isBrowserOnline) {
    return 'offline';
  }
  if (!params.isSupabaseConfigured) {
    return 'connected';
  }
  if (params.realtimeStatus === 'SUBSCRIBED') {
    return 'connected';
  }
  return 'reconnecting';
}

/**
 * Idempotently reconciles an incoming Realtime or optimistic message into a conversation list.
 * Deduplicates by `id` (replacing `pending` optimistic bubbles in place) and keeps chronological order.
 */
export function reconcileIncomingMessage(
  prev: Message[],
  incoming: Message,
  action: 'insert' | 'update' | 'delete'
): Message[] {
  if (action === 'insert') {
    const idx = prev.findIndex((m) => m.id === incoming.id);
    if (idx >= 0) {
      const existing = prev[idx];
      const updated = [...prev];
      updated[idx] = {
        ...existing,
        ...incoming,
        sender_name: incoming.sender_name || existing.sender_name,
        sender_avatar_color: incoming.sender_avatar_color || existing.sender_avatar_color,
        sender_avatar_url: incoming.sender_avatar_url ?? existing.sender_avatar_url,
        attachments:
          incoming.attachments && incoming.attachments.length > 0
            ? incoming.attachments
            : existing.attachments,
        reactions:
          incoming.reactions && incoming.reactions.length > 0
            ? incoming.reactions
            : existing.reactions || [],
        status: incoming.status || 'sent'
      };
      return updated;
    }
    const next = [...prev, incoming];
    return next.sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
  }

  if (action === 'update') {
    let found = false;
    const mapped = prev.map((m) => {
      if (m.id !== incoming.id) return m;
      found = true;
      return {
        ...m,
        ...incoming,
        sender_name: incoming.sender_name || m.sender_name,
        sender_avatar_color: incoming.sender_avatar_color || m.sender_avatar_color,
        sender_avatar_url: incoming.sender_avatar_url ?? m.sender_avatar_url,
        attachments:
          incoming.attachments && incoming.attachments.length > 0
            ? incoming.attachments
            : m.attachments,
        reactions:
          incoming.reactions !== undefined ? incoming.reactions : m.reactions
      };
    });
    return found ? mapped : prev;
  }

  // delete (soft-delete payload or hard-delete payload)
  return prev.map((m) => {
    if (m.id !== incoming.id) return m;
    return {
      ...m,
      ...incoming,
      deleted_at: incoming.deleted_at || new Date().toISOString(),
      content: incoming.content || 'This message was deleted',
      attachments: []
    };
  });
}

/**
 * Merges a freshly fetched page of server messages with existing in-memory messages,
 * preserving pending/failed optimistic messages not yet confirmed by the server.
 */
export function mergeServerMessages(
  existing: Message[],
  fetched: Message[]
): Message[] {
  const byId = new Map<string, Message>();

  for (const m of existing) {
    // Keep pending/failed optimistic messages or messages already present
    byId.set(m.id, m);
  }

  for (const serverMsg of fetched) {
    const prev = byId.get(serverMsg.id);
    if (prev) {
      byId.set(serverMsg.id, {
        ...prev,
        ...serverMsg,
        attachments:
          serverMsg.attachments && serverMsg.attachments.length > 0
            ? serverMsg.attachments
            : prev.attachments,
        reactions: serverMsg.reactions ?? prev.reactions ?? [],
        status: 'sent'
      });
    } else {
      byId.set(serverMsg.id, serverMsg);
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
}

/**
 * Idempotently applies a reaction insert or delete to a message list.
 */
export function reconcileReaction(
  prev: Message[],
  reaction: Partial<Reaction> & { id?: string; message_id?: string; member_id?: string; emoji?: string },
  action: 'insert' | 'delete'
): Message[] {
  return prev.map((msg) => {
    const currentReactions = msg.reactions || [];

    if (action === 'insert') {
      if (msg.id !== reaction.message_id) return msg;
      const alreadyExists = currentReactions.some(
        (r) =>
          (reaction.id && r.id === reaction.id) ||
          (r.member_id === reaction.member_id && r.emoji === reaction.emoji)
      );
      if (alreadyExists) {
        // Update id if optimistic reaction now has canonical id
        if (reaction.id) {
          return {
            ...msg,
            reactions: currentReactions.map((r) =>
              r.member_id === reaction.member_id && r.emoji === reaction.emoji
                ? { ...r, id: reaction.id! }
                : r
            )
          };
        }
        return msg;
      }
      if (!reaction.member_id || !reaction.emoji || !reaction.message_id) return msg;
      const fullReaction: Reaction = {
        id: reaction.id || `rx_${reaction.message_id}_${reaction.member_id}_${reaction.emoji}`,
        message_id: reaction.message_id,
        member_id: reaction.member_id,
        emoji: reaction.emoji,
        created_at: reaction.created_at || new Date().toISOString()
      };
      return { ...msg, reactions: [...currentReactions, fullReaction] };
    }

    // Delete action: match by id OR by (message_id, member_id, emoji)
    const isTargetMsg = reaction.message_id
      ? msg.id === reaction.message_id
      : Boolean(reaction.id && currentReactions.some((r) => r.id === reaction.id));
    if (!isTargetMsg) return msg;

    const filtered = currentReactions.filter((r) => {
      if (reaction.id && r.id === reaction.id) return false;
      if (
        reaction.member_id &&
        reaction.emoji &&
        r.member_id === reaction.member_id &&
        r.emoji === reaction.emoji
      ) {
        return false;
      }
      return true;
    });

    if (filtered.length === currentReactions.length) return msg;
    return { ...msg, reactions: filtered };
  });
}

/**
 * Caps cached messages to at most `maxPerConversation` most recent messages per conversation
 * so localStorage serialization stays tiny and fast.
 */
export function pruneMessagesForCache(
  messagesByConv: Record<string, Message[]>,
  maxPerConversation: number = 50
): Record<string, Message[]> {
  const pruned: Record<string, Message[]> = {};
  for (const [convId, list] of Object.entries(messagesByConv)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    pruned[convId] =
      list.length > maxPerConversation
        ? list.slice(list.length - maxPerConversation)
        : list;
  }
  return pruned;
}

/**
 * Checks whether a typing broadcast should be emitted under a throttle window (default 1500ms).
 */
export function shouldEmitTyping(
  lastSentAt: number | undefined,
  now: number,
  throttleMs: number = 1500
): boolean {
  if (!lastSentAt) return true;
  return now - lastSentAt >= throttleMs;
}
