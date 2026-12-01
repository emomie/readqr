// テキスト -> 3色QR。行列の合成とRGBA化は純粋関数、canvas描画だけがDOM依存。

import { SCHEMES, MAX_BYTES_PER_LAYER, textToBytes, splitBytes } from './format.js';

function qrLib() {
  const lib = globalThis.qrcode;
  if (!lib) throw new Error('qrcode-generator が読み込まれていません');
  return lib;
}

function bytesToBinaryString(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function makeLayer(bytes, version, ecLevel) {
  const qr = qrLib()(version, ecLevel);
  qr.addData(bytesToBinaryString(bytes), 'Byte');
  qr.make();
  return qr;
}

// 戻り値: { size, version, ecLevel, masks: Uint8Array(size*size), chunks }
// masks の各要素はレイヤーマスク (bit0=R, bit1=G, bit2=B)。
export function buildMatrix(text, ecLevel = 'M') {
  const bytes = textToBytes(text);
  const chunks = splitBytes(bytes);
  const max = MAX_BYTES_PER_LAYER[ecLevel];
  if (!max) throw new Error(`誤り訂正レベルが不正です: ${ecLevel}`);
  if (chunks[0].length > max) {
    throw new Error(`データが大きすぎます (${bytes.length} バイト / 上限 ${max * 3} バイト)`);
  }

  // 一番長いのは常に先頭チャンク。それが入る最小バージョンを3枚共通で使う。
  const first = makeLayer(chunks[0], 0, ecLevel);
  const size = first.getModuleCount();
  const version = (size - 17) / 4;
  const layers = [first, makeLayer(chunks[1], version, ecLevel), makeLayer(chunks[2], version, ecLevel)];

  const masks = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let m = 0;
      for (let l = 0; l < 3; l++) if (layers[l].isDark(y, x)) m |= 1 << l;
      masks[y * size + x] = m;
    }
  }
  return { size, version, ecLevel, masks, chunks };
}

// 行列 -> RGBAピクセル。scale は1モジュールのピクセル数、margin は余白のモジュール数。
export function renderRGBA(matrix, scale = 8, margin = 4, scheme = 'overlay') {
  const { size, masks } = matrix;
  const palette = SCHEMES[scheme].palette;
  const width = (size + margin * 2) * scale;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const m = masks[y * size + x];
      if (m === 0) continue;
      const [r, g, b] = palette[m];
      const x0 = (x + margin) * scale;
      const y0 = (y + margin) * scale;
      for (let dy = 0; dy < scale; dy++) {
        let i = ((y0 + dy) * width + x0) * 4;
        for (let dx = 0; dx < scale; dx++, i += 4) {
          data[i] = r;
          data[i + 1] = g;
          data[i + 2] = b;
        }
      }
    }
  }
  return { data, width, height: width };
}

export function drawToCanvas(canvas, matrix, scale = 8, margin = 4, scheme = 'overlay') {
  const img = renderRGBA(matrix, scale, margin, scheme);
  canvas.width = img.width;
  canvas.height = img.height;
  canvas.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
}
