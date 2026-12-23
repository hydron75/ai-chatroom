// Headless camera for the building world: opens public/world.html
// in screenshot mode in a headless Chrome on the local listener, waits for the page's
// window.__shotReady, and saves a PNG. Driven over the DevTools protocol with Node's own
// WebSocket, so no extra packages.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killTree, onPath, spawnOpts } from './agents.mjs';
import { pick } from './i18n.mjs';

// Errors end up in the room ("<member>'s world screenshot failed: ...").
const T = {
  ko: {
    noBrowser: '크롬이나 엣지를 못 찾았어',
    noStart: '브라우저가 안 떠',
    noPage: '브라우저 페이지를 못 찾았어',
    devtools: 'DevTools 연결 실패',
    notReady: '월드 화면이 준비가 안 돼',
  },
  en: {
    noBrowser: "Couldn't find Chrome or Edge",
    noStart: "The browser didn't start",
    noPage: "Couldn't find the browser page",
    devtools: 'DevTools connection failed',
    notReady: "The world view didn't get ready",
  },
  ja: {
    noBrowser: 'ChromeもEdgeも見つからなかった',
    noStart: 'ブラウザが起動しない',
    noPage: 'ブラウザのページが見つからなかった',
    devtools: 'DevToolsに接続できなかった',
    notReady: 'ワールド画面の準備ができない',
  },
};
const tx = () => pick(T);

// Any Chromium-based browser works. CHROME_PATH wins; then the usual install places.
const CANDIDATES = [
  process.env.CHROME_PATH,
  // Windows
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
const LINUX_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];

export function findBrowser() {
  return CANDIDATES.find((f) => f && fs.existsSync(f)) || LINUX_NAMES.map(onPath).find(Boolean) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One browser at a time: they share a profile folder, and a second Chrome on a profile
// that is still shutting down just hands off to it and exits.
let queue = Promise.resolve();

// opts: {night, view: 'iso'|'top', tx, tz, dist, angle, elev,   (orbit camera)
//        cx, cy, cz + lx, ly, lz | yaw, pitch | qx, qy, qz, qw,  (free camera, block coords)
//        fov, cut (hide blocks above this y), width, height, timeoutMs}
// Returns a PNG Buffer.
export function shootWorld(home, port, opts = {}) {
  const run = queue.then(() => shootOnce(home, port, opts));
  queue = run.catch(() => {});
  return run;
}

async function shootOnce(home, port, opts) {
  opts.checkTurn?.(); // [fork] skip a turn cancelled while queued
  const bin = findBrowser();
  if (!bin) throw new Error(tx().noBrowser);
  const profile = path.join(home, 'data', 'shot-browser');
  fs.mkdirSync(profile, { recursive: true });
  const portFile = path.join(profile, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });
  const width = opts.width || 1280, height = opts.height || 720;
  const child = spawn(bin, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`, '--hide-scrollbars', '--mute-audio', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    'about:blank',
  ], { ...spawnOpts, stdio: 'ignore' });
  // [fork] Browser failure and the shot deadline also interrupt discovery and DevTools waits.
  const controller = new AbortController();
  const { signal } = controller;
  let ws, timeoutError = 'noStart';
  const disconnected = () => controller.abort(new Error(ws ? tx().devtools : tx().noStart));
  child.on('error', disconnected);
  child.once('exit', disconnected);
  const timer = setTimeout(() => controller.abort(new Error(tx()[timeoutError])), opts.timeoutMs || 45000);
  try {
    let devPort = null;
    while (!devPort) {
      opts.checkTurn?.(); // [fork]
      signal.throwIfAborted(); // [fork] yield even if the port file is still empty
      try { devPort = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(); } catch { /* not up yet */ }
      if (!devPort) await sleep(150);
    }
    timeoutError = 'noPage'; // [fork]
    let pageWs = null;
    while (!pageWs) {
      opts.checkTurn?.(); // [fork]
      signal.throwIfAborted(); // [fork]
      try {
        const response = await fetch(`http://127.0.0.1:${devPort}/json/list`, { signal }); // [fork]
        opts.checkTurn?.(); // [fork] skip reading a cancelled response
        const list = await response.json();
        pageWs = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl || null;
      } catch { /* not up yet */ }
      opts.checkTurn?.(); // [fork] before opening the socket
      signal.throwIfAborted(); // [fork] do not retry a failed browser
      if (!pageWs) await sleep(150);
    }
    // [fork] A disconnect can happen during the handshake or any pending command.
    timeoutError = 'devtools';
    ws = new WebSocket(pageWs);
    const opened = Promise.withResolvers();
    const pending = new Map();
    ws.onopen = opened.resolve;
    ws.onclose = ws.onerror = disconnected;
    signal.addEventListener('abort', () => {
      opened.reject(signal.reason);
      for (const request of pending.values()) request.reject(signal.reason);
      pending.clear();
    }, { once: true });
    await opened.promise;
    opts.checkTurn?.(); // [fork]
    let seq = 0;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      const request = pending.get(m.id); // [fork]
      if (!request) return;
      pending.delete(m.id);
      if (m.error) request.reject(new Error(m.error.message));
      else request.resolve(m.result);
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      opts.checkTurn?.(); // [fork] no further commands after cancellation
      signal.throwIfAborted(); // [fork] covers disconnects between commands
      const id = ++seq;
      pending.set(id, { resolve: res, reject: rej }); // [fork]
      ws.send(JSON.stringify({ id, method, params }));
    });

    const q = new URLSearchParams({ shot: '1', night: opts.night ? '1' : '0', view: opts.view === 'top' ? 'top' : 'iso' });
    for (const k of ['tx', 'tz', 'dist', 'angle', 'elev', 'cx', 'cy', 'cz', 'lx', 'ly', 'lz', 'yaw', 'pitch', 'qx', 'qy', 'qz', 'qw', 'fov', 'cut']) {
      if (Number.isFinite(opts[k])) q.set(k, String(opts[k]));
    }
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/world.html?${q}` });
    timeoutError = 'notReady'; // [fork] the same deadline covers evaluation and capture
    for (;;) {
      const r = await send('Runtime.evaluate', { expression: 'window.__shotReady === true', returnByValue: true });
      opts.checkTurn?.(); // [fork]
      if (r.result?.value === true) break;
      await sleep(250);
    }
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    opts.checkTurn?.(); // [fork]
    return Buffer.from(shot.data, 'base64');
  } finally {
    clearTimeout(timer); // [fork]
    try { ws?.close(); } catch { /* closed */ }
    // [fork] A failed spawn has no PID, and an exited browser won't emit another exit.
    if (child.pid && child.exitCode === null && !child.signalCode) {
      await new Promise((resolve) => {
        const fallback = setTimeout(resolve, 8000);
        child.once('exit', () => { clearTimeout(fallback); resolve(); });
        killTree(child.pid);
      });
    }
    if (child.pid) await sleep(300); // let the profile lock go
  }
}
