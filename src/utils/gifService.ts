export interface GifItem {
  id: string;
  title: string;
  url: string;
  previewUrl: string;
}

export type GifProvider = 'giphy' | 'tenor' | 'none';

export function getConfiguredGifProvider(env?: Record<string, string | undefined>): {
  provider: GifProvider;
  apiKey: string;
} {
  const source =
    env ??
    (typeof import.meta !== 'undefined'
      ? ((import.meta.env as Record<string, string | undefined>) || {})
      : {});

  const giphyKey = (source.VITE_GIPHY_API_KEY || '').trim();
  if (giphyKey) {
    return { provider: 'giphy', apiKey: giphyKey };
  }

  const tenorKey = (source.VITE_TENOR_API_KEY || '').trim();
  if (tenorKey) {
    return { provider: 'tenor', apiKey: tenorKey };
  }

  return { provider: 'none', apiKey: '' };
}

export function buildGifApiUrl(
  provider: Exclude<GifProvider, 'none'>,
  apiKey: string,
  query: string,
  limit: number = 16
): string {
  const trimmed = query.trim();

  if (provider === 'giphy') {
    const endpoint = trimmed ? 'search' : 'trending';
    const params = new URLSearchParams({
      api_key: apiKey,
      limit: String(limit),
      rating: 'g'
    });
    if (trimmed) params.set('q', trimmed);
    return `https://api.giphy.com/v1/gifs/${endpoint}?${params.toString()}`;
  }

  // Tenor v2 API
  const endpoint = trimmed ? 'search' : 'featured';
  const params = new URLSearchParams({
    key: apiKey,
    limit: String(limit),
    contentfilter: 'medium',
    media_filter: 'gif,tinygif'
  });
  if (trimmed) params.set('q', trimmed);
  return `https://tenor.googleapis.com/v2/${endpoint}?${params.toString()}`;
}

export function parseGifApiResponse(
  provider: Exclude<GifProvider, 'none'>,
  json: any
): GifItem[] {
  if (!json || typeof json !== 'object') return [];

  if (provider === 'giphy') {
    if (!Array.isArray(json.data)) return [];
    return json.data
      .map((item: any): GifItem | null => {
        const url =
          item?.images?.fixed_height?.url ||
          item?.images?.downsized?.url ||
          item?.images?.original?.url;
        const previewUrl =
          item?.images?.fixed_height_small?.url ||
          item?.images?.fixed_width_small?.url ||
          url;
        if (!url) return null;
        return {
          id: String(item.id || url),
          title: String(item.title || 'GIF').trim() || 'GIF',
          url,
          previewUrl
        };
      })
      .filter((x: GifItem | null): x is GifItem => x !== null);
  }

  // Tenor v2 response
  if (!Array.isArray(json.results)) return [];
  return json.results
    .map((item: any): GifItem | null => {
      const url = item?.media_formats?.gif?.url || item?.media_formats?.tinygif?.url;
      const previewUrl = item?.media_formats?.tinygif?.url || url;
      if (!url) return null;
      return {
        id: String(item.id || url),
        title: String(item.content_description || item.title || 'GIF').trim() || 'GIF',
        url,
        previewUrl
      };
    })
    .filter((x: GifItem | null): x is GifItem => x !== null);
}

export async function fetchGifs(
  query: string,
  signal?: AbortSignal
): Promise<{ provider: GifProvider; items: GifItem[]; error?: string }> {
  const { provider, apiKey } = getConfiguredGifProvider();
  if (provider === 'none') {
    return { provider: 'none', items: [] };
  }

  const url = buildGifApiUrl(provider, apiKey, query);
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`GIF service responded with status ${res.status}`);
  }
  const json = await res.json();
  return {
    provider,
    items: parseGifApiResponse(provider, json)
  };
}
