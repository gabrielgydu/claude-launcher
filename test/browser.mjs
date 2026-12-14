// Dictation in a real browser: Chromium with a fake microphone playing an
// espeak-ng clip, against the real server.mjs (and so real ffmpeg on whatever
// Chromium's MediaRecorder produced) with a stand-in stt behind it.
//
//   node test/browser.mjs
//
// Chromium records MP4 or WebM with Opus, never the AAC an iPhone produces, so
// this covers the page's plumbing; test/transcribe.test.mjs covers iOS-shaped
// uploads on the server side.
//
// /api/launch never reaches the server: a launch would start a real tmux + claude
// session. It is aborted at the network layer, except in (l) and (m), where the
// launches of stop & send and of the OpenCode button are answered by a page route.
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {
  missingTools, makeClips, probeAudio, startSttStub, startServer, baseConfig, waitFor,
  startUsageStubs, claudeCacheLines, codexResult,
} from './harness.mjs';

// The app has no npm dependencies, so there is no local node_modules to find
// Playwright in unless someone installed one: fall back to the global install.
async function loadPlaywright() {
  try { return await import('playwright'); } catch { /* not installed locally */ }
  const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
  return import(pathToFileURL(path.join(globalRoot, 'playwright', 'index.mjs')).href);
}
const { chromium } = await loadPlaywright();

// What the stub "hears", padded to prove the page gets trimmed text.
const STUB_TEXT = 'the null check in the parser and';
const DRAFT_KEY = 'claude-launcher.draft';
const OPENCODE_MODE = { id: 'opencode', agent: 'opencode', label: 'OpenCode', subtitle: 'last-used model', args: [] };
const PENDING_KEY = 'claude-launcher.dictation';

let passed = 0;
let failures = 0;
function check(label, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`  ok    ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? `   ${detail}` : ''}`);
  }
}

const missing = await missingTools();
if (missing.length) {
  console.log(`SKIPPED: needs ${missing.join(', ')}`);
  process.exit(0);
}

const work = await mkdtemp(path.join(os.tmpdir(), 'claude-launcher-browser-'));
let stub;
let usageStubs;
let server;
let browser;
// A hung wait must not leave the server, the stub or Chromium behind.
const watchdog = setTimeout(() => {
  console.log('FAIL  the run took longer than 3 minutes');
  failures++;
  cleanup().finally(() => process.exit(1));
}, 3 * 60 * 1000);

async function cleanup() {
  if (browser) await browser.close().catch(() => {});
  if (server) await server.stop().catch(() => {});
  if (stub) await stub.close().catch(() => {});
  if (usageStubs) await usageStubs.close().catch(() => {});
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

try {
  const clips = await makeClips(work, 'Please fix the failing upload test and then run the whole suite again.');
  stub = await startSttStub({ text: `  ${STUB_TEXT}  `, language: 'en' });
  // The usage line shows all run long: one limit under 75 %, one at the accent, one
  // at --meter-full. Resets a few days and a few hours away.
  usageStubs = await startUsageStubs();
  const hour = 3600 * 1000;
  await usageStubs.setCache(claudeCacheLines({ sevenDay: 22, sevenReset: new Date(Date.now() + 73.5 * hour).toISOString(), fable: 80 }));
  await usageStubs.setCodexPlan({ result: codexResult({ primary: 95, primaryResetsAt: Math.round((Date.now() + 2.5 * hour) / 1000), secondary: 15 }) });
  const config = { ...baseConfig(), modes: [...baseConfig().modes, OPENCODE_MODE] };
  server = await startServer({
    config,
    env: { ...stub.env, ...usageStubs.env },
  });
  const BASE = server.base;

  browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream', // auto-accept the permission prompt
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${clips.wav}`,
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    permissions: ['microphone'],
  });

  let launchCalls = 0;
  await context.route('**/api/launch', (route) => { launchCalls++; route.abort(); });
  const uploads = []; // every POST /api/transcribe the page made
  const consoleErrors = [];
  const page = await context.newPage();
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/transcribe') {
      uploads.push({ type: r.headers()['content-type'], size: (r.postDataBuffer() || Buffer.alloc(0)).length });
    }
  });
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} @ ${(m.location() || {}).url || ''}`); });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

  const phase = () => page.getAttribute('#promptField', 'data-dictation');
  const waitPhase = (want, timeout = 20000) => page.waitForFunction(
    (p) => document.getElementById('promptField').dataset.dictation === p, want, { timeout });
  const launchDisabled = () => page.$$eval('.mode-btn', (bs) => bs.length > 0 && bs.every((b) => b.disabled));
  const launchEnabled = () => page.$$eval('.mode-btn', (bs) => bs.length > 0 && bs.every((b) => !b.disabled));
  const micDisabled = () => page.$eval('#micBtn', (b) => b.disabled);
  const toastShown = () => page.$eval('#toast', (t) => !t.classList.contains('hidden'));
  const toastText = async () => ((await toastShown()) ? page.textContent('#toast') : '');
  // The page's next fetch of `path` settles with `reply` ({ status, body } or
  // { reject: message }) without touching the network, so the client's handling
  // of each answer can be checked exactly.
  const scriptNextFetch = (path, reply) => page.evaluate(({ path, reply }) => {
    const real = window.fetch;
    window.fetch = (url, opts) => {
      if (String(url) !== path) return real(url, opts);
      window.fetch = real;
      if (reply.reject) return Promise.reject(new TypeError(reply.reject));
      return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } }));
    };
  }, { path, reply });
  const value = () => page.inputValue('#prompt');
  const stored = (key) => page.evaluate((k) => localStorage.getItem(k), key);
  const seconds = (clock) => { const [m, s] = String(clock).split(':').map(Number); return m * 60 + s; };
  const load = async () => {
    await page.waitForSelector('.mode-btn');
    await page.waitForSelector('#micBtn:not([hidden])', { timeout: 5000 }).catch(() => {});
  };
  // Records `ms` of the fake microphone and taps stop.
  const dictate = async (ms) => {
    await page.click('#micBtn');
    await waitPhase('recording');
    await page.waitForTimeout(ms);
    await page.click('#micBtn');
  };
  // The same, stopped with stop & send instead.
  const dictateAndSend = async (ms) => {
    await page.click('#micBtn');
    await waitPhase('recording');
    await page.waitForTimeout(ms);
    await page.click('#sendBtn');
  };

  // ---------- (a) record, stop, insert at the caret ----------
  console.log('\n(a) dictate into the middle of the prompt');
  await page.goto(BASE);
  await load();
  check('mic button shown (server reports dictation available)', await page.isVisible('#micBtn'));
  await page.fill('#prompt', 'Fix the bug');
  await page.click('#prompt');
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight'); // Fix|_the bug
  check('caret placed after "Fix"', (await page.$eval('#prompt', (t) => t.selectionStart)) === 3);

  await page.click('#micBtn');
  await waitPhase('recording');
  check('mic shows pressed while recording', (await page.getAttribute('#micBtn', 'aria-pressed')) === 'true');
  check('launch buttons disabled while recording', await launchDisabled());
  check('recording bar visible', await page.isVisible('#dictateBar'));
  await page.waitForTimeout(1200);
  const t1 = seconds(await page.textContent('#dictateElapsed'));
  let peak = 0;
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(200);
    const tf = await page.$eval('#dictateLevel', (s) => s.style.transform);
    peak = Math.max(peak, Number((/scaleX\(([\d.]+)\)/.exec(tf) || [])[1] || 0));
  }
  const t2 = seconds(await page.textContent('#dictateElapsed'));
  check('elapsed timer advances', t2 >= t1 + 1 && t2 >= 3, `${t1} s -> ${t2} s`);
  check('level meter moves with the fake mic', peak > 0.05, `peak scaleX ${peak}`);
  check('launch buttons still disabled after 3 s', await launchDisabled());

  await page.click('#micBtn'); // stop
  await waitPhase('transcribing', 5000);
  check('launch buttons disabled while transcribing', await launchDisabled());
  await waitPhase('idle');
  const expectA = `Fix ${STUB_TEXT} the bug`;
  const vA = await value();
  check('transcript inserted at the caret with one space each side', vA === expectA, JSON.stringify(vA));
  check('caret left after the inserted text',
    (await page.$eval('#prompt', (t) => t.selectionStart)) === `Fix ${STUB_TEXT}`.length);
  check('launch buttons re-enabled', await launchEnabled());
  check('microphone released', await page.evaluate(() => !dict.stream && !dict.recorder && !dict.audioCtx));
  check('pending job id cleared', (await stored(PENDING_KEY)) === null);
  check('one upload, typed audio/*', uploads.length === 1 && /^audio\//.test(uploads[0].type || ''), JSON.stringify(uploads));
  check('the server passed one clip on to stt', stub.calls.length === 1, `stt calls: ${stub.calls.length}`);
  if (stub.calls.length) {
    // Proves ffmpeg on the server decoded what Chromium's MediaRecorder wrote,
    // and that the clip covers the whole recording (about t2 + the stop flush).
    const sent = path.join(work, 'sent.mp3');
    await writeFile(sent, stub.calls[0].audio);
    const a = await probeAudio(sent);
    check('clip decoded on the server: mp3, mono 16 kHz, as long as the recording',
      a.codec === 'mp3' && a.channels === 1 && a.sampleRate === 16000 && a.duration > t2 - 0.5 && a.duration < t2 + 2.5,
      JSON.stringify(a));
  }
  console.log(`  info  page recorded ${uploads[0] && uploads[0].type}, ${uploads[0] && uploads[0].size} B`);

  // ---------- (b) the draft survives a reload ----------
  console.log('\n(b) draft persists across a reload');
  await page.click('#prompt');
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' now');
  // Reload straight away, inside the 400 ms autosave debounce: pagehide must save it.
  await page.reload();
  await load();
  const vB = await value();
  check('draft restored after reload (saved on pagehide)', vB === `${expectA} now`, JSON.stringify(vB));
  check('draft stored in localStorage', (await stored(DRAFT_KEY)) === vB);

  // ---------- (c) cancel discards ----------
  console.log('\n(c) cancel discards the recording');
  const uploadsBefore = uploads.length;
  await page.click('#micBtn');
  await waitPhase('recording');
  await page.waitForTimeout(1500);
  await page.click('#dictateCancel');
  check('cancel returns to idle at once', (await phase()) === 'idle');
  await page.waitForTimeout(2000);
  check('no POST /api/transcribe after cancel', uploads.length === uploadsBefore, `${uploads.length - uploadsBefore} made`);
  check('prompt untouched by cancel', (await value()) === vB);
  check('launch buttons enabled after cancel', await launchEnabled());
  check('microphone released after cancel', await page.evaluate(() => !dict.stream && !dict.recorder));

  // ---------- (d) server error -> kept in the bar -> Retry succeeds ----------
  console.log('\n(d) a failed transcription stays in the bar, and Retry re-sends it');
  stub.outcomes.push({ exit: 4, message: 'the audio could not be decoded' });
  const beforeD = await value();
  const uploadsBeforeD = uploads.length;
  await dictate(2000);
  await waitPhase('failed');
  check('the bar shows the server message', /could not be decoded/.test(await page.textContent('#dictateStatus')),
    JSON.stringify(await page.textContent('#dictateStatus')));
  check('Retry and Discard offered in the bar',
    await page.isVisible('#dictateRetry') && (await page.textContent('#dictateCancel')) === 'Discard');
  check('nothing inserted on error', (await value()) === beforeD);
  check('launch buttons enabled while a failure is kept', await launchEnabled());
  check('mic enabled while a failure is kept', !(await micDisabled()));
  // Regression: Retry used to live only in a toast, which sat over the launch
  // buttons and vanished on any tap or newer toast.
  check('no toast over the launch buttons', !(await toastShown()));
  for (const [w, h] of [[390, 844], [375, 667]]) {
    await page.setViewportSize({ width: w, height: h });
    check(`launch buttons fully on screen and uncovered at ${w}x${h}`, await page.$$eval('.mode-btn', (bs) => bs.every((b) => {
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.top >= 0 && r.bottom <= window.innerHeight && (hit === b || b.contains(hit));
    })));
  }
  // The launch buttons follow the field above them at the shell's 18 px gap, at
  // any height: pinned to the bottom they left a hole above them on a tall phone.
  const gapAbove = (sel) => page.evaluate((s) => Math.round(document.querySelector('.launch').getBoundingClientRect().top
    - document.querySelector(s).getBoundingClientRect().bottom), sel);
  for (const [w, h] of [[430, 932], [390, 844], [320, 568]]) {
    await page.setViewportSize({ width: w, height: h });
    const gap = await gapAbove('#modelField');
    check(`at ${w}x${h} the launch buttons sit 18 px under the model row`, gap === 18, `${gap} px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => toast('Some unrelated error', 'err'));
  await page.click('#toast'); // a tap on a toast dismisses it
  check('another toast, and tapping it, leave Retry in place', await page.isVisible('#dictateRetry'));
  await page.click('#dictateRetry');
  await waitPhase('transcribing', 5000);
  await waitPhase('idle');
  const vD = await value();
  check('Retry transcribes and inserts', vD.split(STUB_TEXT).length - 1 === 2, JSON.stringify(vD));
  const [failedUpload, retriedUpload] = uploads.slice(uploadsBeforeD);
  check('Retry re-sent the same recording', uploads.length === uploadsBeforeD + 2
    && failedUpload.size > 0 && failedUpload.size === retriedUpload.size, JSON.stringify(uploads.slice(uploadsBeforeD)));
  check('bar hidden after the retry succeeded', !(await page.isVisible('#dictateBar')));

  // ---------- (d2) a new recording replaces a kept failure ----------
  console.log('\n(d2) a new recording replaces the kept failure');
  stub.outcomes.push({ exit: 4, message: 'the audio could not be decoded' });
  await dictate(1500);
  await waitPhase('failed');
  await page.click('#micBtn');
  await waitPhase('recording');
  check('recording again leaves no Retry on screen', !(await page.isVisible('#dictateRetry')));
  await page.waitForTimeout(1500);
  await page.click('#micBtn');
  await waitPhase('idle');
  check('the new dictation inserts', (await value()).split(STUB_TEXT).length - 1 === 3);
  // And Discard drops a kept failure outright.
  stub.outcomes.push({ exit: 4, message: 'the audio could not be decoded' });
  await dictate(1500);
  await waitPhase('failed');
  await page.click('#dictateCancel');
  check('Discard returns to idle and drops the clip',
    (await phase()) === 'idle' && (await page.evaluate(() => dict.blob === null && dict.retryKind === null)));

  // ---------- (d3) no Retry where a retry can only fail the same way ----------
  console.log('\n(d3) Retry only where it can help');
  // 0.2 s of audio: what a quick tap-tap on the mic uploads.
  const shortClip = (await readFile(clips.short)).toString('base64');
  const sendShort = () => page.evaluate((b64) => {
    dict.blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'audio/mp4' });
    uploadDictation();
  }, shortClip);
  const beforeD3 = await value();
  await sendShort();
  await waitPhase('transcribing', 5000);
  await waitPhase('idle');
  check('too short: a plain message and no Retry',
    /Too short/.test(await toastText()) && !(await page.isVisible('#dictateBar')), JSON.stringify(await toastText()));
  check('too short: the clip is dropped, nothing inserted',
    (await page.evaluate(() => dict.blob === null)) && (await value()) === beforeD3);
  for (const [label, reply, want, retry] of [
    ['503 (dictation off on the PC)', { status: 503, body: { error: 'soniox_api_key is not set in ~/.config/stt/config' } }, /unavailable on the PC: soniox_api_key is not set/, false],
    ['413 (too large)', { status: 413, body: { error: 'audio is larger than 26214400 bytes' } }, /too large to send/, false],
    ['415', { status: 415, body: { error: 'content-type must be audio/*' } }, /refused/, false],
    ['429 (PC busy)', { status: 429, body: { error: 'too many transcriptions in progress' } }, /busy/, true],
    ['502', { status: 502, body: { error: 'bad gateway' } }, /Upload failed/, true],
    ['network error', { reject: 'Load failed' }, /Could not reach the PC \(Load failed\)/, true],
  ]) {
    await scriptNextFetch('/api/transcribe', reply);
    await sendShort();
    await waitPhase(retry ? 'failed' : 'idle');
    const msg = retry ? await page.textContent('#dictateStatus') : await toastText();
    check(`${label}: ${retry ? 'kept with Retry' : 'no Retry'}`, want.test(msg)
      && (await page.isVisible('#dictateRetry')) === retry, JSON.stringify(msg));
    if (retry) await page.click('#dictateCancel'); // Discard
  }

  // ---------- (e) a reload mid-transcription resumes the job ----------
  console.log('\n(e) reload while transcribing: the pending job is resumed, 15 min on');
  stub.outcomes.push({ hold: true });
  const heldBefore = stub.calls.length;
  await dictate(2000);
  await waitPhase('transcribing', 5000);
  const pendingSaved = await waitFor(() => stored(PENDING_KEY), { timeout: 10000 });
  check('pending job id saved in localStorage', !!pendingSaved, String(pendingSaved));
  check('job reached stt and is held there',
    await waitFor(() => stub.calls.length === heldBefore + 1, { timeout: 10000 }));
  // As if iOS had killed the app and it was reopened a quarter of an hour later:
  // past the old 10-minute window, inside the server's 30.
  await page.evaluate((k) => {
    const p = JSON.parse(localStorage.getItem(k));
    p.startedAt = Date.now() - 15 * 60 * 1000;
    localStorage.setItem(k, JSON.stringify(p));
  }, PENDING_KEY);
  const beforeE = await value();
  await page.reload();
  await page.waitForSelector('.mode-btn');
  await waitPhase('transcribing', 5000).catch(() => {});
  check('after reload the page is still transcribing', (await phase()) === 'transcribing', await phase());
  check('launch buttons disabled while the resumed job runs', await launchDisabled());
  check('Cancel offered while transcribing', await page.isVisible('#dictateCancel'));
  stub.release();
  await waitPhase('idle');
  const vE = await value();
  check('resumed transcript appended to the restored draft', vE === `${beforeE} ${STUB_TEXT}`, JSON.stringify(vE));
  check('a notice says where the text came from', /Added a dictation from 15 min ago/.test(await toastText()),
    JSON.stringify(await toastText()));
  check('pending job id cleared after resume', (await stored(PENDING_KEY)) === null);
  check('launch buttons re-enabled after resume', await launchEnabled());

  // ---------- (e2) one too old to resume is reported, not dropped silently ----------
  console.log('\n(e2) a pending job past the resume window');
  await page.evaluate(([k, id]) => localStorage.setItem(k, JSON.stringify({ id, startedAt: Date.now() - 40 * 60 * 1000 })),
    [PENDING_KEY, randomUUID()]);
  const beforeE2 = await value();
  await page.reload();
  await load();
  await page.waitForTimeout(300);
  check('told the dictation expired', /from 40 min ago had expired/.test(await toastText()), JSON.stringify(await toastText()));
  check('idle, pending id removed, draft intact',
    (await phase()) === 'idle' && (await stored(PENDING_KEY)) === null && (await value()) === beforeE2);

  // ---------- (g) Cancel while transcribing: a hung poll is no trap ----------
  console.log('\n(g) a hung poll: Cancel frees the page and keeps the job for Retry');
  const hung = [];
  await page.route('**/api/transcribe/*', (route) => { hung.push(route); }); // never answered
  stub.outcomes.push({ hold: true });
  const heldG = stub.calls.length;
  await dictate(1500);
  await waitPhase('transcribing', 5000);
  check('poll hangs', await waitFor(() => hung.length > 0, { timeout: 10000 }));
  check('job reached stt', await waitFor(() => stub.calls.length === heldG + 1, { timeout: 10000 }));
  check('Cancel shown while transcribing', (await page.isVisible('#dictateCancel'))
    && (await page.textContent('#dictateCancel')) === 'Cancel');
  const uploadsG = uploads.length;
  await page.click('#dictateCancel');
  check('Cancel stops waiting at once, keeping the job for Retry', (await phase()) === 'failed'
    && /Stopped waiting/.test(await page.textContent('#dictateStatus')) && (await page.isVisible('#dictateRetry')));
  check('launch and mic usable again', (await launchEnabled()) && !(await micDisabled()));
  check('the hung request was aborted', await page.evaluate(() => dict.inflight === null));
  check('a reload would not resume what was cancelled', (await stored(PENDING_KEY)) === null);
  await page.unroute('**/api/transcribe/*');
  for (const r of hung) await r.abort().catch(() => {}); // already aborted by the page
  await page.click('#dictateRetry');
  await waitPhase('transcribing', 5000);
  check('waiting again is resumable after a reload again',
    JSON.parse((await stored(PENDING_KEY)) || '{}').id === (await page.evaluate(() => dict.jobId)));
  stub.release();
  await waitPhase('idle');
  check('Retry waited on the same job instead of uploading again',
    uploads.length === uploadsG && stub.calls.length === heldG + 1, `${uploads.length - uploadsG} uploads`);
  check('its text is inserted', (await value()).endsWith(STUB_TEXT), JSON.stringify(await value()));

  // ---------- (h) a failed poll after a long suspend ----------
  console.log('\n(h) the first poll after a long suspend fails');
  stub.outcomes.push({ hold: true });
  const heldH = stub.calls.length;
  await dictate(1500);
  await waitPhase('transcribing', 5000);
  check('job reached stt', await waitFor(() => stub.calls.length === heldH + 1, { timeout: 10000 }));
  // The page was frozen past the 4-minute deadline; the first request after it
  // fails because the network isn't back yet. Set up in one task, so no regular
  // poll can slip in between.
  await page.evaluate(async () => {
    while (dict.inflight) await new Promise((r) => setTimeout(r, 10));
    const real = window.fetch;
    window.fetch = () => { window.fetch = real; return Promise.reject(new TypeError('Load failed')); };
    dict.pollDeadline = Date.now() - 1000;
    schedulePoll(0);
  });
  await waitFor(() => page.evaluate(() => dict.pollErrors > 0 || dict.phase !== 'transcribing'), { timeout: 5000 });
  check('one failed poll does not end the dictation', (await phase()) === 'transcribing',
    `${await phase()}: ${await page.textContent('#dictateStatus')}`);
  stub.release();
  await waitPhase('idle');
  check('the transcript still lands', (await value()).endsWith(STUB_TEXT));
  // Coming back to the page gives a stale deadline a fresh minute.
  const extended = await page.evaluate(() => {
    const saved = [dict.phase, dict.jobId, dict.pollDeadline];
    dict.phase = 'transcribing';
    dict.jobId = 'not-a-job';
    dict.pollDeadline = Date.now() - 1000;
    document.dispatchEvent(new Event('visibilitychange'));
    const ok = dict.pollDeadline > Date.now() + 50 * 1000;
    clearTimeout(dict.pollTimer);
    [dict.phase, dict.jobId, dict.pollDeadline] = saved;
    return ok;
  });
  check('visibilitychange extends a deadline that ran on while frozen', extended);

  // ---------- (i) a kept 'poll' failure and a new recording ----------
  console.log('\n(i) a new recording drops the old job\'s pending id');
  stub.outcomes.push({ hold: true });
  await dictate(1500);
  await waitPhase('transcribing', 5000);
  await waitFor(() => stored(PENDING_KEY), { timeout: 10000 });
  await page.evaluate(async () => {
    while (dict.inflight) await new Promise((r) => setTimeout(r, 10));
    const real = window.fetch;
    window.fetch = () => { window.fetch = real; return Promise.reject(new TypeError('Load failed')); };
    dict.pollErrors = POLL_MAX_ERRORS - 1;
    schedulePoll(0);
  });
  await waitPhase('failed', 5000);
  check('lost contact: kept for Retry, pending id kept for a reload',
    /Lost contact/.test(await page.textContent('#dictateStatus')) && !!(await stored(PENDING_KEY)));
  await page.click('#micBtn');
  await waitPhase('recording');
  check('a new recording removes the old pending id', (await stored(PENDING_KEY)) === null);
  await page.click('#dictateCancel');
  check('cancel leaves nothing to resume', (await phase()) === 'idle' && (await stored(PENDING_KEY)) === null);
  stub.release();

  // ---------- (l) stop & send ----------
  console.log('\n(l) stop & send: transcribe, then launch the first mode');
  // Answered here, never by the server: a real launch starts tmux + claude. A page
  // route wins over the context's abort-everything one, which stays as the net.
  const launches = [];
  // What the server answers for each agent.
  const launchReply = (body) => (body.mode === 'opencode'
    ? { ok: true, session: 'stub-oc', target: 'stub-dir:3', dir: '~', agent: 'opencode', mode: 'opencode', label: 'OpenCode', model: null, remoteControl: false }
    : { ok: true, session: 'stub-session', dir: '~', agent: 'claude', mode: 'normal', label: 'Claude', model: 'opus', remoteControl: true });
  await page.route('**/api/launch', (route) => {
    const body = route.request().postDataJSON();
    launches.push(body);
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(launchReply(body)) });
  });
  check('stop & send hidden when not recording', !(await page.isVisible('#sendBtn')));
  check('stop & send names the mode it starts', (await page.getAttribute('#sendBtn', 'aria-label')) === 'Stop and start Claude');
  await page.fill('#prompt', 'Look at');
  await page.click('#micBtn');
  await waitPhase('recording');
  check('stop & send shown next to stop while recording', await page.isVisible('#sendBtn'));
  for (const [w, h] of [[390, 844], [320, 568]]) {
    await page.setViewportSize({ width: w, height: h });
    check(`at ${w}x${h} stop & send and stop are both tappable, apart, inside the prompt box`, await page.evaluate(() => {
      const box = document.getElementById('promptBox').getBoundingClientRect();
      const [s, m] = ['sendBtn', 'micBtn'].map((id) => document.getElementById(id));
      const [rs, rm] = [s, m].map((b) => b.getBoundingClientRect());
      const hit = (b, r) => b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      const inside = (r) => r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
      return rs.right + 8 <= rm.left && inside(rs) && inside(rm) && hit(s, rs) && hit(m, rm);
    }));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  check('the text column clears both buttons', await page.evaluate(() => {
    const ta = document.getElementById('prompt');
    const r = ta.getBoundingClientRect();
    const textRight = r.right - parseFloat(getComputedStyle(ta).paddingRight);
    return textRight <= document.getElementById('sendBtn').getBoundingClientRect().left;
  }));
  await page.waitForTimeout(1500);
  await page.click('#sendBtn');
  await waitPhase('transcribing', 5000);
  check('status says a launch follows', /then starting Claude/.test(await page.textContent('#dictateStatus')),
    JSON.stringify(await page.textContent('#dictateStatus')));
  check('launch buttons disabled while it transcribes', await launchDisabled());
  check('nothing launched before the transcript lands', launches.length === 0);
  await waitPhase('idle');
  check('launched once the transcript landed', await waitFor(() => launches.length === 1, { timeout: 5000 }), `${launches.length} launches`);
  const sent = launches[0] || {};
  check('launch carried the prompt with the transcript in it, in the first mode',
    sent.prompt === `Look at ${STUB_TEXT}` && sent.mode === 'normal' && sent.model === 'opus', JSON.stringify(sent));
  check('started toast points at the Claude app, prompt cleared after the launch',
    /Started.*Claude app/.test(await toastText()) && (await value()) === '' && (await stored(DRAFT_KEY)) === null,
    JSON.stringify(await toastText()));
  check('launch buttons enabled again', await waitFor(launchEnabled, { timeout: 3000 }));

  console.log('\n(l2) stop & send that does not get as far as a launch');
  // A failed transcription keeps the clip for Retry, and Retry only inserts.
  stub.outcomes.push({ exit: 4, message: 'the audio could not be decoded' });
  await dictateAndSend(1500);
  await waitPhase('failed');
  await page.click('#dictateRetry');
  await waitPhase('transcribing', 5000);
  check('Retry after a failed stop & send says nothing about starting',
    !/starting/.test(await page.textContent('#dictateStatus')));
  await waitPhase('idle');
  check('failed stop & send: Retry inserts and launches nothing',
    (await value()) === STUB_TEXT && launches.length === 1, `${JSON.stringify(await value())}, ${launches.length} launches`);
  // Cancel while it transcribes calls the launch off; Retry waits on the same job.
  stub.outcomes.push({ hold: true });
  const heldL = stub.calls.length;
  await dictateAndSend(1500);
  await waitPhase('transcribing', 5000);
  await waitFor(() => stub.calls.length === heldL + 1, { timeout: 10000 });
  await page.click('#dictateCancel');
  check('Cancel during stop & send keeps the job for Retry', (await phase()) === 'failed');
  await page.click('#dictateRetry');
  stub.release();
  await waitPhase('idle');
  check('cancelled stop & send: its text lands, nothing launched',
    (await value()) === `${STUB_TEXT} ${STUB_TEXT}` && launches.length === 1, `${JSON.stringify(await value())}, ${launches.length} launches`);
  // Nothing heard: no session with a prompt nobody said.
  await page.fill('#prompt', '');
  stub.outcomes.push({ text: '' });
  await dictateAndSend(1500);
  await waitPhase('idle');
  check('no speech: nothing started, and the toast says so',
    /nothing was started/.test(await toastText()) && launches.length === 1, JSON.stringify(await toastText()));
  // The launch itself fails: the dictated prompt must still be there. Scripted in
  // the page, not routed: a real 500 logs a console error.
  await page.fill('#prompt', 'Then');
  await scriptNextFetch('/api/launch', { status: 500, body: { error: 'failed to create tmux session: boom' } });
  await dictateAndSend(1500);
  await waitPhase('idle');
  check('launch fails: error shown, dictated prompt kept',
    await waitFor(async () => /boom/.test(await toastText()), { timeout: 5000 }) && (await value()) === `Then ${STUB_TEXT}`,
    `${JSON.stringify(await toastText())} ${JSON.stringify(await value())}`);
  check('launch buttons usable after the failed launch', await waitFor(launchEnabled, { timeout: 3000 }));
  // A plain stop never launches (also covered by "/api/launch never called").
  await dictate(1500);
  await waitPhase('idle');
  check('plain stop: inserted, not launched', (await value()) === `Then ${STUB_TEXT} ${STUB_TEXT}` && launches.length === 1);

  // ---------- (m) the agent toggle ----------
  console.log('\n(m) agent toggle: the title\'s first word');
  const modeIds = () => page.$$eval('.mode-btn', (bs) => bs.map((b) => b.dataset.mode).join(','));
  const title = () => page.innerText('.top h1');
  check('toggle shown, on Claude, as the title\'s first word',
    (await page.isVisible('#agentToggle')) && (await page.$eval('#agentToggle', (b) => b.parentElement.tagName)) === 'H1'
    && (await title()) === 'Claude Launcher', JSON.stringify(await title()));
  check('the fixed "Claude" is hidden while the toggle shows', !(await page.isVisible('.title-agent')));
  // Plain text, not a control: no fill, no border, no padding, the h1's font and colour.
  const looksLikeText = await page.$eval('#agentToggle', (b) => {
    const [cb, ch] = [b, b.parentElement].map((e) => getComputedStyle(e));
    return cb.backgroundColor === 'rgba(0, 0, 0, 0)' && cb.backgroundImage === 'none' && cb.borderTopWidth === '0px'
      && cb.paddingLeft === '0px' && cb.paddingRight === '0px'
      && ['fontSize', 'fontWeight', 'fontFamily', 'letterSpacing', 'color'].every((k) => cb[k] === ch[k]);
  });
  check('the toggle looks like the rest of the title', looksLikeText);
  check('Claude: its two modes and the model row', (await modeIds()) === 'normal,ultracode' && (await page.isVisible('#modelField')));
  // Title and sessions button on one line, apart, untruncated, on screen, with either agent's name.
  const titleFits = () => page.evaluate(() => {
    const [h1, s] = ['.top h1', '#sessionsBtn'].map((q) => document.querySelector(q));
    const [rh, rs] = [h1, s].map((e) => e.getBoundingClientRect());
    const mid = (r) => r.top + r.height / 2;
    return rh.left >= 0 && rh.right <= rs.left && rs.right <= innerWidth
      && h1.scrollWidth <= h1.clientWidth && Math.abs(mid(rh) - mid(rs)) < 6;
  });
  for (const agent of ['Claude', 'OpenCode']) {
    if ((await page.innerText('#agentToggle')) !== agent) await page.click('#agentToggle');
    for (const [w, h] of [[430, 932], [390, 844], [375, 667], [320, 568]]) {
      await page.setViewportSize({ width: w, height: h });
      check(`at ${w}x${h} "${agent} Launcher" and sessions fit on one line`, await titleFits());
    }
  }
  await page.click('#agentToggle'); // back to Claude
  await page.setViewportSize({ width: 390, height: 844 });
  // Every colour on screen, gradients included, that is not a shade of gray.
  const colourful = () => page.evaluate(() => {
    const rgbs = (v) => [...String(v).matchAll(/rgba?\(([^)]+)\)/g)].map((m) => m[1].split(',').map(parseFloat));
    const out = [];
    for (const el of [document.body, ...document.querySelectorAll('body *')]) {
      if (!el.getClientRects().length) continue; // not rendered
      const cs = getComputedStyle(el);
      for (const prop of ['color', 'backgroundColor', 'borderTopColor', 'backgroundImage']) {
        for (const [r, g, b, a] of rgbs(cs[prop])) {
          if (a !== 0 && Math.max(r, g, b) - Math.min(r, g, b) > 2) out.push(`${el.id || el.className || el.tagName}.${prop}`);
        }
      }
    }
    return out;
  });
  const themeColor = () => page.getAttribute('meta[name="theme-color"]', 'content');
  check('Claude theme is in colour (the gray check can tell)', (await colourful()).length > 0);
  check('on Claude before the tap', (await title()) === 'Claude Launcher', JSON.stringify(await title()));
  await page.click('#agentToggle');
  check('OpenCode: only its mode, no model row', (await modeIds()) === 'opencode' && !(await page.isVisible('#modelField')),
    await modeIds());
  const ocGap = await gapAbove('#promptField');
  check('OpenCode: its button sits 18 px under the prompt', ocGap === 18, `${ocGap} px`);
  check('a tap on the word made the title "OpenCode Launcher"', (await title()) === 'OpenCode Launcher'
    && (await page.getAttribute('#agentToggle', 'aria-label')) === 'Agent: OpenCode. Tap for Claude', JSON.stringify(await title()));
  // Waited for: the mic button eases its colours over 0.2 s.
  check('OpenCode theme: black background, only black, white and gray on screen',
    (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === 'rgb(0, 0, 0)'
    && await waitFor(async () => (await colourful()).length === 0, { timeout: 2000 }),
    JSON.stringify(await colourful()));
  check('OpenCode theme: black status bar', (await themeColor()) === '#000000', await themeColor());
  check('stop & send names OpenCode', (await page.getAttribute('#sendBtn', 'aria-label')) === 'Stop and start OpenCode');
  await page.fill('#prompt', 'Fix the parser');
  const beforeM = launches.length;
  await page.click('.mode-btn[data-mode="opencode"]');
  check('OpenCode button launched once', await waitFor(() => launches.length === beforeM + 1, { timeout: 5000 }));
  const sentM = launches[beforeM] || {};
  check('its launch: mode opencode, the prompt, no model', sentM.mode === 'opencode' && sentM.prompt === 'Fix the parser'
    && !('model' in sentM), JSON.stringify(sentM));
  check('toast says how to attach, not the Claude app',
    await waitFor(async () => /tmux attach -t stub-dir:3/.test(await toastText()), { timeout: 3000 }) && !/Claude app/.test(await toastText()),
    JSON.stringify(await toastText()));
  await waitFor(launchEnabled, { timeout: 3000 });
  await dictateAndSend(1500);
  await waitPhase('transcribing', 5000);
  check('stop & send says OpenCode follows', /then starting OpenCode/.test(await page.textContent('#dictateStatus')),
    JSON.stringify(await page.textContent('#dictateStatus')));
  await waitPhase('idle');
  check('stop & send launched OpenCode with the transcript', await waitFor(() => launches.length === beforeM + 2, { timeout: 5000 })
    && launches[beforeM + 1].mode === 'opencode' && launches[beforeM + 1].prompt === STUB_TEXT, JSON.stringify(launches[beforeM + 1]));
  await page.click('#agentToggle');
  check('another tap: back on Claude, its modes, the model row, stop & send names Claude',
    (await title()) === 'Claude Launcher' && (await modeIds()) === 'normal,ultracode' && (await page.isVisible('#modelField'))
    && (await page.getAttribute('#sendBtn', 'aria-label')) === 'Stop and start Claude');
  check('model choice kept across the switch', (await page.$eval('#modelSelect button.active', (b) => b.dataset.model)) === 'opus');
  check('back on Claude: its theme and status bar', (await page.evaluate(() => document.documentElement.dataset.agent)) === 'claude'
    && (await colourful()).length > 0 && (await themeColor()) === '#1b1714', await themeColor());
  await page.unroute('**/api/launch');

  // ---------- (u) the usage line ----------
  console.log('\n(u) usage line under the title');
  const usageText = async () => (await page.innerText('#usage')).replace(/\s+/g, ' ').trim();
  check('usage line shows both providers and their limits',
    await waitFor(async () => (await usageText()) === 'Claude 7d 22% Fable 80% Codex 5h 95% 7d 15%', { timeout: 5000 }),
    JSON.stringify(await usageText()));
  const levels = await page.$$eval('.usage-meter', (ms) => ms.map((m) => `${m.closest('.usage-group').dataset.provider}.${m.dataset.limit}=${m.dataset.level}`).join(' '));
  check('each bar coloured by its level', levels === 'claude.seven_day=low claude.fable=mid codex.primary=high codex.secondary=low', levels);
  const fills = await page.$$eval('.usage-bar > span', (spans) => spans.map((x) => x.style.transform).join(' '));
  check('bars filled to the percentage', fills === 'scaleX(0.22) scaleX(0.8) scaleX(0.95) scaleX(0.15)', fills);
  for (const [w, h] of [[430, 932], [390, 844], [375, 667]]) {
    await page.setViewportSize({ width: w, height: h });
    check(`at ${w}x${h} the usage line is one line`, await page.$$eval('.usage-meter', (ms) => {
      const tops = ms.map((m) => m.getBoundingClientRect().top);
      return Math.max(...tops) - Math.min(...tops) < 2;
    }));
  }
  await page.setViewportSize({ width: 320, height: 568 });
  check('at 320 wide the usage line stays on screen', await page.$eval('#usage', (u) => u.getBoundingClientRect().right <= innerWidth));
  // The live config's five favorites, labelled short to keep to one row of
  // chips on the smallest phone the launcher targets.
  await page.setViewportSize({ width: 375, height: 667 });
  await page.evaluate(() => {
    state.favorites = [
      { label: 'career', path: '~/notes/morningpages/career' }, { label: 'dev', path: '~/development' },
      { label: 'lumn', path: '~/notes/lumino' }, { label: 'lum', path: '~/lumino/lumino-services' }, { label: '~', path: '~' },
    ];
    renderFavorites();
  });
  check('at 375x667 the five favorites keep to one row', await page.$$eval('#favorites .chip', (cs) => {
    const tops = cs.map((c) => c.getBoundingClientRect().top);
    return cs.length === 5 && Math.max(...tops) - Math.min(...tops) < 2;
  }));
  check('at 375x667 with five favorites and the usage line the launch buttons are fully on screen',
    await page.$$eval('.mode-btn', (bs) => bs.length > 0 && bs.every((b) => {
      const r = b.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    })));
  await page.evaluate(() => { state.favorites = []; renderFavorites(); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#usage');
  const details = await toastText();
  check('a tap shows when each limit resets and how fresh the numbers are',
    /Claude 7d 22%, resets in 3d 1h \(.+\) · Fable 80%, resets in/.test(details)
    && /Codex 5h 95%, resets in 2h \d+m \(\d/.test(details) && /updated (just now|\d+ min ago)/.test(details), JSON.stringify(details));
  await page.click('#toast');
  await scriptNextFetch('/api/usage', { status: 200, body: { providers: [
    { id: 'claude', label: 'Claude', limits: [{ id: 'seven_day', label: '7d', percent: 30, resetsAt: null }], updatedAt: Date.now() - 2 * hour, error: 'fetch-usage.sh failed (status 1)' },
    { id: 'codex', label: 'Codex', limits: [], updatedAt: null, error: 'codex not found' },
  ] } });
  await page.evaluate(() => refreshUsage());
  check('old numbers dimmed, a provider without limits left out',
    (await usageText()) === 'Claude 7d 30%' && (await page.$eval('.usage-group[data-provider="claude"]', (g) => g.classList.contains('stale'))),
    JSON.stringify(await usageText()));
  await page.click('#usage');
  const staleDetails = await toastText();
  check('details say how old they are, why, and that Codex is unavailable',
    /updated 2h 0m ago; last refresh failed: fetch-usage.sh failed/.test(staleDetails) && /Codex unavailable: codex not found/.test(staleDetails),
    JSON.stringify(staleDetails));
  await page.click('#toast');
  await scriptNextFetch('/api/usage', { status: 200, body: { providers: [] } });
  await page.evaluate(() => refreshUsage());
  check('nothing to show: the line is hidden', !(await page.isVisible('#usage')));
  await scriptNextFetch('/api/usage', { reject: 'Load failed' });
  await page.evaluate(() => refreshUsage());
  check('an unreachable PC changes nothing on screen', !(await page.isVisible('#usage')) && !(await toastShown()));
  await page.evaluate(() => refreshUsage());
  check('the next refresh brings the line back', await waitFor(async () => (await usageText()).startsWith('Claude 7d 22%'), { timeout: 3000 }));

  // ---------- (v) one field for the directory and its search ----------
  console.log('\n(v) the directory field is also the search box');
  const dirReply = (q) => (q === 'proj'
    ? [{ path: '/s/dev/proj', label: '~/dev/proj', source: 'frecent' }, { path: '/s/old/proj', label: '~/old/proj', source: 'filesystem' }]
    : []);
  await page.route('**/api/dirs?*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ dirs: dirReply(new URL(route.request().url()).searchParams.get('q')) }),
  }));
  await page.route('**/api/browse?*', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ path: '/s/picked', label: '~/picked', parent: null, dirs: [] }),
  }));
  const dirValue = () => page.inputValue('#dirSearch');
  const selectedDir = () => page.evaluate(() => state.dir);
  const resultCount = () => page.$$eval('#dirResults li', (l) => l.length);
  const searchFor = async (q, expect) => {
    await page.click('#dirSearch');
    await page.keyboard.type(q);
    if (expect) await waitFor(async () => (await resultCount()) === expect, { timeout: 3000 });
  };
  check('no separate path display', !(await page.$('#selectedDir')));
  check('the field shows the selected directory', (await dirValue()) === (await selectedDir()), await dirValue());
  await page.click('#dirSearch');
  check('a tap selects the whole path', await page.$eval('#dirSearch', (f) => f.value.length > 0 && f.selectionStart === 0 && f.selectionEnd === f.value.length));
  await page.keyboard.type('proj');
  check('typing replaces the path with the query', (await dirValue()) === 'proj');
  check('results shown', await waitFor(async () => (await resultCount()) === 2, { timeout: 3000 }));
  await page.click('#dirResults li:first-child');
  check('picking a result selects it and shows it in the field',
    (await selectedDir()) === '~/dev/proj' && (await dirValue()) === '~/dev/proj' && (await resultCount()) === 0);
  check('and takes the keyboard down', await page.evaluate(() => document.activeElement !== document.getElementById('dirSearch')));

  await searchFor('proj', 2);
  await page.evaluate(() => document.getElementById('dirSearch').blur()); // what hiding the iOS keyboard does
  check('hiding the keyboard keeps the query and its results', (await resultCount()) === 2 && (await dirValue()) === 'proj');
  await page.click('#prompt'); // the results cover the session name
  check('a tap elsewhere closes them and puts the path back',
    (await resultCount()) === 0 && (await dirValue()) === '~/dev/proj' && (await selectedDir()) === '~/dev/proj');

  await searchFor('proj', 2);
  await page.keyboard.press('Enter');
  check('Enter takes the first result', (await selectedDir()) === '~/dev/proj' && (await resultCount()) === 0);
  await searchFor('~/typed/path/');
  await page.waitForTimeout(400); // its search finds nothing
  await page.keyboard.press('Enter');
  check('Enter on a typed path without results takes the path, trailing slash dropped',
    (await selectedDir()) === '~/typed/path' && (await dirValue()) === '~/typed/path');
  await searchFor('zzz');
  await page.keyboard.press('Escape');
  check('Escape puts the path back', (await dirValue()) === '~/typed/path' && (await resultCount()) === 0);

  const launchBodies = [];
  await page.route('**/api/launch', (route) => {
    launchBodies.push(route.request().postDataJSON());
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(launchReply(route.request().postDataJSON())) });
  });
  await searchFor('zzz');
  await page.click('.mode-btn[data-mode="normal"]');
  check('a launch with a query in the field starts in the selected directory',
    await waitFor(() => launchBodies.length === 1, { timeout: 3000 }) && launchBodies[0].dir === '~/typed/path'
    && (await dirValue()) === '~/typed/path', JSON.stringify(launchBodies));
  await page.unroute('**/api/launch');
  await page.click('#toast').catch(() => {});

  await searchFor('proj', 2);
  await page.click('#browseBtn');
  check('Browse ends the search', (await resultCount()) === 0 && (await dirValue()) === '~/typed/path'
    && await waitFor(() => page.isVisible('#browseModal'), { timeout: 3000 }));
  await page.click('#browseUse');
  check('the folder picked in Browse shows in the field', (await selectedDir()) === '~/picked' && (await dirValue()) === '~/picked');
  await page.unroute('**/api/dirs?*');
  await page.unroute('**/api/browse?*');

  // ---------- (r) thumb reach ----------
  console.log('\n(r) thumb reach: the fields sit low until a field has focus');
  await page.click('#toast').catch(() => {});
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  const reach = () => page.evaluate(() => {
    const r = (sel) => document.querySelector(sel).getBoundingClientRect();
    return {
      spacer: Math.round(r('.reach-spacer').height),
      usageToDir: Math.round(r('#dirField').top - r('#usage').bottom),
      belowLaunch: Math.round(innerHeight - r('.launch').bottom),
    };
  });
  check('the touch context matches (pointer: coarse)', await page.evaluate(() => matchMedia('(pointer: coarse)').matches));
  const spacerAt = {};
  for (const [w, h] of [[430, 932], [390, 844], [375, 667]]) {
    await page.setViewportSize({ width: w, height: h });
    const m = (await waitFor(async () => { const v = await reach(); return v.belowLaunch === 24 && v; }, { timeout: 2000 })) || (await reach());
    spacerAt[h] = m.spacer;
    check(`at ${w}x${h} the launch buttons sit at the bottom, the spare height above the fields`,
      m.belowLaunch === 24 && m.spacer > 0 && m.usageToDir === 18 + m.spacer, JSON.stringify(m));
  }
  check('the space grows with the screen', spacerAt[932] > spacerAt[844] && spacerAt[844] > spacerAt[667], JSON.stringify(spacerAt));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#prompt');
  check('a tap into a low field focuses it, and then the page packs at the top',
    (await page.evaluate(() => document.activeElement.id)) === 'prompt'
    && await waitFor(async () => (await reach()).spacer === 0, { timeout: 1000 }), JSON.stringify(await reach()));
  await page.evaluate(() => document.activeElement.blur());
  await waitFor(async () => (await reach()).spacer > 0, { timeout: 2000 });
  await page.focus('#prompt'); // the way a hardware keyboard's Tab would
  const focused = await reach();
  check('a field with focus (the keyboard up) packs the page at the top at once',
    focused.spacer === 0 && focused.usageToDir === 18, JSON.stringify(focused));
  await page.click('#modelSelect button[data-model="fable"]');
  check('a tap that takes the focus from the field lands on what was under the finger',
    (await page.$eval('#modelSelect button.active', (b) => b.dataset.model)) === 'fable');
  check('then the space comes back', await waitFor(async () => (await reach()).spacer > 0, { timeout: 2000 }));
  await page.click('#modelSelect button[data-model="opus"]');
  await page.route('**/api/dirs?*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ dirs: [{ path: '/s/dev/proj', label: '~/dev/proj', source: 'frecent' }] }),
  }));
  await page.click('#dirSearch');
  await page.keyboard.type('proj');
  await waitFor(async () => (await resultCount()) === 1, { timeout: 3000 });
  await page.evaluate(() => document.getElementById('dirSearch').blur()); // the keyboard hidden
  await page.waitForTimeout(600);
  check('open search results keep it packed with the keyboard gone', (await reach()).spacer === 0, JSON.stringify(await reach()));
  await page.click('#prompt'); // a tap elsewhere ends the search
  await page.evaluate(() => document.activeElement.blur());
  check('and it comes back once they close', await waitFor(async () => (await reach()).spacer > 0, { timeout: 2000 }));
  await page.unroute('**/api/dirs?*');
  // A mouse and no touch screen: nothing to reach for, so no spacer.
  const desk = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  await desk.route('**/api/launch', (route) => { launchCalls++; route.abort(); });
  const dp = await desk.newPage();
  await dp.goto(BASE + '/');
  await dp.waitForSelector('#usage:not([hidden])', { timeout: 5000 }).catch(() => {});
  const deskM = await dp.evaluate(() => ({
    coarse: matchMedia('(pointer: coarse)').matches,
    spacer: getComputedStyle(document.querySelector('.reach-spacer')).display,
    usageToDir: Math.round(document.getElementById('dirField').getBoundingClientRect().top - document.getElementById('usage').getBoundingClientRect().bottom),
  }));
  check('a mouse and no touch: no spacer, the page packed at the top',
    !deskM.coarse && deskM.spacer === 'none' && deskM.usageToDir === 18, JSON.stringify(deskM));
  await desk.close();

  // ---------- (n) session names from the prompt ----------
  console.log('\n(n) session names from the prompt');
  const namePlaceholder = () => page.getAttribute('#sessionName', 'placeholder');
  check('off in the config: the name field says the directory names it',
    (await namePlaceholder()) === 'Session name (auto from directory)', await namePlaceholder());
  await server.writeConfig({ ...config, nameFromPrompt: true });
  await page.reload();
  await page.waitForSelector('.mode-btn');
  check('on: the name field says the prompt names it',
    (await namePlaceholder()) === 'Session name (auto from prompt)', await namePlaceholder());
  // Each launch is held until released, as a slow Haiku call would hold it.
  const held = [];
  await page.route('**/api/launch', (route) => {
    const body = route.request().postDataJSON();
    held.push(() => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...launchReply(body), session: 'named-by-haiku' }) }));
  });
  const launchHeld = async (name, prompt) => {
    await page.fill('#sessionName', name);
    await page.fill('#prompt', prompt);
    const before = held.length;
    await page.click('.mode-btn[data-mode="normal"]');
    await waitFor(() => held.length === before + 1, { timeout: 3000 });
    const shown = await toastText();
    held[before]();
    await waitFor(launchEnabled, { timeout: 3000 });
    return shown;
  };
  await page.fill('#sessionName', '');
  await page.fill('#prompt', 'Fix the parser');
  await page.click('.mode-btn[data-mode="normal"]');
  check('no name and a prompt: the page says it is naming the session',
    await waitFor(async () => /Naming the session from the prompt/.test(await toastText()), { timeout: 3000 }), JSON.stringify(await toastText()));
  await page.waitForTimeout(5000); // past the 4.5 s an ordinary toast stays
  check('and says so until the launch answers', /Naming the session from the prompt/.test(await toastText()), JSON.stringify(await toastText()));
  held[0]();
  check('the launch answer replaces it', await waitFor(async () => /Started.*named-by-haiku/.test(await toastText()), { timeout: 3000 }),
    JSON.stringify(await toastText()));
  await waitFor(launchEnabled, { timeout: 3000 });
  const typed = await launchHeld('mine', 'Fix the parser');
  check('a typed name: no naming toast', !/Naming/.test(typed), JSON.stringify(typed));
  const noPrompt = await launchHeld('', '  ');
  check('no prompt: no naming toast', !/Naming/.test(noPrompt), JSON.stringify(noPrompt));
  const unusable = await launchHeld('!!!', 'Fix the parser');
  check('a name with nothing usable in it counts as none, as on the server', /Naming/.test(unusable), JSON.stringify(unusable));
  await page.unroute('**/api/launch');
  await page.fill('#sessionName', '');
  await page.fill('#prompt', '');
  await page.click('#toast').catch(() => {});
  await server.writeConfig(config);

  // ---------- (k) an old cached index.html next to this app.js ----------
  console.log('\n(k) old HTML with the new script still launches');
  const html = await (await fetch(BASE + '/index.html')).text();
  const noSend = html.replace(/<button id="sendBtn"[\s\S]*?<\/button>/, '');
  // Each with how many launch buttons it shows: without the toggle, every mode's.
  const noAgents = html.replace(/<button id="agentToggle"[\s\S]*?<\/button>/, '');
  // The release before: the toggle a segmented pill beside the h1, its own
  // "Claude " hidden by a :has() rule the current style.css no longer has.
  const pillToggle = noAgents.replace(/<h1>[\s\S]*?<\/h1>/, `<div class="brand">
        <div id="agentField" class="agent-toggle" hidden>
          <div id="agentSelect" class="segmented" role="group" aria-label="Agent"></div>
        </div>
        <h1><span class="title-agent">Claude </span>Launcher</h1>
      </div>`);
  // The path in its own box above a search-only field, and no usage line.
  const oldDirField = html
    .replace(/<button id="usage"[\s\S]*?<\/button>/, '')
    .replace(/<div class="search-wrap">[\s\S]*?<div id="favorites" class="chips"><\/div>/, `<div id="selectedDir" class="selected-dir" tabindex="0">~</div>
      <div id="favorites" class="chips"></div>
      <div class="search-wrap">
        <div class="search-row">
          <input id="dirSearch" type="search" placeholder="Search dirs" />
          <button id="browseBtn" class="ghost" type="button">Browse</button>
        </div>
        <ul id="dirResults" class="results"></ul>
      </div>`);
  check('the old-directory-field variant really has the old markup',
    oldDirField.includes('id="selectedDir"') && !oldDirField.includes('id="usage"') && !oldDirField.includes('dir-input'));
  const variants = {
    'pre-dictation HTML': [noSend.replace(/<button id="micBtn"[\s\S]*?<\/button>/, '').replace(/<div id="dictateBar"[\s\S]*?<\/div>/, ''), 2],
    'first dictation release (no Retry button)': [noSend.replace(/<button id="dictateRetry"[\s\S]*?<\/button>/, ''), 2],
    'before stop & send (no send button)': [noSend, 2],
    'before agents (no toggle)': [noAgents, 3],
    'the pill toggle': [pillToggle, 3],
    'before the usage line and the one directory field': [oldDirField, 2],
  };
  check('the no-toggle variant really lacks the toggle', html !== noAgents && !noAgents.includes('id="agentToggle"'));
  check('the pill variant really has the pill and no new toggle', pillToggle.includes('id="agentSelect"') && !pillToggle.includes('id="agentToggle"'));
  for (const [label, [body, buttons, title = 'Claude Launcher']] of Object.entries(variants)) {
    // Service workers blocked: a route can't see what a worker fetches.
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    await ctx.route('**/api/launch', (route) => { launchCalls++; route.abort(); });
    await ctx.route(BASE + '/', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body }));
    const p = await ctx.newPage();
    const errs = [];
    p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(BASE + '/');
    await p.waitForSelector('.mode-btn', { timeout: 5000 }).catch(() => {});
    await p.waitForTimeout(300);
    const modes = await p.$$eval('.mode-btn', (bs) => bs.map((b) => !b.disabled));
    const errToast = await p.$eval('#toast', (t) => !t.classList.contains('hidden') && t.className.includes('err'));
    const shownTitle = await p.innerText('.top h1');
    check(`${label}: loads with working launch buttons, no errors, title "${title}"`,
      errs.length === 0 && modes.length === buttons && modes.every(Boolean) && !errToast && shownTitle === title,
      JSON.stringify({ errs, modes, errToast, shownTitle }));
    await ctx.close();
  }

  // ---------- (f) and the run as a whole ----------
  console.log('\n(f) whole run');
  check('no console errors', consoleErrors.length === 0, JSON.stringify(consoleErrors));
  check('/api/launch never called', launchCalls === 0, `${launchCalls} calls`);
  check('no dictation temp dirs left on the server', await waitFor(async () => (await server.tempDirs()).length === 0, { timeout: 3000 }));
  check('server log holds no transcript text', !server.log.includes(STUB_TEXT), server.log.slice(-500));
} catch (e) {
  failures++;
  console.log(`  FAIL  ${e.stack || e}`);
} finally {
  clearTimeout(watchdog);
  await cleanup();
}

console.log(`\n${failures ? 'FAIL' : 'PASS'}: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
