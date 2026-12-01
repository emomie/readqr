// 実ページをヘッドレスChromiumで開いて確かめる。
//   node test/browser.mjs [スクリーンショット出力先ディレクトリ]
// 1. 作成 -> 読み取りの往復 (UI経由)
// 2. 劣化耐性 (縮小・ぼかし・JPEG・回転・射影ゆがみ)
// 3. 偽カメラでスキャンループ

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shotDir = process.argv[2] || null;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rgbqr-'));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.join(root, rel);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
};

const TEXT = 'https://example.com/rgb-qr?こんにちは=三色&id=0123456789abcdef';

async function makeCode(page, text, ec = 'M', scale = '8') {
  await page.click('#tab-make');
  await page.selectOption('#make-ec', ec);
  await page.selectOption('#make-scale', scale);
  await page.fill('#make-text', text);
  await page.waitForSelector('#make-out:not([hidden])');
}

// ---------- 1. UI往復 ----------

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.goto(base);

for (const [name, text, ec] of [
  ['短文', 'hello', 'M'],
  ['URL+日本語', TEXT, 'M'],
  ['絵文字', '🌈🟥🟩🟦 三色', 'H'],
  ['繰り返し', 'abcabcabc', 'L'],
  ['長文 4500バイト', 'あいうえおかきくけこ'.repeat(150), 'Q'],
]) {
  await makeCode(page, text, ec);
  await page.click('#try-read-btn');
  await page.waitForSelector('#result:not([hidden])');
  const got = await page.textContent('#result-text');
  const kind = await page.textContent('#result-kind');
  check(`UI往復: ${name} (EC ${ec})`, got === text && kind === '3色QRコード', await page.textContent('#result-meta'));
}

if (shotDir) {
  fs.mkdirSync(shotDir, { recursive: true });
  await makeCode(page, TEXT);
  await page.screenshot({ path: path.join(shotDir, 'make.png'), fullPage: true });
  await page.click('#try-read-btn');
  await page.click('#debug summary');
  await page.screenshot({ path: path.join(shotDir, 'read.png'), fullPage: true });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await phone.goto(base);
  await phone.screenshot({ path: path.join(shotDir, 'phone-empty.png') });
  await makeCode(phone, TEXT);
  await phone.click('#try-read-btn');
  await phone.screenshot({ path: path.join(shotDir, 'phone-read.png'), fullPage: true });
  await phone.close();
}

// チャンネル式の配色で作って読む
await makeCode(page, TEXT);
await page.selectOption('#make-scheme', 'channel');
await page.click('#try-read-btn');
await page.waitForSelector('#result:not([hidden])');
check(
  'UI往復: チャンネル式の配色',
  (await page.textContent('#result-text')) === TEXT && (await page.textContent('#result-meta')).includes('チャンネル式'),
  await page.textContent('#result-meta')
);
if (shotDir) await page.screenshot({ path: path.join(shotDir, 'read-channel.png'), fullPage: true });
await page.click('#tab-make');
await page.selectOption('#make-scheme', 'overlay');

// ---------- 2. 劣化耐性 ----------

await makeCode(page, TEXT);
const codePng = await page.locator('#make-canvas').evaluate((c) => c.toDataURL('image/png'));
const modules = await page.locator('#make-canvas').evaluate((c) => c.width / 8);

// ページ内でcanvas加工してから読む。fn は (ctx, img, canvas) を受けて描く。
async function readProcessed(dataUrl, opts) {
  return page.evaluate(
    async ({ dataUrl, opts }) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      let c = document.createElement('canvas');
      const pad = opts.pad ?? 0;
      const s = opts.scale ?? 1;
      const w = Math.round(img.width * s);
      c.width = c.height = w + pad * 2;
      let ctx = c.getContext('2d');
      ctx.fillStyle = opts.bg ?? '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      if (opts.blur) ctx.filter = `blur(${opts.blur}px)`;
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate(((opts.rotate ?? 0) * Math.PI) / 180);
      ctx.drawImage(img, -w / 2, -w / 2, w, w);
      if (opts.jpeg != null) {
        const j = new Image();
        j.src = c.toDataURL('image/jpeg', opts.jpeg);
        await j.decode();
        const c2 = document.createElement('canvas');
        c2.width = c.width;
        c2.height = c.height;
        c2.getContext('2d').drawImage(j, 0, 0);
        c = c2;
      }
      const out = window.rgbqr.readSource(c, c.width, c.height);
      return { text: out.result?.text ?? null, have: out.layers.map(Boolean) };
    },
    { dataUrl, opts }
  );
}

const cases = [
  ['そのまま', {}],
  ['縮小 1マス4px', { scale: 0.5 }],
  ['縮小 1マス3px', { scale: 0.375 }],
  ['縮小 1マス2px', { scale: 0.25 }],
  ['拡大 1マス24px', { scale: 3 }],
  ['ぼかし 1px', { blur: 1 }],
  ['ぼかし 2px', { blur: 2 }],
  ['ぼかし 3px', { blur: 3 }],
  ['JPEG 品質0.8', { jpeg: 0.8 }],
  ['JPEG 品質0.5', { jpeg: 0.5 }],
  ['JPEG 品質0.2', { jpeg: 0.2 }],
  ['JPEG 品質0.5 + 縮小4px', { jpeg: 0.5, scale: 0.5 }],
  ['回転 7°', { rotate: 7, pad: 80 }],
  ['回転 30°', { rotate: 30, pad: 160 }],
  ['回転 90°', { rotate: 90, pad: 40 }],
  ['回転 180°', { rotate: 180, pad: 40 }],
  ['灰色の背景', { pad: 120, bg: '#777' }],
  ['暗い背景', { pad: 120, bg: '#111' }],
  ['写真風: 回転12° + ぼかし1.5 + JPEG0.6', { rotate: 12, pad: 120, blur: 1.5, jpeg: 0.6, bg: '#cbb' }],
];
console.log(`\n劣化耐性 (${modules - 8}×${modules - 8}マスのコード、1マス8pxで生成)`);
for (const [name, opts] of cases) {
  const r = await readProcessed(codePng, opts);
  check(name, r.text === TEXT, r.text === TEXT ? '' : `読めたレイヤー R/G/B = ${r.have.join('/')}`);
}

// 射影ゆがみ: CSSの3D変形で斜めから見た絵を作り、そのスクリーンショットを読む
const tilt = await browser.newPage({ viewport: { width: 900, height: 900 } });
// 45°は白黒の普通のQRでも jsQR が読めない (ライブラリ側の限界) ので40°まで
for (const deg of [15, 30, 40]) {
  await tilt.setContent(
    `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#e8e4dc;perspective:1200px">
       <img src="${codePng}" style="width:520px;transform:rotateY(${deg}deg) rotateX(${deg / 2}deg) rotateZ(5deg)"></body>`
  );
  const shot = (await tilt.screenshot()).toString('base64');
  const r = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const out = window.rgbqr.readSource(img, img.width, img.height);
    return { text: out.result?.text ?? null, have: out.layers.map(Boolean) };
  }, shot);
  check(`斜め ${deg}°`, r.text === TEXT, r.text === TEXT ? '' : `読めたレイヤー R/G/B = ${r.have.join('/')}`);
  if (shotDir && deg === 30) {
    await page.screenshot({ path: path.join(shotDir, 'tilt-read.png'), fullPage: true });
  }
}

// ---------- 3. 偽カメラ ----------

// カメラ映像にするJPEG (1280x720、机の上のコードを少し斜めから撮った想定)
await tilt.setViewportSize({ width: 1280, height: 720 });
await tilt.setContent(
  `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#8a8478;perspective:1400px">
     <img src="${codePng}" style="width:440px;transform:rotateY(18deg) rotateZ(-6deg);filter:blur(0.6px) brightness(0.85)"></body>`
);
const mjpeg = path.join(tmp, 'camera.mjpeg');
fs.writeFileSync(mjpeg, await tilt.screenshot({ type: 'jpeg', quality: 80 }));
await browser.close();

const camBrowser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${mjpeg}`],
});
const cam = await camBrowser.newPage({ viewport: { width: 900, height: 1000 } });
cam.on('pageerror', (e) => errors.push(String(e)));
await cam.goto(base);
await cam.click('#camera-btn');
let camText = null;
try {
  await cam.waitForSelector('#result:not([hidden])', { timeout: 15000 });
  camText = await cam.textContent('#result-text');
} catch {}
check('\n偽カメラでスキャン', camText === TEXT, camText === TEXT ? '' : `状態: ${await cam.textContent('#status')}`);
check('読み取り後にカメラが止まる', await cam.evaluate(() => document.getElementById('video').srcObject === null));
if (shotDir) await cam.screenshot({ path: path.join(shotDir, 'camera-read.png'), fullPage: true });
await camBrowser.close();

check('ページのエラーなし', errors.length === 0, errors.join(' | '));
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} 件失敗` : '\nすべて成功');
process.exit(failed ? 1 : 0);
