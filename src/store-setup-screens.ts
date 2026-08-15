// NEW STORE SETUP (#41) — the pure state machine behind the opening-day
// counter terminal. Same split as the media-date screen (#42): this module is
// state + reducers + line renderers only (no DOM, no network, no scene), so
// it unit-tests under node and the harness can render any screen verbatim;
// store-setup-flow.ts owns the wiring (camera dock, Jellyfin calls, typed-key
// capture, persistence).
//
// Renderer contract: drawTerminal (entrance/index.ts) hard-clips lines at 40
// characters and shows ~10 body rows under its banner, so every screen here
// budgets 10 lines and pre-clips what matters (addresses clip from the LEFT —
// the end of a URL is the part being typed).

export type SetupKey = 'up' | 'down' | 'left' | 'right' | 'ok' | 'back';

export type SetupAction =
  | 'connect'           // home: dial the typed address (Jellyfin) or start Plex sign-in
  | 'demo'              // stock the demo store instead
  | 'retry'             // notice: retry the saved server now
  | 'change-server'     // notice: drop the saved server, back to a blank home
  | 'open-store'        // libraries: choices made, sync + stock
  | 'sign-in'           // manual-auth: authenticate the typed name/password
  | 'back-home'         // manual-auth / plex-pin / plex-servers: abandon sign-in
  | 'pick-plex-server'; // plex-servers: OK on the highlighted server

// #32: Plex slots in as a second DISTRIBUTOR row alongside Jellyfin.
export const SETUP_PROVIDERS = ['JELLYFIN', 'PLEX'] as const;

export interface SetupLibraryRow {
  id: string;
  name: string;
  carried: boolean;
}

export interface SetupPlexServerRow {
  name: string;
  uri: string;
  local: boolean;
}

export type SetupHomeScreen = { kind: 'home'; row: number; provider: number; address: string; error?: string };

export type SetupScreen =
  | SetupHomeScreen
  | { kind: 'dialing'; address: string; step: string }
  | { kind: 'members'; count: number }
  | { kind: 'manual-auth'; row: number; username: string; password: string; error?: string }
  | { kind: 'libraries'; rows: SetupLibraryRow[]; row: number; error?: string }
  | { kind: 'sync'; stage: string; pages: number }
  | { kind: 'arriving' }
  | { kind: 'notice'; address: string; detail: string; row: number }
  // A system-browser tab was opened (or, failing that, the flow logged the
  // link to the HTPC Operations Log — see browserOpened) so the user can
  // approve this device at plex.tv — this screen just waits, counting down
  // the PIN's server-side expiry.
  | { kind: 'plex-pin'; secondsLeft: number; browserOpened: boolean }
  | { kind: 'plex-servers'; servers: SetupPlexServerRow[]; row: number };

export function initialHomeScreen(savedAddress?: string | null, savedProvider?: string | null): SetupHomeScreen {
  const idx = SETUP_PROVIDERS.indexOf((savedProvider ?? 'JELLYFIN') as (typeof SETUP_PROVIDERS)[number]);
  return { kind: 'home', row: 1, provider: idx === -1 ? 0 : idx, address: savedAddress || 'http://' };
}

// Home rows: 0 DISTRIBUTOR / 1 SERVER ADDRESS / 2 CONNECT / 3 TRY A DEMO STORE
const HOME_ROWS = 4;
// Plex has no address to type — its cursor skips row 1 entirely, landing on
// DISTRIBUTOR / CONNECT WITH PLEX / TRY A DEMO STORE.
const HOME_ROWS_PLEX = [0, 2, 3] as const;
// Manual-auth rows: 0 MEMBER NAME / 1 PASSWORD / 2 SIGN IN / 3 BACK
const AUTH_ROWS = 4;
// Notice rows: 0 RETRY NOW / 1 CHANGE SERVER / 2 TRY A DEMO STORE
const NOTICE_ROWS = 3;
// The libraries screen windows its checkbox rows into this many visible lines.
const LIB_WINDOW = 6;

/** A typed printable character lands in whichever field the cursor is on. */
export function setupScreenChar(s: SetupScreen, ch: string): SetupScreen {
  if (ch.length !== 1) return s;
  if (s.kind === 'home' && s.row === 1 && ch !== ' ') {
    return { ...s, address: s.address + ch, error: undefined };
  }
  if (s.kind === 'manual-auth' && s.row === 0) return { ...s, username: s.username + ch, error: undefined };
  if (s.kind === 'manual-auth' && s.row === 1) return { ...s, password: s.password + ch, error: undefined };
  return s;
}

export function setupScreenBackspace(s: SetupScreen): SetupScreen {
  if (s.kind === 'home' && s.row === 1) return { ...s, address: s.address.slice(0, -1), error: undefined };
  if (s.kind === 'manual-auth' && s.row === 0) return { ...s, username: s.username.slice(0, -1), error: undefined };
  if (s.kind === 'manual-auth' && s.row === 1) return { ...s, password: s.password.slice(0, -1), error: undefined };
  return s;
}

export function setupScreenKey(s: SetupScreen, key: SetupKey): { state: SetupScreen; action?: SetupAction } {
  switch (s.kind) {
    case 'home': {
      const isPlex = SETUP_PROVIDERS[s.provider] === 'PLEX';
      if (key === 'up' || key === 'down') {
        if (isPlex) {
          const order = HOME_ROWS_PLEX;
          const i = order.indexOf(s.row as any);
          const idx = ((i === -1 ? 0 : i) + (key === 'up' ? -1 : 1) + order.length) % order.length;
          return { state: { ...s, row: order[idx] } };
        }
        const row = (s.row + (key === 'up' ? -1 : 1) + HOME_ROWS) % HOME_ROWS;
        return { state: { ...s, row } };
      }
      if (key === 'ok') {
        if (s.row === 0) return { state: { ...s, row: isPlex ? 2 : 1 } }; // BIOS-style: OK advances
        if (s.row === 1) return { state: { ...s, row: 2 } };
        if (s.row === 2) {
          if (isPlex) return { state: s, action: 'connect' };
          const addr = s.address.trim();
          if (!addr || addr === 'http://' || addr === 'https://') {
            return { state: { ...s, row: 1, error: 'TYPE THE SERVER ADDRESS FIRST.' } };
          }
          return { state: s, action: 'connect' };
        }
        return { state: s, action: 'demo' };
      }
      // left/right on the DISTRIBUTOR row cycle providers.
      if ((key === 'left' || key === 'right') && s.row === 0) {
        const n = SETUP_PROVIDERS.length;
        return { state: { ...s, provider: (s.provider + (key === 'left' ? -1 : 1) + n) % n } };
      }
      return { state: s };
    }
    case 'dialing':
    case 'members':
    case 'sync':
    case 'arriving':
      return { state: s }; // in-flight screens take no menu input
    case 'manual-auth': {
      if (key === 'up' || key === 'down') {
        const row = (s.row + (key === 'up' ? -1 : 1) + AUTH_ROWS) % AUTH_ROWS;
        return { state: { ...s, row } };
      }
      if (key === 'ok') {
        if (s.row === 0 || s.row === 1) return { state: { ...s, row: s.row + 1 } };
        if (s.row === 2) {
          if (!s.username.trim()) return { state: { ...s, row: 0, error: 'TYPE A MEMBER NAME FIRST.' } };
          return { state: s, action: 'sign-in' };
        }
        return { state: s, action: 'back-home' };
      }
      if (key === 'back') return { state: s, action: 'back-home' };
      return { state: s };
    }
    case 'libraries': {
      const total = s.rows.length + 1; // + OPEN THE STORE
      if (key === 'up' || key === 'down') {
        const row = (s.row + (key === 'up' ? -1 : 1) + total) % total;
        return { state: { ...s, row } };
      }
      if (key === 'ok') {
        if (s.row < s.rows.length) {
          const rows = s.rows.map((r, i) => (i === s.row ? { ...r, carried: !r.carried } : r));
          return { state: { ...s, rows, error: undefined } };
        }
        if (!s.rows.some((r) => r.carried)) {
          return { state: { ...s, error: 'CARRY AT LEAST ONE LIBRARY.' } };
        }
        return { state: s, action: 'open-store' };
      }
      return { state: s };
    }
    case 'notice': {
      if (key === 'up' || key === 'down') {
        const row = (s.row + (key === 'up' ? -1 : 1) + NOTICE_ROWS) % NOTICE_ROWS;
        return { state: { ...s, row } };
      }
      if (key === 'ok') {
        if (s.row === 0) return { state: s, action: 'retry' };
        if (s.row === 1) return { state: s, action: 'change-server' };
        return { state: s, action: 'demo' };
      }
      return { state: s };
    }
    case 'plex-pin':
      // A PIN can sit unclaimed for up to 30 minutes (plex.tv's own expiry) —
      // unlike the brief in-flight screens above, that's long enough a user
      // needs a way out if they back into this by mistake.
      if (key === 'back') return { state: s, action: 'back-home' };
      return { state: s };
    case 'plex-servers': {
      const total = s.servers.length;
      if (total === 0) return { state: s };
      if (key === 'up' || key === 'down') {
        const row = (s.row + (key === 'up' ? -1 : 1) + total) % total;
        return { state: { ...s, row } };
      }
      if (key === 'ok') return { state: s, action: 'pick-plex-server' };
      if (key === 'back') return { state: s, action: 'back-home' };
      return { state: s };
    }
  }
}

// ─── Renderers ────────────────────────────────────────────────────────────────

/** Clip from the LEFT so the character being typed stays on screen. */
function clipTail(text: string, max: number): string {
  return text.length <= max ? text : '…' + text.slice(-(max - 1));
}

function sel(active: boolean, label: string): string {
  return `${active ? '>' : ' '} ${label}`;
}

export function setupScreenLines(s: SetupScreen): { lines: string[]; cursorLine: number } {
  switch (s.kind) {
    case 'home': {
      const provider = SETUP_PROVIDERS[s.provider];
      const isPlex = provider === 'PLEX';
      // Short labels on purpose: the value column gets 25 of the 40 chars, so
      // a typical http://<lan-ip>:8096 shows whole instead of clipped.
      const addr = clipTail(s.address, s.row === 1 ? 24 : 25) + (s.row === 1 ? '_' : '');
      const lines = [
        'NEW STORE SETUP — OPENING DAY',
        '',
        'BARE SHELVES, NO STOCK. PICK A',
        'DISTRIBUTOR TO SUPPLY THIS STORE.',
        '',
        sel(s.row === 0, `DISTRIBUTOR  ${provider}`),
        isPlex ? 'SIGN IN AT PLEX.TV TO CONNECT.' : sel(s.row === 1, `ADDRESS      ${addr}`),
        sel(s.row === 2, isPlex ? 'CONNECT WITH PLEX' : 'CONNECT'),
        sel(s.row === 3, 'TRY A DEMO STORE'),
      ];
      if (s.error) lines.push(s.error.slice(0, 40));
      return { lines, cursorLine: 5 + s.row };
    }
    case 'dialing':
      return {
        lines: [
          'NEW STORE SETUP — OPENING DAY',
          '',
          'DIALING DISTRIBUTOR...',
          clipTail(s.address, 40),
          '',
          s.step.slice(0, 40),
        ],
        cursorLine: 5,
      };
    case 'members':
      return {
        lines: [
          'MEMBERSHIP CHECK',
          '',
          `${s.count} MEMBERSHIP CARD(S) ON FILE.`,
          'PICK YOURS ON THE COUNTER.',
        ],
        cursorLine: 3,
      };
    case 'manual-auth': {
      const user = clipTail(s.username, 20) + (s.row === 0 ? '_' : '');
      const pass = '*'.repeat(Math.min(s.password.length, 20)) + (s.row === 1 ? '_' : '');
      const lines = [
        'MEMBERSHIP SIGN-IN',
        '',
        'NO MEMBERSHIP CARDS ON FILE HERE.',
        'SIGN IN BY NAME.',
        '',
        sel(s.row === 0, `MEMBER NAME   ${user}`),
        sel(s.row === 1, `PASSWORD      ${pass}`),
        sel(s.row === 2, 'SIGN IN'),
        sel(s.row === 3, 'BACK'),
      ];
      if (s.error) lines.push(s.error.slice(0, 40));
      return { lines, cursorLine: 5 + s.row };
    }
    case 'libraries': {
      // Window the checkbox rows around the cursor; OPEN THE STORE stays last.
      const onOpen = s.row >= s.rows.length;
      const cursorRow = onOpen ? Math.max(0, s.rows.length - 1) : s.row;
      let start = Math.max(0, Math.min(cursorRow - (LIB_WINDOW - 1), s.rows.length - LIB_WINDOW));
      if (s.rows.length <= LIB_WINDOW) start = 0;
      // Keep the cursor inside the window when it walks upward too.
      if (cursorRow < start) start = cursorRow;
      const visible = s.rows.slice(start, start + LIB_WINDOW);
      const carriedCount = s.rows.filter((r) => r.carried).length;
      const lines = [
        "CHOOSE THIS STORE'S LIBRARIES",
        'OK TICKS A BOX. AISLES BUILD FOR',
        `EVERY LIBRARY CARRIED. (${carriedCount} OF ${s.rows.length})`,
      ];
      visible.forEach((r, i) => {
        const idx = start + i;
        lines.push(sel(!onOpen && idx === s.row, `[${r.carried ? 'X' : ' '}] ${r.name.toUpperCase().slice(0, 32)}`));
      });
      const openLineIdx = lines.length;
      lines.push(sel(onOpen, s.error ? s.error : 'OPEN THE STORE'));
      const cursorLine = onOpen ? openLineIdx : 3 + (s.row - start);
      return { lines, cursorLine };
    }
    case 'sync':
      return {
        lines: [
          'CATALOG SYNC IN PROGRESS',
          '',
          s.stage.slice(0, 40),
          s.pages > 0 ? `PAGES RECEIVED: ${s.pages}` : '',
          '',
          'A LARGE CATALOG TAKES A MINUTE.',
          'THE STORE OPENS WHEN STOCK LANDS.',
        ],
        cursorLine: 2,
      };
    case 'arriving':
      return {
        lines: ['FIRST SHIPMENT ARRIVING', '', 'STOCKING SHELVES...'],
        cursorLine: 2,
      };
    case 'notice': {
      const lines = [
        'DISTRIBUTOR NOT ANSWERING',
        clipTail(s.address, 40),
        s.detail.slice(0, 40),
        '',
        sel(s.row === 0, 'RETRY NOW'),
        sel(s.row === 1, 'CHANGE SERVER'),
        sel(s.row === 2, 'TRY A DEMO STORE'),
        '',
        'RETRYING QUIETLY IN THE BACKGROUND.',
      ];
      return { lines, cursorLine: 4 + s.row };
    }
    case 'plex-pin': {
      const m = Math.floor(Math.max(0, s.secondsLeft) / 60);
      const sec = Math.max(0, s.secondsLeft) % 60;
      const countdown = `${m}:${String(sec).padStart(2, '0')}`;
      return {
        lines: s.browserOpened
          ? [
              'CONNECT WITH PLEX',
              '',
              'A BROWSER WINDOW SHOULD HAVE OPENED',
              'TO APPROVE THIS DEVICE.',
              '',
              'APPROVE THE SIGN-IN, THEN RETURN',
              'HERE.',
              '',
              `WAITING... ${countdown}`,
              'BACK TO CANCEL',
            ]
          : [
              'CONNECT WITH PLEX',
              '',
              'COULD NOT OPEN A BROWSER HERE.',
              'CHECK THE OPERATIONS LOG BELOW FOR',
              'THE SIGN-IN LINK, OPEN IT ELSEWHERE,',
              'AND APPROVE THIS DEVICE.',
              '',
              `WAITING... ${countdown}`,
              'BACK TO CANCEL',
            ],
        cursorLine: s.browserOpened ? 8 : 7,
      };
    }
    case 'plex-servers': {
      const lines = ['PICK YOUR PLEX SERVER', ''];
      s.servers.forEach((server, i) => {
        const tag = server.local ? '' : ' (REMOTE)';
        lines.push(sel(i === s.row, `${server.name.toUpperCase().slice(0, 26)}${tag}`.slice(0, 38)));
      });
      const cursorLine = 2 + s.row;
      return { lines, cursorLine };
    }
  }
}
