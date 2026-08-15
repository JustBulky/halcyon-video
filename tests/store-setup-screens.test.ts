// Issue #41 — unit tests for the NEW STORE SETUP terminal's pure screens:
// row navigation, typed-field editing, the guard rails (no empty address, at
// least one carried library), the actions each screen can emit, and the
// 40-column line contract drawTerminal enforces.
//
//   npm run test:setup

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initialHomeScreen,
  setupScreenKey,
  setupScreenChar,
  setupScreenBackspace,
  setupScreenLines,
  type SetupScreen,
} from '../src/store-setup-screens.ts';

function lines(s: SetupScreen): string[] {
  return setupScreenLines(s).lines;
}

test('home: starts on the address row with the saved address prefilled', () => {
  const s = initialHomeScreen('http://tv:8096');
  assert.equal(s.row, 1);
  assert.equal(s.address, 'http://tv:8096');
  assert.match(lines(s)[0], /NEW STORE SETUP/);
});

test('home: up/down wrap through the four rows', () => {
  let s = initialHomeScreen();
  s = setupScreenKey(s, 'down').state as typeof s;
  assert.equal((s as any).row, 2);
  s = setupScreenKey(setupScreenKey(s, 'down').state, 'down').state as typeof s;
  assert.equal((s as any).row, 0); // wrapped past TRY A DEMO STORE
  s = setupScreenKey(s, 'up').state as typeof s;
  assert.equal((s as any).row, 3);
});

test('home: typing lands in the address only while its row is focused', () => {
  let s: SetupScreen = initialHomeScreen('http://');
  s = setupScreenChar(s, 'x');
  assert.equal((s as any).address, 'http://x');
  s = setupScreenBackspace(s);
  assert.equal((s as any).address, 'http://');
  const onProvider = setupScreenKey(s, 'up').state; // row 0
  assert.equal((setupScreenChar(onProvider, 'x') as any).address, 'http://');
});

test('home: CONNECT without an address is refused with an error line', () => {
  let s: SetupScreen = initialHomeScreen();
  s = setupScreenKey(s, 'down').state; // CONNECT
  const { state, action } = setupScreenKey(s, 'ok');
  assert.equal(action, undefined);
  assert.match((state as any).error, /ADDRESS/);
});

test('home: CONNECT with an address emits connect; demo row emits demo', () => {
  let s: SetupScreen = { ...initialHomeScreen('http://tv:8096'), row: 2 };
  assert.equal(setupScreenKey(s, 'ok').action, 'connect');
  s = { ...s, row: 3 };
  assert.equal(setupScreenKey(s, 'ok').action, 'demo');
});

test('home: OK on the distributor/address rows advances BIOS-style', () => {
  let s: SetupScreen = { ...initialHomeScreen(), row: 0 };
  s = setupScreenKey(s, 'ok').state;
  assert.equal((s as any).row, 1);
  s = setupScreenKey(s, 'ok').state;
  assert.equal((s as any).row, 2);
});

test('manual-auth: sign-in requires a member name; back emits back-home', () => {
  let s: SetupScreen = { kind: 'manual-auth', row: 2, username: '', password: '' };
  const refused = setupScreenKey(s, 'ok');
  assert.equal(refused.action, undefined);
  assert.match((refused.state as any).error, /MEMBER NAME/);
  s = { kind: 'manual-auth', row: 2, username: 'dave', password: '' };
  assert.equal(setupScreenKey(s, 'ok').action, 'sign-in');
  s = { kind: 'manual-auth', row: 3, username: '', password: '' };
  assert.equal(setupScreenKey(s, 'ok').action, 'back-home');
});

test('manual-auth: the password renders masked, never in clear', () => {
  const s: SetupScreen = { kind: 'manual-auth', row: 1, username: 'dave', password: 'hunter2' };
  const all = lines(s).join('\n');
  assert.ok(!all.includes('hunter2'));
  assert.match(all, /\*{7}/);
});

test('libraries: OK toggles a row; OPEN THE STORE needs one carried', () => {
  let s: SetupScreen = {
    kind: 'libraries',
    rows: [
      { id: 'a', name: 'Movies', carried: true },
      { id: 'b', name: 'Kids', carried: false },
    ],
    row: 0,
  };
  s = setupScreenKey(s, 'ok').state;
  assert.equal((s as any).rows[0].carried, false);
  const refused = setupScreenKey({ ...(s as any), row: 2 }, 'ok');
  assert.equal(refused.action, undefined);
  assert.match((refused.state as any).error, /AT LEAST ONE/);
  s = setupScreenKey(s, 'ok').state; // toggle Movies back on
  assert.equal(setupScreenKey({ ...(s as any), row: 2 }, 'ok').action, 'open-store');
});

test('libraries: long lists window around the cursor and keep OPEN last', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: `Library ${i}`, carried: true }));
  const s: SetupScreen = { kind: 'libraries', rows, row: 11 };
  const { lines: ls, cursorLine } = setupScreenLines(s);
  assert.match(ls[cursorLine], /LIBRARY 11/);
  assert.match(ls[ls.length - 1], /OPEN THE STORE/);
  const home: SetupScreen = { kind: 'libraries', rows, row: 0 };
  const first = setupScreenLines(home);
  assert.match(first.lines[first.cursorLine], /LIBRARY 0/);
});

test('home: left/right on the distributor row cycles Jellyfin/Plex', () => {
  let s: SetupScreen = { ...initialHomeScreen(), row: 0 };
  s = setupScreenKey(s, 'right').state;
  assert.equal((s as any).provider, 1);
  assert.match(lines(s)[5], /PLEX/);
  s = setupScreenKey(s, 'right').state;
  assert.equal((s as any).provider, 0); // wraps back to Jellyfin
});

test('home: Plex skips the address row and needs no typed address to connect', () => {
  let s: SetupScreen = { ...initialHomeScreen(), row: 0, provider: 1 };
  s = setupScreenKey(s, 'down').state; // should land on CONNECT (row 2), not ADDRESS (row 1)
  assert.equal((s as any).row, 2);
  assert.equal(setupScreenKey(s, 'ok').action, 'connect');
  assert.ok(lines(s).includes('> CONNECT WITH PLEX'));
  s = setupScreenKey(s, 'down').state;
  assert.equal((s as any).row, 3); // TRY A DEMO STORE
  s = setupScreenKey(s, 'down').state;
  assert.equal((s as any).row, 0); // wraps past DISTRIBUTOR, never touching row 1
});

test('plex-pin: back cancels the wait; the countdown renders mm:ss', () => {
  const s: SetupScreen = { kind: 'plex-pin', secondsLeft: 125, browserOpened: true };
  assert.equal(setupScreenKey(s, 'back').action, 'back-home');
  assert.match(lines(s).join('\n'), /WAITING\.\.\. 2:05/);
});

test('plex-pin: when the browser could not be opened, points at the operations log instead', () => {
  const s: SetupScreen = { kind: 'plex-pin', secondsLeft: 60, browserOpened: false };
  assert.match(lines(s).join('\n'), /OPERATIONS LOG/);
  assert.doesNotMatch(lines(s).join('\n'), /BROWSER WINDOW SHOULD HAVE OPENED/);
});

test('plex-servers: up/down cycle rows, OK picks one, back cancels', () => {
  let s: SetupScreen = {
    kind: 'plex-servers',
    servers: [
      { name: 'Living Room', uri: 'http://10.0.0.5:32400', local: true },
      { name: 'Away Server', uri: 'https://away.example.com:32400', local: false },
    ],
    row: 0,
  };
  assert.match(lines(s)[2], /LIVING ROOM/);
  assert.doesNotMatch(lines(s)[2], /REMOTE/);
  s = setupScreenKey(s, 'down').state;
  assert.equal((s as any).row, 1);
  assert.match(lines(s)[3], /AWAY SERVER \(REMOTE\)/);
  assert.equal(setupScreenKey(s, 'ok').action, 'pick-plex-server');
  assert.equal(setupScreenKey(s, 'back').action, 'back-home');
});

test('notice: rows emit retry / change-server / demo', () => {
  const base: SetupScreen = { kind: 'notice', address: 'http://tv:8096', detail: 'NO ANSWER', row: 0 };
  assert.equal(setupScreenKey(base, 'ok').action, 'retry');
  assert.equal(setupScreenKey({ ...base, row: 1 }, 'ok').action, 'change-server');
  assert.equal(setupScreenKey({ ...base, row: 2 }, 'ok').action, 'demo');
});

test('every screen honors the 40-column CRT clip', () => {
  const long = 'http://a-truly-unreasonably-long-hostname.example.com:8096/jellyfin';
  const screens: SetupScreen[] = [
    { ...initialHomeScreen(long), error: 'X'.repeat(60) },
    { kind: 'dialing', address: long, step: 'S'.repeat(60) },
    { kind: 'members', count: 12 },
    { kind: 'manual-auth', row: 0, username: 'u'.repeat(60), password: 'p'.repeat(60) },
    { kind: 'libraries', rows: [{ id: 'a', name: 'N'.repeat(80), carried: true }], row: 0 },
    { kind: 'sync', stage: 'S'.repeat(80), pages: 12345 },
    { kind: 'arriving' },
    { kind: 'notice', address: long, detail: 'D'.repeat(80), row: 0 },
    { ...initialHomeScreen(long), provider: 1, error: 'X'.repeat(60) },
    { kind: 'plex-pin', secondsLeft: 1800, browserOpened: true },
    { kind: 'plex-servers', servers: [{ name: 'N'.repeat(80), uri: long, local: false }], row: 0 },
  ];
  for (const s of screens) {
    for (const line of lines(s)) {
      assert.ok(line.length <= 40, `line over 40 cols: "${line}" (${line.length})`);
    }
  }
});

test('cursorLine always points at a real line', () => {
  const screens: SetupScreen[] = [
    initialHomeScreen(),
    { kind: 'dialing', address: 'http://tv', step: 'DIALING...' },
    { kind: 'members', count: 2 },
    { kind: 'manual-auth', row: 3, username: '', password: '' },
    { kind: 'libraries', rows: [{ id: 'a', name: 'Movies', carried: true }], row: 1 },
    { kind: 'sync', stage: 'SYNC', pages: 0 },
    { kind: 'arriving' },
    { kind: 'notice', address: 'http://tv', detail: 'NO ANSWER', row: 2 },
    { ...initialHomeScreen(), provider: 1, row: 2 },
    { kind: 'plex-pin', secondsLeft: 300, browserOpened: false },
    { kind: 'plex-servers', servers: [{ name: 'A', uri: 'http://a', local: true }], row: 0 },
  ];
  for (const s of screens) {
    const { lines: ls, cursorLine } = setupScreenLines(s);
    assert.ok(cursorLine >= 0 && cursorLine < ls.length, `cursor ${cursorLine} outside ${ls.length} lines for ${s.kind}`);
  }
});
