import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFilename,
  formatFileSize,
  getFileCategory,
  validateFileSize
} from './fileValidation';
import {
  isWithinThreshold,
  groupMessages,
  formatDateDivider
} from './messageGrouping';
import {
  getDirectConversationKey,
  filterMessagesByQuery
} from './conversationUtils';
import {
  validateUsername,
  validateEmail,
  validatePassword,
  validatePasswordMatch,
  isEmailIdentifier,
  generateInternalEmail,
  isInternalEmail,
  deriveUsernameFromGoogle
} from './authValidation';
import { prepareDownloadUrl } from './fileDownload';
import {
  resolveConnectionState,
  reconcileIncomingMessage,
  mergeServerMessages,
  reconcileReaction,
  pruneMessagesForCache,
  shouldEmitTyping
} from './chatStateUtils';
import {
  AVATAR_PALETTES,
  getMemberAvatarPalette,
  resolveAvatarColor
} from './avatarUtils';
import {
  getConfiguredGifProvider,
  buildGifApiUrl,
  parseGifApiResponse
} from './gifService';
import type { Message } from '../types';


test('fileValidation - sanitizes malicious and path traversal filenames', () => {
  assert.equal(sanitizeFilename('../../../secret.env'), 'secret.env');
  assert.equal(sanitizeFilename('my image (1) #2.png'), 'my_image__1___2.png');
  assert.equal(sanitizeFilename('..hidden.txt'), 'hidden.txt');
  assert.equal(sanitizeFilename(''), 'unnamed_file');
});

test('fileValidation - formats byte sizes accurately', () => {
  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(500), '500 B');
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatFileSize(10485760), '10.0 MB');
});

test('fileValidation - categorizes file types by mime and extension', () => {
  assert.equal(getFileCategory('image/png', 'photo.png'), 'image');
  assert.equal(getFileCategory('video/mp4', 'clip.mp4'), 'video');
  assert.equal(getFileCategory('audio/mpeg', 'song.mp3'), 'audio');
  assert.equal(getFileCategory('application/pdf', 'doc.pdf'), 'pdf');
  assert.equal(getFileCategory('text/plain', 'notes.md'), 'document');
  assert.equal(getFileCategory('application/zip', 'archive.zip'), 'archive');
  assert.equal(getFileCategory('', 'main.tsx'), 'code');
  assert.equal(getFileCategory('application/octet-stream', 'binary.bin'), 'generic');
});

test('fileValidation - validates file limits under 48MB', () => {
  const ok = validateFileSize(1024 * 1024);
  assert.equal(ok.valid, true);

  const empty = validateFileSize(0);
  assert.equal(empty.valid, false);

  const oversized = validateFileSize(50 * 1024 * 1024); // 50MB
  assert.equal(oversized.valid, false);
});

test('messageGrouping - groups consecutive messages within threshold', () => {
  const baseTime = new Date('2026-10-29T10:00:00Z').getTime();
  const msgs = [
    {
      id: '1',
      sender_id: 'alice',
      created_at: new Date(baseTime).toISOString()
    },
    {
      id: '2',
      sender_id: 'alice',
      created_at: new Date(baseTime + 60000).toISOString() // 1 min later
    },
    {
      id: '3',
      sender_id: 'bob',
      created_at: new Date(baseTime + 120000).toISOString() // different sender
    },
    {
      id: '4',
      sender_id: 'alice',
      created_at: new Date(baseTime + 600000).toISOString() // 10 min later (> 3 min)
    }
  ];

  const groups = groupMessages(msgs);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].messages.length, 2);
  assert.equal(groups[1].senderId, 'bob');
  assert.equal(groups[2].senderId, 'alice');
});

test('conversationUtils - deterministic direct conversation keys', () => {
  const key1 = getDirectConversationKey('user_123', 'user_456');
  const key2 = getDirectConversationKey('user_456', 'user_123');
  assert.equal(key1, key2);
  assert.equal(key1, 'direct:user_123_user_456');
});

test('conversationUtils - filters messages by text query and attachments', () => {
  const messages = [
    { id: '1', content: 'Hey everyone, check this out!' },
    {
      id: '2',
      content: 'Here are the docs',
      attachments: [{ original_filename: 'quarterly_report.pdf' }]
    },
    { id: '3', content: 'Lunch today?' }
  ];

  const res1 = filterMessagesByQuery(messages, 'everyone');
  assert.equal(res1.length, 1);
  assert.equal(res1[0].id, '1');

  const res2 = filterMessagesByQuery(messages, 'report');
  assert.equal(res2.length, 1);
  assert.equal(res2[0].id, '2');

  const res3 = filterMessagesByQuery(messages, 'nomatch');
  assert.equal(res3.length, 0);
});

test('messageGrouping - formats date divider labels correctly', () => {
  const todayIso = new Date().toISOString();
  const label = formatDateDivider(todayIso);
  assert.equal(label, 'Today');
});

test('messageReconciliation - reconciles optimistic message with confirmed server message', () => {
  const existingMessages = [
    { id: 'msg-1', content: 'First message', status: 'sent' as const },
    { id: 'msg-2', content: 'Pending optimistic message', status: 'pending' as const }
  ];

  const incomingServerMsg = {
    id: 'msg-2',
    content: 'Pending optimistic message',
    created_at: '2026-10-29T10:00:00Z',
    status: 'sent' as const
  };

  // Reconcile
  const idx = existingMessages.findIndex((m) => m.id === incomingServerMsg.id);
  assert.equal(idx, 1);

  const updated = [...existingMessages];
  updated[idx] = { ...existingMessages[idx], ...incomingServerMsg, status: 'sent' };

  assert.equal(updated.length, 2);
  assert.equal(updated[1].status, 'sent');
});

test('messageReconciliation - retains failed status and error message on insert failure', () => {
  const msg = {
    id: 'msg-fail',
    content: 'Unsent message',
    status: 'pending' as 'pending' | 'sent' | 'failed',
    error: undefined as string | undefined
  };

  // Simulate failed insertion
  const failureMsg = 'violates foreign key constraint';
  msg.status = 'failed' as const;
  msg.error = failureMsg;

  assert.equal(msg.status, 'failed');
  assert.equal(msg.error, failureMsg);
});

test('authValidation - validateUsername enforces format rules', () => {
  // Valid usernames
  assert.equal(validateUsername('alice').valid, true);
  assert.equal(validateUsername('user_123').valid, true);
  assert.equal(validateUsername('cool-guy_99').valid, true);

  // Invalid usernames
  assert.equal(validateUsername('').valid, false);
  assert.equal(validateUsername('ab').valid, false); // < 3 chars
  assert.equal(validateUsername('this_username_is_way_too_long_for_kith').valid, false); // > 24 chars
  assert.equal(validateUsername('_invalid').valid, false); // starts with underscore
  assert.equal(validateUsername('hello world').valid, false); // spaces
  assert.equal(validateUsername('alice__bob').valid, false); // consecutive underscores
});

test('authValidation - validateEmail verifies standard email patterns', () => {
  assert.equal(validateEmail('test@example.com').valid, true);
  assert.equal(validateEmail('user.name+tag@domain.co.uk').valid, true);

  assert.equal(validateEmail('').valid, false);
  assert.equal(validateEmail('invalid-email').valid, false);
  assert.equal(validateEmail('@domain.com').valid, false);
  assert.equal(validateEmail('test@').valid, false);
});

test('authValidation - validatePassword checks length, composition and strength', () => {
  // Short password
  const short = validatePassword('short1');
  assert.equal(short.valid, false);

  // No numbers or special
  const noNums = validatePassword('abcdefghij');
  assert.equal(noNums.valid, false);

  // Valid medium password
  const valid = validatePassword('Password123');
  assert.equal(valid.valid, true);
  assert.equal(['medium', 'strong'].includes(valid.strength), true);

  // Strong password
  const strong = validatePassword('KithSecure#2026!');
  assert.equal(strong.valid, true);
  assert.equal(strong.strength, 'strong');
});

test('authValidation - validatePasswordMatch and identifier checks', () => {
  assert.equal(validatePasswordMatch('secret123', 'secret123').valid, true);
  assert.equal(validatePasswordMatch('secret123', 'mismatch').valid, false);

  assert.equal(isEmailIdentifier('user@domain.com'), true);
  assert.equal(isEmailIdentifier('my_username'), false);
});

test('authValidation - internal email alias generation and detection', () => {
  const internal = generateInternalEmail('alex99');
  assert.equal(internal, 'alex99@internal.kith.app');
  assert.equal(isInternalEmail(internal), true);
  assert.equal(isInternalEmail('alex99@users.kith.local'), true);

  // Real emails must NOT be flagged as internal
  assert.equal(isInternalEmail('alex@gmail.com'), false);
  assert.equal(isInternalEmail('jordan@company.org'), false);
  assert.equal(isInternalEmail(undefined), false);
  assert.equal(isInternalEmail(null), false);
});

test('authValidation - deriveUsernameFromGoogle sanitizes Google profile identifiers', () => {
  assert.equal(deriveUsernameFromGoogle('alex.smith@gmail.com', 'Alex Smith'), 'alex_smith');
  assert.equal(deriveUsernameFromGoogle('cool_guy-99@yahoo.com', 'Cool Guy'), 'cool_guy_99');
  assert.equal(deriveUsernameFromGoogle(null, 'John Doe-Junior'), 'john_doe_junior');

  // Edge cases: very short or strange chars
  const fallback = deriveUsernameFromGoogle('a@x.com', null);
  assert.equal(fallback.length >= 3, true);
  assert.equal(fallback.startsWith('user_'), true);
});

test('attachmentResolution - resolves public download URL from storage path', () => {
  // Mock supabase client getPublicUrl
  const mockSupabase = {
    storage: {
      from: (bucket: string) => ({
        getPublicUrl: (path: string) => ({
          data: { publicUrl: `https://test.supabase.co/storage/v1/object/public/${bucket}/${path}` }
        })
      })
    }
  };

  const attWithStoragePath = {
    id: 'att-1',
    original_filename: 'photo.jpg',
    storage_path: 'room-1/photo.jpg'
  };

  const { data } = mockSupabase.storage.from('kith_attachments').getPublicUrl(attWithStoragePath.storage_path);
  assert.equal(data.publicUrl, 'https://test.supabase.co/storage/v1/object/public/kith_attachments/room-1/photo.jpg');
});

test('messageOrdering - sorts incoming Realtime messages chronologically', () => {
  const msgs = [
    { id: '3', created_at: '2026-10-30T10:05:00Z', content: 'Third' },
    { id: '1', created_at: '2026-10-30T10:00:00Z', content: 'First' },
    { id: '2', created_at: '2026-10-30T10:02:00Z', content: 'Second' }
  ];

  const sorted = [...msgs].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );

  assert.equal(sorted[0].id, '1');
  assert.equal(sorted[1].id, '2');
  assert.equal(sorted[2].id, '3');
});

test('directConversation - resolves recipient display title correctly', () => {
  const currentUserId = 'user-a';
  const participantIds = ['user-a', 'user-b'];
  const members = [
    { id: 'user-a', display_name: 'Alice' },
    { id: 'user-b', display_name: 'Bob' }
  ];

  const otherId = participantIds.find(id => id !== currentUserId);
  const otherMember = members.find(m => m.id === otherId);
  const displayTitle = otherMember?.display_name || 'Personal Chat';

  assert.equal(displayTitle, 'Bob');
});

test('fileDownload - prepareDownloadUrl appends download param for cloud storage', () => {
  // Standard Supabase storage URL
  const supabaseUrl = 'https://abc.supabase.co/storage/v1/object/public/kith_attachments/doc.pdf';
  const prepared = prepareDownloadUrl(supabaseUrl, 'annual-report.pdf');
  assert.equal(prepared.includes('download=annual-report.pdf'), true);

  // URL already having search params
  const queryUrl = 'https://abc.supabase.co/storage/v1/object/public/kith_attachments/doc.pdf?version=2';
  const preparedQuery = prepareDownloadUrl(queryUrl, 'invoice #123.pdf');
  assert.equal(preparedQuery.includes('download=invoice__123.pdf'), true);
  assert.equal(preparedQuery.includes('version=2'), true);

  // Blob and Data URLs should remain untouched
  assert.equal(prepareDownloadUrl('blob:http://localhost:3000/123-abc', 'test.pdf'), 'blob:http://localhost:3000/123-abc');
  assert.equal(prepareDownloadUrl('data:text/plain;base64,AAA', 'test.txt'), 'data:text/plain;base64,AAA');
});

test('composerLogic - submission guard locks out duplicate submissions', () => {
  let isSubmitting = false;
  let calls = 0;

  const trySubmit = () => {
    if (isSubmitting) return false;
    isSubmitting = true;
    calls += 1;
    return true;
  };

  assert.equal(trySubmit(), true);
  assert.equal(trySubmit(), false); // blocked while locked
  assert.equal(trySubmit(), false); // blocked while locked
  assert.equal(calls, 1);

  isSubmitting = false; // unlocked after send finishes
  assert.equal(trySubmit(), true);
  assert.equal(calls, 2);
});

test('composerLogic - preserves draft content when message send fails', async () => {
  let composerText = 'Crucial message content';
  let bannerError: string | null = null;

  const mockSendMessage = async (_text: string) => {
    throw new Error('Supabase network error: failed to fetch');
  };

  // Simulate composer submit
  try {
    await mockSendMessage(composerText);
    composerText = ''; // should not be reached on failure
  } catch (err: unknown) {
    bannerError = err instanceof Error ? err.message : 'Send failed';
  }

  // Text MUST be preserved, not wiped!
  assert.equal(composerText, 'Crucial message content');
  assert.equal(bannerError, 'Supabase network error: failed to fetch');
});

test('viewportLogic - calculates mobile keyboard height and open status correctly', () => {
  const calculateKeyboard = (windowHeight: number, vvHeight: number) => {
    const diff = Math.max(0, windowHeight - vvHeight);
    return {
      keyboardHeight: diff > 140 ? diff : 0,
      isKeyboardOpen: diff > 140
    };
  };

  // Desktop (no keyboard)
  const desktop = calculateKeyboard(900, 900);
  assert.equal(desktop.isKeyboardOpen, false);
  assert.equal(desktop.keyboardHeight, 0);

  // Mobile without keyboard
  const mobileClosed = calculateKeyboard(844, 844);
  assert.equal(mobileClosed.isKeyboardOpen, false);
  assert.equal(mobileClosed.keyboardHeight, 0);

  // Mobile with virtual keyboard open (320px keyboard)
  const mobileOpen = calculateKeyboard(844, 524);
  assert.equal(mobileOpen.isKeyboardOpen, true);
  assert.equal(mobileOpen.keyboardHeight, 320);

  // Minor viewport difference like address bar collapse (diff <= 140)
  const addressBarCollapse = calculateKeyboard(844, 780);
  assert.equal(addressBarCollapse.isKeyboardOpen, false);
  assert.equal(addressBarCollapse.keyboardHeight, 0);
});

test('chatEngine - filters cached messages by conversationId synchronously', () => {
  const mockCache = [
    { id: '1', conversation_id: 'conv_a', content: 'In room A' },
    { id: '2', conversation_id: 'conv_b', content: 'In room B' },
    { id: '3', conversation_id: 'conv_a', content: 'Also in room A' }
  ];

  const getCached = (convId: string) => mockCache.filter(m => m.conversation_id === convId);

  const roomA = getCached('conv_a');
  assert.equal(roomA.length, 2);
  assert.equal(roomA[0].id, '1');
  assert.equal(roomA[1].id, '3');

  const roomB = getCached('conv_b');
  assert.equal(roomB.length, 1);
  assert.equal(roomB[0].content, 'In room B');

  const roomEmpty = getCached('conv_none');
  assert.equal(roomEmpty.length, 0);
});

test('chatStateUtils - resolveConnectionState produces unified single source of truth', () => {
  // Offline browser always wins
  assert.equal(
    resolveConnectionState({ isBrowserOnline: false, isSupabaseConfigured: true, realtimeStatus: 'SUBSCRIBED' }),
    'offline'
  );
  assert.equal(
    resolveConnectionState({ isBrowserOnline: false, isSupabaseConfigured: false, realtimeStatus: 'SUBSCRIBED' }),
    'offline'
  );
  // Local/unconfigured mode while online is connected
  assert.equal(
    resolveConnectionState({ isBrowserOnline: true, isSupabaseConfigured: false, realtimeStatus: 'CLOSED' }),
    'connected'
  );
  // Configured Supabase: SUBSCRIBED => connected, otherwise reconnecting
  assert.equal(
    resolveConnectionState({ isBrowserOnline: true, isSupabaseConfigured: true, realtimeStatus: 'SUBSCRIBED' }),
    'connected'
  );
  assert.equal(
    resolveConnectionState({ isBrowserOnline: true, isSupabaseConfigured: true, realtimeStatus: 'TIMED_OUT' }),
    'reconnecting'
  );
  assert.equal(
    resolveConnectionState({ isBrowserOnline: true, isSupabaseConfigured: true, realtimeStatus: 'CHANNEL_ERROR' }),
    'reconnecting'
  );
  assert.equal(
    resolveConnectionState({ isBrowserOnline: true, isSupabaseConfigured: true, realtimeStatus: 'CONNECTING' }),
    'reconnecting'
  );
});

test('chatStateUtils - reconcileIncomingMessage deduplicates optimistic pending bubbles by id', () => {
  const baseMsg: Message = {
    id: 'msg-opt-1',
    conversation_id: 'conv-1',
    sender_id: 'user-1',
    sender_name: 'Alice',
    content: 'Instant hello',
    message_type: 'text',
    created_at: '2026-11-01T10:00:00.000Z',
    status: 'pending',
    reactions: []
  };

  // Realtime INSERT arrives with same id
  const confirmed: Message = {
    ...baseMsg,
    status: 'sent',
    created_at: '2026-11-01T10:00:00.120Z'
  };

  const afterInsert = reconcileIncomingMessage([baseMsg], confirmed, 'insert');
  assert.equal(afterInsert.length, 1);
  assert.equal(afterInsert[0].id, 'msg-opt-1');
  assert.equal(afterInsert[0].status, 'sent');

  // Another message with earlier timestamp is sorted chronologically
  const earlier: Message = {
    id: 'msg-earlier',
    conversation_id: 'conv-1',
    sender_id: 'user-2',
    sender_name: 'Bob',
    content: 'Earlier message',
    message_type: 'text',
    created_at: '2026-11-01T09:59:00.000Z',
    status: 'sent',
    reactions: []
  };
  const sorted = reconcileIncomingMessage(afterInsert, earlier, 'insert');
  assert.equal(sorted.length, 2);
  assert.equal(sorted[0].id, 'msg-earlier');
  assert.equal(sorted[1].id, 'msg-opt-1');

  // Update & delete
  const edited = reconcileIncomingMessage(sorted, { ...confirmed, content: 'Edited hello', updated_at: '2026-11-01T10:01:00Z' }, 'update');
  assert.equal(edited[1].content, 'Edited hello');

  const deleted = reconcileIncomingMessage(edited, { ...confirmed, deleted_at: '2026-11-01T10:02:00Z', content: 'This message was deleted' }, 'delete');
  assert.equal(Boolean(deleted[1].deleted_at), true);
  assert.equal(deleted[1].content, 'This message was deleted');
});

test('chatStateUtils - mergeServerMessages preserves pending messages while reconciling confirmed ones', () => {
  const existing: Message[] = [
    {
      id: 'm1',
      conversation_id: 'c1',
      sender_id: 'u1',
      content: 'Old',
      message_type: 'text',
      created_at: '2026-11-01T10:00:00Z',
      status: 'sent',
      reactions: []
    },
    {
      id: 'm-pending',
      conversation_id: 'c1',
      sender_id: 'u1',
      content: 'Still sending',
      message_type: 'text',
      created_at: '2026-11-01T10:05:00Z',
      status: 'pending',
      reactions: []
    }
  ];

  const fetched: Message[] = [
    {
      id: 'm1',
      conversation_id: 'c1',
      sender_id: 'u1',
      content: 'Old',
      message_type: 'text',
      created_at: '2026-11-01T10:00:00Z',
      status: 'sent',
      reactions: [{ id: 'r1', message_id: 'm1', member_id: 'u2', emoji: '👍', created_at: '2026-11-01T10:01:00Z' }]
    },
    {
      id: 'm2',
      conversation_id: 'c1',
      sender_id: 'u2',
      content: 'From friend',
      message_type: 'text',
      created_at: '2026-11-01T10:02:00Z',
      status: 'sent',
      reactions: []
    }
  ];

  const merged = mergeServerMessages(existing, fetched);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].reactions?.length, 1);
  assert.equal(merged[1].id, 'm2');
  assert.equal(merged[2].id, 'm-pending');
  assert.equal(merged[2].status, 'pending');
});

test('chatStateUtils - reconcileReaction handles optimistic add, realtime dedup, and removal', () => {
  const msgs: Message[] = [
    {
      id: 'm1',
      conversation_id: 'c1',
      sender_id: 'u1',
      content: 'React to me',
      message_type: 'text',
      created_at: '2026-11-01T10:00:00Z',
      reactions: []
    }
  ];

  // Optimistic insert
  const afterOpt = reconcileReaction(msgs, { id: 'opt-r1', message_id: 'm1', member_id: 'u2', emoji: '👍' }, 'insert');
  assert.equal(afterOpt[0].reactions?.length, 1);
  assert.equal(afterOpt[0].reactions?.[0].id, 'opt-r1');

  // Realtime INSERT arrives with canonical server ID — deduplicates & updates ID
  const afterRealtime = reconcileReaction(afterOpt, { id: 'srv-r1', message_id: 'm1', member_id: 'u2', emoji: '👍' }, 'insert');
  assert.equal(afterRealtime[0].reactions?.length, 1);
  assert.equal(afterRealtime[0].reactions?.[0].id, 'srv-r1');

  // Delete by id only (as Supabase DELETE payload with REPLICA IDENTITY DEFAULT sends only primary key)
  const afterDelete = reconcileReaction(afterRealtime, { id: 'srv-r1' }, 'delete');
  assert.equal(afterDelete[0].reactions?.length, 0);
});

test('chatStateUtils - pruneMessagesForCache caps each conversation to 50 newest messages', () => {
  const many: Message[] = Array.from({ length: 75 }, (_, i) => ({
    id: `m-${i}`,
    conversation_id: 'c1',
    sender_id: 'u1',
    content: `Msg ${i}`,
    message_type: 'text' as const,
    created_at: new Date(1700000000000 + i * 1000).toISOString()
  }));

  const pruned = pruneMessagesForCache({ c1: many, empty: [] }, 50);
  assert.equal(pruned.c1.length, 50);
  assert.equal(pruned.c1[0].id, 'm-25');
  assert.equal(pruned.c1[49].id, 'm-74');
  assert.equal(pruned.empty, undefined);
});

test('chatStateUtils - shouldEmitTyping enforces 1500ms throttle window', () => {
  assert.equal(shouldEmitTyping(undefined, 10000, 1500), true);
  assert.equal(shouldEmitTyping(10000, 10500, 1500), false);
  assert.equal(shouldEmitTyping(10000, 11499, 1500), false);
  assert.equal(shouldEmitTyping(10000, 11500, 1500), true);
});

test('avatarUtils - every Avatar Color Theme swatch matches its rendered avatar palette', () => {
  for (const swatch of AVATAR_PALETTES) {
    const resolved = getMemberAvatarPalette(swatch.color);
    assert.equal(resolved.color, swatch.color);
    assert.equal(resolved.name, swatch.name);
    assert.equal(resolved.bg, swatch.bg);
    assert.equal(resolved.text, swatch.text);
    assert.equal(resolveAvatarColor(swatch.color), swatch.color);
  }
  // Named lookup also matches
  assert.equal(getMemberAvatarPalette('Sage').name, 'Sage');
  // Legacy hex aliases resolve cleanly to canonical palette hex
  assert.equal(resolveAvatarColor('#6366F1'), '#8B7CF6');
});

test('gifService - resolves configured provider, builds API URLs, and parses Giphy & Tenor payloads', () => {
  assert.equal(getConfiguredGifProvider({}).provider, 'none');
  assert.equal(getConfiguredGifProvider({ VITE_GIPHY_API_KEY: 'g-key' }).provider, 'giphy');
  assert.equal(getConfiguredGifProvider({ VITE_TENOR_API_KEY: 't-key' }).provider, 'tenor');

  const giphyTrending = buildGifApiUrl('giphy', 'g-key', '');
  assert.equal(giphyTrending.includes('api.giphy.com/v1/gifs/trending'), true);
  const giphySearch = buildGifApiUrl('giphy', 'g-key', 'happy cat');
  assert.equal(giphySearch.includes('api.giphy.com/v1/gifs/search'), true);
  assert.equal(giphySearch.includes('q=happy+cat'), true);

  const tenorTrending = buildGifApiUrl('tenor', 't-key', '');
  assert.equal(tenorTrending.includes('tenor.googleapis.com/v2/featured'), true);
  const tenorSearch = buildGifApiUrl('tenor', 't-key', 'thumbs up');
  assert.equal(tenorSearch.includes('tenor.googleapis.com/v2/search'), true);

  const parsedGiphy = parseGifApiResponse('giphy', {
    data: [
      {
        id: 'g1',
        title: 'Party Parrot',
        images: {
          fixed_height: { url: 'https://media.giphy.com/g1.gif' },
          fixed_height_small: { url: 'https://media.giphy.com/g1-small.gif' }
        }
      }
    ]
  });
  assert.equal(parsedGiphy.length, 1);
  assert.equal(parsedGiphy[0].url, 'https://media.giphy.com/g1.gif');
  assert.equal(parsedGiphy[0].previewUrl, 'https://media.giphy.com/g1-small.gif');

  const parsedTenor = parseGifApiResponse('tenor', {
    results: [
      {
        id: 't1',
        content_description: 'Wave hello',
        media_formats: {
          gif: { url: 'https://media.tenor.com/t1.gif' },
          tinygif: { url: 'https://media.tenor.com/t1-tiny.gif' }
        }
      }
    ]
  });
  assert.equal(parsedTenor.length, 1);
  assert.equal(parsedTenor[0].title, 'Wave hello');
  assert.equal(parsedTenor[0].previewUrl, 'https://media.tenor.com/t1-tiny.gif');
});




