// Plex adapter (GH #32) — the raw plex.tv/Plex-Media-Server HTTP calls that
// src/providers/plex-provider.ts delegates to, the same DELEGATING-wrapper
// split jellyfin-provider.ts uses against jellyfin.ts. Read jellyfin-provider.ts
// next to media-source-provider.ts for what each method here is expected to
// return.
//
// Browser-only (no Tauri branch): confirmed empirically that both a live Plex
// Media Server and plex.tv send permissive, Origin-reflecting CORS headers on
// every endpoint this file touches, so a plain fetch() is sufficient — unlike
// jellyfin.ts's jellyfinRequest, which has to route through Tauri's invoke to
// dodge Jellyfin's stricter CORS posture.
//
// OAuth PIN flow (requestPlexPin/buildPlexAuthUrl/pollPlexPinAuth/
// awaitPlexPinAuth/fetchPlexServers) is live-verified against a real Plex
// account and real servers (2026-08-13) — ported over unchanged.
import type {
  Title,
  Library,
  TitleVersion,
  MediaStreamInfo,
  MediaPlaybackInfo,
} from './providers/media-source-provider.ts';
import { collapseDuplicateVersions, rememberKnownLibraries, isDirectPlaySafe, type LibrarySummary } from './jellyfin';

export { isDirectPlaySafe };

const PLEX_PRODUCT = 'Halcyon Video';
const PLEX_VERSION = '0.1.0';
const PLEX_DEVICE_NAME = 'HTPC';
const PLEX_PLATFORM = 'Web';

const PLEX_CLIENT_ID_KEY = 'plex_client_id';

/** Stable per-install device id — generated once, never regenerated, so Plex
 *  doesn't treat every session as a new device needing re-approval. */
export function plexClientId(): string {
  let id = localStorage.getItem(PLEX_CLIENT_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(PLEX_CLIENT_ID_KEY, id);
  }
  return id;
}

function plexHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Plex-Client-Identifier': plexClientId(),
    'X-Plex-Product': PLEX_PRODUCT,
    'X-Plex-Version': PLEX_VERSION,
    'X-Plex-Device-Name': PLEX_DEVICE_NAME,
    'X-Plex-Platform': PLEX_PLATFORM,
  };
  if (token) headers['X-Plex-Token'] = token;
  return headers;
}

/** Same contract as jellyfin.ts's jellyfinRequest: 60s timeout, throws
 *  `HTTP error <status>: <text>` on a non-2xx so callers can pattern-match
 *  401/403 the same way validateSession does. Returns parsed JSON directly
 *  (no Tauri invoke<string> constraint to work around here). */
async function plexRequest(method: string, url: string, token?: string, body?: string): Promise<any> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(url, {
      method,
      headers: plexHeaders(token),
      body: body || undefined,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP error ${response.status}: ${text}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } catch (e: any) {
    clearTimeout(timeoutId);
    if (e.name === 'AbortError') {
      throw new Error(`Request to ${url} timed out after 60 seconds`);
    }
    throw e;
  }
}

/** Lightweight liveness/auth check for a stored token — same contract as
 *  jellyfin.ts's validateToken: true on a definitive 200, false ONLY on a
 *  definitive 401/403 rejection, throws on anything else (network blip,
 *  timeout, 5xx) so callers never tear down a session over a transient
 *  failure. */
export async function validatePlexToken(url: string, token: string): Promise<boolean> {
  if (!url || !token) return false;
  try {
    await plexRequest('GET', `${url.replace(/\/$/, '')}/library/sections`, token);
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/^HTTP error (401|403):/.test(msg)) return false;
    throw e;
  }
}

// ─── OAuth PIN linking (mirrors authenticateUser in jellyfin.ts: this is
// Plex's login equivalent — a device-code flow instead of username/password,
// since plex.tv accounts have no API-visible password to submit) ───────────
//
// Flow: requestPlexPin() mints a PIN and the link the user opens to approve
// it; pollPlexPinAuth() (called on an interval, or via awaitPlexPinAuth's
// built-in loop) checks whether that approval has landed yet; once it has,
// fetchPlexServers() lists the account's servers so the setup screen can
// offer a pick-a-server list instead of asking the user to type a URL.

const PLEX_TV = 'https://plex.tv';

export interface PlexPinRequest {
  id: number;
  /** Long opaque token embedded in the auth URL/QR — not something a user
   *  types in; confirmed against a live plex.tv PIN (2026-08-13) that this
   *  is a 25-char code, not the short human-readable PIN the old v1 API used. */
  code: string;
  clientIdentifier: string;
  /** Ready-made QR image URL for the auth link — the natural approve-on-your-
   *  phone UX for a 10-foot/TV screen where typing is painful. */
  qr: string;
  /** Seconds from creation until the PIN can no longer be claimed. */
  expiresIn: number;
}

/** Mints a PIN and returns it unclaimed — call buildPlexAuthUrl(pin) for the
 *  link (or pin.qr for a scannable image) to hand the user, then
 *  pollPlexPinAuth(pin)/awaitPlexPinAuth(pin) to find out once they've
 *  approved it. `strong=true` asks for a higher-entropy code — plex.tv still
 *  accepts either, but there's no reason to ask for the weaker one. */
export async function requestPlexPin(): Promise<PlexPinRequest> {
  const json = await plexRequest('POST', `${PLEX_TV}/api/v2/pins?strong=true`);
  return {
    id: json.id,
    code: json.code,
    clientIdentifier: json.clientIdentifier || plexClientId(),
    qr: json.qr,
    expiresIn: typeof json.expiresIn === 'number' ? json.expiresIn : 900,
  };
}

/** The link to open (in a browser, or as a QR code) so the user can approve
 *  the PIN under their Plex account. `forwardUrl`, if given, is where
 *  plex.tv sends the browser after a successful approval. */
export function buildPlexAuthUrl(pin: PlexPinRequest, forwardUrl?: string): string {
  const params = new URLSearchParams({
    clientID: pin.clientIdentifier,
    code: pin.code,
    'context[device][product]': PLEX_PRODUCT,
  });
  if (forwardUrl) params.set('forwardUrl', forwardUrl);
  return `https://app.plex.tv/auth#?${params.toString()}`;
}

/** One check of whether `pin` has been approved yet. Returns the account's
 *  auth token once it has, undefined while still pending. Throws on an
 *  expired/unknown PIN (404) so callers can tell "keep waiting" apart from
 *  "the flow needs to restart". */
export async function pollPlexPinAuth(pin: PlexPinRequest): Promise<string | undefined> {
  try {
    const json = await plexRequest(
      'GET',
      `${PLEX_TV}/api/v2/pins/${pin.id}?X-Plex-Client-Identifier=${encodeURIComponent(pin.clientIdentifier)}`
    );
    return typeof json.authToken === 'string' && json.authToken ? json.authToken : undefined;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/^HTTP error 404:/.test(msg)) throw new Error('Plex PIN expired or invalid — request a new one.');
    throw e;
  }
}

/** Polls pollPlexPinAuth() until it resolves, the PIN's own expiry passes, or
 *  `signal` aborts (e.g. the user backs out of the setup screen). Resolves to
 *  the account's auth token; rejects on timeout, abort, or a poll error. */
export async function awaitPlexPinAuth(
  pin: PlexPinRequest,
  opts?: { intervalMs?: number; signal?: AbortSignal }
): Promise<string> {
  const intervalMs = opts?.intervalMs ?? 2000;
  const deadline = Date.now() + pin.expiresIn * 1000;
  while (true) {
    if (opts?.signal?.aborted) throw new Error('Plex sign-in cancelled.');
    if (Date.now() >= deadline) throw new Error('Plex PIN expired before it was approved.');
    const token = await pollPlexPinAuth(pin);
    if (token) return token;
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, intervalMs);
      opts?.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new Error('Plex sign-in cancelled.'));
      }, { once: true });
    });
  }
}

export interface PlexServerOption {
  name: string;
  clientIdentifier: string;
  /** Best-guess reachable base URL (prefers a local connection over relay). */
  uri: string;
  local: boolean;
}

/** Lists the Plex Media Servers this account can see (owned + shared-with),
 *  each resolved to one connection URI — for the setup screen's "pick your
 *  server" list once awaitPlexPinAuth() hands back a token. Local (same-LAN)
 *  connections are preferred since they avoid Plex's relay and its extra
 *  transcode latency; a server with no reachable connection is skipped
 *  rather than offered with a URI that will just 404. */
export async function fetchPlexServers(token: string): Promise<PlexServerOption[]> {
  const json = await plexRequest(
    'GET',
    `${PLEX_TV}/api/v2/resources?includeHttps=1&includeRelay=1`,
    token
  );
  const devices: any[] = Array.isArray(json) ? json : [];
  const servers: PlexServerOption[] = [];
  for (const device of devices) {
    const provides: string = device.provides || '';
    if (!provides.split(',').includes('server')) continue;
    const connections: any[] = Array.isArray(device.connections) ? device.connections : [];
    if (connections.length === 0) continue;
    const local = connections.find((c) => c.local) || connections.find((c) => !c.relay) || connections[0];
    servers.push({
      name: device.name || 'Plex Media Server',
      clientIdentifier: device.clientIdentifier,
      uri: local.uri,
      local: !!local.local,
    });
  }
  return servers;
}

// ─── Streams / playback-info extraction (mirrors extractStreamsFromSource /
// extractPlaybackInfoFromSource in jellyfin.ts) ─────────────────────────────

/** Audio/subtitle streams of a Part, when the caller already has the
 *  detail-endpoint shape (Part.Stream[] — NOT present on the bulk library
 *  listing, only on a single item's /library/metadata/{id} fetch; see
 *  fetchItemPlaybackInfo). `index` here is Plex's GLOBAL stream id (Stream.id),
 *  deliberately not an array position — it's exactly what round-trips into
 *  audioStreamID=/subtitleStreamID= on the transcode URL. */
function extractPlexStreams(part: any): MediaStreamInfo[] | undefined {
  const raw = part?.Stream;
  if (!Array.isArray(raw)) return undefined;
  const streams: MediaStreamInfo[] = raw
    // streamType: 1=video, 2=audio, 3=subtitle
    .filter((s: any) => (s.streamType === 2 || s.streamType === 3) && typeof s.id === 'number')
    .map((s: any) => ({
      index: s.id,
      type: s.streamType === 2 ? 'Audio' : 'Subtitle',
      language: s.language || undefined,
      displayTitle: s.displayTitle || s.extendedDisplayTitle || undefined,
      codec: s.codec || undefined,
      isDefault: !!s.default,
      channels: s.streamType === 2 && typeof s.channels === 'number' ? s.channels : undefined,
    }));
  return streams.length > 0 ? streams : undefined;
}

/** Container/codec info of one Media entry — available straight off the bulk
 *  library listing (unlike Stream[] track detail above), so this powers
 *  is4k/isDirectPlaySafe without an extra round-trip per item. */
function extractPlexPlaybackInfo(media: any): MediaPlaybackInfo | undefined {
  if (!media) return undefined;
  const audioCodecs = typeof media.audioCodec === 'string' ? [media.audioCodec.toLowerCase()] : [];
  let videoRange: string | undefined;
  if (media.Part?.[0]?.Stream) {
    const videoStream = media.Part[0].Stream.find((s: any) => s.streamType === 1);
    if (videoStream?.DOVIPresent) videoRange = 'DOVI';
    else if (videoStream?.hdr) videoRange = 'HDR10';
  }
  return {
    container: typeof media.container === 'string' ? media.container.toLowerCase() : undefined,
    videoCodec: typeof media.videoCodec === 'string' ? media.videoCodec.toLowerCase() : undefined,
    audioCodecs,
    width: typeof media.width === 'number' ? media.width : undefined,
    height: typeof media.height === 'number' ? media.height : undefined,
    aspectRatio: typeof media.aspectRatio === 'number' ? String(media.aspectRatio) : undefined,
    videoRange,
  };
}

function isPlex4k(media: any): boolean {
  if (typeof media?.videoResolution === 'string' && media.videoResolution.toLowerCase() === '4k') return true;
  if (typeof media?.width === 'number' && media.width >= 3840) return true;
  if (typeof media?.height === 'number' && media.height >= 2160) return true;
  return false;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** One TitleVersion per Media[] entry (mirrors jellyfin.ts's buildItemVersions
 *  — best-first sorting and the 2+-only pruning happen in the shared
 *  collapseDuplicateVersions/finalizeVersions this module reuses). */
function buildPlexItemVersions(item: any): TitleVersion[] {
  const sources: any[] = Array.isArray(item.Media) && item.Media.length > 0 ? item.Media : [];
  return sources.map((media, i): TitleVersion => {
    const part = media.Part?.[0];
    const is4k = isPlex4k(media);
    const resTag = is4k ? '4K' : typeof media.videoResolution === 'string' ? media.videoResolution.toUpperCase() : undefined;
    const codec = typeof media.videoCodec === 'string' ? media.videoCodec.toUpperCase() : undefined;
    const size = typeof part?.size === 'number' && part.size > 0 ? formatBytes(part.size) : undefined;
    const label = [resTag, codec, size].filter(Boolean).join(' · ') || 'Original';
    return {
      itemId: item.ratingKey,
      mediaSourceId: sources.length > 1 ? String(i) : undefined,
      label,
      is4k,
      width: typeof media.width === 'number' ? media.width : undefined,
      height: typeof media.height === 'number' ? media.height : undefined,
      localPath: part?.file || undefined,
      mediaStreams: extractPlexStreams(part),
      mediaPlaybackInfo: extractPlexPlaybackInfo(media),
    };
  });
}

function extractPlexTmdbId(item: any): number | undefined {
  const guids: any[] = Array.isArray(item.Guid) ? item.Guid : [];
  for (const g of guids) {
    const m = /^tmdb:\/\/(\d+)/.exec(String(g?.id || ''));
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** This user's watch state — Plex's viewOffset/viewCount/lastViewedAt are
 *  already scoped to whichever account the token belongs to (no per-user
 *  endpoint the way Jellyfin needs userId for). Ticks are Jellyfin's 100ns
 *  unit (10,000 per ms) — kept for parity since TitleVersion/main.ts consume
 *  ticks regardless of provider. */
function extractPlexWatchState(
  item: any
): Pick<Title, 'played' | 'playCount' | 'lastPlayedDate' | 'resumePositionTicks'> {
  return {
    played: item.viewCount > 0 || undefined,
    playCount: typeof item.viewCount === 'number' && item.viewCount > 0 ? item.viewCount : undefined,
    lastPlayedDate: typeof item.lastViewedAt === 'number' ? new Date(item.lastViewedAt * 1000).toISOString() : undefined,
    resumePositionTicks: typeof item.viewOffset === 'number' && item.viewOffset > 0 ? item.viewOffset * 10_000 : undefined,
  };
}

function plexImageUrl(baseUrl: string, token: string, path?: string): string | undefined {
  if (!path) return undefined;
  return `${baseUrl}${path}?X-Plex-Token=${encodeURIComponent(token)}`;
}

/** Per-item Part.key + duration, needed to build stream URLs and report
 *  timeline progress. Plex's stream-URL builders are called SYNCHRONOUSLY
 *  from main.ts (mirroring jellyfin.ts's buildStaticStreamUrl/buildHlsStreamUrl
 *  contract), so this cache is warmed proactively whenever an item passes
 *  through the catalog sync or a detail fetch — by the time playback starts,
 *  main.ts has always already done one or the other for the item in question
 *  (catalog sync for library movies, fetchItemPlaybackInfo's probe for a
 *  series episode not in the catalog). */
interface PlexItemInfo {
  partKeys: string[]; // one per item.Media[] entry, index-aligned
  durationMs?: number;
}
const itemInfoCache = new Map<string, PlexItemInfo>();

function rememberPlexItemInfo(item: any): void {
  const partKeys = (Array.isArray(item.Media) ? item.Media : []).map((m: any) => m?.Part?.[0]?.key).filter(Boolean);
  if (partKeys.length === 0) return;
  itemInfoCache.set(item.ratingKey, {
    partKeys,
    durationMs: typeof item.duration === 'number' ? item.duration : undefined,
  });
}

/** Maps one Plex `Metadata[]` item (movie or show) to our Title shape.
 *  `isSeries` items get duration:'Series' and no versions/runTimeTicks, same
 *  convention as jellyfin.ts's fetchJellyfinLibrariesAndMovies. */
function mapPlexItemToTitle(item: any, baseUrl: string, token: string, libraryName?: string): Title {
  const isSeries = item.type === 'show';
  const durationMs = typeof item.duration === 'number' ? item.duration : 0;
  const durationMin = Math.round(durationMs / 60000);
  const media0 = item.Media?.[0];
  rememberPlexItemInfo(item);

  return {
    id: item.ratingKey,
    title: item.title || 'Untitled',
    year: item.year || 2000,
    premiereDate: item.originallyAvailableAt || undefined,
    duration: isSeries ? 'Series' : durationMin > 0 ? `${durationMin}m` : 'N/A',
    rating: item.contentRating || 'NR',
    overview: item.summary || 'No description available.',
    director: item.Director?.[0]?.tag || 'Unknown Director',
    actors: (item.Role || []).filter((r: any) => r.tag).slice(0, 5).map((r: any) => r.tag),
    castPeople: (item.Role || [])
      .filter((r: any) => r.tag && r.id)
      .slice(0, 5)
      .map((r: any) => ({
        id: String(r.id),
        name: r.tag,
        imageUrl: plexImageUrl(baseUrl, token, r.thumb),
      })),
    genres: (item.Genre || []).map((g: any) => g.tag).filter(Boolean),
    localPath: media0?.Part?.[0]?.file || '',
    posterUrl: plexImageUrl(baseUrl, token, item.thumb),
    backdropUrl: plexImageUrl(baseUrl, token, item.art),
    dateCreated: typeof item.addedAt === 'number' ? new Date(item.addedAt * 1000).toISOString() : '',
    isSeries,
    is4k: isSeries ? false : isPlex4k(media0),
    communityRating: typeof item.audienceRating === 'number' ? item.audienceRating : undefined,
    criticRating: typeof item.rating === 'number' ? Math.round(item.rating * 10) : undefined,
    libraryName,
    studios: item.studio ? [item.studio] : [],
    mediaStreams: undefined, // lazily probed at playback time — see fetchItemPlaybackInfo doc comment
    mediaPlaybackInfo: isSeries ? undefined : extractPlexPlaybackInfo(media0),
    versions: isSeries ? undefined : buildPlexItemVersions(item),
    tmdbId: extractPlexTmdbId(item),
    runTimeTicks: isSeries ? undefined : durationMs * 10_000,
    ...extractPlexWatchState(item),
  };
}

// ─── Library listing ────────────────────────────────────────────────────────

interface PlexDirectory {
  key: string;
  type: string;
  title: string;
}

async function fetchPlexSections(url: string, token: string): Promise<PlexDirectory[]> {
  const data = await plexRequest('GET', `${url.replace(/\/$/, '')}/library/sections`, token);
  const dirs: any[] = data?.MediaContainer?.Directory || [];
  return dirs.filter((d) => d.type === 'movie' || d.type === 'show');
}

/** Names-only library listing — mirrors jellyfin.ts's fetchLibraryList (used
 *  by the setup terminal's checkbox screen before the expensive per-library
 *  item sync runs). */
export async function fetchPlexLibraryList(url: string, token: string): Promise<LibrarySummary[]> {
  if (!token || !url) throw new Error('Missing connection credentials.');
  const dirs = await fetchPlexSections(url, token);
  const list = dirs.map((d) => ({ id: d.key, name: d.title }));
  // Same remembered-list mechanism jellyfin.ts uses (one shared localStorage
  // key — only one provider is ever active at a time) so an excluded Plex
  // library can still be found and re-enabled from Settings → Store
  // Libraries later, the same as an excluded Jellyfin one.
  rememberKnownLibraries(list);
  return list;
}

const CATALOG_PAGE_SIZE = 500;

async function fetchPlexItemsPaged(url: string, token: string, sectionKey: string): Promise<any[]> {
  const base = url.replace(/\/$/, '');
  const items: any[] = [];
  for (;;) {
    const data = await plexRequest(
      'GET',
      `${base}/library/sections/${sectionKey}/all?X-Plex-Container-Start=${items.length}&X-Plex-Container-Size=${CATALOG_PAGE_SIZE}`,
      token
    );
    const container = data?.MediaContainer;
    const pageItems: any[] = container?.Metadata || [];
    for (const item of pageItems) items.push(item);
    const total = typeof container?.totalSize === 'number' ? container.totalSize
      : typeof container?.size === 'number' ? container.size
      : items.length;
    if (pageItems.length === 0 || items.length >= total) break;
  }
  return items;
}

/**
 * Per-library catalog sync — mirrors jellyfin.ts's fetchJellyfinLibrariesAndMovies.
 * `_userId` is accepted and ignored (kept only for interface-signature parity
 * with MediaSourceProvider.fetchLibraries): Plex's /library calls aren't
 * per-user-scoped the way Jellyfin's are — watch state on each item is
 * already scoped to whichever account the token belongs to.
 */
export async function fetchPlexLibrariesAndMovies(
  url: string,
  token: string,
  _userId: string,
  onProgress?: (stage: string) => void,
  opts?: { excludeLibraryIds?: ReadonlySet<string> }
): Promise<Library[]> {
  if (!token || !url) throw new Error('Missing connection credentials.');
  const base = url.replace(/\/$/, '');

  const allSections = await fetchPlexSections(base, token);
  const excluded = opts?.excludeLibraryIds;
  const sections = excluded?.size ? allSections.filter((s) => !excluded.has(s.key)) : allSections;

  const librariesList: Library[] = [];
  for (const section of sections) {
    onProgress?.(`library "${section.title}"`);
    const rawItems = await fetchPlexItemsPaged(base, token, section.key);
    if (rawItems.length === 0) continue;

    const titles = rawItems.map((item) => mapPlexItemToTitle(item, base, token, section.title));
    const collapsedTitles = collapseDuplicateVersions(titles, `library "${section.title}"`);

    const genresSet = new Set<string>();
    for (const t of collapsedTitles) for (const g of t.genres) genresSet.add(g);

    librariesList.push({
      id: section.key,
      name: section.title,
      movies: collapsedTitles,
      genres: Array.from(genresSet),
    });
  }
  return librariesList;
}

/** Container/codec info of a single item, probed on demand — mirrors
 *  jellyfin.ts's fetchItemPlaybackInfo. Used both for the pre-playback
 *  direct-play check on series episodes (which never carry MediaPlaybackInfo
 *  from the bulk sync) and to fill in Plex's per-track audio/subtitle detail
 *  (Part.Stream[]) that the bulk library listing omits. */
export async function fetchItemPlaybackInfo(
  url: string,
  token: string,
  _userId: string,
  itemId: string
): Promise<MediaPlaybackInfo | undefined> {
  const base = url.replace(/\/$/, '');
  const data = await plexRequest('GET', `${base}/library/metadata/${itemId}`, token);
  const item = data?.MediaContainer?.Metadata?.[0];
  if (item) rememberPlexItemInfo(item);
  return extractPlexPlaybackInfo(item?.Media?.[0]);
}

/** Same as fetchItemPlaybackInfo but returns the full stream list (audio +
 *  subtitle tracks) for the player's track picker — the bulk catalog fetch
 *  above deliberately leaves Title.mediaStreams undefined for Plex to avoid
 *  an N-item detail fetch during library sync. */
export async function fetchItemMediaStreams(
  url: string,
  token: string,
  itemId: string,
  mediaSourceId?: string
): Promise<MediaStreamInfo[] | undefined> {
  const base = url.replace(/\/$/, '');
  const data = await plexRequest('GET', `${base}/library/metadata/${itemId}`, token);
  const item = data?.MediaContainer?.Metadata?.[0];
  if (item) rememberPlexItemInfo(item);
  const mediaIndex = mediaSourceId ? Number(mediaSourceId) : 0;
  const media = item?.Media?.[Number.isFinite(mediaIndex) ? mediaIndex : 0] || item?.Media?.[0];
  return extractPlexStreams(media?.Part?.[0]);
}

// ─── Streaming URLs (mirrors jellyfin.ts's buildStaticStreamUrl/buildHlsStreamUrl) ─

function resolvePartKey(itemId: string, mediaSourceId?: string): string | undefined {
  const info = itemInfoCache.get(itemId);
  if (!info) return undefined;
  const idx = mediaSourceId ? Number(mediaSourceId) : 0;
  return info.partKeys[Number.isFinite(idx) ? idx : 0] ?? info.partKeys[0];
}

/**
 * Direct ("static") stream of the original file. Resolves the item's
 * Part.key from the in-memory cache warmed by the catalog sync / playback-info
 * probe (this function is called synchronously by main.ts, mirroring
 * jellyfin.ts's buildStaticStreamUrl contract, so it can't itself await a
 * lookup). Falls back to a metadata-relative URL on a cold cache — that 404s
 * cleanly rather than throwing, which the player's existing HLS fallback
 * already handles the same way a Jellyfin direct-play failure would.
 */
export function buildPlexStaticStreamUrl(url: string, token: string, itemId: string, mediaSourceId?: string): string {
  const base = url.replace(/\/$/, '');
  const partKey = resolvePartKey(itemId, mediaSourceId);
  if (partKey) return `${base}${partKey}?X-Plex-Token=${encodeURIComponent(token)}`;
  console.warn(`[Plex] No cached Part.key for item ${itemId} — direct-play URL will 404.`);
  return `${base}/library/metadata/${itemId}?X-Plex-Token=${encodeURIComponent(token)}`;
}

/** Track/quality overrides — same field names as MediaSourceProvider's
 *  PlaybackRequestOptions, plus `sourceVideoCodec` (accepted, ignored: Plex v1
 *  has no HEVC stream-copy path). */
export interface PlexHlsOptions {
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  maxBitrate?: number;
  maxWidth?: number;
  startPositionTicks?: number;
  sourceVideoCodec?: string;
  mediaSourceId?: string;
}

let lastPlexSessionId: string | undefined;

export function getLastPlexSessionId(): string | undefined {
  return lastPlexSessionId;
}

const DEFAULT_VIDEO_BITRATE_KBPS = 20_000; // matches jellyfin.ts's DEFAULT_VIDEO_BITRATE (20 Mbps)

/**
 * HLS master playlist via Plex's universal transcode session — always
 * requests h264/aac (no HEVC stream-copy path in this adapter yet).
 * `directStream=1` lets Plex stream-copy whichever of video/audio is already
 * compatible instead of re-encoding both.
 */
export function buildPlexHlsStreamUrl(url: string, token: string, itemId: string, opts?: PlexHlsOptions): string {
  const base = url.replace(/\/$/, '');
  const session = `${itemId}-${Date.now()}`;
  lastPlexSessionId = session;
  const offsetSeconds = opts?.startPositionTicks ? Math.floor(opts.startPositionTicks / 10_000_000) : 0;
  const maxVideoBitrateKbps = opts?.maxBitrate ? Math.round(opts.maxBitrate / 1000) : DEFAULT_VIDEO_BITRATE_KBPS;

  const params = new URLSearchParams({
    path: `/library/metadata/${itemId}`,
    mediaIndex: opts?.mediaSourceId ?? '0',
    partIndex: '0',
    protocol: 'hls',
    fastSeek: '1',
    directPlay: '0',
    directStream: '1',
    videoCodec: 'h264',
    audioCodec: 'aac',
    maxAudioChannels: '2',
    videoQuality: '100',
    maxVideoBitrate: String(maxVideoBitrateKbps),
    session,
    offset: String(offsetSeconds),
    // Sent as query params, not headers: this URL is handed to hls.js as a
    // plain src string, so nothing attaches custom request headers to the
    // segment/session requests it makes. Confirmed empirically against a
    // live server — omitting Product/Version/Platform/Device-Name (even
    // with a valid token + client identifier) gets a 400 with no detail.
    'X-Plex-Product': PLEX_PRODUCT,
    'X-Plex-Version': PLEX_VERSION,
    'X-Plex-Platform': PLEX_PLATFORM,
    'X-Plex-Device-Name': PLEX_DEVICE_NAME,
    'X-Plex-Client-Identifier': plexClientId(),
    'X-Plex-Token': token,
  });
  if (opts?.maxWidth) params.set('videoResolution', `${opts.maxWidth}x${Math.round((opts.maxWidth * 9) / 16)}`);
  if (opts?.audioStreamIndex !== undefined) params.set('audioStreamID', String(opts.audioStreamIndex));
  if (opts?.subtitleStreamIndex !== undefined) {
    params.set('subtitleStreamID', String(opts.subtitleStreamIndex));
    params.set('subtitles', 'burn');
  }
  return `${base}/video/:/transcode/universal/start.m3u8?${params.toString()}`;
}

/** Always false — this adapter has no stream-copy/high-ceiling path to
 *  distinguish (see buildPlexHlsStreamUrl's scope cut). */
export function isPlexStreamCopyUrl(_src: string): boolean {
  return false;
}

/** Mirrors jellyfin.ts's stopActiveEncoding: called from VideoPlayer with only
 *  a session id, so credentials come from the same localStorage keys the
 *  active-provider session flow persists them under. */
export async function stopPlexEncoding(sessionId: string, log?: (msg: string) => void): Promise<void> {
  const url = localStorage.getItem('jellyfin_url');
  const token = localStorage.getItem('jellyfin_token');
  if (!url || !token) return;
  const base = url.replace(/\/$/, '');
  try {
    await plexRequest(
      'GET',
      `${base}/video/:/transcode/universal/stop?session=${encodeURIComponent(sessionId)}&X-Plex-Token=${encodeURIComponent(token)}`,
      token
    );
  } catch (e: any) {
    console.warn('[Plex] Failed to stop active encoding:', e);
    log?.(`[Player] stopPlexEncoding failed: ${e?.message ?? e}`);
  }
}

// ─── Playback reporting (mirrors jellyfin.ts's reportPlaybackStart/Progress/Stopped) ─
// Plex's single /:/timeline endpoint replaces Jellyfin's three — only the
// `state` param differs.

async function plexTimeline(
  url: string,
  token: string,
  itemId: string,
  state: 'playing' | 'paused' | 'stopped',
  positionMs: number
): Promise<void> {
  const base = url.replace(/\/$/, '');
  const durationMs = itemInfoCache.get(itemId)?.durationMs;
  const params = new URLSearchParams({
    ratingKey: itemId,
    key: `/library/metadata/${itemId}`,
    state,
    time: String(Math.max(0, Math.round(positionMs))),
    'X-Plex-Client-Identifier': plexClientId(),
    'X-Plex-Token': token,
  });
  if (durationMs) params.set('duration', String(durationMs));
  try {
    await plexRequest('GET', `${base}/:/timeline?${params.toString()}`, token);
  } catch (e) {
    console.warn(`[Plex] Failed to report playback ${state}:`, e);
  }
}

export async function reportPlaybackStart(url: string, token: string, itemId: string): Promise<void> {
  await plexTimeline(url, token, itemId, 'playing', 0);
}

export async function reportPlaybackProgress(
  url: string,
  token: string,
  itemId: string,
  positionTicks: number,
  isPaused: boolean
): Promise<void> {
  await plexTimeline(url, token, itemId, isPaused ? 'paused' : 'playing', positionTicks / 10_000);
}

export async function reportPlaybackStopped(url: string, token: string, itemId: string, positionTicks: number = 0): Promise<void> {
  await plexTimeline(url, token, itemId, 'stopped', positionTicks / 10_000);
}
