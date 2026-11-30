// 画像 (RGBA) -> 3レイヤーに色分解 -> それぞれを jsQR で読む。DOM非依存。

import { CHANNEL_BITS_TO_MASK, assemble, bytesEqual } from './format.js';

function jsQRLib() {
  const lib = globalThis.jsQR;
  if (!lib) throw new Error('jsQR が読み込まれていません');
  return lib;
}

// 2値化の戦略。1枚の画像に対して上から順に試す。
// adaptive: 周辺 (画像短辺 × win の窓) の平均より暗いか。照明ムラ・色かぶりに強い。
// otsu:     チャンネル全体の大津しきい値。コードが画面いっぱいのときに安定。
export const STRATEGIES = [
  { type: 'adaptive', win: 1 / 6 },
  { type: 'otsu' },
  { type: 'adaptive', win: 1 / 12 },
  { type: 'adaptive', win: 1 / 3 },
];

// チャンネルごとに「明るい」かどうか (1/0) を返す。
function brightAdaptive(rgba, width, height, ch, win) {
  const n = width * height;
  const out = new Uint8Array(n);
  const W = width + 1;
  const integral = new Float64Array(W * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    const base = (y + 1) * W;
    const prev = y * W;
    let p = y * width * 4 + ch;
    for (let x = 0; x < width; x++, p += 4) {
      row += rgba[p];
      integral[base + x + 1] = integral[prev + x + 1] + row;
    }
  }
  const half = Math.max(4, Math.round((Math.min(width, height) * win) / 2));
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height, y + half + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(width, x + half + 1);
      const sum = integral[y1 * W + x1] - integral[y0 * W + x1] - integral[y1 * W + x0] + integral[y0 * W + x0];
      const count = (x1 - x0) * (y1 - y0);
      // 平坦な領域 (白い余白など) がノイズで暗判定にならないよう、平均より1割以上暗いときだけ暗
      out[y * width + x] = rgba[(y * width + x) * 4 + ch] * count >= sum * 0.9 ? 1 : 0;
    }
  }
  return out;
}

function brightOtsu(rgba, width, height, ch) {
  const n = width * height;
  const hist = new Uint32Array(256);
  for (let i = 0, p = ch; i < n; i++, p += 4) hist[rgba[p]]++;
  let total = 0;
  for (let v = 0; v < 256; v++) total += v * hist[v];
  let sumB = 0;
  let wB = 0;
  let best = -1;
  let threshold = 127;
  for (let v = 0; v < 256; v++) {
    wB += hist[v];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += v * hist[v];
    const d = sumB / wB - (total - sumB) / wF;
    const between = wB * wF * d * d;
    if (between > best) {
      best = between;
      threshold = v;
    }
  }
  const out = new Uint8Array(n);
  for (let i = 0, p = ch; i < n; i++, p += 4) out[i] = rgba[p] > threshold ? 1 : 0;
  return out;
}

// RGBA画像を、レイヤーごとの白黒RGBA画像3枚に分解する。
export function separateLayers(rgba, width, height, strategy = STRATEGIES[0]) {
  const bright = [0, 1, 2].map((ch) =>
    strategy.type === 'otsu'
      ? brightOtsu(rgba, width, height, ch)
      : brightAdaptive(rgba, width, height, ch, strategy.win)
  );
  const n = width * height;
  const layers = [0, 1, 2].map(() => new Uint8ClampedArray(n * 4));
  for (let i = 0; i < n; i++) {
    const mask = CHANNEL_BITS_TO_MASK[(bright[0][i] << 2) | (bright[1][i] << 1) | bright[2][i]];
    const p = i * 4;
    for (let l = 0; l < 3; l++) {
      const v = mask & (1 << l) ? 0 : 255;
      const d = layers[l];
      d[p] = v;
      d[p + 1] = v;
      d[p + 2] = v;
      d[p + 3] = 255;
    }
  }
  return layers;
}

// 1つの戦略で1回だけ試す (カメラの1フレーム用)。
// 戻り値: { layers: [{bytes, location, version} | null] x3, images: [RGBA x3] }
export function decodeOnce(rgba, width, height, strategy = STRATEGIES[0], skip = [false, false, false]) {
  const jsQR = jsQRLib();
  const images = separateLayers(rgba, width, height, strategy);
  const layers = images.map((img, l) => {
    if (skip[l]) return null;
    const res = jsQR(img, width, height, { inversionAttempts: 'dontInvert' });
    if (!res) return null;
    return { bytes: Uint8Array.from(res.binaryData), location: res.location, version: res.version };
  });
  return { layers, images };
}

// 静止画用。全レイヤーが読めるまで戦略を順に試す。
// 戻り値: { layers, images, result | null }  result は format.assemble の戻り値
export function decodeImage(rgba, width, height) {
  const layers = [null, null, null];
  let images = null;
  for (const strategy of STRATEGIES) {
    const once = decodeOnce(rgba, width, height, strategy, layers.map(Boolean));
    let gained = false;
    once.layers.forEach((r, l) => {
      if (r && !layers[l]) {
        layers[l] = r;
        gained = true;
      }
    });
    if (gained || !images) images = once.images;
    if (layers.every(Boolean)) break;
  }
  const result = layers.every(Boolean) ? assemble(layers.map((l) => l.bytes)) : null;
  return { layers, images, result };
}

// カメラ用。フレームをまたいで読めたレイヤーを貯める。
// 貯めた内容と食い違うレイヤーが来たら別のコードとみなして最初からやり直す。
export class LayerAccumulator {
  constructor(staleMs = 2500) {
    this.staleMs = staleMs;
    this.reset();
  }

  reset() {
    this.layers = [null, null, null];
    this.lastSeen = 0;
  }

  get have() {
    return this.layers.map(Boolean);
  }

  get complete() {
    return this.layers.every(Boolean);
  }

  add(frameLayers, now = Date.now()) {
    if (this.lastSeen && now - this.lastSeen > this.staleMs) this.reset();
    const conflict = frameLayers.some((r, l) => r && this.layers[l] && !bytesEqual(r.bytes, this.layers[l].bytes));
    if (conflict) this.reset();
    frameLayers.forEach((r, l) => {
      if (r) {
        this.layers[l] = r;
        this.lastSeen = now;
      }
    });
    return this.complete ? assemble(this.layers.map((l) => l.bytes)) : null;
  }
}
