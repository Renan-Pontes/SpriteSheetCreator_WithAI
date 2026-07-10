/**
 * rig-viewer.js — visualizador de rig com cinemática direta (FK) em <canvas>.
 *
 * Carrega skeleton.json + PNGs das partes (caminhos relativos ao JSON) e
 * renderiza as partes em ordem de z. Cada osso (exceto root) tem um slider
 * de rotação de −90° a +90° relativo à pose de descanso (rest).
 *
 * Semântica FK (contrato): girar um osso por um delta gira sua parte e todos
 * os descendentes em torno da posição ATUAL do start joint desse osso.
 * A parte é desenhada com o pivô (pivot_x, pivot_y) ancorado no start joint
 * do osso, rotacionada pelo delta acumulado da cadeia (atual − rest).
 * Ângulos em graus, 0° = +x, positivo = horário (y da tela para baixo).
 */

const DEG_TO_RAD = Math.PI / 180;

/**
 * Acrescenta um cache-buster `?v=<versão>` à URL (usa `&` se já houver query).
 * Após editar o rig, os PNGs das partes/frames mantêm as MESMAS urls — sem
 * isso o navegador reutilizaria as imagens antigas do cache.
 */
export function withVersion(url, version) {
  if (!url || version === null || version === undefined || version === '') return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(version)}`;
}

const BONE_LABELS = {
  root: 'Raiz',
  torso: 'Tronco',
  head: 'Cabeça',
  upper_arm_r: 'Braço direito',
  forearm_r: 'Antebraço direito',
  upper_arm_l: 'Braço esquerdo',
  forearm_l: 'Antebraço esquerdo',
  thigh_r: 'Coxa direita',
  shin_r: 'Canela direita',
  thigh_l: 'Coxa esquerda',
  shin_l: 'Canela esquerda',
};

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Falha ao carregar parte do rig: ${url}`));
    img.src = url;
  });
}

export class RigViewer {
  /**
   * @param {HTMLElement} container elemento onde o visualizador será montado
   */
  constructor(container) {
    this.container = container;
    this.bones = new Map(); // name -> bone {name, parent, x, y, length, angle}
    this.parts = [];        // ordenadas por z, cada uma com _img carregada
    this.deltas = new Map(); // name -> rotação do usuário em graus
    this.showSkeleton = false;
    this.canvas = null;
    this.ctx = null;
    this.root = null;
    this._loadToken = 0; // invalida cargas pendentes (destroy/novo load)
  }

  /**
   * Busca o skeleton.json e as imagens das partes, monta a UI e renderiza.
   * @param {string} skeletonUrl URL do skeleton.json (ex.: /output/x/rig/skeleton.json)
   * @param {{version?: (string|number|null)}} [options] `version` é aplicado como
   *   cache-buster `?v=` ao skeleton.json E aos PNGs das partes (urls iguais após
   *   editar o rig — sem isso o cache mostraria as partes antigas).
   */
  async load(skeletonUrl, options = {}) {
    const version = options.version ?? null;
    const token = ++this._loadToken;
    const res = await fetch(withVersion(skeletonUrl, version));
    if (token !== this._loadToken) return; // carga cancelada no meio
    if (!res.ok) throw new Error('Não foi possível carregar o esqueleto do rig.');
    const data = await res.json();
    if (token !== this._loadToken) return;

    const cleanUrl = skeletonUrl.split('?')[0];
    const baseUrl = cleanUrl.slice(0, cleanUrl.lastIndexOf('/') + 1);

    this.skeletonData = data;
    this.canvasSize = data.canvas || { width: 512, height: 512 };
    this.bones = new Map();
    this.deltas = new Map();
    for (const bone of data.bones || []) {
      this.bones.set(bone.name, bone);
      this.deltas.set(bone.name, 0);
    }

    const parts = (data.parts || []).slice().sort((a, b) => a.z - b.z);
    await Promise.all(parts.map(async (part) => {
      part._img = await loadImage(withVersion(baseUrl + part.image, version));
    }));
    if (token !== this._loadToken) return; // não sobrescrever um viewer mais novo

    this.parts = parts;

    this._buildDom();
    this.render();
  }

  _buildDom() {
    this.container.replaceChildren();

    this.root = document.createElement('div');
    this.root.className = 'rig-viewer';

    // canvas
    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'rig-canvas-wrap checker-bg';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'rig-canvas pixelated';
    this.canvas.width = this.canvasSize.width;
    this.canvas.height = this.canvasSize.height;
    canvasWrap.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.ctx.imageSmoothingEnabled = false;

    // painel de controles
    const panel = document.createElement('div');
    panel.className = 'rig-panel';

    this._sliders = new Map();
    for (const bone of this.bones.values()) {
      if (bone.name === 'root') continue;

      const row = document.createElement('div');
      row.className = 'rig-slider-row';

      const name = document.createElement('span');
      name.className = 'rig-bone-name';
      name.textContent = BONE_LABELS[bone.name] || bone.name;

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '-90';
      slider.max = '90';
      slider.step = '1';
      slider.value = '0';
      slider.setAttribute('aria-label', `Rotação de ${BONE_LABELS[bone.name] || bone.name}`);

      const value = document.createElement('span');
      value.className = 'rig-bone-value';
      value.textContent = '0°';

      slider.addEventListener('input', () => {
        const deg = Number(slider.value);
        this.deltas.set(bone.name, deg);
        value.textContent = `${deg}°`;
        this.render();
      });

      this._sliders.set(bone.name, { slider, value });
      row.append(name, slider, value);
      panel.appendChild(row);
    }

    // ações: resetar pose + mostrar esqueleto
    const actions = document.createElement('div');
    actions.className = 'rig-actions';

    const btnReset = document.createElement('button');
    btnReset.type = 'button';
    btnReset.className = 'btn btn-small';
    btnReset.textContent = 'Resetar pose';
    btnReset.addEventListener('click', () => this.resetPose());

    const checkWrap = document.createElement('label');
    checkWrap.className = 'check';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = this.showSkeleton;
    const checkText = document.createElement('span');
    checkText.textContent = 'Mostrar esqueleto';
    check.addEventListener('change', () => {
      this.showSkeleton = check.checked;
      this.render();
    });
    checkWrap.append(check, checkText);

    actions.append(btnReset, checkWrap);
    panel.appendChild(actions);

    this.root.append(canvasWrap, panel);
    this.container.appendChild(this.root);
  }

  /** Zera a rotação de todos os ossos e re-renderiza. */
  resetPose() {
    for (const name of this.deltas.keys()) this.deltas.set(name, 0);
    for (const { slider, value } of this._sliders.values()) {
      slider.value = '0';
      value.textContent = '0°';
    }
    this.render();
  }

  /**
   * Calcula, para cada osso, a posição atual do start joint e o delta
   * acumulado (radianos) da cadeia até ele (incluindo o próprio delta).
   * @returns {Map<string, {x: number, y: number, accum: number}>}
   */
  _worldTransforms() {
    const cache = new Map();
    const resolve = (name) => {
      const cached = cache.get(name);
      if (cached) return cached;
      const bone = this.bones.get(name);
      const ownDelta = (this.deltas.get(name) || 0) * DEG_TO_RAD;
      let t;
      if (!bone.parent || !this.bones.has(bone.parent)) {
        t = { x: bone.x, y: bone.y, accum: ownDelta };
      } else {
        const p = resolve(bone.parent);
        const parentBone = this.bones.get(bone.parent);
        // offset em rest do start do pai até o start deste osso,
        // rotacionado pelo delta acumulado do pai
        const dx = bone.x - parentBone.x;
        const dy = bone.y - parentBone.y;
        const cos = Math.cos(p.accum);
        const sin = Math.sin(p.accum);
        t = {
          x: p.x + dx * cos - dy * sin,
          y: p.y + dx * sin + dy * cos,
          accum: p.accum + ownDelta,
        };
      }
      cache.set(name, t);
      return t;
    };
    for (const name of this.bones.keys()) resolve(name);
    return cache;
  }

  render() {
    if (!this.ctx) return;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    const world = this._worldTransforms();

    // partes em ordem de z (já ordenadas no load)
    for (const part of this.parts) {
      const t = world.get(part.bone);
      if (!t || !part._img) continue;
      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(t.accum);
      ctx.drawImage(part._img, -part.pivot_x, -part.pivot_y);
      ctx.restore();
    }

    if (this.showSkeleton) this._drawSkeleton(ctx, world);
  }

  _drawSkeleton(ctx, world) {
    ctx.save();
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';

    for (const bone of this.bones.values()) {
      const t = world.get(bone.name);
      if (!t) continue;
      if (bone.length > 0) {
        // ângulo atual do osso = rest + delta acumulado da cadeia
        const angle = bone.angle * DEG_TO_RAD + t.accum;
        const ex = t.x + Math.cos(angle) * bone.length;
        const ey = t.y + Math.sin(angle) * bone.length;
        ctx.strokeStyle = 'rgba(139, 92, 246, 0.9)';
        ctx.beginPath();
        ctx.moveTo(t.x, t.y);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      }
      ctx.fillStyle = bone.name === 'root' ? '#f8fafc' : '#a78bfa';
      ctx.beginPath();
      ctx.arc(t.x, t.y, bone.name === 'root' ? 6 : 4, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  /** Remove o visualizador do DOM e cancela cargas pendentes. */
  destroy() {
    this._loadToken += 1;
    this.container.replaceChildren();
    this.root = null;
    this.canvas = null;
    this.ctx = null;
  }
}

/* ============================================================
   Editor de bones — arraste as 14 articulações do corpo
   (índices COCO 0–13) sobre a imagem base do personagem.
   Olhos/orelhas (14–17) passam adiante inalterados.
   ============================================================ */

const EDITABLE_JOINT_COUNT = 14;

/** Nomes pt-BR das articulações editáveis (índices COCO-18 de 0 a 13). */
export const JOINT_LABELS = [
  'nariz', 'pescoço',
  'ombro direito', 'cotovelo direito', 'punho direito',
  'ombro esquerdo', 'cotovelo esquerdo', 'punho esquerdo',
  'quadril direito', 'joelho direito', 'tornozelo direito',
  'quadril esquerdo', 'joelho esquerdo', 'tornozelo esquerdo',
];

// Pares LIMBS do contrato (poses.py) restritos às articulações editáveis 0–13.
const EDITOR_LIMBS = [
  [1, 2], [1, 5], [2, 3], [3, 4], [5, 6], [6, 7],
  [1, 8], [8, 9], [9, 10], [1, 11], [11, 12], [12, 13], [1, 0],
];

const HANDLE_HIT_RADIUS = 12; // raio de clique em px de tela (mínimo garantido)

export class BoneEditor {
  /**
   * @param {HTMLElement} container elemento onde o editor será montado
   */
  constructor(container) {
    this.container = container;
    this.canvas = null;
    this.ctx = null;
    this.baseImg = null;
    this.width = 512;
    this.height = 512;
    this.original = []; // 18 keypoints normalizados como carregados ([x,y] ou null)
    this.points = [];   // posições em px do canvas (só índices 0–13; null onde não há)
    this.dragIdx = -1;
    this.hoverIdx = -1;
  }

  /**
   * Carrega a imagem base e inicializa as articulações a partir dos keypoints
   * do skeleton.json (normalizados 0–1).
   * @param {{baseUrl: string, keypoints: Array, width: number, height: number}} opts
   */
  async load({ baseUrl, keypoints, width, height }) {
    this.width = width || 512;
    this.height = height || 512;
    this.original = (keypoints || []).map((kp) => (
      Array.isArray(kp) ? [Number(kp[0]), Number(kp[1])] : null
    ));
    this.baseImg = await loadImage(baseUrl);
    this._initPoints();
    this._buildDom();
    this.render();
  }

  _initPoints() {
    this.points = this.original.map((kp, i) => {
      if (i >= EDITABLE_JOINT_COUNT || !kp) return null;
      return { x: kp[0] * this.width, y: kp[1] * this.height };
    });
    this.dragIdx = -1;
    this.hoverIdx = -1;
  }

  _buildDom() {
    this.container.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'bone-editor-canvas-wrap checker-bg';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'bone-editor-canvas';
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    wrap.appendChild(this.canvas);
    this.container.appendChild(wrap);
    this.ctx = this.canvas.getContext('2d');

    this.canvas.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    this.canvas.addEventListener('pointermove', (e) => this._onPointerMove(e));
    this.canvas.addEventListener('pointerup', (e) => this._onPointerUp(e));
    this.canvas.addEventListener('pointercancel', (e) => this._onPointerUp(e));
    this.canvas.addEventListener('pointerleave', () => {
      if (this.dragIdx === -1 && this.hoverIdx !== -1) {
        this.hoverIdx = -1;
        this._updateCursor();
        this.render();
      }
    });
  }

  /** Converte coordenadas do evento para o espaço do canvas (com escala CSS). */
  _canvasPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? this.canvas.width / rect.width : 1;
    const scaleY = rect.height > 0 ? this.canvas.height / rect.height : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
      scale: scaleX,
    };
  }

  /** Articulação editável mais próxima dentro do raio de clique, ou -1. */
  _hitTest(pos) {
    const radius = Math.max(HANDLE_HIT_RADIUS, HANDLE_HIT_RADIUS * pos.scale);
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < EDITABLE_JOINT_COUNT; i += 1) {
      const p = this.points[i];
      if (!p) continue;
      const d = Math.hypot(pos.x - p.x, pos.y - p.y);
      if (d <= radius && d < bestDist) {
        best = i;
        bestDist = d;
      }
    }
    return best;
  }

  _onPointerDown(e) {
    const pos = this._canvasPos(e);
    const idx = this._hitTest(pos);
    if (idx === -1) return;
    e.preventDefault();
    this.dragIdx = idx;
    this.hoverIdx = idx;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch (err) {
      // captura indisponível — o arrasto ainda funciona dentro do canvas
    }
    this._movePoint(idx, pos);
    this._updateCursor();
    this.render();
  }

  _onPointerMove(e) {
    const pos = this._canvasPos(e);
    if (this.dragIdx !== -1) {
      e.preventDefault();
      this._movePoint(this.dragIdx, pos);
      this.render();
      return;
    }
    const idx = this._hitTest(pos);
    if (idx !== this.hoverIdx) {
      this.hoverIdx = idx;
      this._updateCursor();
      this.render();
    }
  }

  _onPointerUp(e) {
    if (this.dragIdx === -1) return;
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch (err) {
      // já liberada
    }
    this.dragIdx = -1;
    this._updateCursor();
    this.render();
  }

  _movePoint(idx, pos) {
    const p = this.points[idx];
    if (!p) return;
    p.x = Math.min(this.width, Math.max(0, pos.x));
    p.y = Math.min(this.height, Math.max(0, pos.y));
  }

  _updateCursor() {
    if (!this.canvas) return;
    if (this.dragIdx !== -1) this.canvas.style.cursor = 'grabbing';
    else if (this.hoverIdx !== -1) this.canvas.style.cursor = 'grab';
    else this.canvas.style.cursor = 'default';
  }

  /** Escala canvas/tela para manter handles e textos legíveis em qualquer zoom. */
  _screenScale() {
    const rect = this.canvas.getBoundingClientRect();
    return rect.width > 0 ? this.canvas.width / rect.width : 1;
  }

  render() {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const s = this._screenScale();
    ctx.clearRect(0, 0, this.width, this.height);
    if (this.baseImg) ctx.drawImage(this.baseImg, 0, 0, this.width, this.height);

    // linhas dos ossos (sutis)
    ctx.save();
    ctx.lineWidth = 2 * s;
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.55)';
    for (const [a, b] of EDITOR_LIMBS) {
      const pa = this.points[a];
      const pb = this.points[b];
      if (!pa || !pb) continue;
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }
    ctx.restore();

    // handles das articulações (círculo com contorno; destaque em hover/drag)
    for (let i = 0; i < EDITABLE_JOINT_COUNT; i += 1) {
      const p = this.points[i];
      if (!p) continue;
      const active = i === this.dragIdx || i === this.hoverIdx;
      ctx.beginPath();
      ctx.arc(p.x, p.y, (active ? 8 : 6.5) * s, 0, Math.PI * 2);
      ctx.fillStyle = active ? 'rgba(139, 92, 246, 0.95)' : 'rgba(20, 20, 31, 0.78)';
      ctx.fill();
      ctx.lineWidth = 2 * s;
      ctx.strokeStyle = active ? '#ffffff' : '#a78bfa';
      ctx.stroke();
    }

    const labelIdx = this.dragIdx !== -1 ? this.dragIdx : this.hoverIdx;
    if (labelIdx !== -1 && this.points[labelIdx]) {
      this._drawLabel(ctx, JOINT_LABELS[labelIdx] || '', this.points[labelIdx], s);
    }
  }

  _drawLabel(ctx, text, p, s) {
    if (!text) return;
    ctx.save();
    const fontPx = 13 * s;
    ctx.font = `600 ${fontPx}px "Segoe UI", system-ui, sans-serif`;
    const padX = 7 * s;
    const padY = 4.5 * s;
    const w = ctx.measureText(text).width + padX * 2;
    const h = fontPx + padY * 2;
    let x = p.x - w / 2;
    let y = p.y - 16 * s - h;
    if (y < 2) y = p.y + 16 * s; // sem espaço acima: mostra abaixo da articulação
    x = Math.min(this.width - w - 2, Math.max(2, x));
    y = Math.min(this.height - h - 2, Math.max(2, y));

    ctx.fillStyle = 'rgba(11, 11, 18, 0.88)';
    ctx.strokeStyle = 'rgba(139, 92, 246, 0.6)';
    ctx.lineWidth = 1 * s;
    if (typeof ctx.roundRect === 'function') {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 5 * s);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
    }

    ctx.fillStyle = '#e9e9f4';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(text, x + w / 2, y + h / 2 + 0.5 * s);
    ctx.restore();
  }

  /**
   * Keypoints atuais no formato do POST /api/projects/{project}/rig:
   * 18 entradas, cada uma `null` ou `[x, y]` normalizado (0–1, clamp garantido).
   * Índices 14–17 (olhos/orelhas) passam adiante exatamente como carregados.
   */
  getKeypoints() {
    return this.original.map((orig, i) => {
      if (i < EDITABLE_JOINT_COUNT && this.points[i]) {
        const p = this.points[i];
        return [
          Math.min(1, Math.max(0, p.x / this.width)),
          Math.min(1, Math.max(0, p.y / this.height)),
        ];
      }
      return orig ? [orig[0], orig[1]] : null;
    });
  }

  /** Restaura as articulações para os keypoints carregados. */
  reset() {
    this._initPoints();
    this._updateCursor();
    this.render();
  }

  /** Remove o editor do DOM. */
  destroy() {
    this.container.replaceChildren();
    this.canvas = null;
    this.ctx = null;
    this.baseImg = null;
  }
}
