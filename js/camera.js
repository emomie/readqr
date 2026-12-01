// カメラの開始・停止と、フレームごとのコールバック。

import { colorfulBox } from './decoder.js';

// フレームごとに順番に使う撮り方。全体を縮めたものと、コード周辺を切り出したもの。
const GRAB_MODES = [
  { crop: false, maxSide: 720 },
  { crop: true, maxSide: 600 },
  { crop: false, maxSide: 1000 },
  { crop: true, maxSide: 360 },
];

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.running = false;
    this.frameNo = 0;
    this.work = document.createElement('canvas');
    this.ctx = this.work.getContext('2d', { willReadFrequently: true });
    this.probe = document.createElement('canvas');
    this.probeCtx = this.probe.getContext('2d', { willReadFrequently: true });
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('このブラウザではカメラが使えません（HTTPS か localhost で開いてください）');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  // 現在のフレームを読み取り用の画像にして返す。まだ映像が来ていなければ null。
  //
  // crop が false なら、見えている範囲 (映像中央の正方形) 全体を一辺 maxSide 以下に縮める。
  // crop が true なら、小さく縮めた絵で色のついた範囲を探し、その範囲だけを切り出して
  // 長辺 maxSide 以下にする (コードが小さく写っていても1マスの画素数を稼げる)。
  // どちらが読みやすいかは写り方によるので、呼ぶ側でフレームごとに切り替える。
  //
  // 戻り値: { image: ImageData, x, y, scale, side, vw, vh }
  //   side は画面に見せている正方形の一辺 (映像の画素数)。
  //   画像の座標 (u, v) は、その正方形の中の座標 (x + u / scale, y + v / scale) にあたる。
  grab({ crop = false, maxSide = 720 } = {}) {
    const { videoWidth: vw, videoHeight: vh } = this.video;
    if (!vw || !vh) return null;

    // 画面には映像の中央の正方形だけを見せているので、読むのもその範囲だけにする
    const side = Math.min(vw, vh);
    const sx = Math.floor((vw - side) / 2);
    const sy = Math.floor((vh - side) / 2);
    let x = sx;
    let y = sy;
    let cw = side;
    let ch = side;
    if (crop) {
      const pk = Math.min(1, 320 / side);
      const pw = Math.max(1, Math.round(side * pk));
      if (this.probe.width !== pw) this.probe.width = pw;
      if (this.probe.height !== pw) this.probe.height = pw;
      this.probeCtx.drawImage(this.video, sx, sy, side, side, 0, 0, pw, pw);
      const box = colorfulBox(this.probeCtx.getImageData(0, 0, pw, pw).data, pw, pw);
      // 余白 (クワイエットゾーン) と位置検出パターンを落とさないよう、広めに取る
      const pad = (Math.max(box.x1 - box.x0, box.y1 - box.y0) / pk) * 0.3;
      x = sx + Math.max(0, Math.floor(box.x0 / pk - pad));
      y = sy + Math.max(0, Math.floor(box.y0 / pk - pad));
      cw = Math.min(sx + side, sx + Math.ceil(box.x1 / pk + pad)) - x;
      ch = Math.min(sy + side, sy + Math.ceil(box.y1 / pk + pad)) - y;
    }

    const scale = Math.min(1, maxSide / Math.max(cw, ch));
    const w = Math.max(1, Math.round(cw * scale));
    const h = Math.max(1, Math.round(ch * scale));
    if (this.work.width !== w) this.work.width = w;
    if (this.work.height !== h) this.work.height = h;
    this.ctx.imageSmoothingQuality = 'high';
    this.ctx.drawImage(this.video, x, y, cw, ch, 0, 0, w, h);
    return { image: this.ctx.getImageData(0, 0, w, h), x: x - sx, y: y - sy, scale, side, vw, vh, crop };
  }

  // onFrame(grab の戻り値) を映像が続く限り呼び続ける。重い処理でも詰まらないよう1回ずつ待つ。
  loop(onFrame, minIntervalMs = 60) {
    const tick = () => {
      if (!this.running) return;
      const frame = this.grab(GRAB_MODES[this.frameNo++ % GRAB_MODES.length]);
      if (frame) onFrame(frame);
      if (this.running) setTimeout(() => requestAnimationFrame(tick), minIntervalMs);
    };
    requestAnimationFrame(tick);
  }
}
