/**
 * preview.js — player de animação frame a frame em <canvas>.
 *
 * Uso:
 *   const player = new AnimationPlayer(containerElement);
 *   await player.setFrames(['/output/x/frames/frame_00.png', ...]);
 *
 * FPS ajustável de 2 a 24 via slider, play/pause, desenho pixelado.
 */

const FPS_MIN = 2;
const FPS_MAX = 24;
const FPS_DEFAULT = 8;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Falha ao carregar o frame: ${url}`));
    img.src = url;
  });
}

export class AnimationPlayer {
  /**
   * @param {HTMLElement} container elemento onde o player será montado
   */
  constructor(container) {
    this.container = container;
    this.frames = [];
    this.frameIndex = 0;
    this.fps = FPS_DEFAULT;
    this.playing = false;
    this._timer = null;
    this._loadToken = 0;
    this._buildDom();
  }

  _buildDom() {
    this.root = document.createElement('div');
    this.root.className = 'player';

    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'player-canvas-wrap checker-bg';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'player-canvas pixelated';
    this.canvas.width = 256;
    this.canvas.height = 256;
    canvasWrap.appendChild(this.canvas);

    const controls = document.createElement('div');
    controls.className = 'player-controls';

    this.btnPlay = document.createElement('button');
    this.btnPlay.type = 'button';
    this.btnPlay.className = 'btn btn-small';
    this.btnPlay.textContent = 'Pausar';
    this.btnPlay.addEventListener('click', () => this.toggle());

    const fpsWrap = document.createElement('label');
    fpsWrap.className = 'player-fps';
    const fpsText = document.createElement('span');
    fpsText.textContent = 'FPS';
    this.fpsSlider = document.createElement('input');
    this.fpsSlider.type = 'range';
    this.fpsSlider.min = String(FPS_MIN);
    this.fpsSlider.max = String(FPS_MAX);
    this.fpsSlider.step = '1';
    this.fpsSlider.value = String(this.fps);
    this.fpsSlider.setAttribute('aria-label', 'Quadros por segundo');
    this.fpsValue = document.createElement('span');
    this.fpsValue.className = 'player-fps-value';
    this.fpsValue.textContent = String(this.fps);
    this.fpsSlider.addEventListener('input', () => {
      this.setFps(Number(this.fpsSlider.value));
    });
    fpsWrap.append(fpsText, this.fpsSlider, this.fpsValue);

    this.frameLabel = document.createElement('span');
    this.frameLabel.className = 'player-frame-label';
    this.frameLabel.textContent = '–';

    controls.append(this.btnPlay, fpsWrap, this.frameLabel);
    this.root.append(canvasWrap, controls);
    this.container.appendChild(this.root);

    this.ctx = this.canvas.getContext('2d');
    this.ctx.imageSmoothingEnabled = false;
  }

  /**
   * Carrega a lista de URLs de frames e inicia a reprodução.
   * @param {string[]} urls
   */
  async setFrames(urls) {
    const token = ++this._loadToken;
    this.pause();
    this.frames = [];
    this.frameIndex = 0;
    this.frameLabel.textContent = 'Carregando…';

    let images;
    try {
      images = await Promise.all(urls.map(loadImage));
    } catch (err) {
      if (token === this._loadToken) {
        // não deixar o frame do resultado anterior visível sob o novo resultado
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.frameLabel.textContent = 'Erro';
      }
      throw err;
    }
    if (token !== this._loadToken) return; // outra carga começou no meio

    this.frames = images;
    if (this.frames.length > 0) {
      this.canvas.width = this.frames[0].naturalWidth;
      this.canvas.height = this.frames[0].naturalHeight;
      this.ctx.imageSmoothingEnabled = false;
      this._drawFrame();
      this.play();
    } else {
      this.frameLabel.textContent = '–';
    }
  }

  _drawFrame() {
    if (this.frames.length === 0) return;
    const img = this.frames[this.frameIndex];
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(img, 0, 0);
    this.frameLabel.textContent = `${this.frameIndex + 1}/${this.frames.length}`;
  }

  _tick() {
    if (this.frames.length === 0) return;
    this.frameIndex = (this.frameIndex + 1) % this.frames.length;
    this._drawFrame();
  }

  _startTimer() {
    this._stopTimer();
    this._timer = setInterval(() => this._tick(), 1000 / this.fps);
  }

  _stopTimer() {
    if (this._timer !== null) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /** Ajusta o FPS (limitado a 2–24) e mantém o estado de reprodução. */
  setFps(value) {
    const fps = Math.min(FPS_MAX, Math.max(FPS_MIN, Math.round(value)));
    this.fps = fps;
    this.fpsSlider.value = String(fps);
    this.fpsValue.textContent = String(fps);
    if (this.playing) this._startTimer();
  }

  play() {
    if (this.frames.length === 0) return;
    this.playing = true;
    this.btnPlay.textContent = 'Pausar';
    this._startTimer();
  }

  pause() {
    this.playing = false;
    this.btnPlay.textContent = 'Reproduzir';
    this._stopTimer();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Remove o player do DOM e libera o timer. */
  destroy() {
    this._loadToken += 1;
    this._stopTimer();
    this.root.remove();
  }
}
