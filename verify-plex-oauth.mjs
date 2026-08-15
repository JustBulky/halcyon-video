// One-off harness for the milestone-5 live Plex OAuth PIN sign-in test.
// Drives the CRT setup terminal's NEW STORE SETUP screen (DISTRIBUTOR ->
// PLEX -> CONNECT WITH PLEX), captures the plex.tv approval link from the
// console-log fallback (openUrl() has no system browser to pop in a plain
// puppeteer tab), waits for the user to approve it in their own browser,
// then rides the flow through server pick -> library list -> full sync.
import puppeteer from 'puppeteer';
import { writeFileSync } from 'node:fs';

// Non-headless: the CRT setup terminal is textured onto the 3D scene, so it
// needs a real WebGL context. Headless Chrome's software GL kept failing
// ("BindToCurrentSequence failed") in this sandboxed environment — a real
// window gets actual hardware acceleration instead.
//
// protocolTimeout raised from puppeteer's 30s default: this app's texture/
// shader-compile spike right as the 3D scene finishes loading twice choked
// a CDP round-trip past 30s and killed the whole browser mid-run
// ("Runtime.callFunctionOn timed out") — a real slow patch, not a hang.
const browser = await puppeteer.launch({ headless: false, protocolTimeout: 300000 });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });

let authUrlPrinted = false;
page.on('console', (msg) => {
  const text = msg.text();
  console.log('[page] ' + text);
  if (!authUrlPrinted) {
    const m = text.match(/https:\/\/app\.plex\.tv\/auth[^\s"]*/);
    if (m) {
      authUrlPrinted = true;
      console.log('AUTH_URL: ' + m[0]);
      writeFileSync('auth-url.txt', m[0]);
    }
  }
});
page.on('pageerror', (err) => console.log('PAGEERROR: ' + err.message));

async function screen() {
  return page.evaluate(() => window.__setupScreen || null);
}

async function waitForScreen(predicate, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const s = await screen();
    if (s && predicate(s)) return s;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}. Last screen: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

console.log('Navigating to the dev server...');
// networkidle0 never fires here — the 3D scene keeps background activity
// (textures, continuous rendering) going, so the page never goes network-
// idle even once fully loaded. domcontentloaded + our own screen-state
// polling below is what actually reflects readiness.
await page.goto('http://localhost:1420/', { waitUntil: 'domcontentloaded', timeout: 30000 });

console.log('Waiting for NEW STORE SETUP home screen...');
await waitForScreen((s) => s.kind === 'home', 30000, 'home screen');
console.log('Home screen reached: ' + JSON.stringify(await screen()));

console.log('Up to DISTRIBUTOR row...');
await page.keyboard.press('ArrowUp');
await new Promise((r) => setTimeout(r, 200));

console.log('Right to switch DISTRIBUTOR to PLEX...');
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 200));
console.log('Screen: ' + JSON.stringify(await screen()));

console.log('Down to CONNECT WITH PLEX...');
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 200));
console.log('Screen: ' + JSON.stringify(await screen()));

console.log('Pressing OK...');
await page.keyboard.press('Enter');

console.log('Waiting for the plex-pin screen...');
// Screen is already 'home' right now (we're mid-navigation on it) — only
// treat a LATER return to 'home' as a real failure, once we've actually
// left it once. Matching 'home' from the start would trip on the pre-
// existing state before connectPlex() has had any chance to run.
let leftHome = false;
let s = await waitForScreen((s) => {
  if (s.kind !== 'home') leftHome = true;
  return s.kind === 'plex-pin' || (leftHome && s.kind === 'home');
}, 15000, 'plex-pin screen');
if (s.kind === 'home') throw new Error('CONNECT failed, bounced back to home: ' + JSON.stringify(s));
console.log('On plex-pin screen. Waiting a moment for the approval link to hit the console...');
await new Promise((r) => setTimeout(r, 3000));
if (!authUrlPrinted) console.log('WARNING: no AUTH_URL captured from console yet — check [page] lines above.');

// NOTE: window.__setupScreen only ever exposes {kind, lines, cursorLine} —
// not the full screen object (store-setup-flow.ts's render() deliberately
// keeps this a rendering-only debug hook). Every check below has to work
// off `lines`, not off fields like `.servers`/`.rows`/`.error` that don't
// actually exist on it (an earlier version of this script crashed here
// assuming they did).
console.log('Now waiting up to 29 minutes for PIN approval...');
s = await waitForScreen((s) => s.kind !== 'plex-pin', 29 * 60 * 1000, 'PIN approval');
console.log('Screen after PIN wait: ' + JSON.stringify(s));
if (s.kind === 'home') throw new Error('Plex sign-in failed or timed out: ' + JSON.stringify(s.lines));

if (s.kind === 'plex-servers') {
  console.log('Server picker shown:\n' + s.lines.join('\n'));
  console.log('Picking the first (already-highlighted) server...');
  await page.keyboard.press('Enter');
  s = await waitForScreen((s) => s.kind !== 'plex-servers', 30000, 'library list after server pick');
  console.log('Screen: ' + JSON.stringify(s));
  if (s.kind === 'home') throw new Error('Library list failed: ' + JSON.stringify(s.lines));
}

if (s.kind === 'libraries') {
  // Checkbox rows render as "> [X] NAME" / "  [ ] NAME" (see sel() in
  // store-setup-screens.ts) — count them straight off the rendered lines.
  const n = s.lines.filter((l) => /^[>\s] \[[ X]\]/.test(l)).length;
  console.log(`Libraries screen: ${n} librar${n === 1 ? 'y' : 'ies'}, all carried by default. Navigating to OPEN THE STORE without toggling any...`);
  for (let i = 0; i < n; i++) {
    await page.keyboard.press('ArrowDown');
    await new Promise((r) => setTimeout(r, 150));
  }
  console.log('Screen before OPEN THE STORE: ' + JSON.stringify(await screen()));
  await page.keyboard.press('Enter');
}

console.log('Waiting for the catalog sync to complete (real library — may take a while)...');
const syncStart = Date.now();
for (;;) {
  const cur = await screen();
  console.log('Sync status: ' + JSON.stringify(cur));
  if (!cur || cur.kind === 'arriving') { console.log('Reached ARRIVING — sync complete.'); break; }
  if (cur.kind === 'home') throw new Error('Sync failed: ' + JSON.stringify(cur.lines));
  if (Date.now() - syncStart > 45 * 60 * 1000) throw new Error('Sync timed out after 45 minutes.');
  await new Promise((r) => setTimeout(r, 3000));
}

await new Promise((r) => setTimeout(r, 8000));
await page.mouse.move(640, 400);
await page.mouse.move(660, 420);
await new Promise((r) => setTimeout(r, 3000));
await page.screenshot({ path: 'verify-plex-oauth.png' });
console.log('DONE. Screenshot saved to verify-plex-oauth.png');
await browser.close();
process.exit(0);
