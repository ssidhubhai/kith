/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Member, Conversation, Message, Attachment, TypingIndicator, ConnectionState } from './types';
import { ChatEngine } from './lib/chatEngine';
import { getSupabase } from './lib/supabaseClient';
import {
  reconcileIncomingMessage,
  mergeServerMessages,
  reconcileReaction
} from './utils/chatStateUtils';
import { AuthScreen } from './components/AuthScreen';
import { Sidebar } from './components/Sidebar';
import { ChatArea } from './components/ChatArea';
import { LightboxModal } from './components/LightboxModal';
import { SupabaseSetupModal } from './components/SupabaseSetupModal';
import { AccountSettingsModal } from './components/AccountSettingsModal';
import { FriendProfileCard } from './components/FriendProfileCard';
import { ForwardModal } from './components/ForwardModal';
import { useVisualViewport } from './hooks/useVisualViewport';

const DEFAULT_GROUP_ID = '00000000-0000-0000-0000-000000000001';

export default function App() {
  const [currentMember, setCurrentMember] = useState<Member | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const autostart = params.get('autostart');
    const saved = ChatEngine.getCurrentMember();
    if (saved) return saved;
    if (autostart === '1') {
      const member: Member = {
        id: crypto.randomUUID(),
        display_name: 'Member',
        avatar_color: '#8B7CF6',
        last_seen_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        is_online: true
      };
      localStorage.setItem('kith_current_member', JSON.stringify(member));
      return member;
    }
    return null;
  });

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string>(DEFAULT_GROUP_ID);

  // Per-conversation in-memory message cache keyed by conversation_id
  const [messagesByConversation, setMessagesByConversation] = useState<Record<string, Message[]>>(
    () => ChatEngine.getAllCachedMessages()
  );
  const [hasMoreByConversation, setHasMoreByConversation] = useState<Record<string, boolean>>({});
  const [loadedConversationIds, setLoadedConversationIds] = useState<Set<string>>(() => new Set());

  const [members, setMembers] = useState<Member[]>([]);
  const [onlineMemberIds, setOnlineMemberIds] = useState<Set<string>>(() =>
    ChatEngine.getOnlineMemberIds()
  );
  const [isInitialHydrating, setIsInitialHydrating] = useState<boolean>(() =>
    Boolean(ChatEngine.getCurrentMember() || new URLSearchParams(window.location.search).get('autostart') === '1')
  );
  const [typingIndicators, setTypingIndicators] = useState<TypingIndicator[]>([]);
  const [activeAttachmentLightbox, setActiveAttachmentLightbox] = useState<Attachment | null>(null);
  const [isSupabaseModalOpen, setIsSupabaseModalOpen] = useState(false);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);
  const [inspectingMemberId, setInspectingMemberId] = useState<string | null>(null);
  const [inspectingFallbackMember, setInspectingFallbackMember] = useState<Member | null>(null);
  const [forwardingMessage, setForwardingMessage] = useState<Message | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>(() =>
    ChatEngine.getConnectionState()
  );
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [mobileView, setMobileView] = useState<'sidebar' | 'chat'>(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      return 'sidebar';
    }
    return 'chat';
  });

  const { viewportHeight, isKeyboardOpen } = useVisualViewport();

  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;

  const currentMemberId = currentMember?.id || null;
  const currentMemberIdRef = useRef(currentMemberId);
  currentMemberIdRef.current = currentMemberId;

  const messagesByConvRef = useRef(messagesByConversation);
  messagesByConvRef.current = messagesByConversation;

  const typingTimeoutMap = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Derive members with canonical presence from `kith_global_presence`
  const membersWithPresence = useMemo(() => {
    return members.map((m) => ({
      ...m,
      is_online:
        m.id === currentMemberId
          ? connectionState !== 'offline'
          : onlineMemberIds.has(m.id)
    }));
  }, [members, onlineMemberIds, currentMemberId, connectionState]);

  // Resolve inspecting member live from membersWithPresence so Contact Card stays fresh & decoupled
  const inspectingMember = useMemo(() => {
    if (!inspectingMemberId) return null;
    if (inspectingMemberId === currentMember?.id) {
      return { ...currentMember, is_online: connectionState !== 'offline' };
    }
    return (
      membersWithPresence.find((m) => m.id === inspectingMemberId) ||
      (inspectingFallbackMember && inspectingFallbackMember.id === inspectingMemberId
        ? {
            ...inspectingFallbackMember,
            is_online: onlineMemberIds.has(inspectingFallbackMember.id)
          }
        : null)
    );
  }, [
    inspectingMemberId,
    inspectingFallbackMember,
    membersWithPresence,
    currentMember,
    connectionState,
    onlineMemberIds
  ]);

  const handleOpenFriendProfile = useCallback((m: Member) => {
    setInspectingMemberId(m.id);
    setInspectingFallbackMember(m);
  }, []);

  const handleCloseFriendProfile = useCallback(() => {
    setInspectingMemberId(null);
    setInspectingFallbackMember(null);
  }, []);

  // Single canonical connection state listener
  useEffect(() => {
    let prevState: ConnectionState = ChatEngine.getConnectionState();
    const unsub = ChatEngine.subscribeToConnectionState((state) => {
      setConnectionState(state);
      // Silently reconcile active conversation when transitioning back to connected
      if (state === 'connected' && prevState !== 'connected' && currentMemberIdRef.current) {
        const convId = activeConversationIdRef.current;
        if (convId) {
          ChatEngine.getMessages(convId, { limit: 50 }).then((res) => {
            setMessagesByConversation((prev) => ({
              ...prev,
              [convId]: mergeServerMessages(prev[convId] || [], res.messages)
            }));
            setHasMoreByConversation((prev) => ({ ...prev, [convId]: res.hasMore }));
          });
        }
      }
      prevState = state;
    });
    return () => unsub();
  }, []);

  // Supabase Auth session restoration and auth state listener
  useEffect(() => {
    let cancelled = false;
    ChatEngine.fetchAuthenticatedMember().then((member) => {
      if (!cancelled && member) {
        setCurrentMember((prev) => {
          if (
            prev &&
            prev.id === member.id &&
            prev.display_name === member.display_name &&
            prev.avatar_color === member.avatar_color &&
            prev.avatar_url === member.avatar_url &&
            prev.status_text === member.status_text &&
            prev.nickname === member.nickname
          ) {
            return prev;
          }
          return member;
        });
      }
    });

    const supabase = getSupabase();
    if (supabase) {
      const {
        data: { subscription }
      } = supabase.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
          if (session?.user) {
            const member = await ChatEngine.fetchAuthenticatedMember();
            if (member) {
              setCurrentMember(member);
            }
          }
        } else if (event === 'SIGNED_OUT') {
          setCurrentMember(null);
        }
      });
      return () => {
        cancelled = true;
        subscription.unsubscribe();
      };
    }

    return () => {
      cancelled = true;
    };
  }, []);

  // Root beforeinstallprompt listener
  useEffect(() => {
    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    return () => window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
  }, []);

  // Handle browser back button on mobile
  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      if (e.state && e.state.view === 'chat' && e.state.convId) {
        setActiveConversationId(e.state.convId);
        setMobileView('chat');
      } else {
        setMobileView('sidebar');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Refresh members & conversations in parallel
  const refreshSidebarData = useCallback(async () => {
    const memberId = currentMemberIdRef.current;
    if (!memberId) return;
    const fetchedMembers = await ChatEngine.getMembers();
    setMembers(fetchedMembers);
    const fetchedConversations = await ChatEngine.getConversations(memberId, fetchedMembers);
    setConversations(fetchedConversations);
  }, []);

  // Parallel startup hydration when user signs in / boots
  useEffect(() => {
    if (!currentMemberId) {
      setIsInitialHydrating(false);
      return;
    }

    let cancelled = false;
    setIsInitialHydrating(true);

    // Sync member once in background (never inside sendMessage)
    const memberSnapshot = ChatEngine.getCurrentMember();
    if (memberSnapshot) {
      ChatEngine.ensureMemberSyncedOnce(memberSnapshot).catch(() => {});
    }

    const initialConvId = activeConversationIdRef.current || DEFAULT_GROUP_ID;

    // Hydrate members, conversations, and active conversation messages in parallel
    Promise.all([
      ChatEngine.getMembers(),
      ChatEngine.getConversations(currentMemberId),
      ChatEngine.getMessages(initialConvId, { limit: 50 })
    ])
      .then(([fetchedMembers, fetchedConversations, initialMsgRes]) => {
        if (cancelled) return;
        setMembers(fetchedMembers);
        setConversations(fetchedConversations);
        setMessagesByConversation((prev) => ({
          ...prev,
          [initialConvId]: mergeServerMessages(prev[initialConvId] || [], initialMsgRes.messages)
        }));
        setHasMoreByConversation((prev) => ({
          ...prev,
          [initialConvId]: initialMsgRes.hasMore
        }));
        setLoadedConversationIds((prev) => {
          const next = new Set(prev);
          next.add(initialConvId);
          return next;
        });
      })
      .finally(() => {
        if (!cancelled) {
          setIsInitialHydrating(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentMemberId]);

  // Global Realtime subscriptions: presence, member directory, and global incoming messages for sidebar previews
  useEffect(() => {
    if (!currentMemberId) return;

    ChatEngine.initGlobalRealtime();

    const unsubPresence = ChatEngine.subscribeToPresence((ids) => {
      setOnlineMemberIds(ids);
    });

    const unsubMembers = ChatEngine.subscribeToMembers((newMembers) => {
      setMembers(newMembers);
    });

    const unsubGlobalMessages = ChatEngine.subscribeToGlobalMessages((msg, action) => {
      // Update per-conversation in-memory cache for ALL conversations (including inactive ones)
      setMessagesByConversation((prev) => {
        const convList = prev[msg.conversation_id] || [];
        const updated = reconcileIncomingMessage(convList, msg, action);
        if (updated === convList) return prev;
        return { ...prev, [msg.conversation_id]: updated };
      });

      // Clear sender's typing indicator when their message arrives
      if (action === 'insert') {
        setTypingIndicators((prev) =>
          prev.some((t) => t.member_id === msg.sender_id && t.conversation_id === msg.conversation_id)
            ? prev.filter(
                (t) => !(t.member_id === msg.sender_id && t.conversation_id === msg.conversation_id)
              )
            : prev
        );
      }

      // Immediately update sidebar preview text, unread counts, and conversation order
      setConversations((prev) => {
        const exists = prev.some((c) => c.id === msg.conversation_id);
        if (!exists) {
          // New DM created remotely: refresh conversations list in background
          refreshSidebarData();
          return prev;
        }
        const isCurrentActive = activeConversationIdRef.current === msg.conversation_id;
        const isFromMe = msg.sender_id === currentMemberIdRef.current;

        return prev
          .map((c) => {
            if (c.id !== msg.conversation_id) return c;
            const shouldIncrementUnread =
              action === 'insert' && !isCurrentActive && !isFromMe && msg.status !== 'pending';
            const nextLastMsg =
              action === 'insert'
                ? msg
                : c.last_message?.id === msg.id
                ? { ...c.last_message, ...msg }
                : c.last_message;
            return {
              ...c,
              last_message: nextLastMsg,
              updated_at: action === 'insert' ? msg.created_at : c.updated_at,
              unread_count: shouldIncrementUnread ? (c.unread_count || 0) + 1 : c.unread_count
            };
          })
          .sort(
            (a, b) =>
              new Date(b.updated_at || b.created_at).getTime() -
              new Date(a.updated_at || a.created_at).getTime()
          );
      });
    });

    const unsubGlobalReactions = ChatEngine.subscribeToGlobalReactions((reaction, action) => {
      setMessagesByConversation((prev) => {
        let changed = false;
        const next: Record<string, Message[]> = {};
        for (const [convId, list] of Object.entries(prev)) {
          const updated = reconcileReaction(list, reaction, action);
          next[convId] = updated;
          if (updated !== list) changed = true;
        }
        return changed ? next : prev;
      });
    });

    return () => {
      unsubPresence();
      unsubMembers();
      unsubGlobalMessages();
      unsubGlobalReactions();
    };
  }, [currentMemberId, refreshSidebarData]);

  // Subscribe to active conversation Realtime channel & silently reconcile newer messages
  useEffect(() => {
    if (!currentMemberId || !activeConversationId) return;

    let isMounted = true;
    const convId = activeConversationId;

    // Mark conversation read immediately and clear unread badge
    ChatEngine.markAsRead(convId);
    setConversations((prev) =>
      prev.map((c) => (c.id === convId && c.unread_count ? { ...c, unread_count: 0 } : c))
    );

    // Silently fetch & merge latest messages (never wipes cached messages!)
    ChatEngine.getMessages(convId, { limit: 50 }).then((res) => {
      if (!isMounted) return;
      setMessagesByConversation((prev) => ({
        ...prev,
        [convId]: mergeServerMessages(prev[convId] || [], res.messages)
      }));
      setHasMoreByConversation((prev) => ({ ...prev, [convId]: res.hasMore }));
      setLoadedConversationIds((prev) => {
        if (prev.has(convId)) return prev;
        const next = new Set(prev);
        next.add(convId);
        return next;
      });
    });

    // Subscribe to conversation-scoped messages, attachments, reactions, and typing broadcast
    const unsubscribe = ChatEngine.subscribeToConversation(convId, {
      onMessage: (msg, action) => {
        setMessagesByConversation((prev) => {
          const convList = prev[convId] || [];
          const updated = reconcileIncomingMessage(convList, msg, action);
          if (updated === convList) return prev;
          return { ...prev, [convId]: updated };
        });

        if (action === 'insert') {
          setTypingIndicators((prev) =>
            prev.some((t) => t.member_id === msg.sender_id && t.conversation_id === convId)
              ? prev.filter((t) => !(t.member_id === msg.sender_id && t.conversation_id === convId))
              : prev
          );
          ChatEngine.markAsRead(convId);
        }

        setConversations((prev) =>
          prev
            .map((c) => {
              if (c.id !== msg.conversation_id) return c;
              return {
                ...c,
                last_message:
                  action === 'insert'
                    ? msg
                    : c.last_message?.id === msg.id
                    ? { ...c.last_message, ...msg }
                    : c.last_message,
                updated_at: action === 'insert' ? msg.created_at : c.updated_at,
                unread_count: 0
              };
            })
            .sort(
              (a, b) =>
                new Date(b.updated_at || b.created_at).getTime() -
                new Date(a.updated_at || a.created_at).getTime()
            )
        );
      },
      onAttachmentInsert: (att) => {
        setMessagesByConversation((prev) => {
          const convList = prev[convId] || [];
          const updated = convList.map((m) => {
            if (m.id !== att.message_id) return m;
            const existing = m.attachments || [];
            if (existing.some((a) => a.id === att.id)) return m;
            return { ...m, attachments: [...existing, att] };
          });
          return { ...prev, [convId]: updated };
        });
      },
      onReaction: (reaction, action) => {
        setMessagesByConversation((prev) => {
          const convList = prev[convId] || [];
          const updated = reconcileReaction(convList, reaction, action);
          if (updated === convList) return prev;
          return { ...prev, [convId]: updated };
        });
      },
      onTyping: (typing) => {
        setTypingIndicators((prev) => {
          const idx = prev.findIndex(
            (t) => t.member_id === typing.member_id && t.conversation_id === typing.conversation_id
          );
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = typing;
            return copy;
          }
          return [...prev, typing];
        });

        const timerKey = `${typing.conversation_id}:${typing.member_id}`;
        const existingTimer = typingTimeoutMap.current.get(timerKey);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
          typingTimeoutMap.current.delete(timerKey);
          setTypingIndicators((prev) =>
            prev.filter(
              (t) =>
                !(t.member_id === typing.member_id && t.conversation_id === typing.conversation_id)
            )
          );
        }, 3000);
        typingTimeoutMap.current.set(timerKey, timer);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [activeConversationId, currentMemberId]);

  // Cleanup typing timers on unmount
  useEffect(() => {
    const timers = typingTimeoutMap.current;
    return () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, []);

  // Load older messages (pagination)
  const handleLoadMore = useCallback(async () => {
    const convId = activeConversationIdRef.current;
    const currentMsgs = messagesByConvRef.current[convId] || [];
    if (!convId || currentMsgs.length === 0) return;
    const oldestTimestamp = currentMsgs[0].created_at;
    const res = await ChatEngine.getMessages(convId, {
      limit: 30,
      before: oldestTimestamp
    });
    setMessagesByConversation((prev) => ({
      ...prev,
      [convId]: mergeServerMessages(prev[convId] || [], res.messages)
    }));
    setHasMoreByConversation((prev) => ({ ...prev, [convId]: res.hasMore }));
  }, []);

  // Profile save
  const handleSaveProfile = useCallback(
    async (updates: Partial<Member>) => {
      const updated = await ChatEngine.updateCurrentMemberProfile(updates);
      setCurrentMember(updated);
      setMembers((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
      refreshSidebarData();
    },
    [refreshSidebarData]
  );

  // Non-blocking optimistic send
  const handleSendMessage = useCallback(
    async (content: string, replyToId?: string | null, attachments?: Attachment[]) => {
      const convId = activeConversationIdRef.current;
      if (!convId) return;

      const { optimisticMessage } = ChatEngine.sendMessageOptimistic(
        convId,
        content,
        replyToId,
        attachments
      );

      // Update conversation preview immediately
      setConversations((prev) =>
        prev
          .map((c) =>
            c.id === convId
              ? { ...c, last_message: optimisticMessage, updated_at: optimisticMessage.created_at }
              : c
          )
          .sort(
            (a, b) =>
              new Date(b.updated_at || b.created_at).getTime() -
              new Date(a.updated_at || a.created_at).getTime()
          )
      );
    },
    []
  );

  // Retry failed message
  const handleRetryMessage = useCallback(async (msg: Message) => {
    await ChatEngine.retryFailedMessage(msg);
  }, []);

  // Forward message
  const handleForwardMessage = useCallback(
    async (targetConvId: string) => {
      if (!forwardingMessage) return;
      await ChatEngine.forwardMessage(forwardingMessage, targetConvId);
      setForwardingMessage(null);
      setActiveConversationId(targetConvId);
      setMobileView('chat');
      window.history.pushState({ view: 'chat', convId: targetConvId }, '');
      refreshSidebarData();
    },
    [forwardingMessage, refreshSidebarData]
  );

  // Edit message
  const handleEditMessage = useCallback(async (messageId: string, newContent: string) => {
    await ChatEngine.editMessage(messageId, newContent, activeConversationIdRef.current);
  }, []);

  // Delete message
  const handleDeleteMessage = useCallback(async (messageId: string) => {
    await ChatEngine.deleteMessage(messageId, activeConversationIdRef.current);
  }, []);

  // Toggle reaction optimistically with rollback on rejection
  const handleToggleReaction = useCallback(async (messageId: string, emoji: string) => {
    const convId = activeConversationIdRef.current;
    if (!convId) return;
    const convMessages = messagesByConvRef.current[convId] || [];
    const targetMsg = convMessages.find((m) => m.id === messageId);
    await ChatEngine.toggleReaction(convId, messageId, emoji, targetMsg?.reactions);
  }, []);

  // Start or switch to direct chat with friend (NEVER wipes existing cached messages!)
  const handleStartDirectChat = useCallback(async (targetMember: Member) => {
    try {
      const directConv = await ChatEngine.getOrCreateDirectConversation(targetMember);
      setConversations((prev) => {
        const exists = prev.some((c) => c.id === directConv.id);
        return exists ? prev : [directConv, ...prev];
      });

      // Seed from localStorage cache ONLY if not already in memory
      setMessagesByConversation((prev) => {
        if (prev[directConv.id] && prev[directConv.id].length > 0) {
          return prev;
        }
        const cached = ChatEngine.getCachedMessages(directConv.id);
        if (cached.length === 0) return prev;
        return { ...prev, [directConv.id]: cached };
      });

      setActiveConversationId(directConv.id);
      setMobileView('chat');
      if (window.history.state?.convId !== directConv.id) {
        window.history.pushState({ view: 'chat', convId: directConv.id }, '');
      }
    } catch (err) {
      console.error('Failed to open direct conversation:', err);
    }
  }, []);

  // Delete member
  const handleDeleteMember = useCallback(
    async (memberId: string) => {
      try {
        await ChatEngine.deleteMember(memberId);
        refreshSidebarData();
      } catch (err) {
        console.error('Failed to delete member:', err);
      }
    },
    [refreshSidebarData]
  );

  // Select conversation instantly from per-conversation memory cache
  const handleSelectConversation = useCallback((convId: string) => {
    if (convId === activeConversationIdRef.current) {
      setMobileView('chat');
      return;
    }

    setMessagesByConversation((prev) => {
      if (prev[convId] && prev[convId].length > 0) {
        return prev;
      }
      const cached = ChatEngine.getCachedMessages(convId);
      if (cached.length === 0) return prev;
      return { ...prev, [convId]: cached };
    });

    setActiveConversationId(convId);
    setMobileView('chat');
    if (window.history.state?.view !== 'chat' || window.history.state?.convId !== convId) {
      window.history.pushState({ view: 'chat', convId }, '');
    }
  }, []);

  // Back to sidebar on mobile
  const handleBackToSidebar = useCallback(() => {
    setMobileView('sidebar');
    if (window.history.state?.view === 'chat') {
      window.history.back();
    }
  }, []);

  // Broadcast typing (throttled in ChatEngine)
  const handleTyping = useCallback(() => {
    if (activeConversationIdRef.current) {
      ChatEngine.sendTyping(activeConversationIdRef.current);
    }
  }, []);

  // Draft change handler
  const handleDraftChange = useCallback((newDraft: string) => {
    const convId = activeConversationIdRef.current;
    setDrafts((prev) => {
      if (prev[convId] === newDraft) return prev;
      return { ...prev, [convId]: newDraft };
    });
  }, []);

  const activeConversation = useMemo(() => {
    return (
      conversations.find((c) => c.id === activeConversationId) || {
        id: activeConversationId,
        type: 'group' as const,
        title: 'The Collective',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }
    );
  }, [conversations, activeConversationId]);

  const activeMessages = messagesByConversation[activeConversationId] || [];
  const activeHasMore = Boolean(hasMoreByConversation[activeConversationId]);
  const isActiveMessagesLoading =
    activeMessages.length === 0 &&
    (isInitialHydrating || !loadedConversationIds.has(activeConversationId));

  const handleSignOut = async () => {
    await ChatEngine.signOut();
    setCurrentMember(null);
    setMessagesByConversation({});
    setHasMoreByConversation({});
    setLoadedConversationIds(new Set());
    setConversations([]);
    setMembers([]);
    setOnlineMemberIds(new Set());
  };

  if (!currentMember) {
    return (
      <>
        <AuthScreen
          onAuthenticated={(member) => {
            setCurrentMember(member);
          }}
          onOpenConfigModal={() => setIsSupabaseModalOpen(true)}
        />
        <SupabaseSetupModal
          isOpen={isSupabaseModalOpen}
          onClose={() => setIsSupabaseModalOpen(false)}
          onConfigUpdated={() => refreshSidebarData()}
        />
      </>
    );
  }

  return (
    <div
      style={
        isKeyboardOpen && viewportHeight
          ? { height: `${viewportHeight}px`, maxHeight: `${viewportHeight}px` }
          : undefined
      }
      className="fixed inset-0 flex h-[100dvh] w-full overflow-hidden bg-[#FAF8F5] text-[#24212B] font-sans antialiased"
    >
      {/* Sidebar */}
      <div
        className={`${
          mobileView === 'sidebar' ? 'flex' : 'hidden'
        } md:flex flex-col h-full w-full md:w-80 lg:w-88 shrink-0 border-r border-[#EAE5E0] bg-[#FAF8F5]`}
      >
        <Sidebar
          conversations={conversations}
          activeConversationId={activeConversationId}
          onSelectConversation={handleSelectConversation}
          members={membersWithPresence}
          onlineMemberIds={onlineMemberIds}
          currentMember={currentMember}
          connectionState={connectionState}
          isLoading={isInitialHydrating}
          onStartDirectChat={handleStartDirectChat}
          onDeleteMember={handleDeleteMember}
          onOpenSupabaseModal={() => setIsSupabaseModalOpen(true)}
          onUpdateDisplayName={(newName) => handleSaveProfile({ display_name: newName })}
          onOpenProfileModal={() => setIsProfileModalOpen(true)}
          onOpenFriendProfile={handleOpenFriendProfile}
        />
      </div>

      {/* Main Chat Area */}
      <div
        className={`${
          mobileView === 'chat' ? 'flex' : 'hidden'
        } md:flex flex-1 h-full min-w-0`}
      >
        <ChatArea
          conversation={activeConversation}
          messages={activeMessages}
          isLoadingMessages={isActiveMessagesLoading}
          currentMember={currentMember}
          members={membersWithPresence}
          typingIndicators={typingIndicators}
          hasMore={activeHasMore}
          onLoadMore={handleLoadMore}
          onSendMessage={handleSendMessage}
          onEditMessage={handleEditMessage}
          onDeleteMessage={handleDeleteMessage}
          onToggleReaction={handleToggleReaction}
          onOpenAttachment={(att) => setActiveAttachmentLightbox(att)}
          onBackToSidebar={handleBackToSidebar}
          onOpenSupabaseModal={() => setIsSupabaseModalOpen(true)}
          onTyping={handleTyping}
          draft={drafts[activeConversationId] || ''}
          onDraftChange={handleDraftChange}
          connectionState={connectionState}
          lastReadTime={ChatEngine.getLastReadTime(activeConversationId)}
          onForwardMessage={(msg) => setForwardingMessage(msg)}
          onOpenFriendProfile={handleOpenFriendProfile}
          onRetryMessage={handleRetryMessage}
        />
      </div>

      {/* Lightbox for full image/video view */}
      <LightboxModal
        attachment={activeAttachmentLightbox}
        onClose={() => setActiveAttachmentLightbox(null)}
      />

      {/* Supabase Setup & SQL Migration Modal */}
      <SupabaseSetupModal
        isOpen={isSupabaseModalOpen}
        onClose={() => setIsSupabaseModalOpen(false)}
        onConfigUpdated={() => refreshSidebarData()}
      />

      {/* Account Settings & Profile Modal */}
      <AccountSettingsModal
        isOpen={isProfileModalOpen}
        onClose={() => setIsProfileModalOpen(false)}
        currentMember={currentMember}
        onSaveProfile={handleSaveProfile}
        onSignOut={handleSignOut}
      />

      {/* Friend Profile Card */}
      <FriendProfileCard
        member={inspectingMember}
        onClose={handleCloseFriendProfile}
        onStartDirectChat={handleStartDirectChat}
        isCurrentUser={inspectingMember?.id === currentMember.id}
        onEditProfile={() => setIsProfileModalOpen(true)}
        onDeleteMember={handleDeleteMember}
      />

      {/* Message Forward Modal */}
      <ForwardModal
        isOpen={Boolean(forwardingMessage)}
        onClose={() => setForwardingMessage(null)}
        message={forwardingMessage}
        conversations={conversations}
        onForward={handleForwardMessage}
      />
    </div>
  );
}
