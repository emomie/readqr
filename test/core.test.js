import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
globalThis.jsQR = require('../vendor/jsQR.js');
globalThis.qrcode = require('../vendor/qrcode-generator.js');

const fmt = await import('../js/format.js');
const { buildMatrix, renderRGBA } = await import('../js/encoder.js');
const { decodeImage, decodeOnce, LayerAccumulator, STRATEGIES } = await import('../js/decoder.js');
const { simulateCamera } = await import('./camera-model.js');

function roundtrip(text, ecLevel = 'M', scale = 6, mutate) {
  const img = renderRGBA(buildMatrix(text, ecLevel), scale);
  if (mutate) mutate(img);
  return decodeImage(img.data, img.width, img.height);
}

// 再現性のある乱数
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

test('splitBytes / joinBytes は往復する', () => {
  for (let n = 0; n < 20; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => i + 1);
    const chunks = fmt.splitBytes(bytes);
    assert.equal(chunks.length, 3);
    assert.ok(chunks.every((c) => c.length <= chunks[0].length));
    assert.deepEqual(fmt.joinBytes(chunks), bytes);
  }
});

test('色表: 8色がチャンネル明暗3ビットと1対1に対応する', () => {
  const seen = new Set();
  for (let mask = 0; mask < 8; mask++) {
    const [r, g, b] = fmt.PALETTE[mask];
    const bits = (r ? 4 : 0) | (g ? 2 : 0) | (b ? 1 : 0);
    assert.equal(fmt.CHANNEL_BITS_TO_MASK[bits], mask);
    seen.add(bits);
  }
  assert.equal(seen.size, 8);
  // 指定どおり: 単色=RGB、2重=CMY、3重=黒
  assert.deepEqual(fmt.PALETTE[fmt.MASK_R | fmt.MASK_G], [255, 255, 0]);
  assert.deepEqual(fmt.PALETTE[fmt.MASK_G | fmt.MASK_B], [0, 255, 255]);
  assert.deepEqual(fmt.PALETTE[fmt.MASK_R | fmt.MASK_B], [255, 0, 255]);
  assert.deepEqual(fmt.PALETTE[7], [0, 0, 0]);
});

test('3枚は同じバージョンになり、位置検出パターンは黒', () => {
  const m = buildMatrix('https://example.com/some/path?with=query', 'M');
  assert.equal(m.size, m.version * 4 + 17);
  assert.equal(m.masks[0], 7);
  assert.equal(m.masks[m.size - 1], 7);
  assert.equal(m.masks[1 * m.size + 1], 0);
});

const samples = [
  ['1バイト', 'a'],
  ['2バイト', 'ab'],
  ['短文', 'hello 3-color QR'],
  ['URL', 'https://example.com/path/to/page?utm_source=rgb&id=1234567890#section'],
  ['日本語と絵文字', 'こんにちは、三色QRコード🌈 赤・緑・青の重ね合わせ。'],
  ['長文', 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(12)],
];

for (const [name, text] of samples) {
  test(`往復: ${name}`, () => {
    const out = roundtrip(text);
    assert.ok(out.result, `読めたレイヤー: ${out.layers.map(Boolean)}`);
    assert.equal(out.result.text, text);
    assert.equal(out.result.kind, 'rgb');
  });
}

for (const ec of ['L', 'M', 'Q', 'H']) {
  test(`往復: 誤り訂正 ${ec}`, () => {
    const text = `EC level ${ec} / 誤り訂正レベルの確認 ${'x'.repeat(40)}`;
    assert.equal(roundtrip(text, ec).result?.text, text);
  });
}

test('往復: 容量上限 (バージョン40-M、6993バイト)', () => {
  const text = Array.from({ length: fmt.MAX_BYTES_PER_LAYER.M * 3 }, (_, i) => String.fromCharCode(33 + (i * 7) % 90)).join('');
  const out = roundtrip(text, 'M', 4);
  assert.equal(out.result?.text, text);
  assert.throws(() => buildMatrix(text + 'x', 'M'), /大きすぎ/);
});

test('繰り返しデータでも3チャンクは同一にならない', () => {
  for (const s of ['abcabcabc', 'aaa', 'xyz'.repeat(300)]) {
    const [r, g, b] = fmt.splitBytes(fmt.textToBytes(s));
    assert.ok(!(fmt.bytesEqual(r, g) && fmt.bytesEqual(g, b)), s.slice(0, 12));
    const out = roundtrip(s);
    assert.equal(out.result?.kind, 'rgb');
    assert.equal(out.result.text, s);
  }
});

test('普通の白黒QRは普通のQRとして読む (3倍に重複させない)', () => {
  const qr = globalThis.qrcode(0, 'M');
  qr.addData('https://example.com/plain', 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  const masks = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) masks[y * size + x] = qr.isDark(y, x) ? 7 : 0;
  const img = renderRGBA({ size, masks }, 6);
  const out = decodeImage(img.data, img.width, img.height);
  assert.equal(out.result.kind, 'mono');
  assert.equal(out.result.text, 'https://example.com/plain');
});

const text = 'https://example.com/degraded?x=こんにちは&y=0123456789';

test('劣化: 色かぶりと低コントラスト', () => {
  const out = roundtrip(text, 'M', 6, (img) => {
    for (let i = 0; i < img.data.length; i += 4) {
      img.data[i] = 60 + img.data[i] * 0.7; // 赤に寄った照明
      img.data[i + 1] = 40 + img.data[i + 1] * 0.55;
      img.data[i + 2] = 30 + img.data[i + 2] * 0.4;
    }
  });
  assert.equal(out.result?.text, text);
});

test('劣化: 照明ムラ (左右で明るさ3倍差) とノイズ', () => {
  const rand = rng(42);
  const out = roundtrip(text, 'M', 6, (img) => {
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const k = 0.33 + (0.67 * x) / img.width;
        const i = (y * img.width + x) * 4;
        for (let c = 0; c < 3; c++) img.data[i + c] = (20 + img.data[i + c] * 0.85) * k + (rand() - 0.5) * 30;
      }
    }
  });
  assert.equal(out.result?.text, text);
});

test('劣化: チャンネル間の混色 (画面やカメラの色のにじみ)', () => {
  const out = roundtrip(text, 'M', 6, (img) => {
    for (let i = 0; i < img.data.length; i += 4) {
      const [r, g, b] = [img.data[i], img.data[i + 1], img.data[i + 2]];
      img.data[i] = 0.7 * r + 0.2 * g + 0.1 * b;
      img.data[i + 1] = 0.15 * r + 0.7 * g + 0.15 * b;
      img.data[i + 2] = 0.1 * r + 0.2 * g + 0.7 * b;
    }
  });
  assert.equal(out.result?.text, text);
});

// 実機カメラの模擬。原色が他チャンネルに漏れて写る (camera-model.js)。
for (const [leak, gain] of [[0.2, 1], [0.3, 1], [0.3, 1.6], [0.3, 0.5]]) {
  test(`カメラ模擬: 色の漏れ ${leak * 100}% / 露出 ${gain}`, () => {
    const out = roundtrip(text, 'M', 5, (img) => simulateCamera(img, { leak, gain }));
    assert.equal(out.result?.text, text, `読めたレイヤー: ${out.layers.map(Boolean)}`);
  });
}

test('カメラ模擬: 灰色の机の上の小さなコード (720×405、色の漏れ 25%)', () => {
  const code = renderRGBA(buildMatrix(text), 4);
  const width = 720;
  const height = 405;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([150, 140, 125, 255], i * 4);
  const ox = 300;
  const oy = 140;
  for (let y = 0; y < code.height; y++) {
    data.set(code.data.subarray(y * code.width * 4, (y + 1) * code.width * 4), ((oy + y) * width + ox) * 4);
  }
  const img = simulateCamera({ data, width, height }, { leak: 0.25, noise: 12 });
  const out = decodeImage(img.data, img.width, img.height);
  assert.equal(out.result?.text, text, `読めたレイヤー: ${out.layers.map(Boolean)}`);
});

test('カメラ模擬: 普通の白黒QRも読める', () => {
  const qr = globalThis.qrcode(0, 'M');
  qr.addData('https://example.com/plain', 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  const masks = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) masks[y * size + x] = qr.isDark(y, x) ? 7 : 0;
  const img = simulateCamera(renderRGBA({ size, masks }, 5), { leak: 0.3 });
  const out = decodeImage(img.data, img.width, img.height);
  assert.equal(out.result?.kind, 'mono');
  assert.equal(out.result.text, 'https://example.com/plain');
});

// チャンネル式の配色 (R/G/B チャンネルに白黒QRを1枚ずつ。他のツールで作られたコードに多い)
test('配色: 既定はチャンネル式で、各チャンネルがそのまま白黒のQRになる', () => {
  const img = renderRGBA(buildMatrix(text), 6);
  const m = buildMatrix(text);
  const px = (4 * 6 + 8 * 6) * img.width * 4 + (4 * 6 + 8 * 6) * 4;
  const mask = m.masks[8 * m.size + 8];
  assert.deepEqual([...img.data.slice(px, px + 3)], [mask & 1 ? 0 : 255, mask & 2 ? 0 : 255, mask & 4 ? 0 : 255]);
  const out = decodeImage(img.data, img.width, img.height);
  assert.equal(out.result?.text, text);
  assert.equal(out.result.scheme, 'channel');
});

test('配色: 旧配色 (重なりがCMY) も読める。カメラ模擬つき', () => {
  const plain = renderRGBA(buildMatrix(text), 6, 4, 'overlay');
  assert.equal(decodeImage(plain.data, plain.width, plain.height).result?.scheme, 'overlay');
  const img = simulateCamera(renderRGBA(buildMatrix(text), 5, 4, 'overlay'), { leak: 0.3 });
  const out = decodeImage(img.data, img.width, img.height);
  assert.equal(out.result?.text, text);
  assert.equal(out.result.scheme, 'overlay');
});

test('LayerAccumulator: フレームをまたいで貯め、食い違ったらやり直す', () => {
  const img = renderRGBA(buildMatrix(text), 6);
  const full = decodeOnce(img.data, img.width, img.height, STRATEGIES[0]).layers;
  assert.ok(full.every(Boolean));

  const acc = new LayerAccumulator(1000);
  assert.equal(acc.add([full[0], null, null], 100), null);
  assert.equal(acc.add([null, full[1], null], 200), null);
  assert.deepEqual(acc.have, [true, true, false]);
  assert.equal(acc.add([null, null, full[2]], 300).text, text);

  // 別のコードが来たら古いレイヤーは捨てる
  const other = renderRGBA(buildMatrix('something else entirely'), 6);
  const o = decodeOnce(other.data, other.width, other.height, STRATEGIES[0]).layers;
  assert.equal(acc.add([o[0], null, null], 400), null);
  assert.deepEqual(acc.have, [true, false, false]);

  // 時間が空いたら捨てる
  acc.add([null, o[1], null], 5000);
  assert.deepEqual(acc.have, [false, true, false]);
});
