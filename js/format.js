// 3色QRフォーマットの中核。DOMに依存しないので Node からも使える。
//
// 同じバージョンのQRを3枚 (R / G / B レイヤー) 重ね、モジュールごとに
// 「どのレイヤーが暗か」を8色で表す。

export const LAYER_NAMES = ['R', 'G', 'B'];

// レイヤーマスク: bit0 = R, bit1 = G, bit2 = B が暗
export const MASK_R = 1;
export const MASK_G = 2;
export const MASK_B = 4;

// レイヤーマスク -> 表示色 [r, g, b]
export const PALETTE = [
  [255, 255, 255], // 0: なし      -> 白
  [255, 0, 0],     // 1: R         -> 赤
  [0, 255, 0],     // 2: G         -> 緑
  [255, 255, 0],   // 3: R+G       -> イエロー
  [0, 0, 255],     // 4: B         -> 青
  [255, 0, 255],   // 5: R+B       -> マゼンタ
  [0, 255, 255],   // 6: G+B       -> シアン
  [0, 0, 0],       // 7: R+G+B     -> 黒
];

// 配色は2通りある。どちらも同じ8色を使うが、色とレイヤーの対応が違う。
//   overlay: 上の表。単色 = 赤・緑・青、2枚重なり = イエロー・シアン・マゼンタ、3枚 = 黒。
//   channel: 画像の R/G/B チャンネルそれぞれに白黒QRを1枚ずつ入れる方式。
//            単色 = シアン・マゼンタ・イエロー、2枚重なり = 青・緑・赤、3枚 = 黒。
//            (インクを重ねたときの色と一致する。他のツールで作られたコードに多い)
export const PALETTE_CHANNEL = PALETTE.map((_, mask) => [mask & 1 ? 0 : 255, mask & 2 ? 0 : 255, mask & 4 ? 0 : 255]);
export const SCHEMES = {
  overlay: { label: '重なりがCMY（旧）', palette: PALETTE },
  channel: { label: 'チャンネル式', palette: PALETTE_CHANNEL },
};

// overlay のレイヤーマスク -> 同じ色を channel として読んだときのレイヤーマスク
export const OVERLAY_TO_CHANNEL_MASK = Uint8Array.from(PALETTE, ([r, g, b]) => (r ? 0 : 1) | (g ? 0 : 2) | (b ? 0 : 4));

// 読み取り側の逆引き。各チャンネルが「明るい」かどうかの3ビット
// (r << 2 | g << 1 | b) からレイヤーマスクを返す。
export const CHANNEL_BITS_TO_MASK = new Uint8Array(8);
for (let mask = 0; mask < 8; mask++) {
  const [r, g, b] = PALETTE[mask];
  CHANNEL_BITS_TO_MASK[(r ? 4 : 0) | (g ? 2 : 0) | (b ? 1 : 0)] = mask;
}

// バイトモードでの最大容量 (バージョン40、1レイヤーあたり)
export const MAX_BYTES_PER_LAYER = { L: 2953, M: 2331, Q: 1663, H: 1273 };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function textToBytes(text) {
  return encoder.encode(text);
}

export function bytesToText(bytes) {
  return decoder.decode(bytes);
}

// バイト列を3等分する。端数は前のレイヤーから1バイトずつ配る。
//
// 3チャンクが完全に同じ内容になると (例: "abcabcabc")、3枚のQRが同一になって
// 見た目が白黒の普通のQRと区別できなくなる。その場合だけ G から R へ1バイト
// 寄せて長さを変える。読み取り側は連結するだけなので分割位置は自由に動かせる。
export function splitBytes(bytes) {
  const base = Math.floor(bytes.length / 3);
  const rem = bytes.length % 3;
  const sizes = [0, 1, 2].map((i) => base + (i < rem ? 1 : 0));
  const cut = (sz) => {
    const chunks = [];
    let pos = 0;
    for (const len of sz) {
      chunks.push(bytes.slice(pos, pos + len));
      pos += len;
    }
    return chunks;
  };
  const chunks = cut(sizes);
  if (base > 0 && rem === 0 && bytesEqual(chunks[0], chunks[1]) && bytesEqual(chunks[1], chunks[2])) {
    return cut([base + 1, base - 1, base]);
  }
  return chunks;
}

export function joinBytes(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// 3レイヤーの生バイトから最終結果を組み立てる。
// 3枚が完全に同じ内容なら見た目は白黒のQRそのものなので、普通のQRとして扱う。
// (splitBytes が同一チャンクを作らないので、3色QRがここに来ることはない)
export function assemble(chunks) {
  const [r, g, b] = chunks;
  if (r.length > 0 && bytesEqual(r, g) && bytesEqual(g, b)) {
    return { kind: 'mono', bytes: r, text: bytesToText(r) };
  }
  const bytes = joinBytes(chunks);
  return { kind: 'rgb', bytes, text: bytesToText(bytes) };
}
