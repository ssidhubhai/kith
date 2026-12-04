import React, { useState, useEffect, useRef } from 'react';
import { Search, X, Smile, Film, Sparkles, AlertCircle } from 'lucide-react';
import {
  GifItem,
  GifProvider,
  getConfiguredGifProvider,
  fetchGifs
} from '../utils/gifService';

interface EmojiGifPickerProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectEmoji: (emoji: string) => void;
  onSelectGif: (gifUrl: string, title: string) => void;
}

const COMMON_EMOJIS = [
  '❤️', '👍', '🔥', '😂', '🎉', '💡', '✨', '🙌',
  '👏', '👀', '🤝', '💯', '🚀', '😍', '🙏', '⚡',
  '☕', '🍕', '🍻', '🎈', '😎', '🤔', '🥳', '😭',
  '👋', '✌️', '💪', '🎯', '🥑', '🌮', '🍷', '🌿',
  '☀️', '🌙', '⭐', '🎨', '📚', '🍿', '🫶', '🫡'
];

export const EmojiGifPicker: React.FC<EmojiGifPickerProps> = ({
  isOpen,
  onClose,
  onSelectEmoji,
  onSelectGif
}) => {
  const [tab, setTab] = useState<'emoji' | 'gif'>('emoji');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [gifError, setGifError] = useState<string | null>(null);
  const [gifResults, setGifResults] = useState<GifItem[]>([]);
  const [provider, setProvider] = useState<GifProvider>(() => getConfiguredGifProvider().provider);
  const popoverRef = useRef<HTMLDivElement>(null);

  // Close on Escape or outside click
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const handleMouseDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        // Ignore clicks on the toggle button itself (it handles toggling)
        const target = e.target as HTMLElement;
        if (target.closest('[aria-label="Add emoji or GIF"]')) return;
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [isOpen, onClose]);

  // Debounced live GIF trending & search via Giphy or Tenor API
  useEffect(() => {
    if (!isOpen || tab !== 'gif') return;

    const configured = getConfiguredGifProvider();
    setProvider(configured.provider);

    if (configured.provider === 'none') {
      setGifResults([]);
      setGifError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const delay = query.trim() ? 350 : 0;

    setLoading(true);
    setGifError(null);

    const timer = setTimeout(async () => {
      try {
        const res = await fetchGifs(query, controller.signal);
        if (!controller.signal.aborted) {
          setProvider(res.provider);
          setGifResults(res.items);
          setLoading(false);
        }
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : 'Unable to load GIFs right now.';
        setGifError(msg);
        setGifResults([]);
        setLoading(false);
      }
    }, delay);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, tab, query]);

  if (!isOpen) return null;

  return (
    <>
      {/* Mobile Backdrop */}
      <div
        className="sm:hidden fixed inset-0 z-40 bg-[#24212B]/40 backdrop-blur-xs"
        onClick={onClose}
      />

      {/* Left-anchored directly above the smiley button on desktop, bottom sheet on mobile */}
      <div
        ref={popoverRef}
        role="dialog"
        aria-modal="true"
        aria-label="Emoji and GIF picker"
        data-testid="emoji-gif-picker"
        className="fixed sm:absolute bottom-0 sm:bottom-full left-0 sm:left-0 right-0 sm:right-auto sm:mb-2 z-50 sm:z-40 w-full sm:w-80 bg-white border border-[#EAE5E0] rounded-t-2xl sm:rounded-2xl shadow-[0_12px_40px_rgba(36,33,43,0.16)] flex flex-col overflow-hidden max-h-[75vh] sm:max-h-96 safe-area-bottom"
      >
        {/* Tab bar */}
        <div className="flex items-center justify-between border-b border-[#EAE5E0] px-4 py-2.5 bg-[#FAF8F5]">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTab('emoji')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
                tab === 'emoji'
                  ? 'bg-[#F0ECFF] text-[#6D28D9] shadow-2xs border border-[#DDD6FE]'
                  : 'text-[#827D8B] hover:text-[#24212B]'
              }`}
            >
              <Smile className="w-3.5 h-3.5" />
              <span>Emoji</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('gif')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
                tab === 'gif'
                  ? 'bg-[#F0ECFF] text-[#6D28D9] shadow-2xs border border-[#DDD6FE]'
                  : 'text-[#827D8B] hover:text-[#24212B]'
              }`}
            >
              <Film className="w-3.5 h-3.5" />
              <span>GIFs</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close picker"
            className="p-1.5 text-[#827D8B] hover:text-[#24212B] hover:bg-[#F4F0EA] rounded-md transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search Input for GIFs */}
        {tab === 'gif' && provider !== 'none' && (
          <div className="p-3 border-b border-[#EAE5E0] bg-[#FAF8F5]/50">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-[#827D8B]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search GIFs"
                placeholder={`Search ${provider === 'giphy' ? 'GIPHY' : 'Tenor'} GIFs...`}
                className="w-full h-8 pl-8 pr-7 text-xs bg-white border border-[#EAE5E0] rounded-lg text-[#24212B] placeholder-[#A39E98] focus:outline-none focus:border-[#8B7CF6]"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear GIF search"
                  className="absolute right-2 top-2 text-[#827D8B] hover:text-[#24212B] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Content Area */}
        <div className="p-3.5 overflow-y-auto max-h-60 sm:max-h-64">
          {tab === 'emoji' ? (
            <div className="grid grid-cols-7 sm:grid-cols-8 gap-1.5">
              {COMMON_EMOJIS.map((emoji, idx) => (
                <button
                  key={`${emoji}-${idx}`}
                  type="button"
                  onClick={() => {
                    onSelectEmoji(emoji);
                    onClose();
                  }}
                  aria-label={`Insert emoji ${emoji}`}
                  className="w-9 h-9 sm:w-8 sm:h-8 flex items-center justify-center text-xl sm:text-lg hover:bg-[#F0ECFF] rounded-lg transition-transform active:scale-115 cursor-pointer"
                >
                  {emoji}
                </button>
              ))}
            </div>
          ) : provider === 'none' ? (
            /* Clean unconfigured API key fallback (no broken hardcoded URLs) */
            <div className="py-5 px-3 text-center space-y-2.5">
              <div className="w-10 h-10 rounded-2xl bg-[#F0ECFF] border border-[#DDD6FE] text-[#8B7CF6] flex items-center justify-center mx-auto">
                <Film className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <p className="text-xs font-semibold text-[#24212B]">GIF search isn&apos;t configured yet</p>
                <p className="text-[11px] text-[#827D8B] leading-relaxed">
                  Add <code className="font-mono text-[10px] px-1 py-0.5 bg-[#F4F0EA] rounded">VITE_GIPHY_API_KEY</code> or{' '}
                  <code className="font-mono text-[10px] px-1 py-0.5 bg-[#F4F0EA] rounded">VITE_TENOR_API_KEY</code> to your environment to browse trending and searchable GIFs.
                </p>
              </div>
            </div>
          ) : loading ? (
            /* Loading Skeletons */
            <div className="grid grid-cols-2 gap-2" aria-label="Loading GIFs">
              {[0, 1, 2, 3, 4, 5].map((n) => (
                <div
                  key={n}
                  className="h-24 sm:h-28 rounded-xl bg-[#F4F0EA] border border-[#EAE5E0] animate-pulse"
                />
              ))}
            </div>
          ) : gifError ? (
            <div className="py-6 px-3 text-center space-y-2">
              <AlertCircle className="w-6 h-6 text-rose-500 mx-auto" />
              <p className="text-xs font-medium text-[#24212B]">Could not load GIFs</p>
              <p className="text-[11px] text-[#827D8B]">{gifError}</p>
            </div>
          ) : gifResults.length > 0 ? (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                {gifResults.map((gif) => (
                  <button
                    key={gif.id}
                    type="button"
                    onClick={() => {
                      onSelectGif(gif.url, gif.title);
                      onClose();
                    }}
                    className="group relative overflow-hidden bg-[#FAF8F5] border border-[#EAE5E0] hover:border-[#8B7CF6] rounded-xl transition-all cursor-pointer shadow-2xs"
                  >
                    <img
                      src={gif.previewUrl}
                      alt={gif.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-24 sm:h-28 object-cover"
                      loading="lazy"
                    />
                    <div className="absolute inset-x-0 bottom-0 bg-black/60 p-1 text-[10px] text-white truncate text-center opacity-0 group-hover:opacity-100 transition-opacity">
                      {gif.title}
                    </div>
                  </button>
                ))}
              </div>
              <div className="flex items-center justify-end gap-1 pt-1 text-[10px] text-[#A39E98]">
                <Sparkles className="w-2.5 h-2.5" />
                <span>Powered by {provider === 'giphy' ? 'GIPHY' : 'Tenor'}</span>
              </div>
            </div>
          ) : (
            <div className="py-8 text-center text-xs text-[#827D8B]">
              No GIFs found for &ldquo;{query}&rdquo;
            </div>
          )}
        </div>
      </div>
    </>
  );
};
