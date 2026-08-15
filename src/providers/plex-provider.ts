// Plex as a MediaSourceProvider (GH #32).
//
// This is a DELEGATING wrapper, same as jellyfin-provider.ts — every method
// forwards to the functions src/plex.ts already exports (and, for direct-play
// safety, to the same shared jellyfin.ts helper JellyfinProvider uses — see
// plex.ts's own note on why that check is genuinely provider-agnostic).
//
// The plex.tv PIN sign-in itself (mint/poll/approve/discover-servers) does NOT
// go through this class: authenticate() takes a server address the caller
// must already know, but Plex doesn't have one until the PIN flow's account
// token resolves and fetchPlexServers() lists it. That multi-step, its own
// UI (the plex-pin/plex-servers CRT screens), and the account-token hand-off
// live in store-setup-flow.ts, which calls straight into plex.ts's OAuth
// functions and only reaches this class's authenticate() at the end, once a
// server has been picked — exactly the branch capabilities.directServerLogin
// = false exists to signal to the caller.
import {
  validatePlexToken,
  fetchPlexLibrariesAndMovies,
  fetchItemPlaybackInfo,
  buildPlexStaticStreamUrl,
  buildPlexHlsStreamUrl,
  isDirectPlaySafe,
  getLastPlexSessionId,
  stopPlexEncoding,
  reportPlaybackStart,
  reportPlaybackProgress,
  reportPlaybackStopped,
} from '../plex';
import type {
  ArtworkRef,
  Episode,
  Library,
  MediaPlaybackInfo,
  MediaSourceProvider,
  PlaybackProgress,
  PlaybackRequestOptions,
  PlaybackSource,
  ProviderCapabilities,
  ProviderCredentials,
  ProviderSession,
} from './media-source-provider';

/**
 * What this adapter actually implements against Plex, honestly — never
 * guessed optimistic (see media-source-provider.ts's own note on that).
 *
 * `multiUserPicker`/`directServerLogin` are both false: Plex's account model
 * is plex.tv-linked OAuth, not a per-server public-user list or a direct
 * password POST — the setup terminal branches to a second login shape for
 * this pairing entirely (see the file header). `collections`/
 * `smartCollections`/`multiVersion`/`skipMarkers`/`scrubPreviews` are false
 * because this adapter doesn't read Plex's collection membership, smart-
 * collection rules, server-recognized multi-version grouping, or marker/
 * trickplay data yet — not because Plex can't do them.
 */
export const PLEX_CAPABILITIES: ProviderCapabilities = {
  multiUserPicker: false,     // plex.tv-linked account, not a server user list
  directServerLogin: false,   // OAuth PIN flow, not username+password
  collections: false,         // not read by this adapter yet
  smartCollections: false,    // not read by this adapter yet
  multiVersion: false,        // not read by this adapter yet
  namedEditions: false,       // not read by this adapter yet
  skipMarkers: false,         // not read by this adapter yet
  scrubPreviews: false,       // not read by this adapter yet
  transcoding: true,          // HLS via buildPlexHlsStreamUrl
  watchState: true,           // viewCount/lastViewedAt -> staff-picks anchors
  resumePosition: true,       // viewOffset
};

export class PlexProvider implements MediaSourceProvider {
  readonly id = 'plex';
  readonly displayName = 'Plex';
  readonly capabilities = PLEX_CAPABILITIES;

  normalizeServerAddress(input: string): string {
    // Plex server addresses come from fetchPlexServers()'s resolved
    // connection URIs (already absolute, protocol and port included) — never
    // typed by a person the way a Jellyfin address is, so there's nothing to
    // normalize.
    return input.trim().replace(/\/$/, '');
  }

  /**
   * `creds.accountToken` is the plex.tv account token the OAuth PIN flow
   * already resolved (see the file header) — this just confirms it works
   * against the CHOSEN server and wraps it as a session. `username`/
   * `password` are ignored; Plex has no direct-server credential to send.
   */
  async authenticate(server: string, creds: ProviderCredentials): Promise<ProviderSession> {
    const token = creds.accountToken;
    if (!token) throw new Error('Plex sign-in requires an account token from the PIN flow.');
    const ok = await validatePlexToken(server, token);
    if (!ok) throw new Error('This Plex server refused the account token.');
    return { accessToken: token, userId: 'plex-account', userName: 'Plex' };
  }

  async validateSession(server: string, session: ProviderSession): Promise<boolean> {
    return validatePlexToken(server, session.accessToken);
  }

  // No listSelectableAccounts — gated by multiUserPicker: false above.

  async fetchLibraries(
    server: string,
    session: ProviderSession,
    onProgress?: (stage: string) => void,
    opts?: { excludeLibraryIds?: ReadonlySet<string> }
  ): Promise<Library[]> {
    return fetchPlexLibrariesAndMovies(server, session.accessToken, session.userId, onProgress, opts);
  }

  async fetchItemPlaybackInfo(
    server: string,
    session: ProviderSession,
    itemId: string
  ): Promise<MediaPlaybackInfo | undefined> {
    return fetchItemPlaybackInfo(server, session.accessToken, session.userId, itemId);
  }

  // No fetchSeriesEpisodes/fetchFirstEpisodeOfSeries yet — this adapter's
  // catalog sync doesn't walk Plex show/season/episode hierarchies. TV
  // libraries sync at the show level only until that lands.
  async fetchSeriesEpisodes(): Promise<Episode[]> {
    return [];
  }

  async fetchFirstEpisodeOfSeries(): Promise<{ id: string; path: string } | null> {
    return null;
  }

  buildArtworkUrl(_server: string, _session: ProviderSession, _ref: ArtworkRef): string | null {
    // Poster/backdrop/person URLs are already baked into each Title at sync
    // time (plex.ts's mapPlexItemToTitle — the token has to be embedded in
    // the URL itself, same as Jellyfin's api_key query param), so nothing
    // outside the sync path ever needs to build one fresh.
    return null;
  }

  async resolvePlaybackSource(
    server: string,
    session: ProviderSession,
    itemId: string,
    opts?: PlaybackRequestOptions
  ): Promise<PlaybackSource> {
    if (opts?.kind === 'transcode') {
      const url = buildPlexHlsStreamUrl(server, session.accessToken, itemId, opts);
      return { kind: 'transcode', url, sessionId: getLastPlexSessionId() };
    }
    return {
      kind: 'direct',
      url: buildPlexStaticStreamUrl(server, session.accessToken, itemId, opts?.mediaSourceId),
    };
  }

  isDirectPlaySafe(info: MediaPlaybackInfo | undefined | null): boolean {
    return isDirectPlaySafe(info);
  }

  async reportPlaybackStart(server: string, session: ProviderSession, itemId: string): Promise<void> {
    return reportPlaybackStart(server, session.accessToken, itemId);
  }

  async reportPlaybackProgress(
    server: string,
    session: ProviderSession,
    itemId: string,
    progress: PlaybackProgress
  ): Promise<void> {
    return reportPlaybackProgress(server, session.accessToken, itemId, progress.positionTicks, progress.isPaused);
  }

  async reportPlaybackStopped(
    server: string,
    session: ProviderSession,
    itemId: string,
    positionTicks: number
  ): Promise<void> {
    return reportPlaybackStopped(server, session.accessToken, itemId, positionTicks);
  }

  async cancelActiveTranscode(sessionId: string, log?: (msg: string) => void): Promise<void> {
    return stopPlexEncoding(sessionId, log);
  }
}
