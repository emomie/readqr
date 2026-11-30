// カメラの開始・停止と、フレームごとのコールバック。

import { colorfulBox } from './decoder.js';

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.running = false;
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

  // 現在のフレームから、コードがありそうな範囲を切り出して返す。まだ映像が来ていなければ null。
  //
  // フレーム全体を縮めて読むと、コードが画面の一部にしか写っていないとき1マスが2〜3画素に
  // なってしまい、色の境目がにじんで読めない。そこで、まず小さく縮めた絵で色のついた範囲を
  // 探し、その範囲だけを元の解像度から切り出す。色が見つからなければ (白黒のQRなど) 全体を使う。
  //
  // 戻り値: { image: ImageData, x, y, scale, vw, vh }
  //   切り出し画像の座標 (u, v) は、映像の座標 (x + u / scale, y + v / scale) にあたる。
  grab(maxSide = 800) {
    const { videoWidth: vw, videoHeight: vh } = this.video;
    if (!vw || !vh) return null;

    const pk = Math.min(1, 320 / Math.max(vw, vh));
    const pw = Math.max(1, Math.round(vw * pk));
    const ph = Math.max(1, Math.round(vh * pk));
    if (this.probe.width !== pw) this.probe.width = pw;
    if (this.probe.height !== ph) this.probe.height = ph;
    this.probeCtx.drawImage(this.video, 0, 0, pw, ph);
    const box = colorfulBox(this.probeCtx.getImageData(0, 0, pw, ph).data, pw, ph);

    // 余白 (クワイエットゾーン) と位置検出パターンを落とさないよう、広めに取る
    const bw = (box.x1 - box.x0) / pk;
    const bh = (box.y1 - box.y0) / pk;
    const pad = Math.max(bw, bh) * 0.25;
    const x = Math.max(0, Math.floor(box.x0 / pk - pad));
    const y = Math.max(0, Math.floor(box.y0 / pk - pad));
    const cw = Math.min(vw, Math.ceil(box.x1 / pk + pad)) - x;
    const ch = Math.min(vh, Math.ceil(box.y1 / pk + pad)) - y;

    const scale = Math.min(1, maxSide / Math.max(cw, ch));
    const w = Math.max(1, Math.round(cw * scale));
    const h = Math.max(1, Math.round(ch * scale));
    if (this.work.width !== w) this.work.width = w;
    if (this.work.height !== h) this.work.height = h;
    this.ctx.drawImage(this.video, x, y, cw, ch, 0, 0, w, h);
    return { image: this.ctx.getImageData(0, 0, w, h), x, y, scale, vw, vh };
  }

  // onFrame(grab の戻り値) を映像が続く限り呼び続ける。重い処理でも詰まらないよう1回ずつ待つ。
  loop(onFrame, minIntervalMs = 60) {
    const tick = () => {
      if (!this.running) return;
      const frame = this.grab();
      if (frame) onFrame(frame);
      if (this.running) setTimeout(() => requestAnimationFrame(tick), minIntervalMs);
    };
    requestAnimationFrame(tick);
  }
}
