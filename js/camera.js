// カメラの開始・停止と、フレームごとのコールバック。

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.running = false;
    this.work = document.createElement('canvas');
    this.ctx = this.work.getContext('2d', { willReadFrequently: true });
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('このブラウザではカメラが使えません（HTTPS か localhost で開いてください）');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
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

  // 現在のフレームを長辺 maxSide 以下に縮めて ImageData で返す。まだ映像が来ていなければ null。
  grab(maxSide = 720) {
    const { videoWidth: vw, videoHeight: vh } = this.video;
    if (!vw || !vh) return null;
    const k = Math.min(1, maxSide / Math.max(vw, vh));
    const w = Math.round(vw * k);
    const h = Math.round(vh * k);
    if (this.work.width !== w) this.work.width = w;
    if (this.work.height !== h) this.work.height = h;
    this.ctx.drawImage(this.video, 0, 0, w, h);
    return this.ctx.getImageData(0, 0, w, h);
  }

  // onFrame(imageData) を映像が続く限り呼び続ける。重い処理でも詰まらないよう1回ずつ待つ。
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
