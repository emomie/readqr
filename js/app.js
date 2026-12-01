import { LAYER_NAMES, MAX_BYTES_PER_LAYER, SCHEMES, textToBytes, bytesToText } from './format.js';
import { buildMatrix, drawToCanvas } from './encoder.js';
import { decodeImage, decodeOnce, LayerAccumulator, STRATEGIES, SCHEME_ORDER } from './decoder.js';
import { Camera } from './camera.js';

const $ = (id) => document.getElementById(id);

// ---------- タブ ----------

const tabs = { read: $('tab-read'), make: $('tab-make') };
const panels = { read: $('panel-read'), make: $('panel-make') };

function showTab(name) {
  for (const key of Object.keys(tabs)) {
    tabs[key].setAttribute('aria-selected', String(key === name));
    panels[key].hidden = key !== name;
  }
  if (name !== 'read') stopCamera();
}
tabs.read.addEventListener('click', () => showTab('read'));
tabs.make.addEventListener('click', () => showTab('make'));

// ---------- 読み取り: 表示 ----------

const stage = $('stage');
const video = $('video');
const still = $('still');
const overlay = $('overlay');
const lights = [...document.querySelectorAll('.light')];
const statusEl = $('status');

function setLights(have) {
  lights.forEach((el, l) => el.classList.toggle('on', Boolean(have[l])));
}

function setStatus(text) {
  statusEl.textContent = text;
}

function showLayerImages(images, width, height, layers) {
  if (!images) return;
  $('debug').hidden = false;
  images.forEach((data, l) => {
    const c = $(`layer-${l}`);
    c.width = width;
    c.height = height;
    c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
    const r = layers[l];
    $(`layer-info-${l}`).textContent = r ? `✓ ${r.bytes.length}バイト` : '✗ 読めず';
  });
}

function showResult(result, layers) {
  const el = $('result');
  el.hidden = false;
  if (result) {
    $('result-kind').textContent = result.kind === 'mono' ? '普通のQRコード' : '3色QRコード';
    const version = layers.find(Boolean)?.version;
    const split = result.kind === 'rgb' ? `（${layers.map((l, i) => `${LAYER_NAMES[i]} ${l.bytes.length}`).join(' + ')}）` : '';
    const scheme = result.kind === 'rgb' && result.scheme ? ` ・ 配色: ${SCHEMES[result.scheme].label}` : '';
    $('result-meta').textContent = `${result.bytes.length}バイト${split}${version ? ` ・ バージョン${version}` : ''}${scheme}`;
    $('result-text').textContent = result.text;
  } else {
    const got = layers.map((l, i) => (l ? LAYER_NAMES[i] : null)).filter(Boolean);
    $('result-kind').textContent = '一部だけ読めました';
    $('result-meta').textContent = `${got.join('・')} レイヤーのみ。3枚そろわないと元のデータに戻せません`;
    $('result-text').textContent = layers
      .map((l, i) => `${LAYER_NAMES[i]}: ${l ? bytesToText(l.bytes) : '（読めず）'}`)
      .join('\n');
  }
  // レイヤーごとの中身。別のツールで作られたコードは3枚が別々のデータのこともある
  const per = $('result-layers');
  per.hidden = !(result && result.kind === 'rgb');
  $('result-layers-text').textContent = layers
    .map((l, i) => `${LAYER_NAMES[i]}: ${l ? bytesToText(l.bytes) : '（読めず）'}`)
    .join('\n');
  const link = $('open-link');
  const url = result && /^https?:\/\/\S+$/i.test(result.text.trim()) ? result.text.trim() : null;
  link.hidden = !url;
  if (url) link.href = url;
  $('copy-btn').hidden = !result;
  // スマホだと映像の下に隠れて気づきにくいので、結果まで画面を動かす
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideResult() {
  $('result').hidden = true;
  $('again-btn').hidden = true;
}

// 見つけたコードの四隅を ctx に描く。scale は読み取り座標 -> 描画座標の倍率。
function drawOutline(ctx, layers, scale = 1, lineWidth = Math.max(3, ctx.canvas.width / 200)) {
  const loc = layers.find(Boolean)?.location;
  if (!loc) return;
  ctx.save();
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = '#ffffff';
  ctx.shadowColor = 'rgba(0,0,0,0.7)';
  ctx.shadowBlur = 6;
  ctx.beginPath();
  ctx.moveTo(loc.topLeftCorner.x * scale, loc.topLeftCorner.y * scale);
  ctx.lineTo(loc.topRightCorner.x * scale, loc.topRightCorner.y * scale);
  ctx.lineTo(loc.bottomRightCorner.x * scale, loc.bottomRightCorner.y * scale);
  ctx.lineTo(loc.bottomLeftCorner.x * scale, loc.bottomLeftCorner.y * scale);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
}

$('copy-btn').addEventListener('click', async () => {
  const btn = $('copy-btn');
  try {
    await navigator.clipboard.writeText($('result-text').textContent);
    btn.textContent = 'コピーしました';
  } catch {
    btn.textContent = 'コピーできませんでした';
  }
  setTimeout(() => (btn.textContent = 'コピー'), 1500);
});

// ---------- 読み取り: 画像 ----------

const MAX_SIDE = 1000;

// 画像ソース (HTMLImageElement / ImageBitmap / canvas) を読む。
// 大きい画像は縮めて読み、だめならさらに半分で試す (モジュールが大きすぎると位置検出が外れることがある)。
function readSource(source, sw, sh) {
  stopCamera();
  hideResult();
  const k = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  still.width = Math.round(sw * k);
  still.height = Math.round(sh * k);
  const ctx = still.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = k < 1;
  ctx.drawImage(source, 0, 0, still.width, still.height);
  stage.classList.remove('empty');
  video.hidden = true;
  overlay.hidden = true;
  still.hidden = false;

  let img = ctx.getImageData(0, 0, still.width, still.height);
  let out = decodeImage(img.data, img.width, img.height);
  let scale = 1;
  if (!out.result && Math.max(img.width, img.height) > 400) {
    const small = document.createElement('canvas');
    small.width = Math.round(still.width / 2);
    small.height = Math.round(still.height / 2);
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(still, 0, 0, small.width, small.height);
    const img2 = sctx.getImageData(0, 0, small.width, small.height);
    const out2 = decodeImage(img2.data, img2.width, img2.height);
    if (out2.layers.filter(Boolean).length > out.layers.filter(Boolean).length) {
      img = img2;
      out = out2;
      scale = 2;
    }
  }

  const have = out.layers.map(Boolean);
  setLights(have);
  drawOutline(ctx, out.layers, scale);
  showLayerImages(out.images, img.width, img.height, out.layers);

  if (out.result) {
    setStatus('読み取り完了');
    showResult(out.result, out.layers);
  } else if (have.some(Boolean)) {
    setStatus('3枚のうち一部しか読めませんでした');
    showResult(null, out.layers);
  } else {
    setStatus('QRコードが見つかりませんでした');
  }
  return out;
}

async function readBlob(blob) {
  if (!blob || !blob.type.startsWith('image/')) {
    setStatus('画像ファイルを選んでください');
    return;
  }
  try {
    const bmp = await createImageBitmap(blob);
    readSource(bmp, bmp.width, bmp.height);
    bmp.close?.();
  } catch {
    setStatus('この画像は開けませんでした');
  }
}

$('file-btn').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', (e) => {
  readBlob(e.target.files[0]);
  e.target.value = '';
});
stage.addEventListener('dragover', (e) => {
  e.preventDefault();
  stage.classList.add('drag');
});
stage.addEventListener('dragleave', () => stage.classList.remove('drag'));
stage.addEventListener('drop', (e) => {
  e.preventDefault();
  stage.classList.remove('drag');
  readBlob(e.dataTransfer.files[0]);
});
document.addEventListener('paste', (e) => {
  if (panels.read.hidden) return;
  const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'));
  if (item) {
    e.preventDefault();
    readBlob(item.getAsFile());
  }
});

// ---------- 読み取り: カメラ ----------

const camera = new Camera(video);
const acc = new LayerAccumulator();
const cameraBtn = $('camera-btn');
let frameNo = 0;

function stopCamera() {
  if (!camera.running && !camera.stream) return;
  camera.stop();
  stage.classList.remove('camera');
  cameraBtn.textContent = 'カメラで読む';
}

async function startCamera() {
  hideResult();
  acc.reset();
  setLights([false, false, false]);
  setStatus('カメラを起動しています…');
  try {
    await camera.start();
  } catch (err) {
    camera.stop();
    setStatus(
      err.name === 'NotAllowedError'
        ? 'カメラの使用が許可されていません。ブラウザの設定で許可してください'
        : err.name === 'NotFoundError'
          ? 'カメラが見つかりません'
          : err.message || 'カメラを起動できませんでした'
    );
    return;
  }
  stage.classList.remove('empty');
  still.hidden = true;
  video.hidden = false;
  overlay.hidden = false;
  // 開いておくと、色分解の様子がフレームごとに見られる (読めないときの手がかり)
  $('debug').hidden = false;
  for (let l = 0; l < 3; l++) $(`layer-info-${l}`).textContent = '';
  stage.classList.add('camera');
  cameraBtn.textContent = 'カメラを止める';
  setStatus('コードをカメラに向けてください');

  camera.loop((shot) => {
    const frame = shot.image;
    // 1フレームにつき2値化の戦略を1つだけ試し、読めたレイヤーを貯めていく
    const strategy = STRATEGIES[frameNo++ % STRATEGIES.length];
    // 配色がまだわからないうちは両方試す。1枚でも読めたら、その配色に絞る
    const schemes = acc.scheme ? [acc.scheme] : SCHEME_ORDER;
    const t0 = performance.now();
    const once = decodeOnce(frame.data, frame.width, frame.height, strategy, schemes);
    const ms = Math.round(performance.now() - t0);
    const result = acc.add(once.layers);
    if ($('debug').open) {
      showLayerImages(once.images, frame.width, frame.height, once.layers);
      // 読めないときの手がかり。スクショで送ってもらえれば状況がわかる
      $('debug-info').textContent =
        `映像 ${shot.vw}×${shot.vh} ・ ${shot.crop ? '切り出し' : '全体'} ${frame.width}×${frame.height} ・ ` +
        `判定 ${strategy.type}${strategy.win ? ' ' + strategy.win.toFixed(2) : ''}${strategy.unmix ? ' +混色補正' : ''} ・ ${ms}ms`;
    }
    setLights(acc.have);
    // 枠線は、見えている正方形の座標で描く
    if (overlay.width !== shot.side) overlay.width = shot.side;
    if (overlay.height !== shot.side) overlay.height = shot.side;
    const octx = overlay.getContext('2d');
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, overlay.width, overlay.height);
    octx.setTransform(1 / shot.scale, 0, 0, 1 / shot.scale, shot.x, shot.y);
    drawOutline(octx, once.layers, 1, Math.max(3, shot.side / 200) * shot.scale);
    const n = acc.have.filter(Boolean).length;
    if (result) {
      // 読めた瞬間のフレームを残して止める
      still.width = frame.width;
      still.height = frame.height;
      still.getContext('2d').putImageData(frame, 0, 0);
      overlay.hidden = true;
      showLayerImages(once.images, frame.width, frame.height, acc.layers);
      const layers = acc.layers.slice();
      stopCamera();
      video.hidden = true;
      still.hidden = false;
      setStatus('読み取り完了');
      showResult(result, layers);
      $('again-btn').hidden = false;
      navigator.vibrate?.(80);
    } else if (n > 0) {
      setStatus(`${n}/3 レイヤー読めました。そのまま動かさずに…`);
    } else {
      setStatus('コードをカメラに向けてください');
    }
  });
}

cameraBtn.addEventListener('click', () => (camera.running ? stopCamera() : startCamera()));
$('again-btn').addEventListener('click', startCamera);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCamera();
});

// ---------- 作成 ----------

const makeText = $('make-text');
const makeEc = $('make-ec');
const makeScale = $('make-scale');
const makeCanvas = $('make-canvas');

function updateMake() {
  const text = makeText.value;
  const ec = makeEc.value;
  const used = textToBytes(text).length;
  const max = MAX_BYTES_PER_LAYER[ec] * 3;
  const err = $('make-error');
  err.hidden = true;
  if (!text) {
    $('make-out').hidden = true;
    $('make-info').textContent = `最大 ${max.toLocaleString()} バイト`;
    return;
  }
  try {
    const matrix = buildMatrix(text, ec);
    drawToCanvas(makeCanvas, matrix, Number(makeScale.value));
    $('make-out').hidden = false;
    $('make-info').textContent =
      `${used.toLocaleString()} / ${max.toLocaleString()} バイト ・ バージョン${matrix.version}（${matrix.size}×${matrix.size}マス）`;
    $('download-btn').href = makeCanvas.toDataURL('image/png');
  } catch (e) {
    $('make-out').hidden = true;
    $('make-info').textContent = `${used.toLocaleString()} / ${max.toLocaleString()} バイト`;
    err.textContent = e.message || String(e);
    err.hidden = false;
  }
}

makeText.addEventListener('input', updateMake);
makeEc.addEventListener('change', updateMake);
makeScale.addEventListener('change', updateMake);
$('try-read-btn').addEventListener('click', () => {
  showTab('read');
  readSource(makeCanvas, makeCanvas.width, makeCanvas.height);
});
updateMake();

// テストから使うための入口
window.rgbqr = { readSource, readBlob, buildMatrix, decodeImage };
