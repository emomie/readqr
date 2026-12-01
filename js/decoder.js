// 画像 (RGBA) -> 3レイヤーに色分解 -> それぞれを jsQR で読む。DOM非依存。

import { CHANNEL_BITS_TO_MASK, OVERLAY_TO_CHANNEL_MASK, PALETTE, assemble, bytesEqual } from './format.js';

function jsQRLib() {
  const lib = globalThis.jsQR;
  if (!lib) throw new Error('jsQR が読み込まれていません');
  return lib;
}

// 色の判定の戦略。1枚の画像に対して上から順に試す。
//
// まず各チャンネルを明/暗に2値化して8色に仮分類する:
//   adaptive: 周辺 (画像短辺 × win の窓) の平均より暗いか。照明ムラ・色かぶりに強い。
//   otsu:     チャンネル全体の大津しきい値。コードが画面いっぱいのときに安定。
// unmix: true なら、その仮分類をもとに混色を解いて分類し直す (refineByUnmixing)。
//   カメラでは画面や印刷の原色が他チャンネルに漏れて写る (緑の画素の赤チャンネルが
//   白の3割、など) ので、チャンネル別のしきい値だけでは分けきれない。
export const STRATEGIES = [
  { type: 'adaptive', win: 1 / 6 },
  { type: 'adaptive', win: 1 / 6, unmix: true },
  { type: 'otsu', unmix: true },
  { type: 'otsu' },
  { type: 'adaptive', win: 1 / 12 },
  { type: 'adaptive', win: 1 / 3, unmix: true },
];

// sRGB値 -> 線形光 (0..255)。しきい値は線形光で決める。ガンマ補正後の値のままだと
// 暗い側が引き伸ばされ、他チャンネルからの漏れが実際より大きく見えてしまう。
const LINEAR = new Float32Array(256);
for (let v = 0; v < 256; v++) LINEAR[v] = 255 * Math.pow(v / 255, 2.2);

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
      row += LINEAR[rgba[p]];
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
      out[y * width + x] = LINEAR[rgba[(y * width + x) * 4 + ch]] * count >= sum * 0.9 ? 1 : 0;
    }
  }
  return out;
}

function brightOtsu(rgba, width, height, ch) {
  const n = width * height;
  const hist = new Uint32Array(256);
  for (let i = 0, p = ch; i < n; i++, p += 4) hist[Math.round(LINEAR[rgba[p]])]++;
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
  for (let i = 0, p = ch; i < n; i++, p += 4) out[i] = LINEAR[rgba[p]] > threshold ? 1 : 0;
  return out;
}

// 色のついた画素が集まっている範囲 (= コードがありそうな場所) を返す。
// 背景の画素が色の基準を汚さないよう、基準はこの範囲の中だけから求める。
export function colorfulBox(rgba, width, height) {
  const xs = new Uint32Array(width);
  const ys = new Uint32Array(height);
  let count = 0;
  for (let y = 0; y < height; y++) {
    let p = y * width * 4;
    for (let x = 0; x < width; x++, p += 4) {
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const hi = r > g ? (r > b ? r : b) : g > b ? g : b;
      const lo = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (hi - lo > 60) {
        xs[x]++;
        ys[y]++;
        count++;
      }
    }
  }
  if (count < width * height * 0.003) return { x0: 0, y0: 0, x1: width, y1: height };
  const range = (hist) => {
    let acc = 0;
    let lo = 0;
    let hi = hist.length - 1;
    for (let i = 0; i < hist.length; i++) {
      acc += hist[i];
      if (acc >= count * 0.03) {
        lo = i;
        break;
      }
    }
    acc = 0;
    for (let i = hist.length - 1; i >= 0; i--) {
      acc += hist[i];
      if (acc >= count * 0.03) {
        hi = i;
        break;
      }
    }
    return [lo, hi + 1];
  };
  const [x0, x1] = range(xs);
  const [y0, y1] = range(ys);
  return { x0, y0, x1, y1 };
}

// 4元連立一次方程式 A x = b を解く (ガウスの消去法)。解けなければ null。
function solve4(A, b) {
  const m = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 4; c++) {
    let piv = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
    if (Math.abs(m[piv][c]) < 1e-9) return null;
    [m[c], m[piv]] = [m[piv], m[c]];
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 5; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, i) => row[4] / row[i]);
}

function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-9) return null;
  return [
    (e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det,
    (f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det,
    (d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det,
  ];
}

// 仮分類 masks を、混色を解いてから割り当て直す (その場で書き換える)。
//
// 8色は「画面の赤・緑・青がそれぞれ点いているか」の組み合わせなので、線形光では
//   写った色 = 黒の色 + (赤が点いた分) + (緑が点いた分) + (青が点いた分)
// という足し算になる。この4つの色を仮分類から最小二乗で求め、逆に解けば
// 各画素で「赤・緑・青がどれだけ点いているか」が出る。それを 0.5 で切って分類し直し、
// その結果でもう一度4色を求める、を繰り返す。
// 8色を別々に覚えるより未知数が少ないので、仮分類がかなり間違っていても崩れにくい。
function refineByUnmixing(rgba, width, height, masks) {
  const box = colorfulBox(rgba, width, height);
  const step = Math.max(1, Math.floor(Math.sqrt(((box.x1 - box.x0) * (box.y1 - box.y0)) / 60000)));
  let K = null; // 黒の色
  let inv = null; // 混色行列の逆行列

  // 画素 p の、点いている原色の組 (bit2=赤, bit1=緑, bit0=青)
  const bitsAt = (p) => {
    const r = LINEAR[rgba[p]] - K[0];
    const g = LINEAR[rgba[p + 1]] - K[1];
    const b = LINEAR[rgba[p + 2]] - K[2];
    return (
      (inv[0] * r + inv[1] * g + inv[2] * b > 0.5 ? 4 : 0) |
      (inv[3] * r + inv[4] * g + inv[5] * b > 0.5 ? 2 : 0) |
      (inv[6] * r + inv[7] * g + inv[8] * b > 0.5 ? 1 : 0)
    );
  };

  for (let iter = 0; iter < 8; iter++) {
    // 正規方程式: 説明変数 [1, 赤, 緑, 青]、目的変数は線形光の各チャンネル
    const XtX = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
    const XtY = [0, 1, 2].map(() => [0, 0, 0, 0]);
    const x = [1, 0, 0, 0];
    for (let y = box.y0; y < box.y1; y += step) {
      for (let xx = box.x0; xx < box.x1; xx += step) {
        const i = y * width + xx;
        const p = i * 4;
        const [pr, pg, pb] = PALETTE[masks[i]];
        const bits = inv ? bitsAt(p) : (pr ? 4 : 0) | (pg ? 2 : 0) | (pb ? 1 : 0);
        x[1] = bits >> 2;
        x[2] = (bits >> 1) & 1;
        x[3] = bits & 1;
        for (let a = 0; a < 4; a++) {
          if (!x[a]) continue;
          for (let b = 0; b < 4; b++) XtX[a][b] += x[b];
          for (let c = 0; c < 3; c++) XtY[c][a] += LINEAR[rgba[p + c]];
        }
      }
    }
    const sol = [0, 1, 2].map((c) => solve4(XtX, XtY[c]));
    if (sol.some((v) => !v)) break;
    // sol[c] = [黒, 赤の寄与, 緑の寄与, 青の寄与] (チャンネル c について)
    const nextInv = invert3([
      sol[0][1], sol[0][2], sol[0][3],
      sol[1][1], sol[1][2], sol[1][3],
      sol[2][1], sol[2][2], sol[2][3],
    ]);
    if (!nextInv) break;
    K = [sol[0][0], sol[1][0], sol[2][0]];
    inv = nextInv;
  }
  if (!inv) return; // 白黒のQRなど、色が足りなくて解けないときは仮分類のまま

  const n = width * height;
  for (let i = 0, p = 0; i < n; i++, p += 4) masks[i] = CHANNEL_BITS_TO_MASK[bitsAt(p)];
}

// 各画素がどの色か (overlay 配色でのレイヤーマスク) を返す。
export function classify(rgba, width, height, strategy = STRATEGIES[0]) {
  const bright = [0, 1, 2].map((ch) =>
    strategy.type === 'otsu'
      ? brightOtsu(rgba, width, height, ch)
      : brightAdaptive(rgba, width, height, ch, strategy.win)
  );
  const n = width * height;
  const masks = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    masks[i] = CHANNEL_BITS_TO_MASK[(bright[0][i] << 2) | (bright[1][i] << 1) | bright[2][i]];
  }
  if (strategy.unmix) refineByUnmixing(rgba, width, height, masks);
  return masks;
}

// 分類結果を、レイヤーごとの白黒RGBA画像3枚に分ける。scheme は配色 ('overlay' | 'channel')。
export function separateLayers(masks, width, height, scheme = 'overlay') {
  const n = width * height;
  const layers = [0, 1, 2].map(() => new Uint8ClampedArray(n * 4));
  for (let i = 0; i < n; i++) {
    const mask = scheme === 'channel' ? OVERLAY_TO_CHANNEL_MASK[masks[i]] : masks[i];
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

// チャンネル式のほうが一般的なので先に試す
export const SCHEME_ORDER = ['channel', 'overlay'];

// 1つの戦略で1回だけ試す (カメラの1フレーム用)。
// 配色は schemes の順に試し、1枚でも読めた配色を採用する (白黒のQRはどちらでも同じ絵になる)。
// 戻り値: { layers: [{bytes, location, version, scheme} | null] x3, images: [RGBA x3], scheme | null }
export function decodeOnce(rgba, width, height, strategy = STRATEGIES[0], schemes = SCHEME_ORDER) {
  const jsQR = jsQRLib();
  const masks = classify(rgba, width, height, strategy);
  let first = null;
  for (const scheme of schemes) {
    const images = separateLayers(masks, width, height, scheme);
    const layers = images.map((img) => {
      const res = jsQR(img, width, height, { inversionAttempts: 'dontInvert' });
      if (!res) return null;
      return { bytes: Uint8Array.from(res.binaryData), location: res.location, version: res.version, scheme };
    });
    if (layers.some(Boolean)) return { layers, images, scheme };
    first ??= { layers, images, scheme: null };
  }
  return first;
}

// 静止画用。全レイヤーが読めるまで戦略を順に試す。
// 戻り値: { layers, images, scheme, result | null }  result は format.assemble の戻り値 + scheme
export function decodeImage(rgba, width, height) {
  let layers = [null, null, null];
  let images = null;
  let scheme = null;
  for (const strategy of STRATEGIES) {
    const once = decodeOnce(rgba, width, height, strategy, scheme ? [scheme] : SCHEME_ORDER);
    const got = once.layers.filter(Boolean).length;
    if (!images) images = once.images;
    if (got === 0) continue;
    scheme = once.scheme;
    let gained = false;
    once.layers.forEach((r, l) => {
      if (r && !layers[l]) {
        layers[l] = r;
        gained = true;
      }
    });
    if (gained) images = once.images;
    if (layers.every(Boolean)) break;
  }
  const result = layers.every(Boolean) ? { ...assemble(layers.map((l) => l.bytes)), scheme } : null;
  return { layers, images, scheme, result };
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

  // いま貯めているレイヤーの配色。まだ何もなければ null。
  get scheme() {
    return this.layers.find(Boolean)?.scheme ?? null;
  }

  add(frameLayers, now = Date.now()) {
    if (this.lastSeen && now - this.lastSeen > this.staleMs) this.reset();
    const conflict = frameLayers.some(
      (r, l) =>
        r &&
        ((this.layers[l] && !bytesEqual(r.bytes, this.layers[l].bytes)) || (this.scheme && r.scheme !== this.scheme))
    );
    if (conflict) this.reset();
    frameLayers.forEach((r, l) => {
      if (r) {
        this.layers[l] = r;
        this.lastSeen = now;
      }
    });
    return this.complete ? { ...assemble(this.layers.map((l) => l.bytes)), scheme: this.scheme } : null;
  }
}
