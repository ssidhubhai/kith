import {
  Member,
  Conversation,
  Message,
  Attachment,
  Reaction,
  TypingIndicator,
  ConnectionState
} from '../types';
import { getSupabase, isSupabaseConfigured, isLocalModeExplicitlyEnabled } from './supabaseClient';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { sanitizeFilename, validateFileSize } from '../utils/fileValidation';
import { getDirectConversationKey } from '../utils/conversationUtils';
import { deriveUsernameFromGoogle, isInternalEmail } from '../utils/authValidation';
import {
  RealtimeChannelStatus,
  resolveConnectionState,
  reconcileIncomingMessage,
  mergeServerMessages,
  reconcileReaction,
  pruneMessagesForCache,
  shouldEmitTyping
} from '../utils/chatStateUtils';

const DEFAULT_GROUP_ID = '00000000-0000-0000-0000-000000000001';
const CURRENT_MEMBER_STORAGE_KEY = 'kith_current_member';
const LOCAL_MESSAGES_KEY = 'kith_local_messages';
const LOCAL_MEMBERS_KEY = 'kith_local_members';
const LOCAL_CONVERSATIONS_KEY = 'kith_local_conversations';
const LOCAL_READ_STATES_KEY = 'kith_local_read_states';

const MAX_CACHED_MESSAGES_PER_CONV = 50;
const CACHE_WRITE_DEBOUNCE_MS = 400;
const TYPING_THROTTLE_MS = 1500;

// Multi-tab broadcast channel for local multi-tab synchronization
const broadcastChannel =
  typeof window !== 'undefined' && 'BroadcastChannel' in window
    ? new BroadcastChannel('kith_realtime_mesh')
    : null;

type MessageCallback = (message: Message, action: 'insert' | 'update' | 'delete') => void;
type ReactionCallback = (reaction: Reaction, action: 'insert' | 'delete') => void;
type TypingCallback = (typing: TypingIndicator) => void;
type PresenceCallback = (onlineMemberIds: Set<string>) => void;
type ConnectionCallback = (state: ConnectionState) => void;
type MemberUpdateCallback = (members: Member[]) => void;
type AttachmentCallback = (attachment: Attachment) => void;

interface ConversationListeners {
  messageCallbacks: Set<MessageCallback>;
  reactionCallbacks: Set<ReactionCallback>;
  typingCallbacks: Set<TypingCallback>;
  attachmentCallbacks: Set<AttachmentCallback>;
}

const listeners = new Map<string, ConversationListeners>();
const globalMessageListeners = new Set<MessageCallback>();
const globalReactionListeners = new Set<ReactionCallback>();
const presenceListeners = new Set<PresenceCallback>();
const connectionListeners = new Set<ConnectionCallback>();
const memberUpdateListeners = new Set<MemberUpdateCallback>();

const onlineMemberSet = new Set<string>();
const activeRoomChannels = new Map<string, RealtimeChannel>();
const lastTypingSentAt = new Map<string, number>();

// Per-conversation in-memory message cache + debounced localStorage persistence
let inMemoryMessageCache: Record<string, Message[]> | null = null;
let persistCacheTimer: ReturnType<typeof setTimeout> | null = null;

// Single source of truth for connection state
let isBrowserOnline: boolean =
  typeof navigator !== 'undefined' ? navigator.onLine : true;
let realtimeChannelStatus: RealtimeChannelStatus =
  isSupabaseConfigured() && !isLocalModeExplicitlyEnabled()
    ? 'CONNECTING'
    : 'SUBSCRIBED';
let currentConnectionState: ConnectionState = resolveConnectionState({
  isBrowserOnline,
  isSupabaseConfigured: isSupabaseConfigured() && !isLocalModeExplicitlyEnabled(),
  realtimeStatus: realtimeChannelStatus
});

let globalPresenceChannel: RealtimeChannel | null = null;
let membersSubscriptionChannel: RealtimeChannel | null = null;
let globalMessagesChannel: RealtimeChannel | null = null;
let globalRealtimeMemberId: string | null = null;

function recomputeAndNotifyConnectionState(forceNotify = false) {
  const next = resolveConnectionState({
    isBrowserOnline,
    isSupabaseConfigured: isSupabaseConfigured() && !isLocalModeExplicitlyEnabled(),
    realtimeStatus: realtimeChannelStatus
  });

  if (next === currentConnectionState && !forceNotify) {
    return;
  }
  currentConnectionState = next;
  connectionListeners.forEach((cb) => {
    try {
      cb(next);
    } catch (e) {
      console.error(e);
    }
  });
}

function setRealtimeStatus(status: RealtimeChannelStatus) {
  realtimeChannelStatus = status;
  recomputeAndNotifyConnectionState();
}

function emitPresenceSnapshot() {
  const snapshot = new Set(onlineMemberSet);
  presenceListeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch (e) {
      console.error(e);
    }
  });
}

function hydrateInMemoryCache(): Record<string, Message[]> {
  if (inMemoryMessageCache !== null) {
    return inMemoryMessageCache;
  }

  const hydrated: Record<string, Message[]> = {};
  try {
    if (typeof window !== 'undefined') {
      const raw = localStorage.getItem(LOCAL_MESSAGES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          // Migrate legacy flat Message[] format into keyed Record<string, Message[]>
          for (const m of parsed as Message[]) {
            if (!m?.conversation_id) continue;
            if (!hydrated[m.conversation_id]) hydrated[m.conversation_id] = [];
            hydrated[m.conversation_id].push(m);
          }
        } else if (parsed && typeof parsed === 'object') {
          for (const [convId, list] of Object.entries(parsed)) {
            if (Array.isArray(list)) {
              hydrated[convId] = list as Message[];
            }
          }
        }
      }
    }
  } catch {
    // ignore corrupt cache
  }

  inMemoryMessageCache = pruneMessagesForCache(hydrated, MAX_CACHED_MESSAGES_PER_CONV);
  return inMemoryMessageCache;
}

function schedulePersistMessageCache() {
  if (typeof window === 'undefined') return;
  if (persistCacheTimer) {
    clearTimeout(persistCacheTimer);
  }
  persistCacheTimer = setTimeout(() => {
    persistCacheTimer = null;
    if (!inMemoryMessageCache) return;
    try {
      const pruned = pruneMessagesForCache(inMemoryMessageCache, MAX_CACHED_MESSAGES_PER_CONV);
      localStorage.setItem(LOCAL_MESSAGES_KEY, JSON.stringify(pruned));
    } catch (err) {
      console.warn('[Kith] Failed to persist local message cache:', err);
    }
  }, CACHE_WRITE_DEBOUNCE_MS);
}

/**
 * Resolves full public CDN download URL for Supabase Storage attachments.
 * Prevents broken images on remote devices and across page refreshes.
 */
export function resolveAttachmentUrl(att: any, supabaseClientInstance?: any): string {
  if (
    att?.download_url &&
    (att.download_url.startsWith('http://') ||
      att.download_url.startsWith('https://') ||
      att.download_url.startsWith('blob:') ||
      att.download_url.startsWith('data:'))
  ) {
    return att.download_url;
  }
  const client = supabaseClientInstance || getSupabase();
  if (att?.storage_path && client) {
    if (
      att.storage_path.startsWith('http://') ||
      att.storage_path.startsWith('https://')
    ) {
      return att.storage_path;
    }
    try {
      const { data } = client.storage.from('kith_attachments').getPublicUrl(att.storage_path);
      if (data?.publicUrl) return data.publicUrl;
    } catch {
      // fallback
    }
  }
  return att?.download_url || att?.storage_path || '';
}

function broadcast(type: string, payload: unknown) {
  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage({ type, payload });
    } catch {
      // ignore
    }
  }
}

// Multi-tab local message listener
if (broadcastChannel) {
  broadcastChannel.onmessage = (event) => {
    const { type, payload } = event.data || {};
    if (!type || !payload) return;

    if (type === 'message_insert' || type === 'message_update' || type === 'message_delete') {
      const msg = payload as Message;
      const action =
        type === 'message_insert' ? 'insert' : type === 'message_update' ? 'update' : 'delete';
      ChatEngine.applyMessageToCache(msg, action);
      ChatEngine.emitMessage(msg, action);
    } else if (type === 'reaction_insert' || type === 'reaction_delete') {
      const data = payload as { reaction: Reaction; conversation_id: string };
      const action = type === 'reaction_insert' ? 'insert' : 'delete';
      ChatEngine.applyReactionToCache(data.conversation_id, data.reaction, action);
      ChatEngine.emitReaction(data.conversation_id, data.reaction, action);
    } else if (type === 'typing') {
      const typing = payload as TypingIndicator;
      const convListeners = listeners.get(typing.conversation_id);
      if (convListeners) {
        convListeners.typingCallbacks.forEach((cb) => cb(typing));
      }
    } else if (type === 'presence') {
      const { member_id, is_online } = payload as { member_id: string; is_online: boolean };
      if (is_online) {
        onlineMemberSet.add(member_id);
      } else {
        onlineMemberSet.delete(member_id);
      }
      emitPresenceSnapshot();
    }
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    isBrowserOnline = true;
    if (isSupabaseConfigured() && !isLocalModeExplicitlyEnabled()) {
      setRealtimeStatus('CONNECTING');
      ChatEngine.initGlobalRealtime(true);
    } else {
      setRealtimeStatus('SUBSCRIBED');
    }
  });
  window.addEventListener('offline', () => {
    isBrowserOnline = false;
    recomputeAndNotifyConnectionState();
  });
}

export class ChatEngine {
  private static syncedMemberIds = new Set<string>();
  private static memberLookupMap = new Map<string, Member>();

  static getOnlineMemberIds(): Set<string> {
    return new Set(onlineMemberSet);
  }

  static getAllCachedMessages(): Record<string, Message[]> {
    const cache = hydrateInMemoryCache();
    const copy: Record<string, Message[]> = {};
    for (const [k, v] of Object.entries(cache)) {
      copy[k] = [...v];
    }
    return copy;
  }

  static applyMessageToCache(msg: Message, action: 'insert' | 'update' | 'delete'): void {
    const cache = hydrateInMemoryCache();
    const existing = cache[msg.conversation_id] || [];
    cache[msg.conversation_id] = reconcileIncomingMessage(existing, msg, action);
    schedulePersistMessageCache();
  }

  static applyReactionToCache(
    conversationId: string | undefined,
    reaction: Partial<Reaction>,
    action: 'insert' | 'delete'
  ): void {
    const cache = hydrateInMemoryCache();
    if (conversationId && cache[conversationId]) {
      cache[conversationId] = reconcileReaction(cache[conversationId], reaction, action);
      schedulePersistMessageCache();
      return;
    }
    // Search across cached conversations when conversationId is unknown (e.g. Realtime reaction event)
    let changed = false;
    for (const convId of Object.keys(cache)) {
      const updated = reconcileReaction(cache[convId], reaction, action);
      if (updated !== cache[convId]) {
        cache[convId] = updated;
        changed = true;
      }
    }
    if (changed) {
      schedulePersistMessageCache();
    }
  }

  static emitMessage(msg: Message, action: 'insert' | 'update' | 'delete'): void {
    const convListeners = listeners.get(msg.conversation_id);
    if (convListeners) {
      convListeners.messageCallbacks.forEach((cb) => {
        try {
          cb(msg, action);
        } catch (e) {
          console.error(e);
        }
      });
    }
    globalMessageListeners.forEach((cb) => {
      try {
        cb(msg, action);
      } catch (e) {
        console.error(e);
      }
    });
  }

  static emitReaction(
    conversationId: string | undefined,
    reaction: Reaction,
    action: 'insert' | 'delete'
  ): void {
    if (conversationId) {
      const convListeners = listeners.get(conversationId);
      if (convListeners) {
        convListeners.reactionCallbacks.forEach((cb) => {
          try {
            cb(reaction, action);
          } catch (e) {
            console.error(e);
          }
        });
      }
    }
    globalReactionListeners.forEach((cb) => {
      try {
        cb(reaction, action);
      } catch (e) {
        console.error(e);
      }
    });
  }

  /**
   * Initializes global Realtime subscriptions for Presence, Member directory, and Global message previews.
   */
  static initGlobalRealtime(force = false): void {
    const supabase = getSupabase();
    const currentMember = this.getCurrentMember();

    if (!supabase || isLocalModeExplicitlyEnabled()) {
      if (currentMember?.id) {
        onlineMemberSet.add(currentMember.id);
        emitPresenceSnapshot();
      }
      setRealtimeStatus('SUBSCRIBED');
      return;
    }

    if (!force && globalPresenceChannel && globalRealtimeMemberId === (currentMember?.id || null)) {
      return;
    }
    globalRealtimeMemberId = currentMember?.id || null;

    // 1. Cross-session Presence tracking (`kith_global_presence`)
    try {
      if (globalPresenceChannel) {
        supabase.removeChannel(globalPresenceChannel);
        globalPresenceChannel = null;
      }

      const presenceKey = currentMember?.id || 'anon';
      globalPresenceChannel = supabase.channel('kith_global_presence', {
        config: { presence: { key: presenceKey } }
      });

      const rebuildOnlineSetFromChannel = () => {
        const state = globalPresenceChannel?.presenceState() || {};
        onlineMemberSet.clear();
        Object.entries(state).forEach(([key, presences]) => {
          if (key && key !== 'anon') {
            onlineMemberSet.add(key);
          }
          if (Array.isArray(presences)) {
            presences.forEach((entry: any) => {
              if (entry?.member_id && entry.member_id !== 'anon') {
                onlineMemberSet.add(String(entry.member_id));
              }
            });
          }
        });
        if (currentMember?.id && isBrowserOnline) {
          onlineMemberSet.add(currentMember.id);
        }
        emitPresenceSnapshot();
      };

      globalPresenceChannel
        .on('presence', { event: 'sync' }, rebuildOnlineSetFromChannel)
        .on('presence', { event: 'join' }, ({ key, newPresences }) => {
          if (key && key !== 'anon') onlineMemberSet.add(key);
          if (Array.isArray(newPresences)) {
            newPresences.forEach((entry: any) => {
              if (entry?.member_id && entry.member_id !== 'anon') {
                onlineMemberSet.add(String(entry.member_id));
              }
            });
          }
          emitPresenceSnapshot();
        })
        .on('presence', { event: 'leave' }, () => {
          // Always rebuild from presenceState on leave so multi-tab users stay online if another tab is open
          rebuildOnlineSetFromChannel();
        })
        .subscribe(async (status) => {
          if (status === 'SUBSCRIBED') {
            setRealtimeStatus('SUBSCRIBED');
            if (currentMember) {
              onlineMemberSet.add(currentMember.id);
              try {
                await globalPresenceChannel?.track({
                  member_id: currentMember.id,
                  display_name: currentMember.display_name,
                  online_at: new Date().toISOString()
                });
              } catch (trackErr) {
                console.warn('[Kith] Presence track error:', trackErr);
              }
              emitPresenceSnapshot();
            }
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            setRealtimeStatus(status);
          }
        });
    } catch (err) {
      console.warn('[Kith] Presence channel setup exception:', err);
    }

    // 2. Members directory changes
    try {
      if (membersSubscriptionChannel) {
        supabase.removeChannel(membersSubscriptionChannel);
        membersSubscriptionChannel = null;
      }

      membersSubscriptionChannel = supabase
        .channel('kith_members_directory')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'members' },
          async () => {
            const updated = await this.getMembers();
            memberUpdateListeners.forEach((cb) => cb(updated));
          }
        )
        .subscribe();
    } catch (err) {
      console.warn('[Kith] Members subscription exception:', err);
    }

    // 3. Global messages listener for sidebar previews, unread counts & inactive room cache updates
    try {
      if (globalMessagesChannel) {
        supabase.removeChannel(globalMessagesChannel);
        globalMessagesChannel = null;
      }

      globalMessagesChannel = supabase
        .channel('kith_global_messages')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'messages' },
          async (payload) => {
            if (payload.eventType === 'INSERT') {
              const mapped = await this.hydrateRealtimeMessageRow(payload.new as any, supabase);
              this.applyMessageToCache(mapped, 'insert');
              // Emit globally (and to any active room listener; handlers deduplicate by id)
              globalMessageListeners.forEach((cb) => {
                try {
                  cb(mapped, 'insert');
                } catch (e) {
                  console.error(e);
                }
              });
            } else if (payload.eventType === 'UPDATE') {
              const updated = payload.new as Message;
              this.applyMessageToCache(updated, 'update');
              globalMessageListeners.forEach((cb) => {
                try {
                  cb(updated, 'update');
                } catch (e) {
                  console.error(e);
                }
              });
            } else if (payload.eventType === 'DELETE') {
              const oldMsg = payload.old as Message;
              if (oldMsg?.id) {
                this.applyMessageToCache(oldMsg, 'delete');
                globalMessageListeners.forEach((cb) => {
                  try {
                    cb(oldMsg, 'delete');
                  } catch (e) {
                    console.error(e);
                  }
                });
              }
            }
          }
        )
        .subscribe();
    } catch (err) {
      console.warn('[Kith] Global messages subscription exception:', err);
    }
  }

  private static async hydrateRealtimeMessageRow(newRow: any, activeClient: any): Promise<Message> {
    let senderData: Partial<Member> | undefined = this.memberLookupMap.get(newRow.sender_id);
    if (!senderData) {
      const current = this.getCurrentMember();
      if (current && current.id === newRow.sender_id) {
        senderData = current;
      } else {
        senderData = this.getLocalMembers().find((m) => m.id === newRow.sender_id);
      }
    }

    if (!senderData && activeClient) {
      try {
        const { data: sData, error: sErr } = await activeClient
          .from('members')
          .select('id, display_name, avatar_color, avatar_url, nickname, status_text')
          .eq('id', newRow.sender_id)
          .maybeSingle();

        if (sErr && (sErr.code === '42703' || sErr.message?.includes('column'))) {
          const { data: baseSData } = await activeClient
            .from('members')
            .select('id, display_name, avatar_color')
            .eq('id', newRow.sender_id)
            .maybeSingle();
          if (baseSData) {
            senderData = baseSData as any;
          }
        } else if (sData) {
          senderData = sData as any;
        }
        if (senderData?.id) {
          this.memberLookupMap.set(senderData.id, senderData as Member);
        }
      } catch {
        // ignore lookup failure
      }
    }

    let mappedAttachments: Attachment[] = [];
    if (newRow.message_type === 'file' && activeClient) {
      try {
        const { data: attachments } = await activeClient
          .from('attachments')
          .select('*')
          .eq('message_id', newRow.id);
        if (attachments && attachments.length > 0) {
          mappedAttachments = attachments.map((att: any) => ({
            ...att,
            download_url: resolveAttachmentUrl(att, activeClient)
          }));
        }
      } catch {
        // ignore
      }
    }

    return {
      id: newRow.id,
      conversation_id: newRow.conversation_id,
      sender_id: newRow.sender_id,
      sender_name: senderData?.display_name || 'Friend',
      sender_avatar_color: senderData?.avatar_color || '#8B7CF6',
      sender_avatar_url: senderData?.avatar_url,
      is_forwarded: newRow.is_forwarded,
      forwarded_from: newRow.forwarded_from,
      content: newRow.content,
      message_type: newRow.message_type,
      reply_to_message_id: newRow.reply_to_message_id,
      created_at: newRow.created_at,
      updated_at: newRow.updated_at,
      deleted_at: newRow.deleted_at,
      attachments: mappedAttachments,
      reactions: [],
      status: 'sent'
    };
  }

  /**
   * Reconnects and reconciles data after network interruption.
   */
  static async reconcileState(activeConversationId?: string): Promise<{ messages?: Message[] }> {
    this.initGlobalRealtime(true);
    if (activeConversationId) {
      const res = await this.getMessages(activeConversationId, { limit: 50 });
      return { messages: res.messages };
    }
    return {};
  }

  static clearAllData(): void {
    inMemoryMessageCache = {};
    if (persistCacheTimer) {
      clearTimeout(persistCacheTimer);
      persistCacheTimer = null;
    }
    try {
      localStorage.removeItem(CURRENT_MEMBER_STORAGE_KEY);
      localStorage.removeItem(LOCAL_MESSAGES_KEY);
      localStorage.removeItem(LOCAL_MEMBERS_KEY);
      localStorage.removeItem(LOCAL_CONVERSATIONS_KEY);
      localStorage.removeItem(LOCAL_READ_STATES_KEY);
    } catch {
      // ignore
    }
  }

  static getCurrentMember(): Member | null {
    try {
      const data = localStorage.getItem(CURRENT_MEMBER_STORAGE_KEY);
      if (data) {
        return JSON.parse(data);
      }
    } catch {
      // ignore
    }
    return null;
  }

  /**
   * Resolves the canonical authenticated member profile from Supabase Auth & public.members.
   * Member record sync happens here once at session init (never inside sendMessage).
   */
  static async fetchAuthenticatedMember(): Promise<Member | null> {
    const supabase = getSupabase();
    if (!supabase || isLocalModeExplicitlyEnabled()) {
      return this.getCurrentMember();
    }

    try {
      const {
        data: { session }
      } = await supabase.auth.getSession();
      if (!session?.user) {
        return null;
      }

      const user = session.user;
      const { data } = await supabase
        .from('members')
        .select('*')
        .eq('id', user.id)
        .maybeSingle();

      if (data) {
        const realEmail =
          user.email && !isInternalEmail(user.email)
            ? user.email
            : data.email && !isInternalEmail(data.email)
            ? data.email
            : undefined;
        const provider = user.app_metadata?.provider || data.auth_provider || 'email';

        if (realEmail && (!data.email || isInternalEmail(data.email))) {
          supabase
            .from('members')
            .update({ email: realEmail, auth_provider: provider })
            .eq('id', user.id)
            .then(() => {}, () => {});
        }

        const member: Member = {
          ...data,
          email: realEmail,
          auth_provider: provider,
          is_online: true
        };
        this.syncedMemberIds.add(member.id);
        this.memberLookupMap.set(member.id, member);
        localStorage.setItem(CURRENT_MEMBER_STORAGE_KEY, JSON.stringify(member));

        // Ensure default collective membership exists in background once per session
        supabase
          .from('conversation_members')
          .upsert(
            { conversation_id: DEFAULT_GROUP_ID, member_id: member.id },
            { onConflict: 'conversation_id,member_id' }
          )
          .then(() => {}, () => {});

        return member;
      }

      // Brand new Auth user not yet in public.members
      const meta = user.user_metadata || {};
      const provider = user.app_metadata?.provider || 'email';
      const isGoogle = provider === 'google';

      let assignedUsername = meta.username;
      if (!assignedUsername) {
        const candidate = deriveUsernameFromGoogle(user.email, meta.full_name || meta.name);
        try {
          const { data: existing } = await supabase
            .from('members')
            .select('id')
            .ilike('username', candidate)
            .maybeSingle();

          assignedUsername = existing
            ? `${candidate}_${Math.floor(100 + Math.random() * 900)}`
            : candidate;
        } catch {
          assignedUsername = `${candidate}_${Math.floor(100 + Math.random() * 900)}`;
        }
      }

      const realEmail = user.email && !isInternalEmail(user.email) ? user.email : undefined;
      const displayName = meta.display_name || meta.full_name || meta.name || assignedUsername;

      const newMember: Member = {
        id: user.id,
        display_name: displayName,
        username: assignedUsername,
        email: realEmail,
        auth_provider: isGoogle ? 'google' : 'email',
        avatar_color: '#8B7CF6',
        avatar_url: meta.avatar_url || meta.picture || undefined,
        last_seen_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        is_online: true
      };

      await this.upsertMemberRecord(newMember);
      localStorage.setItem(CURRENT_MEMBER_STORAGE_KEY, JSON.stringify(newMember));
      return newMember;
    } catch (err) {
      console.warn('[Kith] Error fetching authenticated member:', err);
      return this.getCurrentMember();
    }
  }

  /**
   * Completely signs out of Supabase Auth, cleans up presence & realtime channels, and clears state.
   */
  static async signOut(): Promise<void> {
    const supabase = getSupabase();
    if (globalPresenceChannel && supabase) {
      try {
        await globalPresenceChannel.untrack();
        supabase.removeChannel(globalPresenceChannel);
      } catch {}
      globalPresenceChannel = null;
    }

    if (membersSubscriptionChannel && supabase) {
      try {
        supabase.removeChannel(membersSubscriptionChannel);
      } catch {}
      membersSubscriptionChannel = null;
    }

    if (globalMessagesChannel && supabase) {
      try {
        supabase.removeChannel(globalMessagesChannel);
      } catch {}
      globalMessagesChannel = null;
    }

    activeRoomChannels.forEach((channel) => {
      try {
        supabase?.removeChannel(channel);
      } catch {}
    });
    activeRoomChannels.clear();
    globalRealtimeMemberId = null;

    listeners.forEach((conv) => {
      conv.messageCallbacks.clear();
      conv.reactionCallbacks.clear();
      conv.typingCallbacks.clear();
      conv.attachmentCallbacks.clear();
    });
    listeners.clear();
    onlineMemberSet.clear();
    this.syncedMemberIds.clear();
    this.memberLookupMap.clear();
    inMemoryMessageCache = {};

    if (supabase) {
      try {
        await supabase.auth.signOut();
      } catch {}
    }

    try {
      localStorage.removeItem(CURRENT_MEMBER_STORAGE_KEY);
    } catch {}
  }

  static async uploadAvatar(file: File): Promise<string> {
    const current = this.getCurrentMember();
    const validation = validateFileSize(file.size);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const safeName = sanitizeFilename(file.name);
    const fileId = crypto.randomUUID();
    const storagePath = `avatars/${current?.id || 'anon'}_${fileId}_${safeName}`;
    const supabase = getSupabase();

    if (supabase && !isLocalModeExplicitlyEnabled()) {
      try {
        const { data, error } = await supabase.storage
          .from('kith_attachments')
          .upload(storagePath, file, {
            cacheControl: '3600',
            upsert: true
          });

        if (!error && data) {
          const { data: urlData } = supabase.storage
            .from('kith_attachments')
            .getPublicUrl(storagePath);
          return urlData.publicUrl;
        }
      } catch (err) {
        console.warn('[Kith] Supabase avatar storage upload failed, using data URL fallback:', err);
      }
    }

    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error('Failed to read image file'));
      reader.readAsDataURL(file);
    });
  }

  static async setCurrentMember(
    displayName: string,
    existingId?: string,
    initialProfile?: Partial<Member>
  ): Promise<Member> {
    const trimmed = displayName.trim();
    if (!trimmed) {
      throw new Error('Display name cannot be empty');
    }

    const current = this.getCurrentMember();
    const memberId = existingId || current?.id || crypto.randomUUID();
    const avatarColors = ['#8B7CF6', '#10B981', '#F59E0B', '#F43F5E', '#0EA5E9', '#A855F7'];
    const avatarColor =
      initialProfile?.avatar_color ||
      current?.avatar_color ||
      avatarColors[Math.floor(Math.random() * avatarColors.length)];

    const member: Member = {
      id: memberId,
      display_name: trimmed,
      username: initialProfile?.username || current?.username,
      email: initialProfile?.email || current?.email,
      auth_provider: initialProfile?.auth_provider || current?.auth_provider || 'email',
      avatar_color: avatarColor,
      avatar_url: initialProfile?.avatar_url || current?.avatar_url,
      last_seen_at: new Date().toISOString(),
      created_at: current?.created_at || new Date().toISOString(),
      is_online: true,
      ...initialProfile
    };

    localStorage.setItem(CURRENT_MEMBER_STORAGE_KEY, JSON.stringify(member));
    this.memberLookupMap.set(member.id, member);

    await this.upsertMemberRecord(member);

    broadcast('presence', { member_id: member.id, is_online: true });
    onlineMemberSet.add(member.id);
    emitPresenceSnapshot();

    this.initGlobalRealtime(true);

    return member;
  }

  /**
   * Ensures the current member is synced once per session on login/boot (fire-and-forget safe).
   */
  static async ensureMemberSyncedOnce(member: Member): Promise<void> {
    if (this.syncedMemberIds.has(member.id)) return;
    await this.upsertMemberRecord(member);
  }

  static async deleteMember(memberId: string): Promise<void> {
    const supabase = getSupabase();
    if (supabase) {
      try {
        await supabase.from('message_reactions').delete().eq('member_id', memberId);
        await supabase.from('attachments').delete().eq('uploader_id', memberId);
        await supabase.from('messages').delete().eq('sender_id', memberId);

        const { data: memberships } = await supabase
          .from('conversation_members')
          .select('conversation_id')
          .eq('member_id', memberId);

        if (memberships && memberships.length > 0) {
          for (const m of memberships) {
            if (m.conversation_id !== DEFAULT_GROUP_ID) {
              const { data: conv } = await supabase
                .from('conversations')
                .select('id, type')
                .eq('id', m.conversation_id)
                .maybeSingle();

              if (conv && conv.type === 'direct') {
                await supabase.from('messages').delete().eq('conversation_id', conv.id);
                await supabase.from('conversation_members').delete().eq('conversation_id', conv.id);
                await supabase.from('conversations').delete().eq('id', conv.id);
              }
            }
          }
        }

        await supabase.from('conversation_members').delete().eq('member_id', memberId);
        const { error: delErr } = await supabase.from('members').delete().eq('id', memberId);
        if (delErr) {
          console.warn('[Kith] Error deleting member in Supabase:', delErr);
        }
      } catch (err) {
        console.warn('[Kith] Error deleting member in Supabase:', err);
      }
    }

    this.memberLookupMap.delete(memberId);
    const localMembers = this.getLocalMembers().filter((m) => m.id !== memberId);
    localStorage.setItem(LOCAL_MEMBERS_KEY, JSON.stringify(localMembers));

    try {
      const rawConvs = localStorage.getItem(LOCAL_CONVERSATIONS_KEY);
      if (rawConvs) {
        const convs: Conversation[] = JSON.parse(rawConvs);
        const filteredConvs = convs.filter(
          (c) => c.type === 'group' || !c.participant_ids?.includes(memberId)
        );
        localStorage.setItem(LOCAL_CONVERSATIONS_KEY, JSON.stringify(filteredConvs));
      }
    } catch {
      // ignore
    }

    const updated = await this.getMembers();
    memberUpdateListeners.forEach((cb) => cb(updated));
    broadcast('member_deleted', { memberId });
  }

  static async updateCurrentMemberProfile(updates: Partial<Member>): Promise<Member> {
    const current = this.getCurrentMember();
    if (!current) throw new Error('Not logged in');

    const updated: Member = {
      ...current,
      ...updates,
      id: current.id,
      display_name: updates.display_name?.trim() || current.display_name
    };

    localStorage.setItem(CURRENT_MEMBER_STORAGE_KEY, JSON.stringify(updated));
    this.memberLookupMap.set(updated.id, updated);
    await this.upsertMemberRecord(updated);

    broadcast('member_profile_updated', updated);
    return updated;
  }

  private static async upsertMemberRecord(member: Member): Promise<void> {
    const supabase = getSupabase();
    if (supabase) {
      try {
        let { error: memberErr } = await supabase.from('members').upsert(
          {
            id: member.id,
            display_name: member.display_name,
            username: member.username || null,
            email: member.email || null,
            auth_provider: member.auth_provider || 'email',
            nickname: member.nickname || null,
            avatar_url: member.avatar_url || null,
            avatar_color: member.avatar_color,
            status_text: member.status_text || null,
            hide_last_seen: Boolean(member.hide_last_seen),
            last_seen_at: new Date().toISOString()
          },
          { onConflict: 'id' }
        );

        if (
          memberErr &&
          (memberErr.code === 'PGRST204' ||
            memberErr.code === '42703' ||
            memberErr.message?.toLowerCase().includes('column'))
        ) {
          const baseUpsert = await supabase.from('members').upsert(
            {
              id: member.id,
              display_name: member.display_name,
              avatar_color: member.avatar_color,
              last_seen_at: new Date().toISOString()
            },
            { onConflict: 'id' }
          );
          memberErr = baseUpsert.error;
        }

        if (memberErr) {
          console.error('[Kith] Error upserting member to Supabase:', memberErr);
        }

        await Promise.all([
          supabase.from('conversations').upsert(
            {
              id: DEFAULT_GROUP_ID,
              type: 'group',
              title: 'The Collective'
            },
            { onConflict: 'id' }
          ),
          supabase.from('conversation_members').upsert(
            {
              conversation_id: DEFAULT_GROUP_ID,
              member_id: member.id
            },
            { onConflict: 'conversation_id,member_id' }
          )
        ]);

        this.syncedMemberIds.add(member.id);
      } catch (err) {
        console.error('[Kith] Supabase member upsert exception:', err);
      }
    }

    const members = this.getLocalMembers();
    const idx = members.findIndex((m) => m.id === member.id);
    if (idx >= 0) {
      members[idx] = { ...members[idx], ...member, last_seen_at: new Date().toISOString() };
    } else {
      members.push(member);
    }
    localStorage.setItem(LOCAL_MEMBERS_KEY, JSON.stringify(members));
  }

  static async getMembers(): Promise<Member[]> {
    const current = this.getCurrentMember();
    const supabase = getSupabase();

    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('members')
          .select(
            'id, display_name, username, auth_provider, nickname, avatar_url, avatar_color, status_text, hide_last_seen, last_seen_at, created_at'
          )
          .order('display_name', { ascending: true });

        if (!error && data) {
          const mapped: Member[] = data.map((m: any) => ({
            ...m,
            // Privacy: never expose other members' personal emails in client member directory
            email: current && m.id === current.id ? current.email : undefined,
            is_online:
              (m.id === current?.id && isBrowserOnline) || onlineMemberSet.has(m.id)
          }));
          mapped.forEach((m) => this.memberLookupMap.set(m.id, m));
          try {
            localStorage.setItem(LOCAL_MEMBERS_KEY, JSON.stringify(mapped));
          } catch {}
          return mapped;
        } else if (error) {
          console.error('[Kith] Supabase getMembers error:', error);
        }
      } catch (err) {
        console.error('[Kith] Supabase getMembers exception:', err);
      }
    }

    const local = this.getLocalMembers();
    const mapped = local.map((m) => ({
      ...m,
      email: m.id === current?.id ? m.email : undefined,
      is_online: (m.id === current?.id && isBrowserOnline) || onlineMemberSet.has(m.id)
    }));
    mapped.forEach((m) => this.memberLookupMap.set(m.id, m));
    return mapped;
  }

  private static getLocalMembers(): Member[] {
    try {
      const raw = localStorage.getItem(LOCAL_MEMBERS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch {
      // ignore
    }
    return [];
  }

  static async getConversations(memberId: string, knownMembers?: Member[]): Promise<Conversation[]> {
    const supabase = getSupabase();
    const memberMap = new Map<string, Member>();
    if (knownMembers) {
      knownMembers.forEach((m) => memberMap.set(m.id, m));
    }
    this.memberLookupMap.forEach((m, id) => {
      if (!memberMap.has(id)) memberMap.set(id, m);
    });

    if (supabase) {
      try {
        const { data: convs, error } = await supabase
          .from('conversations')
          .select(
            `
            *,
            conversation_members (member_id)
          `
          )
          .order('updated_at', { ascending: false });

        if (!error && convs) {
          const relevant = convs.filter((c: any) => {
            if (c.title?.startsWith('__') || c.title?.toLowerCase().includes('registry')) {
              return false;
            }
            const memberIds = (c.conversation_members || []).map(
              (cm: { member_id: string }) => cm.member_id
            );
            return c.type === 'group' || memberIds.includes(memberId);
          });

          const readStates = this.getReadStates();

          // Parallelize last-message lookups instead of sequential N+1 loop
          const list = await Promise.all(
            relevant.map(async (c: any): Promise<Conversation> => {
              const memberIds: string[] = (c.conversation_members || []).map(
                (cm: { member_id: string }) => cm.member_id
              );

              const lastMsgRes = await supabase
                .from('messages')
                .select('*')
                .eq('conversation_id', c.id)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();

              let lastMsg = lastMsgRes.data || undefined;
              if (lastMsg) {
                const sender = memberMap.get(lastMsg.sender_id);
                if (sender) {
                  lastMsg = {
                    ...lastMsg,
                    sender_name: sender.display_name,
                    sender_avatar_color: sender.avatar_color,
                    sender_avatar_url: sender.avatar_url
                  };
                }
              }

              let displayTitle = c.title;
              if (c.type === 'direct') {
                const otherMemberId = memberIds.find((id) => id !== memberId);
                if (otherMemberId) {
                  const cachedOther = memberMap.get(otherMemberId);
                  if (cachedOther?.display_name) {
                    displayTitle = cachedOther.display_name;
                  } else {
                    const { data: otherMember } = await supabase
                      .from('members')
                      .select('display_name')
                      .eq('id', otherMemberId)
                      .maybeSingle();
                    if (otherMember?.display_name) {
                      displayTitle = otherMember.display_name;
                    }
                  }
                }
              }

              const lastRead = readStates[c.id] || 0;
              const unread =
                lastMsg &&
                lastMsg.sender_id !== memberId &&
                lastRead > 0 &&
                new Date(lastMsg.created_at).getTime() > lastRead
                  ? 1
                  : 0;

              return {
                id: c.id,
                type: c.type,
                title: displayTitle,
                created_at: c.created_at,
                updated_at: lastMsg?.created_at || c.updated_at,
                participant_ids: memberIds,
                last_message: lastMsg,
                unread_count: unread
              };
            })
          );

          const hasDefault = list.some((c) => c.id === DEFAULT_GROUP_ID);
          if (!hasDefault) {
            Promise.all([
              supabase.from('conversations').upsert(
                { id: DEFAULT_GROUP_ID, type: 'group', title: 'The Collective' },
                { onConflict: 'id' }
              ),
              supabase.from('conversation_members').upsert(
                { conversation_id: DEFAULT_GROUP_ID, member_id: memberId },
                { onConflict: 'conversation_id,member_id' }
              )
            ]).catch(() => {});

            list.unshift({
              id: DEFAULT_GROUP_ID,
              type: 'group',
              title: 'The Collective',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              participant_ids: [memberId],
              unread_count: 0
            });
          }

          return list;
        } else if (error) {
          console.error('[Kith] Supabase getConversations error:', error);
        }
      } catch (err) {
        console.error('[Kith] Supabase getConversations exception:', err);
      }
    }

    return this.getLocalConversations(memberId);
  }

  private static getLocalConversations(memberId: string): Conversation[] {
    try {
      const raw = localStorage.getItem(LOCAL_CONVERSATIONS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const cache = hydrateInMemoryCache();
          const readStates = this.getReadStates();

          return parsed
            .filter(
              (c: Conversation) =>
                c.type === 'group' ||
                !memberId ||
                (c.participant_ids && c.participant_ids.includes(memberId))
            )
            .map((c: Conversation) => {
              const convMsgs = cache[c.id] || [];
              const lastMsg = convMsgs[convMsgs.length - 1];
              const lastRead = readStates[c.id] || 0;
              const unread = convMsgs.filter(
                (m) => m.sender_id !== memberId && new Date(m.created_at).getTime() > lastRead
              ).length;

              return {
                ...c,
                last_message: lastMsg || c.last_message,
                unread_count: unread
              };
            });
        }
      }
    } catch {
      // ignore
    }

    const defaultGroup: Conversation = {
      id: DEFAULT_GROUP_ID,
      type: 'group',
      title: 'The Collective',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      participant_ids: memberId ? [memberId] : [],
      unread_count: 0
    };

    try {
      localStorage.setItem(LOCAL_CONVERSATIONS_KEY, JSON.stringify([defaultGroup]));
    } catch {}
    return [defaultGroup];
  }

  static async getOrCreateDirectConversation(targetMember: Member): Promise<Conversation> {
    const current = this.getCurrentMember();
    if (!current) throw new Error('Not logged in');

    const pairKey = getDirectConversationKey(current.id, targetMember.id);
    const supabase = getSupabase();

    if (supabase) {
      try {
        const { data: convMembers } = await supabase
          .from('conversation_members')
          .select(
            `
            conversation_id,
            member_id,
            conversations!inner (
              id,
              type,
              title,
              created_at,
              updated_at
            )
          `
          )
          .in('member_id', [current.id, targetMember.id]);

        if (convMembers && convMembers.length > 0) {
          const directMap = new Map<string, { count: number; conv: any }>();
          for (const item of convMembers as any[]) {
            const c = item.conversations;
            if (c && c.type === 'direct' && c.id !== DEFAULT_GROUP_ID) {
              const existing = directMap.get(c.id);
              if (existing) {
                existing.count += 1;
              } else {
                directMap.set(c.id, { count: 1, conv: c });
              }
            }
          }

          for (const [, val] of directMap.entries()) {
            if (val.count >= 2) {
              return {
                id: val.conv.id,
                type: 'direct',
                title: targetMember.display_name,
                created_at: val.conv.created_at,
                updated_at: val.conv.updated_at,
                participant_ids: [current.id, targetMember.id],
                unread_count: 0
              };
            }
          }
        }

        const { data: newConv, error } = await supabase
          .from('conversations')
          .insert({
            type: 'direct',
            title: targetMember.display_name
          })
          .select()
          .single();

        if (!error && newConv) {
          await supabase.from('conversation_members').insert([
            { conversation_id: newConv.id, member_id: current.id },
            { conversation_id: newConv.id, member_id: targetMember.id }
          ]);

          return {
            id: newConv.id,
            type: 'direct',
            title: targetMember.display_name,
            created_at: newConv.created_at,
            updated_at: newConv.updated_at,
            participant_ids: [current.id, targetMember.id],
            unread_count: 0
          };
        }
      } catch (err) {
        console.error('[Kith] Supabase direct conversation exception:', err);
      }
    }

    const localConvs = this.getLocalConversations(current.id);
    const existing = localConvs.find(
      (c) =>
        c.type === 'direct' &&
        c.id !== DEFAULT_GROUP_ID &&
        c.participant_ids?.includes(current.id) &&
        c.participant_ids?.includes(targetMember.id)
    );

    if (existing) {
      return existing;
    }

    const newDirect: Conversation = {
      id: `conv_${pairKey.replace(':', '_')}`,
      type: 'direct',
      title: targetMember.display_name,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      participant_ids: [current.id, targetMember.id],
      unread_count: 0
    };

    localConvs.unshift(newDirect);
    try {
      localStorage.setItem(LOCAL_CONVERSATIONS_KEY, JSON.stringify(localConvs));
    } catch {}
    return newDirect;
  }

  static async getMessages(
    conversationId: string,
    options: { limit?: number; before?: string } = {}
  ): Promise<{ messages: Message[]; hasMore: boolean }> {
    const limit = options.limit || 50;
    const supabase = getSupabase();

    if (supabase) {
      try {
        let query = supabase
          .from('messages')
          .select(
            `
            *,
            sender:sender_id (display_name, avatar_color, avatar_url, nickname, status_text),
            attachments (*),
            reactions:message_reactions (*)
          `
          )
          .eq('conversation_id', conversationId)
          .order('created_at', { ascending: false })
          .limit(limit + 1);

        if (options.before) {
          query = query.lt('created_at', options.before);
        }

        let { data, error } = await query;

        if (
          error &&
          (error.code === '42703' ||
            error.message?.includes('avatar_url') ||
            error.message?.includes('column'))
        ) {
          let fallbackQuery = supabase
            .from('messages')
            .select(
              `
              *,
              sender:sender_id (display_name, avatar_color),
              attachments (*),
              reactions:message_reactions (*)
            `
            )
            .eq('conversation_id', conversationId)
            .order('created_at', { ascending: false })
            .limit(limit + 1);

          if (options.before) {
            fallbackQuery = fallbackQuery.lt('created_at', options.before);
          }

          const fallbackRes = await fallbackQuery;
          data = fallbackRes.data;
          error = fallbackRes.error;
        }

        if (!error && data) {
          const hasMore = data.length > limit;
          const trimmed = hasMore ? data.slice(0, limit) : data;
          const mapped: Message[] = trimmed
            .map((m: any) => ({
              id: m.id,
              conversation_id: m.conversation_id,
              sender_id: m.sender_id,
              sender_name: m.sender?.display_name || 'Friend',
              sender_avatar_color: m.sender?.avatar_color || '#8B7CF6',
              sender_avatar_url: m.sender?.avatar_url,
              is_forwarded: m.is_forwarded,
              forwarded_from: m.forwarded_from,
              content: m.content,
              message_type: m.message_type,
              reply_to_message_id: m.reply_to_message_id,
              created_at: m.created_at,
              updated_at: m.updated_at,
              deleted_at: m.deleted_at,
              attachments: (m.attachments || []).map((att: any) => ({
                ...att,
                download_url: resolveAttachmentUrl(att, supabase)
              })),
              reactions: m.reactions || [],
              status: 'sent' as const
            }))
            .reverse();

          // Update in-memory per-conversation cache & schedule debounced persistence
          const cache = hydrateInMemoryCache();
          cache[conversationId] = mergeServerMessages(cache[conversationId] || [], mapped);
          schedulePersistMessageCache();

          return { messages: mapped, hasMore };
        } else if (error) {
          console.error('[Kith] Supabase getMessages error:', error);
        }
      } catch (err) {
        console.error('[Kith] Supabase getMessages exception:', err);
      }
    }

    const cache = hydrateInMemoryCache();
    const all = cache[conversationId] || [];
    let filtered = all;
    if (options.before) {
      const beforeTime = new Date(options.before).getTime();
      filtered = all.filter((m) => new Date(m.created_at).getTime() < beforeTime);
    }

    const startIndex = Math.max(0, filtered.length - limit);
    const hasMore = startIndex > 0;
    const page = filtered.slice(startIndex);

    return { messages: page, hasMore };
  }

  static getCachedMessages(conversationId: string): Message[] {
    const cache = hydrateInMemoryCache();
    return cache[conversationId] ? [...cache[conversationId]] : [];
  }

  /**
   * Sends a message with instant optimistic UI insertion and non-blocking Supabase delivery.
   * Never awaits upsertMemberRecord() in the hot send path.
   */
  static sendMessageOptimistic(
    conversationId: string,
    content: string,
    replyToId?: string | null,
    attachments?: Attachment[],
    metadata?: { is_forwarded?: boolean; forwarded_from?: string }
  ): { optimisticMessage: Message; deliveryPromise: Promise<Message> } {
    const current = this.getCurrentMember();
    if (!current) throw new Error('Not logged in');

    const trimmed = content.trim();
    if (!trimmed && (!attachments || attachments.length === 0)) {
      throw new Error('Message cannot be empty');
    }

    const msgId = crypto.randomUUID();
    const now = new Date().toISOString();

    const optimisticMessage: Message = {
      id: msgId,
      conversation_id: conversationId,
      sender_id: current.id,
      sender_name: current.display_name,
      sender_avatar_color: current.avatar_color,
      sender_avatar_url: current.avatar_url,
      content: trimmed,
      message_type: attachments && attachments.length > 0 ? 'file' : 'text',
      reply_to_message_id: replyToId || null,
      is_forwarded: metadata?.is_forwarded || false,
      forwarded_from: metadata?.forwarded_from || undefined,
      created_at: now,
      attachments: attachments || [],
      reactions: [],
      status: 'pending'
    };

    // Immediately insert into in-memory cache + emit to UI (debounced localStorage write)
    this.applyMessageToCache(optimisticMessage, 'insert');
    this.emitMessage(optimisticMessage, 'insert');
    broadcast('message_insert', optimisticMessage);

    const deliveryPromise = this.deliverMessageToBackend(
      optimisticMessage,
      current,
      replyToId,
      attachments,
      metadata
    );

    return { optimisticMessage, deliveryPromise };
  }

  static async sendMessage(
    conversationId: string,
    content: string,
    replyToId?: string | null,
    attachments?: Attachment[],
    metadata?: { is_forwarded?: boolean; forwarded_from?: string }
  ): Promise<Message> {
    const { deliveryPromise } = this.sendMessageOptimistic(
      conversationId,
      content,
      replyToId,
      attachments,
      metadata
    );
    return deliveryPromise;
  }

  private static async deliverMessageToBackend(
    optimisticMessage: Message,
    current: Member,
    replyToId?: string | null,
    attachments?: Attachment[],
    metadata?: { is_forwarded?: boolean; forwarded_from?: string }
  ): Promise<Message> {
    const { id: msgId, conversation_id: conversationId, content: trimmed, created_at: now } =
      optimisticMessage;

    const supabase = getSupabase();
    if (!supabase || isLocalModeExplicitlyEnabled()) {
      const confirmed: Message = { ...optimisticMessage, status: 'sent' };
      this.applyMessageToCache(confirmed, 'update');
      this.emitMessage(confirmed, 'update');
      this.touchConversationLocal(conversationId, now);
      return confirmed;
    }

    try {
      let { error: insertErr } = await supabase.from('messages').insert({
        id: msgId,
        conversation_id: conversationId,
        sender_id: current.id,
        content: trimmed,
        message_type: optimisticMessage.message_type,
        reply_to_message_id: replyToId || null,
        is_forwarded: metadata?.is_forwarded || false,
        forwarded_from: metadata?.forwarded_from || null
      });

      // Only fallback to member sync if Postgres specifically reports a missing sender FK (23503)
      if (insertErr && (insertErr.code === '23503' || insertErr.message?.includes('foreign key'))) {
        await this.upsertMemberRecord(current);
        const retryInsert = await supabase.from('messages').insert({
          id: msgId,
          conversation_id: conversationId,
          sender_id: current.id,
          content: trimmed,
          message_type: optimisticMessage.message_type,
          reply_to_message_id: replyToId || null,
          is_forwarded: metadata?.is_forwarded || false,
          forwarded_from: metadata?.forwarded_from || null
        });
        insertErr = retryInsert.error;
      }

      if (
        insertErr &&
        (insertErr.code === 'PGRST204' ||
          insertErr.code === '42703' ||
          insertErr.message?.includes('forwarded') ||
          insertErr.message?.includes('column'))
      ) {
        const baseInsert = await supabase.from('messages').insert({
          id: msgId,
          conversation_id: conversationId,
          sender_id: current.id,
          content: trimmed,
          message_type: optimisticMessage.message_type,
          reply_to_message_id: replyToId || null
        });
        insertErr = baseInsert.error;
      }

      if (insertErr) {
        console.error('[Kith] Supabase message insert failed:', insertErr);
        const failed: Message = {
          ...optimisticMessage,
          status: 'failed',
          error: insertErr.message
        };
        this.applyMessageToCache(failed, 'update');
        this.emitMessage(failed, 'update');
        return failed;
      }

      if (attachments && attachments.length > 0) {
        const records = attachments.map((att) => ({
          id: att.id,
          message_id: msgId,
          conversation_id: conversationId,
          uploader_id: current.id,
          original_filename: att.original_filename,
          storage_path: att.storage_path,
          mime_type: att.mime_type,
          file_size: att.file_size
        }));
        const { error: attErr } = await supabase.from('attachments').insert(records);
        if (attErr) {
          console.error('[Kith] Supabase attachments insert error:', attErr);
        }
      }

      // Non-blocking conversation timestamp update
      supabase
        .from('conversations')
        .update({ updated_at: now })
        .eq('id', conversationId)
        .then(() => {}, () => {});

      this.touchConversationLocal(conversationId, now);

      const confirmed: Message = { ...optimisticMessage, status: 'sent', error: undefined };
      this.applyMessageToCache(confirmed, 'update');
      this.emitMessage(confirmed, 'update');
      return confirmed;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[Kith] Supabase message send exception:', errMsg);
      const failed: Message = {
        ...optimisticMessage,
        status: 'failed',
        error: errMsg
      };
      this.applyMessageToCache(failed, 'update');
      this.emitMessage(failed, 'update');
      return failed;
    }
  }

  static async retryFailedMessage(message: Message): Promise<Message> {
    const current = this.getCurrentMember();
    if (!current) return message;

    const retrying: Message = { ...message, status: 'pending', error: undefined };
    this.applyMessageToCache(retrying, 'update');
    this.emitMessage(retrying, 'update');

    return this.deliverMessageToBackend(
      retrying,
      current,
      message.reply_to_message_id,
      message.attachments,
      { is_forwarded: message.is_forwarded, forwarded_from: message.forwarded_from }
    );
  }

  static async forwardMessage(
    sourceMessage: Message,
    targetConversationId: string
  ): Promise<Message> {
    return this.sendMessage(
      targetConversationId,
      sourceMessage.content,
      null,
      sourceMessage.attachments,
      {
        is_forwarded: true,
        forwarded_from: sourceMessage.sender_name || 'Friend'
      }
    );
  }

  static async editMessage(messageId: string, newContent: string, conversationId?: string): Promise<void> {
    const trimmed = newContent.trim();
    if (!trimmed) throw new Error('Message cannot be empty');

    const now = new Date().toISOString();
    const cache = hydrateInMemoryCache();
    let targetMsg: Message | undefined;

    if (conversationId && cache[conversationId]) {
      targetMsg = cache[conversationId].find((m) => m.id === messageId);
    } else {
      for (const list of Object.values(cache)) {
        const found = list.find((m) => m.id === messageId);
        if (found) {
          targetMsg = found;
          break;
        }
      }
    }

    if (targetMsg) {
      const updated: Message = { ...targetMsg, content: trimmed, updated_at: now };
      this.applyMessageToCache(updated, 'update');
      this.emitMessage(updated, 'update');
      broadcast('message_update', updated);
    }

    const supabase = getSupabase();
    if (supabase) {
      try {
        const { error } = await supabase
          .from('messages')
          .update({ content: trimmed, updated_at: now })
          .eq('id', messageId);
        if (error) {
          console.error('[Kith] Supabase edit error:', error);
        }
      } catch (err) {
        console.error('[Kith] Supabase edit exception:', err);
      }
    }
  }

  static async deleteMessage(messageId: string, conversationId?: string): Promise<void> {
    const now = new Date().toISOString();
    const cache = hydrateInMemoryCache();
    let targetMsg: Message | undefined;

    if (conversationId && cache[conversationId]) {
      targetMsg = cache[conversationId].find((m) => m.id === messageId);
    } else {
      for (const list of Object.values(cache)) {
        const found = list.find((m) => m.id === messageId);
        if (found) {
          targetMsg = found;
          break;
        }
      }
    }

    if (targetMsg) {
      const deleted: Message = {
        ...targetMsg,
        deleted_at: now,
        content: 'This message was deleted',
        attachments: []
      };
      this.applyMessageToCache(deleted, 'delete');
      this.emitMessage(deleted, 'delete');
      broadcast('message_delete', deleted);
    }

    const supabase = getSupabase();
    if (supabase) {
      try {
        const { error } = await supabase
          .from('messages')
          .update({
            deleted_at: now,
            content: 'This message was deleted'
          })
          .eq('id', messageId);
        if (error) {
          console.error('[Kith] Supabase delete error:', error);
        }
      } catch (err) {
        console.error('[Kith] Supabase delete exception:', err);
      }
    }
  }

  /**
   * Toggles an emoji reaction optimistically in UI/cache and persists to Supabase `message_reactions`,
   * with full error logging and rollback if Supabase rejects the mutation.
   * Works on ALL messages (remote, loaded, or optimistic) without relying on localStorage lookup.
   */
  static async toggleReaction(
    conversationId: string,
    messageId: string,
    emoji: string,
    currentMessageReactions?: Reaction[]
  ): Promise<void> {
    const current = this.getCurrentMember();
    if (!current) return;

    const cache = hydrateInMemoryCache();
    const cachedMsg = (cache[conversationId] || []).find((m) => m.id === messageId);
    const reactionsList = currentMessageReactions ?? cachedMsg?.reactions ?? [];

    const existingReaction = reactionsList.find(
      (r) => r.member_id === current.id && r.emoji === emoji
    );

    const supabase = getSupabase();

    if (existingReaction) {
      // Optimistically remove
      this.applyReactionToCache(conversationId, existingReaction, 'delete');
      this.emitReaction(conversationId, existingReaction, 'delete');
      broadcast('reaction_delete', { reaction: existingReaction, conversation_id: conversationId });

      if (supabase && !isLocalModeExplicitlyEnabled()) {
        try {
          const { error } = await supabase
            .from('message_reactions')
            .delete()
            .match({ message_id: messageId, member_id: current.id, emoji });
          if (error) {
            console.error('[Kith] Supabase reaction delete rejected, rolling back:', error);
            this.applyReactionToCache(conversationId, existingReaction, 'insert');
            this.emitReaction(conversationId, existingReaction, 'insert');
          }
        } catch (err) {
          console.error('[Kith] Supabase reaction delete exception, rolling back:', err);
          this.applyReactionToCache(conversationId, existingReaction, 'insert');
          this.emitReaction(conversationId, existingReaction, 'insert');
        }
      }
    } else {
      const reaction: Reaction = {
        id: crypto.randomUUID(),
        message_id: messageId,
        member_id: current.id,
        emoji,
        created_at: new Date().toISOString()
      };

      // Optimistically insert
      this.applyReactionToCache(conversationId, reaction, 'insert');
      this.emitReaction(conversationId, reaction, 'insert');
      broadcast('reaction_insert', { reaction, conversation_id: conversationId });

      if (supabase && !isLocalModeExplicitlyEnabled()) {
        try {
          const { error } = await supabase.from('message_reactions').insert({
            id: reaction.id,
            message_id: messageId,
            member_id: current.id,
            emoji
          });
          if (error) {
            // Unique violation (23505) means reaction already exists in DB; keep optimistic UI
            if (error.code !== '23505') {
              console.error('[Kith] Supabase reaction insert rejected, rolling back:', error);
              this.applyReactionToCache(conversationId, reaction, 'delete');
              this.emitReaction(conversationId, reaction, 'delete');
            }
          }
        } catch (err) {
          console.error('[Kith] Supabase reaction insert exception, rolling back:', err);
          this.applyReactionToCache(conversationId, reaction, 'delete');
          this.emitReaction(conversationId, reaction, 'delete');
        }
      }
    }
  }

  static async uploadFile(
    file: File,
    conversationId: string,
    onProgress?: (progress: number) => void
  ): Promise<Attachment> {
    const current = this.getCurrentMember();
    if (!current) throw new Error('Not logged in');

    const validation = validateFileSize(file.size);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const safeName = sanitizeFilename(file.name);
    const fileId = crypto.randomUUID();
    const storagePath = `${conversationId}/${fileId}_${safeName}`;

    onProgress?.(30);

    const supabase = getSupabase();
    if (supabase) {
      try {
        const { data, error } = await supabase.storage
          .from('kith_attachments')
          .upload(storagePath, file, {
            cacheControl: '3600',
            upsert: false
          });

        onProgress?.(85);

        if (error) {
          console.error('[Kith] Supabase storage upload returned error:', error);
          throw new Error(`Cloud upload failed: ${error.message}`);
        }

        if (data) {
          const { data: urlData } = supabase.storage
            .from('kith_attachments')
            .getPublicUrl(storagePath);

          onProgress?.(100);

          return {
            id: fileId,
            conversation_id: conversationId,
            uploader_id: current.id,
            original_filename: safeName,
            storage_path: storagePath,
            mime_type: file.type || 'application/octet-stream',
            file_size: file.size,
            created_at: new Date().toISOString(),
            download_url: urlData.publicUrl
          };
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[Kith] Supabase upload exception:', msg);
        throw new Error(`File upload failed: ${msg}`);
      }
    }

    onProgress?.(70);
    const blobUrl = URL.createObjectURL(file);
    onProgress?.(100);

    return {
      id: fileId,
      conversation_id: conversationId,
      uploader_id: current.id,
      original_filename: safeName,
      storage_path: `local/${fileId}/${safeName}`,
      mime_type: file.type || 'application/octet-stream',
      file_size: file.size,
      created_at: new Date().toISOString(),
      download_url: blobUrl
    };
  }

  /**
   * Broadcasts a typing event on the subscribed conversation room channel,
   * throttled to at most once every ~1.5s.
   */
  static sendTyping(conversationId: string): void {
    const current = this.getCurrentMember();
    if (!current) return;

    const now = Date.now();
    if (!shouldEmitTyping(lastTypingSentAt.get(conversationId), now, TYPING_THROTTLE_MS)) {
      return;
    }
    lastTypingSentAt.set(conversationId, now);

    const payload: TypingIndicator = {
      member_id: current.id,
      display_name: current.display_name,
      conversation_id: conversationId,
      timestamp: now
    };

    broadcast('typing', payload);

    const activeChannel = activeRoomChannels.get(conversationId);
    if (activeChannel) {
      activeChannel
        .send({
          type: 'broadcast',
          event: 'typing',
          payload
        })
        .catch(() => {});
    }
  }

  static markAsRead(conversationId: string): void {
    const states = this.getReadStates();
    states[conversationId] = Date.now();
    try {
      localStorage.setItem(LOCAL_READ_STATES_KEY, JSON.stringify(states));
    } catch {}
  }

  private static getReadStates(): Record<string, number> {
    try {
      const raw = localStorage.getItem(LOCAL_READ_STATES_KEY);
      if (raw) return JSON.parse(raw);
    } catch {
      // ignore
    }
    return {};
  }

  private static touchConversationLocal(conversationId: string, now: string): void {
    try {
      const raw = localStorage.getItem(LOCAL_CONVERSATIONS_KEY);
      if (!raw) return;
      const local: Conversation[] = JSON.parse(raw);
      const c = local.find((item) => item.id === conversationId);
      if (c) {
        c.updated_at = now;
        localStorage.setItem(LOCAL_CONVERSATIONS_KEY, JSON.stringify(local));
      }
    } catch {
      // ignore
    }
  }

  /**
   * Subscribes to Realtime updates for a specific conversation:
   * - `messages` (INSERT, UPDATE, DELETE) filtered by `conversation_id`
   * - `attachments` (INSERT) filtered by `conversation_id`
   * - `message_reactions` (INSERT, UPDATE, DELETE)
   * - Realtime Broadcast `typing` events
   */
  static subscribeToConversation(
    conversationId: string,
    callbacks: {
      onMessage: MessageCallback;
      onReaction: ReactionCallback;
      onTyping: TypingCallback;
      onAttachmentInsert?: (attachment: Attachment) => void;
    }
  ): () => void {
    if (!listeners.has(conversationId)) {
      listeners.set(conversationId, {
        messageCallbacks: new Set(),
        reactionCallbacks: new Set(),
        typingCallbacks: new Set(),
        attachmentCallbacks: new Set()
      });
    }

    const convListeners = listeners.get(conversationId)!;
    convListeners.messageCallbacks.add(callbacks.onMessage);
    convListeners.reactionCallbacks.add(callbacks.onReaction);
    convListeners.typingCallbacks.add(callbacks.onTyping);
    if (callbacks.onAttachmentInsert) {
      convListeners.attachmentCallbacks.add(callbacks.onAttachmentInsert);
    }

    const activeClient = getSupabase();
    let supabaseChannel: RealtimeChannel | null = null;

    if (activeClient && !isLocalModeExplicitlyEnabled()) {
      try {
        const previousChannel = activeRoomChannels.get(conversationId);
        if (previousChannel) {
          activeClient.removeChannel(previousChannel);
          activeRoomChannels.delete(conversationId);
        }

        supabaseChannel = activeClient
          .channel(`room:${conversationId}`, {
            config: {
              broadcast: { self: false }
            }
          })
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'messages',
              filter: `conversation_id=eq.${conversationId}`
            },
            async (payload) => {
              if (payload.eventType === 'INSERT') {
                const msg = await this.hydrateRealtimeMessageRow(payload.new as any, activeClient);
                this.applyMessageToCache(msg, 'insert');
                callbacks.onMessage(msg, 'insert');
              } else if (payload.eventType === 'UPDATE') {
                const updated = payload.new as Message;
                this.applyMessageToCache(updated, 'update');
                callbacks.onMessage(updated, 'update');
              } else if (payload.eventType === 'DELETE') {
                const oldMsg = payload.old as Message;
                if (oldMsg?.id) {
                  this.applyMessageToCache(oldMsg, 'delete');
                  callbacks.onMessage(oldMsg, 'delete');
                }
              }
            }
          )
          .on(
            'postgres_changes',
            {
              event: 'INSERT',
              schema: 'public',
              table: 'attachments',
              filter: `conversation_id=eq.${conversationId}`
            },
            (payload) => {
              const newAtt = payload.new as any;
              const mapped: Attachment = {
                id: newAtt.id,
                message_id: newAtt.message_id,
                conversation_id: newAtt.conversation_id,
                uploader_id: newAtt.uploader_id,
                original_filename: newAtt.original_filename,
                storage_path: newAtt.storage_path,
                mime_type: newAtt.mime_type,
                file_size: newAtt.file_size,
                created_at: newAtt.created_at,
                download_url: resolveAttachmentUrl(newAtt, activeClient)
              };
              callbacks.onAttachmentInsert?.(mapped);
            }
          )
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'message_reactions'
            },
            (payload) => {
              if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
                const rx = payload.new as Reaction;
                this.applyReactionToCache(conversationId, rx, 'insert');
                callbacks.onReaction(rx, 'insert');
              } else if (payload.eventType === 'DELETE') {
                const rx = payload.old as Reaction;
                this.applyReactionToCache(conversationId, rx, 'delete');
                callbacks.onReaction(rx, 'delete');
              }
            }
          )
          .on('broadcast', { event: 'typing' }, ({ payload }) => {
            const current = this.getCurrentMember();
            if (
              payload &&
              payload.conversation_id === conversationId &&
              payload.member_id !== current?.id
            ) {
              callbacks.onTyping(payload as TypingIndicator);
            }
          })
          .subscribe((status) => {
            if (status === 'SUBSCRIBED') {
              setRealtimeStatus('SUBSCRIBED');
            } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
              setRealtimeStatus(status);
            }
          });

        activeRoomChannels.set(conversationId, supabaseChannel);
      } catch (err) {
        console.warn('[Kith] Supabase realtime subscription failed:', err);
      }
    }

    return () => {
      convListeners.messageCallbacks.delete(callbacks.onMessage);
      convListeners.reactionCallbacks.delete(callbacks.onReaction);
      convListeners.typingCallbacks.delete(callbacks.onTyping);
      if (callbacks.onAttachmentInsert) {
        convListeners.attachmentCallbacks.delete(callbacks.onAttachmentInsert);
      }

      if (
        convListeners.messageCallbacks.size === 0 &&
        convListeners.reactionCallbacks.size === 0 &&
        convListeners.typingCallbacks.size === 0 &&
        convListeners.attachmentCallbacks.size === 0
      ) {
        listeners.delete(conversationId);
      }

      if (activeClient && supabaseChannel) {
        if (activeRoomChannels.get(conversationId) === supabaseChannel) {
          activeRoomChannels.delete(conversationId);
        }
        activeClient.removeChannel(supabaseChannel);
      }
    };
  }

  static getLastReadTime(conversationId: string): number {
    const states = this.getReadStates();
    return states[conversationId] || 0;
  }

  static subscribeToGlobalMessages(callback: MessageCallback): () => void {
    globalMessageListeners.add(callback);
    return () => {
      globalMessageListeners.delete(callback);
    };
  }

  static subscribeToGlobalReactions(callback: ReactionCallback): () => void {
    globalReactionListeners.add(callback);
    return () => {
      globalReactionListeners.delete(callback);
    };
  }

  static subscribeToConnectionState(callback: ConnectionCallback): () => void {
    connectionListeners.add(callback);
    callback(currentConnectionState);
    return () => {
      connectionListeners.delete(callback);
    };
  }

  static subscribeToMembers(callback: MemberUpdateCallback): () => void {
    memberUpdateListeners.add(callback);
    return () => {
      memberUpdateListeners.delete(callback);
    };
  }

  static getConnectionState(): ConnectionState {
    return currentConnectionState;
  }

  static subscribeToPresence(callback: PresenceCallback): () => void {
    presenceListeners.add(callback);
    // Immediately emit current online snapshot so late subscribers never miss initial presence
    callback(new Set(onlineMemberSet));
    return () => {
      presenceListeners.delete(callback);
    };
  }
}
