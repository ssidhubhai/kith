import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  ChevronLeft,
  Search,
  ArrowDown,
  X,
  RefreshCw,
  WifiOff,
  User,
  Users
} from 'lucide-react';
import { Conversation, Message, Member, Attachment, TypingIndicator, ConnectionState } from '../types';
import { MessageItem } from './MessageItem';
import { MessageComposer } from './MessageComposer';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { formatDateDivider, groupMessages } from '../utils/messageGrouping';
import { filterMessagesByQuery } from '../utils/conversationUtils';
import { useVisualViewport } from '../hooks/useVisualViewport';
import { getMemberAvatarPalette } from '../utils/avatarUtils';

interface ChatAreaProps {
  conversation: Conversation;
  messages: Message[];
  isLoadingMessages?: boolean;
  currentMember: Member;
  members: Member[];
  typingIndicators: TypingIndicator[];
  hasMore: boolean;
  onLoadMore: () => void;
  onSendMessage: (content: string, replyToId?: string | null, attachments?: Attachment[]) => Promise<void>;
  onEditMessage: (messageId: string, newContent: string) => void;
  onDeleteMessage: (messageId: string) => void;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onOpenAttachment: (attachment: Attachment) => void;
  onBackToSidebar?: () => void;
  onOpenSupabaseModal: () => void;
  onTyping: () => void;
  draft?: string;
  onDraftChange?: (draft: string) => void;
  connectionState?: ConnectionState;
  lastReadTime?: number;
  onForwardMessage?: (message: Message) => void;
  onOpenFriendProfile?: (member: Member) => void;
  onRetryMessage?: (message: Message) => void;
}

export const ChatArea: React.FC<ChatAreaProps> = ({
  conversation,
  messages,
  isLoadingMessages = false,
  currentMember,
  members,
  typingIndicators,
  hasMore,
  onLoadMore,
  onSendMessage,
  onEditMessage,
  onDeleteMessage,
  onToggleReaction,
  onOpenAttachment,
  onBackToSidebar,
  onTyping,
  draft,
  onDraftChange,
  connectionState = 'connected',
  lastReadTime = 0,
  onForwardMessage,
  onOpenFriendProfile,
  onRetryMessage
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const [hasNewUnseen, setHasNewUnseen] = useState(false);
  const [pendingDeleteMsgId, setPendingDeleteMsgId] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const prevLastMsgIdRef = useRef<string | null>(
    messages.length > 0 ? messages[messages.length - 1].id : null
  );
  const prevMessagesCountRef = useRef(messages.length);
  const prevConversationIdRef = useRef(conversation.id);

  // Saved scroll state for in-chat search open/close restoration
  const savedScrollTopBeforeSearchRef = useRef<number | null>(null);
  const wasAtBottomBeforeSearchRef = useRef<boolean>(true);
  const prevHadSearchQueryRef = useRef<boolean>(false);

  const { isKeyboardOpen } = useVisualViewport();
  const scrollRafRef = useRef<number | null>(null);
  const isScrolledUpRef = useRef(false);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const container = scrollContainerRef.current;
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior });
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior, block: 'end' });
    }
    isScrolledUpRef.current = false;
    setIsScrolledUp(false);
    setHasNewUnseen(false);
  }, []);

  const displayedMessages = React.useMemo(() => {
    return searchQuery.trim()
      ? filterMessagesByQuery(messages, searchQuery)
      : messages;
  }, [messages, searchQuery]);

  const messageGroups = React.useMemo(() => {
    return groupMessages(displayedMessages);
  }, [displayedMessages]);

  // Reset search state and jump to bottom cleanly on conversation switch
  useEffect(() => {
    const isConvChange = prevConversationIdRef.current !== conversation.id;
    if (isConvChange) {
      prevConversationIdRef.current = conversation.id;
      prevMessagesCountRef.current = messages.length;
      prevLastMsgIdRef.current = messages.length > 0 ? messages[messages.length - 1].id : null;
      setSearchQuery('');
      setShowSearch(false);
      setReplyingTo(null);
      prevHadSearchQueryRef.current = false;
      savedScrollTopBeforeSearchRef.current = null;
      wasAtBottomBeforeSearchRef.current = true;

      requestAnimationFrame(() => {
        scrollToBottom('auto');
      });
      return;
    }

    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const lastMsgChanged = Boolean(lastMsg && lastMsg.id !== prevLastMsgIdRef.current);
    const grew = messages.length > prevMessagesCountRef.current;

    if ((grew || lastMsgChanged) && lastMsg && !searchQuery.trim()) {
      const isSentByMe = lastMsg.sender_id === currentMember.id;
      const wasInitialLoad = prevMessagesCountRef.current === 0;
      if (wasInitialLoad) {
        requestAnimationFrame(() => {
          scrollToBottom('auto');
        });
      } else if (!isScrolledUpRef.current || isSentByMe) {
        // Double rAF ensures bubble + bottom reaction row are fully laid out before smooth scroll
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            scrollToBottom('smooth');
          });
        });
      } else {
        setHasNewUnseen(true);
      }
    }

    prevMessagesCountRef.current = messages.length;
    prevLastMsgIdRef.current = lastMsg ? lastMsg.id : null;
  }, [messages, conversation.id, currentMember.id, searchQuery, scrollToBottom]);

  // Restore scroll position when clearing/closing in-chat search instead of jumping to oldest message
  useEffect(() => {
    const hasQuery = searchQuery.trim().length > 0;
    if (hasQuery && !prevHadSearchQueryRef.current) {
      // Transitioning into filtered search results: capture current scroll position if not already saved
      if (savedScrollTopBeforeSearchRef.current === null && scrollContainerRef.current) {
        savedScrollTopBeforeSearchRef.current = scrollContainerRef.current.scrollTop;
        wasAtBottomBeforeSearchRef.current = !isScrolledUpRef.current;
      }
    } else if (!hasQuery && prevHadSearchQueryRef.current) {
      // Transitioning out of search back to full chat feed: restore bottom or previous scrollTop
      const restoreAtBottom = wasAtBottomBeforeSearchRef.current;
      const savedTop = savedScrollTopBeforeSearchRef.current;
      savedScrollTopBeforeSearchRef.current = null;

      requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container) return;
        if (restoreAtBottom || savedTop === null) {
          container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
          isScrolledUpRef.current = false;
          setIsScrolledUp(false);
          setHasNewUnseen(false);
        } else {
          container.scrollTo({ top: savedTop, behavior: 'auto' });
        }
      });
    }
    prevHadSearchQueryRef.current = hasQuery;
  }, [searchQuery]);

  // Handle keyboard popup: ensure latest messages remain visible
  useEffect(() => {
    if (isKeyboardOpen && !isScrolledUpRef.current) {
      const t = setTimeout(() => {
        scrollToBottom('smooth');
      }, 60);
      return () => clearTimeout(t);
    }
  }, [isKeyboardOpen, scrollToBottom]);

  const handleOpenSearch = () => {
    if (scrollContainerRef.current) {
      savedScrollTopBeforeSearchRef.current = scrollContainerRef.current.scrollTop;
      wasAtBottomBeforeSearchRef.current = !isScrolledUpRef.current;
    } else {
      wasAtBottomBeforeSearchRef.current = true;
    }
    setShowSearch(true);
  };

  const handleCloseSearch = () => {
    const hadQuery = searchQuery.trim().length > 0;
    setSearchQuery('');
    setShowSearch(false);

    // If search was opened and closed without a query, still restore scroll if user scrolled
    if (!hadQuery) {
      const restoreAtBottom = wasAtBottomBeforeSearchRef.current;
      const savedTop = savedScrollTopBeforeSearchRef.current;
      savedScrollTopBeforeSearchRef.current = null;
      requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container) return;
        if (restoreAtBottom) {
          container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
          isScrolledUpRef.current = false;
          setIsScrolledUp(false);
        } else if (savedTop !== null) {
          container.scrollTo({ top: savedTop, behavior: 'auto' });
        }
      });
    }
  };

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (scrollContainerRef.current) {
        const { scrollTop, scrollHeight, clientHeight } = scrollContainerRef.current;
        const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
        const scrolledAway = distanceFromBottom > 120;
        if (isScrolledUpRef.current !== scrolledAway) {
          isScrolledUpRef.current = scrolledAway;
          setIsScrolledUp(scrolledAway);
        }
        if (!scrolledAway) {
          setHasNewUnseen(false);
        }
      }
    });
  }, []);

  const handleScrollToMessage = (messageId: string) => {
    const el = document.getElementById(`message-${messageId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('bg-[#F0ECFF]');
      setTimeout(() => el.classList.remove('bg-[#F0ECFF]'), 1500);
    }
  };

  const activeTypers = typingIndicators
    .filter((t) => t.conversation_id === conversation.id && t.member_id !== currentMember.id)
    .map((t) => t.display_name);

  // Direct chat other member
  const otherMemberId =
    conversation.type === 'direct'
      ? conversation.participant_ids?.find((id) => id !== currentMember.id)
      : null;
  const otherMember = members.find((m) => m.id === otherMemberId);

  let subtitle = '';
  if (conversation.type === 'group') {
    const onlineCount = members.filter((m) => m.is_online).length;
    subtitle =
      members.length === 0 && isLoadingMessages
        ? 'Syncing circle...'
        : `${members.length} ${members.length === 1 ? 'member' : 'members'} · ${onlineCount} online`;
  } else if (otherMember) {
    if (otherMember.status_text) {
      subtitle = otherMember.status_text;
    } else {
      subtitle = otherMember.is_online ? 'Active now' : 'Offline';
    }
  }

  const directPalette = otherMember
    ? getMemberAvatarPalette(otherMember.avatar_color || otherMember.id || otherMember.display_name)
    : null;

  // First unread message id for divider
  const firstUnreadMsgId =
    lastReadTime > 0
      ? messages.find(
          (m) =>
            new Date(m.created_at).getTime() > lastReadTime &&
            m.sender_id !== currentMember.id
        )?.id
      : null;

  return (
    <main
      aria-label="Chat conversation view"
      className="flex-1 flex flex-col h-full bg-[#FAF8F5] relative overflow-hidden min-w-0"
    >
      {/* Unified Connection Status Banner (ONLY shown when reconnecting or offline; z-index below modals) */}
      {connectionState === 'reconnecting' && (
        <div
          role="status"
          className="bg-[#FEF3C7] border-b border-[#FDE68A] text-[#92400E] px-4 py-1.5 text-xs font-medium flex items-center justify-center gap-2 z-20 shrink-0"
        >
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#D97706] shrink-0" />
          <span>Reconnecting to circle...</span>
        </div>
      )}
      {connectionState === 'offline' && (
        <div
          role="status"
          className="bg-amber-50 border-b border-amber-200 text-amber-800 px-4 py-1.5 text-xs font-medium flex items-center justify-center gap-2 z-20 shrink-0"
        >
          <WifiOff className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          <span>Offline — Viewing cached messages. New messages will send when back online.</span>
        </div>
      )}

      {/* Top Header Bar */}
      <header className="px-3 sm:px-4 md:px-6 py-2.5 sm:py-3.5 border-b border-[#EAE5E0] flex items-center justify-between gap-3 bg-[#FAF8F5]/95 backdrop-blur-xs z-20 shrink-0 safe-area-top">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {onBackToSidebar && (
            <button
              type="button"
              onClick={onBackToSidebar}
              aria-label="Back to conversations list"
              className="md:hidden min-w-[40px] min-h-[40px] flex items-center justify-center text-[#827D8B] hover:text-[#24212B] hover:bg-[#F0ECFF] rounded-xl transition-colors cursor-pointer shrink-0 -ml-1"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          {/* Conversation Avatar */}
          {conversation.type === 'direct' && otherMember ? (
            <button
              type="button"
              onClick={() => onOpenFriendProfile?.(otherMember)}
              className="relative shrink-0 cursor-pointer"
              title={`View ${otherMember.display_name}'s profile`}
              aria-label={`View ${otherMember.display_name}'s profile`}
            >
              {otherMember.avatar_url ? (
                <img
                  src={otherMember.avatar_url}
                  alt={otherMember.display_name}
                  className="w-8 h-8 rounded-xl object-cover border shadow-2xs"
                />
              ) : (
                <div
                  className="w-8 h-8 rounded-xl text-xs font-semibold flex items-center justify-center uppercase border shadow-2xs"
                  style={{
                    backgroundColor: directPalette?.bg,
                    color: directPalette?.text,
                    borderColor: directPalette?.border
                  }}
                >
                  {otherMember.display_name.charAt(0)}
                </div>
              )}
              {otherMember.is_online && (
                <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white" />
              )}
            </button>
          ) : (
            <div className="w-8 h-8 rounded-xl bg-[#EDE9FE] border border-[#DDD6FE] text-[#8B7CF6] flex items-center justify-center shrink-0 shadow-2xs">
              <Users className="w-4 h-4" />
            </div>
          )}

          <div
            className={`min-w-0 ${otherMember ? 'cursor-pointer' : ''}`}
            onClick={() => otherMember && onOpenFriendProfile?.(otherMember)}
          >
            <div className="flex items-center gap-1.5 flex-wrap">
              <h2 className="text-sm font-bold text-[#24212B] tracking-tight truncate flex items-center gap-1.5">
                <span>{conversation.title}</span>
                {otherMember?.nickname && (
                  <span className="text-[11px] font-normal text-[#827D8B] hidden sm:inline">
                    @{otherMember.nickname}
                  </span>
                )}
              </h2>
              {conversation.type === 'group' ? (
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#EDE9FE] text-[#6D28D9] border border-[#DDD6FE] shrink-0">
                  The Collective
                </span>
              ) : (
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#E0F2FE] text-[#0369A1] border border-[#BAE6FD] shrink-0">
                  Personal Chat
                </span>
              )}
            </div>
            <p className="text-[11px] text-[#827D8B] truncate mt-0.5">{subtitle}</p>
          </div>
        </div>

        {/* Top Bar Actions (Download/Install button lives only in Sidebar) */}
        <div className="flex items-center gap-1.5 shrink-0">
          {showSearch ? (
            <div className="flex items-center gap-1.5 border border-[#8B7CF6] rounded-xl px-2.5 py-1 bg-white shadow-2xs">
              <Search className="w-3.5 h-3.5 text-[#827D8B]" />
              <input
                type="text"
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') handleCloseSearch();
                }}
                aria-label="Search messages"
                placeholder="Search..."
                className="w-28 sm:w-44 text-xs text-[#24212B] focus:outline-none placeholder-[#A39E98]"
              />
              <button
                type="button"
                onClick={handleCloseSearch}
                aria-label="Close search"
                className="p-1 text-[#827D8B] hover:text-[#24212B] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleOpenSearch}
              title="Search conversation"
              aria-label="Search messages in conversation"
              className="min-w-[36px] min-h-[36px] flex items-center justify-center text-[#827D8B] hover:text-[#8B7CF6] hover:bg-[#F0ECFF] rounded-xl transition-colors cursor-pointer"
            >
              <Search className="w-4 h-4" />
            </button>
          )}

          {otherMember && (
            <button
              type="button"
              onClick={() => onOpenFriendProfile?.(otherMember)}
              title="View profile"
              aria-label="View friend profile"
              className="min-w-[36px] min-h-[36px] flex items-center justify-center text-[#827D8B] hover:text-[#8B7CF6] hover:bg-[#F0ECFF] rounded-xl transition-colors cursor-pointer"
            >
              <User className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Message Feed */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        data-testid="message-feed"
        className="flex-1 overflow-y-auto overscroll-y-contain [webkit-overflow-scrolling:touch] pt-3 sm:pt-4 pb-6 space-y-3 sm:space-y-4 min-h-0"
      >
        {/* Load older messages button */}
        {hasMore && !searchQuery.trim() && (
          <div className="text-center py-2">
            <button
              type="button"
              onClick={onLoadMore}
              className="px-3.5 py-1.5 text-xs font-semibold text-[#827D8B] hover:text-[#24212B] border border-[#EAE5E0] bg-white hover:bg-[#F4F0EA] rounded-full transition-colors cursor-pointer shadow-2xs"
            >
              Load earlier messages
            </button>
          </div>
        )}

        {/* Skeleton Loaders during initial hydration (prevents empty-state flash) */}
        {isLoadingMessages && messageGroups.length === 0 && !searchQuery.trim() ? (
          <div className="max-w-4xl mx-auto w-full px-4 md:px-6 space-y-5 py-4" aria-label="Loading messages">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-start gap-3 animate-pulse">
                <div className="w-8 h-8 rounded-xl bg-[#EAE5E0] shrink-0" />
                <div className="space-y-2 flex-1 max-w-md">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-20 bg-[#EAE5E0] rounded-md" />
                    <div className="h-2.5 w-10 bg-[#EAE5E0]/70 rounded-md" />
                  </div>
                  <div
                    className="h-9 bg-white border border-[#EAE5E0] rounded-2xl"
                    style={{ width: `${55 + (i % 3) * 18}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        ) : messageGroups.length > 0 ? (
          <div className="max-w-4xl mx-auto w-full">
            {messageGroups.map((group, groupIdx) => {
              const firstMsg = group.messages[0];
              const prevGroup = groupIdx > 0 ? messageGroups[groupIdx - 1] : null;
              const showDateDivider = !prevGroup || prevGroup.dateKey !== group.dateKey;

              return (
                <div key={`group-${groupIdx}-${group.dateKey}-${group.senderId}`}>
                  {/* Date Divider */}
                  {showDateDivider && (
                    <div className="flex items-center justify-center my-4 sm:my-5">
                      <span className="text-[10px] font-semibold text-[#827D8B] uppercase tracking-widest bg-[#F4F0EA] border border-[#EAE5E0] px-3 py-1 rounded-full shadow-2xs">
                        {formatDateDivider(firstMsg.created_at)}
                      </span>
                    </div>
                  )}

                  {/* Group Messages */}
                  <div className="space-y-0.5">
                    {group.messages.map((msg, msgIdx) => {
                      const isUnreadStart = firstUnreadMsgId === msg.id;
                      return (
                        <React.Fragment key={msg.id}>
                          {/* Unread marker divider */}
                          {isUnreadStart && (
                            <div className="flex items-center justify-center my-3.5">
                              <div className="h-px bg-[#8B7CF6]/40 flex-1 max-w-[100px]" />
                              <span className="mx-2 text-[10px] font-bold text-[#8B7CF6] uppercase tracking-wider bg-[#F0ECFF] px-3 py-0.5 rounded-full border border-[#DDD6FE] shadow-2xs">
                                New messages
                              </span>
                              <div className="h-px bg-[#8B7CF6]/40 flex-1 max-w-[100px]" />
                            </div>
                          )}

                          <MessageItem
                            message={msg}
                            currentMember={currentMember}
                            isFirstInGroup={msgIdx === 0}
                            onReply={(targetMsg) => setReplyingTo(targetMsg)}
                            onEdit={onEditMessage}
                            onDelete={(id) => setPendingDeleteMsgId(id)}
                            onToggleReaction={onToggleReaction}
                            onOpenAttachment={onOpenAttachment}
                            onScrollToMessage={handleScrollToMessage}
                            onForward={onForwardMessage}
                            onOpenFriendProfile={(mId) => {
                              const found = members.find((m) => m.id === mId);
                              if (found) onOpenFriendProfile?.(found);
                            }}
                            onRetry={onRetryMessage}
                          />
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="h-64 sm:h-72 flex flex-col items-center justify-center text-center px-4">
            <div
              className={`w-10 h-10 rounded-2xl flex items-center justify-center mb-3 shadow-xs border ${
                conversation.type === 'group'
                  ? 'bg-[#F0ECFF] border-[#DDD6FE] text-[#8B7CF6]'
                  : 'bg-[#E0F2FE] border-[#BAE6FD] text-[#0284C7]'
              }`}
            >
              {conversation.type === 'group' ? (
                <Users className="w-5 h-5" />
              ) : (
                <User className="w-5 h-5" />
              )}
            </div>
            <h3 className="text-sm font-semibold text-[#24212B] mb-1">
              {searchQuery
                ? 'No messages found'
                : conversation.type === 'group'
                ? 'The Collective is quiet'
                : `Say hello to ${otherMember?.display_name || conversation.title}`}
            </h3>
            <p className="text-xs text-[#827D8B] max-w-sm leading-relaxed">
              {searchQuery
                ? 'Try searching with different keywords.'
                : conversation.type === 'group'
                ? 'This is the shared room for all circle friends. Share an update, post a photo, or start a group chat.'
                : 'This is a private, direct conversation between you and this friend.'}
            </p>
          </div>
        )}

        {/* Bottom sentinel with extra clearance so bottom reaction bar is always visible */}
        <div ref={messagesEndRef} className="h-3 shrink-0" />
      </div>

      {/* Floating Jump to Bottom Button */}
      {isScrolledUp && !searchQuery.trim() && (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          aria-label="Jump to bottom"
          className="absolute bottom-24 sm:bottom-28 right-4 sm:right-6 z-20 px-3.5 py-1.5 bg-[#8B7CF6] text-white text-xs font-semibold rounded-full shadow-[0_4px_16px_rgba(139,124,246,0.35)] flex items-center gap-1.5 hover:bg-[#7868E8] transition-all cursor-pointer animate-in fade-in zoom-in-95 duration-150"
        >
          <span>{hasNewUnseen ? 'New messages' : 'Jump to bottom'}</span>
          <ArrowDown className="w-3.5 h-3.5" />
        </button>
      )}

      {/* Live Typing Indicator above Composer */}
      {activeTypers.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="px-4 md:px-6 py-1.5 bg-[#FAF8F5] text-xs text-[#6D28D9] font-medium shrink-0 flex items-center gap-2"
        >
          <span className="inline-flex items-center gap-0.5" aria-hidden="true">
            <span className="w-1.5 h-1.5 rounded-full bg-[#8B7CF6] animate-bounce [animation-delay:-0.3s]" />
            <span className="w-1.5 h-1.5 rounded-full bg-[#8B7CF6] animate-bounce [animation-delay:-0.15s]" />
            <span className="w-1.5 h-1.5 rounded-full bg-[#8B7CF6] animate-bounce" />
          </span>
          <span className="italic">
            {activeTypers.length === 1
              ? `${activeTypers[0]} is typing...`
              : activeTypers.length === 2
              ? `${activeTypers[0]} and ${activeTypers[1]} are typing...`
              : `${activeTypers[0]}, ${activeTypers[1]} and others are typing...`}
          </span>
        </div>
      )}

      {/* Message Composer */}
      <MessageComposer
        conversationId={conversation.id}
        onSendMessage={onSendMessage}
        replyingTo={replyingTo}
        onCancelReply={() => setReplyingTo(null)}
        onTyping={onTyping}
        draft={draft}
        onDraftChange={onDraftChange}
        isKeyboardOpen={isKeyboardOpen}
      />

      {/* Confirmation Modal for message deletion */}
      <ConfirmDeleteModal
        isOpen={Boolean(pendingDeleteMsgId)}
        onClose={() => setPendingDeleteMsgId(null)}
        onConfirm={() => {
          if (pendingDeleteMsgId) {
            onDeleteMessage(pendingDeleteMsgId);
            setPendingDeleteMsgId(null);
          }
        }}
      />
    </main>
  );
};
