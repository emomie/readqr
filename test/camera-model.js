// 実機カメラの色の出方を模す。画面や印刷物の原色は、カメラのセンサーでは
// 他チャンネルに漏れて写る (線形光での混色)。それをガンマ補正後の値で受け取る。
//   leak: 他チャンネルへの漏れの割合 (線形光)。0.25 なら緑の画素の赤チャンネルが白の25%
//   blur: 3x3ぼかしの回数、gain: 露出、noise: ノイズ幅、seed: 乱数の種

const toLinear = new Float32Array(256);
for (let v = 0; v < 256; v++) toLinear[v] = Math.pow(v / 255, 2.2);
const toGamma = (x) => Math.round(255 * Math.pow(Math.min(1, Math.max(0, x)), 1 / 2.2));

export function simulateCamera(img, { leak = 0.25, blur = 1, gain = 1, noise = 8, seed = 1 } = {}) {
  const { width: w, height: h, data } = img;
  const n = w * h;
  let planes = [0, 1, 2].map(() => new Float32Array(n));
  const own = 1 - 2 * leak * 0.75; // 白が白のままになるように正規化
  const mix = [
    [own, leak, leak * 0.5],
    [leak * 0.75, own, leak * 0.75],
    [leak * 0.5, leak, own],
  ];
  for (let i = 0; i < n; i++) {
    const r = toLinear[data[i * 4]];
    const g = toLinear[data[i * 4 + 1]];
    const b = toLinear[data[i * 4 + 2]];
    for (let c = 0; c < 3; c++) {
      const s = mix[c][0] + mix[c][1] + mix[c][2];
      planes[c][i] = ((mix[c][0] * r + mix[c][1] * g + mix[c][2] * b) / s) * gain;
    }
  }
  for (let k = 0; k < blur; k++) {
    planes = planes.map((p) => {
      const out = new Float32Array(n);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let sum = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              if (xx < 0 || xx >= w) continue;
              sum += p[yy * w + xx];
              cnt++;
            }
          }
          out[y * w + x] = sum / cnt;
        }
      }
      return out;
    });
  }
  let s = seed >>> 0;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) data[i * 4 + c] = toGamma(planes[c][i]) + (rand() - 0.5) * noise;
  }
  return img;
}
