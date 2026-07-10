/**
 * state.js — store compartilhado do Estúdio de Rig & Animação (frente A).
 *
 * API pública (contrato docs/ARCHITECTURE.md, PARTE 2):
 *   studio.{project, rig, images, animations, currentAnim, selection, mode,
 *           frame, playing, dirty}
 *   studio.open(slug) / select / setMode / setFrame / setPlaying
 *   studio.currentPose()            — via renderer.sampleAnimation
 *   studio.applyAction(action)      — TODA mutação passa aqui (undo max 50)
 *   studio.undo() / studio.redo()
 *   studio.saveRig() / studio.saveAnim()
 *   studio.on(event, fn)            — "open"|"change"|"frame"|"selection"|"mode"|"playing"
 *
 * Cada action carrega o próprio inverso: o primeiro apply grava o estado
 * anterior dentro do objeto da action (prev/removed/before/beforeRows...), e o
 * revert usa esses campos. Redo reaplica com os dados já resolvidos
 * (determinístico).
 *
 * Actions PRO (PARTE 3, seção 3.8 do contrato) — todas atômicas (UMA entrada
 * de undo), exceto chain-add que é despachada com um bone por clique
 * (decisão documentada: cada clique da criação em cadeia é um passo de undo):
 *   keyframe-ease      {bone, f, ease}            (bone "root" = track root)
 *   keyframe-bulk-move {items: [{bone, from, to, kind?}]}
 *   keyframe-bulk-del  {items: [{bone, f, kind?}]}
 *   keyframe-bulk-dup  {items: [{bone, from, kind?}], offset}
 *   keyframe-reverse   {items: [{bone, f, kind?}]}
 *   pose-paste         {frame, pose: {bone: {rot, scale}}, root|null, mirrored}
 *   chain-add          {bones: [{name, parent, x, y, length, angle}]}
 *   bone-attach        {bone, parent, connect} / bone-detach {bone}
 *   anim-loop-close    {}
 * Nos itens de bulk, `kind: "swap"` endereça a linha de swaps do bone e
 * `bone: "root"` endereça a track root (extensão generosa p/ a timeline).
 * O espelhamento de "Colar espelhada" é computado pelo CHAMADOR (studio.js);
 * pose-paste aplica os valores como recebidos e `mirrored` é informativo.
 *
 * Máscaras: canvases offscreen (1 por part, no tamanho do canvas do rig) com
 * pixels pintados BRANCOS OPACOS e o resto transparente. Na gravação são
 * exportadas como PNG preto/branco 0/255 (base64), só as alteradas.
 */

import { sampleAnimation } from './renderer.js';

const MAX_UNDO = 50;

/* ------------------------------------------------------------------ */
/* utilitários                                                         */
/* ------------------------------------------------------------------ */

export function slugify(name) {
  const s = String(name || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || 'item';
}

async function readDetail(res) {
  try {
    const data = await res.json();
    if (data && typeof data.detail === 'string') return data.detail;
  } catch (err) { /* corpo não era JSON */ }
  return `Erro ${res.status} do servidor.`;
}

async function fetchJson(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    throw new Error('Falha de comunicação com o servidor.');
  }
  if (!res.ok) {
    const err = new Error(await readDetail(res));
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Falha ao carregar imagem: ${url}`));
    img.src = url;
  });
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

const clampNum = (v, lo, hi, dflt) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
};

function sortKeys(list) {
  list.sort((a, b) => a.f - b.f);
  return list;
}

/** Animação vazia usada quando nenhum documento está carregado — garante que
 *  currentPose() devolva sempre o shape produzido por renderer.sampleAnimation. */
function emptyAnim() {
  return { version: 1, name: '', fps: 8, length: 1, tracks: {}, root: [], swaps: {} };
}

/* ------------------------------------------------------------------ */
/* máscaras (canvases offscreen)                                       */
/* ------------------------------------------------------------------ */

/** Converte a máscara-alpha local em PNG L 0/255 (base64 puro, sem prefixo). */
function maskToBase64(canvas) {
  const w = canvas.width;
  const h = canvas.height;
  const src = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  const out = makeCanvas(w, h);
  const octx = out.getContext('2d');
  const dst = octx.createImageData(w, h);
  const s = src.data;
  const d = dst.data;
  for (let i = 0; i < s.length; i += 4) {
    const v = s[i + 3] >= 128 ? 255 : 0;
    d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
  }
  octx.putImageData(dst, 0, 0);
  const url = out.toDataURL('image/png');
  return url.slice(url.indexOf(',') + 1);
}

/** Canvas de máscara a partir de um PNG L do servidor (branco = pintado). */
function maskCanvasFromImage(img, w, h) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, w, h);
  const p = data.data;
  for (let i = 0; i < p.length; i += 4) {
    const on = p[i] >= 128 && p[i + 3] >= 128;
    p[i] = p[i + 1] = p[i + 2] = 255;
    p[i + 3] = on ? 255 : 0;
  }
  ctx.putImageData(data, 0, 0);
  return c;
}

/** Semente de máscara a partir do alpha da part reposicionada via offset. */
function maskCanvasFromPart(partImg, part, w, h) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(partImg, Math.round(part.offset_x || 0), Math.round(part.offset_y || 0));
  const data = ctx.getImageData(0, 0, w, h);
  const p = data.data;
  for (let i = 0; i < p.length; i += 4) {
    const on = p[i + 3] >= 40;
    p[i] = p[i + 1] = p[i + 2] = 255;
    p[i + 3] = on ? 255 : 0;
  }
  ctx.putImageData(data, 0, 0);
  return c;
}

/**
 * Máscara = ALFA da imagem INTEIRA (PARTE 7.1). Cada pixel com alpha >= 128 na
 * imagem `img` vira pintado (branco opaco) no canvas de máscara (tamanho do
 * rig); o resto fica transparente. É a máscara do asset criado ao soltar uma
 * imagem no canvas: a imagem visível toda vira a part (recortada no saveRig).
 * A imagem é desenhada no tamanho natural (as imagens da coleção já vêm
 * fit_to_canvas no tamanho do projeto); o que passar do canvas é descartado.
 */
function fullAlphaMaskCanvas(img, w, h) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, c.width, c.height);
  const p = data.data;
  for (let i = 0; i < p.length; i += 4) {
    const on = p[i + 3] >= 128;
    p[i] = p[i + 1] = p[i + 2] = 255;
    p[i + 3] = on ? 255 : 0;
  }
  ctx.putImageData(data, 0, 0);
  return c;
}

/* ------------------------------------------------------------------ */
/* rig humanoide base (semente client-side)                            */
/* ------------------------------------------------------------------ */

/** Pose de descanso canônica (COCO-18 normalizada) — espelha
 *  backend/core/poses.get_rest_keypoints(). */
export const REST_KEYPOINTS = [
  [0.5694, 0.1888], [0.5185, 0.2806], [0.529, 0.3026], [0.5591, 0.4444],
  [0.6183, 0.5658], [0.505, 0.3026], [0.4999, 0.4475], [0.5233, 0.5805],
  [0.512, 0.545], [0.5242, 0.7196], [0.5181, 0.8945], [0.488, 0.545],
  [0.4758, 0.7196], [0.4394, 0.8907], [0.5744, 0.155], null, [0.5271, 0.1517], null,
];

// (nome, pai, z) na ordem de hierarquia — nomes pt-BR já em slug v2.
const HUMANOID_BONES = [
  ['root', null, 1],
  ['tronco', 'root', 1],
  ['cabeca', 'tronco', 1],
  ['braco-dir', 'tronco', 2],
  ['antebraco-dir', 'braco-dir', 2],
  ['braco-esq', 'tronco', 0],
  ['antebraco-esq', 'braco-esq', 0],
  ['coxa-dir', 'root', 1],
  ['canela-dir', 'coxa-dir', 2],
  ['coxa-esq', 'root', 1],
  ['canela-esq', 'coxa-esq', 0],
];

const HUMANOID_RADIUS = { cabeca: 0.5, tronco: 0.5 };
const HUMANOID_RADIUS_DEFAULT = 0.28;

function drawCapsuleMask(ctx, x1, y1, x2, y2, radius) {
  ctx.strokeStyle = '#ffffff';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(1, radius * 2);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

/** Apaga o semiplano dot(p - origem, eixo) < -margem (corte reto na junta). */
function clipHalfplane(ctx, ox, oy, axisX, axisY, margin) {
  const a = Math.atan2(axisY, axisX);
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.translate(ox, oy);
  ctx.rotate(a);
  ctx.fillStyle = '#fff';
  ctx.fillRect(-1e4, -1e4, 1e4 - margin, 2e4);
  ctx.restore();
}

/**
 * Constrói bones + máscaras capsulares do rig humanoide base a partir de
 * keypoints COCO-18 (fitted quando disponíveis; senão a pose canônica).
 * Espelha backend/core/rig.build_rig + rig2.default_humanoid_rig.
 * Retorna {bones, parts, masks: Map<part, canvas>}.
 */
export function buildHumanoidSeed(keypoints, width, height) {
  const kps = (Array.isArray(keypoints) && keypoints.length === 18
    && keypoints.slice(0, 14).every((k) => Array.isArray(k)))
    ? keypoints : REST_KEYPOINTS;
  const size = Math.max(width, height);
  const k = kps.map((kp) => (kp ? [kp[0] * width, kp[1] * height] : null));
  const midHips = [(k[8][0] + k[11][0]) / 2, (k[8][1] + k[11][1]) / 2];
  const headEnd = [k[1][0] + (k[0][0] - k[1][0]) * 1.3, k[1][1] + (k[0][1] - k[1][1]) * 1.3];

  const segments = {
    tronco: [midHips, k[1]],
    cabeca: [k[1], headEnd],
    'braco-dir': [k[2], k[3]], 'antebraco-dir': [k[3], k[4]],
    'braco-esq': [k[5], k[6]], 'antebraco-esq': [k[6], k[7]],
    'coxa-dir': [k[8], k[9]], 'canela-dir': [k[9], k[10]],
    'coxa-esq': [k[11], k[12]], 'canela-esq': [k[12], k[13]],
  };

  const bones = [];
  const parts = [];
  const masks = new Map();
  for (const [name, parent, z] of HUMANOID_BONES) {
    if (name === 'root') {
      bones.push({ name, parent: null, x: midHips[0], y: midHips[1], length: 0, angle: 0 });
      continue;
    }
    const [start, end] = segments[name];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const length = Math.hypot(dx, dy);
    bones.push({
      name,
      parent,
      x: start[0],
      y: start[1],
      length,
      angle: (Math.atan2(dy, dx) * 180) / Math.PI,
    });

    const radius = Math.max(
      length * (HUMANOID_RADIUS[name] || HUMANOID_RADIUS_DEFAULT), size * 0.02, 4,
    );
    const mask = makeCanvas(width, height);
    const mctx = mask.getContext('2d', { willReadFrequently: true });
    drawCapsuleMask(mctx, start[0], start[1], end[0], end[1], radius);
    if ((name === 'tronco' || name === 'cabeca') && length > 1e-6) {
      const ax = dx / length;
      const ay = dy / length;
      if (name === 'tronco') {
        clipHalfplane(mctx, end[0], end[1], -ax, -ay, 0.08 * length);
      } else {
        clipHalfplane(mctx, start[0], start[1], ax, ay, 0.12 * length);
      }
    }
    masks.set(name, mask);
    parts.push({
      name,
      bone: name,
      source: 'base',
      image: null,
      mask: null,
      width: 0,
      height: 0,
      offset_x: 0,
      offset_y: 0,
      pivot_x: 0,
      pivot_y: 0,
      z,
      default: true,
    });
  }
  return { bones, parts, masks };
}

/* ------------------------------------------------------------------ */
/* store                                                               */
/* ------------------------------------------------------------------ */

export const studio = {
  /* ----- dados carregados ----- */
  project: null,          // slug do projeto aberto
  rig: null,              // skeleton.json v2 (objeto vivo, mutado pelas actions)
  images: [],             // [{id, url}] coleção de imagens do projeto
  animations: [],         // [{id, name, fps, length, exported}]
  currentAnim: null,      // documento animations/<anim>.json carregado (ou null)
  currentAnimId: null,    // id (slug) da animação carregada

  selection: { bone: null, part: null },
  mode: 'pose',           // "pose" | "paint" | "bones"
  frame: 0,
  playing: false,
  dirty: { rig: false, anim: false },

  /* ----- extras (não fazem parte do contrato mínimo, uso interno/A) ----- */
  imageEls: {},           // {imageId: HTMLImageElement}
  partImages: {},         // {partName: HTMLImageElement}
  version: 0,             // tag de cache-bust da última gravação de rig

  /* ----- internos ----- */
  _listeners: new Map(),
  _undo: [],
  _redo: [],
  _masks: new Map(),      // partName -> canvas (alpha = pintado)
  _maskStamps: new Map(), // partName -> int (invalidação de caches de overlay)
  _changedMasks: new Set(),
  _savedParts: new Set(),
  _savedBones: new Set(),
  _token: 0,

  /* ================= eventos ================= */

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this._listeners.get(event).delete(fn);
  },

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`Erro em listener "${event}":`, err);
      }
    }
  },

  /** Alias público de _emit (outros módulos podem notificar mudanças). */
  emit(event, payload) {
    this._emit(event, payload);
  },

  /* ================= abertura ================= */

  async open(projectSlug) {
    const token = ++this._token;
    const enc = encodeURIComponent(projectSlug);
    const bust = `?v=${Date.now()}`;

    this.project = projectSlug;
    this.rig = null;
    this.images = [];
    this.animations = [];
    this.currentAnim = null;
    this.currentAnimId = null;
    this.selection = { bone: null, part: null };
    this.mode = 'pose';
    this.frame = 0;
    this.playing = false;
    this.dirty = { rig: false, anim: false };
    this.imageEls = {};
    this.partImages = {};
    this._undo = [];
    this._redo = [];
    this._masks = new Map();
    this._maskStamps = new Map();
    this._changedMasks = new Set();

    let rigData = null;
    let images = null;
    let anims = null;
    const results = await Promise.allSettled([
      fetchJson(`/api/projects/${enc}/rig${bust}`),
      fetchJson(`/api/projects/${enc}/images${bust}`),
      fetchJson(`/api/projects/${enc}/animations${bust}`),
    ]);
    if (token !== this._token) return;
    if (results[0].status === 'fulfilled') rigData = results[0].value;
    else if (!results[0].reason || results[0].reason.status !== 404) {
      // GET rig falhou (500/409/rede): NÃO instalar um rig vazio — o usuário
      // poderia semear o humanoide e salvar, substituindo o rig real do
      // projeto. Re-lança para o catch de openStudio exibir o erro.
      // (404 = projeto legitimamente sem rig; segue com o CTA de seed.)
      const reason = results[0].reason;
      throw (reason instanceof Error)
        ? reason
        : new Error('Falha ao carregar o rig do projeto.');
    }
    if (results[1].status === 'fulfilled') images = results[1].value;
    if (results[2].status === 'fulfilled') anims = results[2].value;

    this.images = Array.isArray(images) && images.length > 0
      ? images.map((im) => ({ id: String(im.id), url: String(im.url) }))
      : [{ id: 'base', url: `/output/${enc}/base.png` }];
    this.animations = Array.isArray(anims)
      ? anims.map((a) => ({
        id: String(a.id),
        name: String(a.name || a.id),
        fps: clampNum(a.fps, 1, 30, 8),
        length: clampNum(a.length, 1, 64, 8),
        exported: Boolean(a.exported),
      }))
      : [];

    // imagens da coleção primeiro (o tamanho do canvas pode vir da base)
    await Promise.all(this.images.map(async (im) => {
      try {
        this.imageEls[im.id] = await loadImage(im.url + (im.url.includes('?') ? '' : bust));
      } catch (err) { /* imagem indisponível: segue sem ela */ }
    }));
    if (token !== this._token) return;

    this._setRig(rigData);
    await this._loadPartAssets(bust, token);
    if (token !== this._token) return;

    this._snapshotSaved();

    if (this.animations.length > 0) {
      try {
        await this.loadAnim(this.animations[0].id);
      } catch (err) { /* documento indisponível — estúdio abre sem animação */ }
      if (token !== this._token) return;
    }

    this._emit('open', projectSlug);
  },

  /** Normaliza/instala um skeleton.json v2 (ou fallback vazio). */
  _setRig(data) {
    const base = this.imageEls.base;
    const fallbackW = base ? base.naturalWidth : 512;
    const fallbackH = base ? base.naturalHeight : 512;
    const rig = (data && typeof data === 'object') ? data : {};
    const canvas = rig.canvas && Number(rig.canvas.width) > 0
      ? { width: Number(rig.canvas.width), height: Number(rig.canvas.height) || Number(rig.canvas.width) }
      : { width: fallbackW, height: fallbackH };

    const bones = Array.isArray(rig.bones) ? rig.bones.map((b) => ({
      name: String(b.name),
      parent: b.parent == null ? null : String(b.parent),
      x: Number(b.x) || 0,
      y: Number(b.y) || 0,
      length: Number(b.length) || 0,
      angle: Number(b.angle) || 0,
    })) : [];
    const boneNames = new Set(bones.map((b) => b.name));

    const parts = Array.isArray(rig.parts) ? rig.parts
      .filter((p) => p && boneNames.has(String(p.bone)))
      .map((p) => ({
        name: String(p.name || p.bone),
        bone: String(p.bone),
        source: String(p.source || 'base'),
        image: p.image || null,
        mask: p.mask || null,
        width: Number(p.width) || 0,
        height: Number(p.height) || 0,
        offset_x: Number(p.offset_x) || 0,
        offset_y: Number(p.offset_y) || 0,
        pivot_x: Number(p.pivot_x) || 0,
        pivot_y: Number(p.pivot_y) || 0,
        z: Number(p.z) || 0,
        default: p.default !== false,
        // PARTE 5.5: visibilidade de camada (ausente/false = visível).
        hidden: p.hidden === true,
      })) : [];

    // exatamente uma default por bone que tenha parts
    const byBone = new Map();
    for (const p of parts) {
      if (!byBone.has(p.bone)) byBone.set(p.bone, []);
      byBone.get(p.bone).push(p);
    }
    for (const list of byBone.values()) {
      const defs = list.filter((p) => p.default);
      if (defs.length === 0) list[0].default = true;
      else defs.slice(1).forEach((p) => { p.default = false; });
    }

    this.rig = {
      version: 2,
      canvas,
      keypoints: Array.isArray(rig.keypoints) ? rig.keypoints : null,
      bones,
      parts,
    };
  },

  /** (Re)carrega imagens das parts e máscaras. Mantém máscaras locais existentes. */
  async _loadPartAssets(bust, token) {
    const enc = encodeURIComponent(this.project);
    const { width, height } = this.rig.canvas;
    const partImages = {};
    await Promise.all(this.rig.parts.map(async (part) => {
      if (!part.image) return;
      try {
        partImages[part.name] = await loadImage(`/output/${enc}/rig/${part.image}${bust}`);
      } catch (err) { /* part sem imagem ainda */ }
    }));
    if (token !== undefined && token !== this._token) return;
    this.partImages = partImages;

    await Promise.all(this.rig.parts.map(async (part) => {
      if (this._masks.has(part.name)) return; // máscara local é a verdade
      let canvas = null;
      if (part.mask) {
        try {
          const img = await loadImage(`/output/${enc}/rig/${part.mask}${bust}`);
          canvas = maskCanvasFromImage(img, width, height);
        } catch (err) { canvas = null; }
      }
      if (!canvas && partImages[part.name]) {
        // v1 migrado (mask null): semente = alpha da part reposicionada
        canvas = maskCanvasFromPart(partImages[part.name], part, width, height);
      }
      if (!canvas) canvas = makeCanvas(width, height);
      if (token !== undefined && token !== this._token) return;
      this._masks.set(part.name, canvas);
    }));
  },

  _snapshotSaved() {
    this._savedParts = new Set(this.rig.parts.map((p) => p.name));
    this._savedBones = new Set(this.rig.bones.map((b) => b.name));
  },

  /* ================= animações (carregar/criar) ================= */

  /**
   * Instala um documento de animação já carregado no store.
   * `id` é opcional: quando ausente, deriva do slug do nome do documento
   * (mesma regra do servidor: animations/<slug-do-nome>.json).
   */
  setAnim(doc, id = null) {
    if (!doc || typeof doc !== 'object') return;
    const animId = id || slugify(doc.name || '') || this.currentAnimId;
    this._installAnim(animId, doc);
  },

  async loadAnim(id) {
    if (!this.project) return;
    if (id && typeof id === 'object') {
      // defensivo: alguém passou o documento em vez do id
      this.setAnim(id);
      return;
    }
    const enc = encodeURIComponent(this.project);
    const doc = await fetchJson(
      `/api/projects/${enc}/animations/${encodeURIComponent(id)}?v=${Date.now()}`,
    );
    this._installAnim(id, doc);
  },

  _installAnim(id, doc) {
    const anim = (doc && typeof doc === 'object') ? doc : {};
    anim.version = 1;
    anim.name = String(anim.name || id);
    anim.fps = clampNum(anim.fps, 1, 30, 8);
    anim.length = Math.round(clampNum(anim.length, 1, 64, 8));
    anim.tracks = (anim.tracks && typeof anim.tracks === 'object') ? anim.tracks : {};
    anim.root = Array.isArray(anim.root) ? anim.root : [];
    anim.swaps = (anim.swaps && typeof anim.swaps === 'object') ? anim.swaps : {};
    for (const bone of Object.keys(anim.tracks)) {
      anim.tracks[bone] = sortKeys(Array.isArray(anim.tracks[bone]) ? anim.tracks[bone] : []);
    }
    for (const bone of Object.keys(anim.swaps)) {
      anim.swaps[bone] = sortKeys(Array.isArray(anim.swaps[bone]) ? anim.swaps[bone] : []);
    }
    sortKeys(anim.root);

    // defensivo: descarta tracks/swaps órfãos (bone/part ausente do rig) —
    // documentos com essas referências seriam rejeitados por inteiro no PUT
    // (400 "Bone/Part inexistente") e a timeline nem mostra essas linhas
    if (this.rig && Array.isArray(this.rig.bones)) {
      const boneNames = new Set(this.rig.bones.map((b) => b.name));
      const partsByBone = new Map();
      for (const p of this.rig.parts) {
        if (!partsByBone.has(p.bone)) partsByBone.set(p.bone, new Set());
        partsByBone.get(p.bone).add(p.name);
      }
      for (const bone of Object.keys(anim.tracks)) {
        if (!boneNames.has(bone)) delete anim.tracks[bone];
      }
      for (const bone of Object.keys(anim.swaps)) {
        if (!boneNames.has(bone)) {
          delete anim.swaps[bone];
          continue;
        }
        const parts = partsByBone.get(bone) || new Set();
        anim.swaps[bone] = anim.swaps[bone].filter((s) => s.part == null || parts.has(s.part));
        if (anim.swaps[bone].length === 0) delete anim.swaps[bone];
      }
    }

    this.currentAnim = anim;
    this.currentAnimId = id || null;
    if (id && !this.animations.some((a) => a.id === id)) {
      this.animations.push({
        id, name: anim.name, fps: anim.fps, length: anim.length, exported: false,
      });
    }
    this.frame = 0;
    this.playing = false;
    this.dirty.anim = false;
    // trocar de animação invalida as actions empilhadas sobre a anterior
    this._undo = this._undo.filter((a) => !isAnimAction(a));
    this._redo = [];
    this._emit('change', null);
    this._emit('frame', 0);
  },

  /** Cria uma animação nova (documento default), grava no servidor e seleciona. */
  async createAnim(name, fps = 8, length = 8) {
    if (!this.project) return null;
    const id = slugify(name);
    if (this.animations.some((a) => a.id === id)) {
      // o PUT sobrescreveria o documento existente sem aviso e sem undo
      throw new Error(`Já existe uma animação "${id}" neste projeto. Escolha outro nome.`);
    }
    const doc = {
      version: 1,
      name: String(name || id),
      fps: Math.round(clampNum(fps, 1, 30, 8)),
      length: Math.round(clampNum(length, 1, 64, 8)),
      tracks: {},
      root: [],
      swaps: {},
    };
    const enc = encodeURIComponent(this.project);
    await fetchJson(`/api/projects/${enc}/animations/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc),
    });
    if (!this.animations.some((a) => a.id === id)) {
      this.animations.push({
        id, name: doc.name, fps: doc.fps, length: doc.length, exported: false,
      });
    }
    this._installAnim(id, doc);
    return id;
  },

  /* ================= seleção / modo / frame / play ================= */

  select(bone, part = null) {
    const b = bone == null ? null : String(bone);
    const p = part == null ? null : String(part);
    if (this.selection.bone === b && this.selection.part === p) return;
    this.selection = { bone: b, part: p };
    this._emit('selection', this.selection);
  },

  setMode(m) {
    if (m !== 'pose' && m !== 'paint' && m !== 'bones') return;
    if (this.mode === m) return;
    this.mode = m;
    this._emit('mode', m);
  },

  setFrame(f) {
    const length = this.currentAnim ? this.currentAnim.length : 1;
    const clamped = Math.min(length - 1, Math.max(0, Math.round(Number(f) || 0)));
    if (clamped === this.frame) return;
    this.frame = clamped;
    this._emit('frame', clamped);
  },

  setPlaying(b) {
    const val = Boolean(b);
    if (this.playing === val) return;
    this.playing = val;
    this._emit('playing', val);
  },

  /** {pose, root, visible} do frame atual, via renderer.sampleAnimation. */
  currentPose() {
    return sampleAnimation(this.currentAnim || emptyAnim(), this.frame);
  },

  /* ================= máscaras ================= */

  getMask(partName) {
    return this._masks.get(partName) || null;
  },

  ensureMask(partName) {
    let c = this._masks.get(partName);
    if (!c) {
      const { width, height } = this.rig ? this.rig.canvas : { width: 512, height: 512 };
      c = makeCanvas(width, height);
      this._masks.set(partName, c);
    }
    return c;
  },

  getMaskStamp(partName) {
    return this._maskStamps.get(partName) || 0;
  },

  _touchMask(partName) {
    this._maskStamps.set(partName, (this._maskStamps.get(partName) || 0) + 1);
    this._changedMasks.add(partName);
  },

  /* ================= imagens da coleção ================= */

  /** Envia uma imagem para a coleção do projeto e registra localmente. */
  async uploadImage(file, { name = '', removeBg = true, flipX = false, flipY = false } = {}) {
    if (!this.project) throw new Error('Nenhum projeto aberto.');
    const enc = encodeURIComponent(this.project);
    const form = new FormData();
    form.append('image', file);
    if (name) form.append('name', name);
    form.append('remove_bg', removeBg ? 'true' : 'false');
    form.append('flip_x', flipX ? 'true' : 'false');
    form.append('flip_y', flipY ? 'true' : 'false');
    const resp = await fetchJson(`/api/projects/${enc}/images`, { method: 'POST', body: form });
    const entry = { id: String(resp.id), url: String(resp.url) };
    const existing = this.images.findIndex((im) => im.id === entry.id);
    if (existing >= 0) this.images[existing] = entry;
    else this.images.push(entry);
    try {
      this.imageEls[entry.id] = await loadImage(`${entry.url}${entry.url.includes('?') ? '&' : '?'}v=${Date.now()}`);
    } catch (err) { /* thumbnail indisponível */ }
    this._emit('change', null);
    return entry;
  },

  /**
   * PARTE 7.2 — DELETE /api/projects/{slug}/images/{id}. O backend remove a
   * imagem e TODAS as parts com source==id (reescrevendo skeleton.json); ao
   * sucesso recarregamos imagens+rig (cache-buster) e re-renderizamos. `base`
   * é a imagem primária e não pode ser excluída.
   */
  async deleteImage(id) {
    if (!this.project) throw new Error('Nenhum projeto aberto.');
    const imageId = String(id);
    if (imageId === 'base') throw new Error('A imagem base não pode ser excluída.');
    const enc = encodeURIComponent(this.project);
    await fetchJson(`/api/projects/${enc}/images/${encodeURIComponent(imageId)}`, {
      method: 'DELETE',
    });
    await this._reloadImagesAndRig();
  },

  /**
   * Recarrega a coleção de imagens e o rig do servidor (cache-buster) mantendo
   * a animação e o zoom atuais — usado após excluir uma imagem. Máscaras locais
   * de parts sobreviventes são preservadas (pintura não salva não se perde); as
   * de parts removidas somem. Segue o mesmo padrão de token de corrida de open.
   */
  async _reloadImagesAndRig() {
    const token = ++this._token;
    const enc = encodeURIComponent(this.project);
    const bust = `?v=${Date.now()}`;
    let images = null;
    let rigData = null;
    const results = await Promise.allSettled([
      fetchJson(`/api/projects/${enc}/images${bust}`),
      fetchJson(`/api/projects/${enc}/rig${bust}`),
    ]);
    if (token !== this._token) return;
    if (results[0].status === 'fulfilled') images = results[0].value;
    if (results[1].status === 'fulfilled') rigData = results[1].value;

    this.images = Array.isArray(images) && images.length > 0
      ? images.map((im) => ({ id: String(im.id), url: String(im.url) }))
      : [{ id: 'base', url: `/output/${enc}/base.png` }];

    const nextEls = {};
    await Promise.all(this.images.map(async (im) => {
      try {
        nextEls[im.id] = await loadImage(im.url + (im.url.includes('?') ? '' : bust));
      } catch (err) { /* imagem indisponível: segue sem ela */ }
    }));
    if (token !== this._token) return;
    this.imageEls = nextEls;

    // reinstala o rig; preserva máscaras locais só das parts sobreviventes
    const keptMasks = this._masks;
    this._setRig(rigData);
    const valid = new Set(this.rig.parts.map((p) => p.name));
    this._masks = new Map();
    for (const [name, canvas] of keptMasks) {
      if (valid.has(name)) this._masks.set(name, canvas);
    }
    for (const name of [...this._changedMasks]) {
      if (!valid.has(name)) this._changedMasks.delete(name);
    }
    await this._loadPartAssets(bust, token);
    if (token !== this._token) return;

    // swaps da animação corrente podem referenciar parts que sumiram
    if (this.currentAnim) {
      for (const bone of Object.keys(this.currentAnim.swaps)) {
        this.currentAnim.swaps[bone] = this.currentAnim.swaps[bone]
          .filter((s) => s.part == null || valid.has(s.part));
        if (this.currentAnim.swaps[bone].length === 0) delete this.currentAnim.swaps[bone];
      }
    }

    // undo/redo com referências ao rig anterior ficam obsoletos
    this._undo = this._undo.filter((a) => isAnimAction(a));
    this._redo = [];
    this._snapshotSaved();
    this.dirty.rig = this._changedMasks.size > 0;
    if (this.selection.part && !valid.has(this.selection.part)) {
      this.select(this.selection.bone, null);
    }
    this._emit('change', null);
  },

  /* ================= actions / undo / redo ================= */

  /**
   * Aplica uma mutação. Shapes documentados no contrato:
   *   paint-stroke {part, maskBefore, maskAfter}
   *   keyframe-set/-del/-move {bone, f, ...} | root-key {f, x, y}
   *   swap-set/-del {bone, f, part}
   *   bone-add/-del/-rename/-move | part-add/-del/-default
   *   part-z {name, z} | parts-reorder {order} | part-visibility {name, hidden}
   *   anim-props {fps?, length?}   (+ interno: rig-init {bones, parts, masks})
   * Retorna true se a action foi aplicada (e empilhada para undo).
   */
  applyAction(action) {
    if (!action || typeof action.type !== 'string') return false;
    let ok = false;
    try {
      ok = this._applyImpl(action, false);
    } catch (err) {
      console.error('applyAction falhou:', action.type, err);
      return false;
    }
    if (!ok) return false;
    this._undo.push(action);
    if (this._undo.length > MAX_UNDO) this._undo.shift();
    this._redo = [];
    this._markDirty(action);
    this._emit('change', action);
    return true;
  },

  undo() {
    const action = this._undo.pop();
    if (!action) return;
    try {
      this._revertImpl(action);
    } catch (err) {
      console.error('undo falhou:', action.type, err);
      return;
    }
    this._redo.push(action);
    this._markDirty(action);
    this._emit('change', action);
  },

  redo() {
    const action = this._redo.pop();
    if (!action) return;
    try {
      this._applyImpl(action, true);
    } catch (err) {
      console.error('redo falhou:', action.type, err);
      return;
    }
    this._undo.push(action);
    this._markDirty(action);
    this._emit('change', action);
  },

  canUndo() { return this._undo.length > 0; },
  canRedo() { return this._redo.length > 0; },

  /**
   * Há edições ESTRUTURAIS de rig (bones/parts) não salvas empilhadas para
   * undo? Excluir uma imagem recarrega o rig autoritativo do servidor
   * (_reloadImagesAndRig): máscaras pintadas em parts sobreviventes são
   * preservadas, mas as mudanças de bones/parts não salvas (bone/part-add,
   * -move, -del, -reorder, asset-add, rig-init…) seriam substituídas pelo
   * _setRig e a pilha de undo de rig é purgada — perda silenciosa e sem
   * como desfazer. `paint-stroke` é excluído de propósito: pintura em parts
   * sobreviventes sobrevive ao reload. A UI usa isto para avisar antes de excluir.
   */
  hasUnsavedRigEdits() {
    return this._undo.some((a) => !isAnimAction(a) && a.type !== 'paint-stroke');
  },

  _markDirty(action) {
    if (isAnimAction(action)) {
      this.dirty.anim = true;
      return;
    }
    this.dirty.rig = true;
    // bone-del/part-del também mutam o documento da animação corrente
    // (tracks/swaps do bone; entradas de swap da part): sem dirty.anim a
    // remoção nunca seria salva e o PUT futuro da animação seria rejeitado
    // (400 "Bone inexistente na animação").
    const touchesAnim = (action.type === 'bone-del'
      && (action.removedTrack || action.removedSwaps))
      || (action.type === 'part-del'
        && Array.isArray(action.removedSwapEntries)
        && action.removedSwapEntries.length > 0);
    if (touchesAnim && this.currentAnim && action.animId === this.currentAnimId) {
      this.dirty.anim = true;
    }
  },

  _bone(name) {
    return this.rig ? this.rig.bones.find((b) => b.name === name) : null;
  },

  _part(name) {
    return this.rig ? this.rig.parts.find((p) => p.name === name) : null;
  },

  _isDescendant(name, ancestor) {
    let cur = this._bone(name);
    const seen = new Set();
    while (cur && cur.parent != null && !seen.has(cur.name)) {
      seen.add(cur.name);
      if (cur.parent === ancestor) return true;
      cur = this._bone(cur.parent);
    }
    return false;
  },

  /* eslint-disable-next-line complexity */
  _applyImpl(action, isRedo) {
    const anim = this.currentAnim;
    switch (action.type) {
      /* ---------- pintura ---------- */
      case 'paint-stroke': {
        if (!action.part || !action.maskAfter) return false;
        const canvas = this.ensureMask(action.part);
        canvas.getContext('2d', { willReadFrequently: true }).putImageData(action.maskAfter, 0, 0);
        this._touchMask(action.part);
        return true;
      }

      /* ---------- keyframes ---------- */
      case 'keyframe-set': {
        if (!anim || !action.bone) return false;
        const f = Math.round(clampNum(action.f, 0, anim.length - 1, 0));
        action.f = f;
        if (!anim.tracks[action.bone]) anim.tracks[action.bone] = [];
        const track = anim.tracks[action.bone];
        const idx = track.findIndex((kf) => kf.f === f);
        if (!isRedo) {
          action.prev = idx >= 0 ? { ...track[idx] } : null;
          if (action.rot === undefined || action.scale === undefined) {
            const sampled = sampleAnimation(anim, f);
            const cur = (sampled && sampled.pose && sampled.pose[action.bone]) || {};
            if (action.rot === undefined) action.rot = Number(cur.rot) || 0;
            if (action.scale === undefined) action.scale = Number(cur.scale) || 1;
          }
          action.rot = clampNum(action.rot, -3600, 3600, 0);
          action.scale = clampNum(action.scale, 0.25, 4, 1);
        }
        const kf = { f, rot: action.rot, scale: action.scale };
        if (idx >= 0) track[idx] = kf;
        else track.push(kf);
        sortKeys(track);
        return true;
      }

      case 'keyframe-del': {
        if (!anim || !action.bone) return false;
        const track = anim.tracks[action.bone];
        if (!track) return false;
        const idx = track.findIndex((kf) => kf.f === action.f);
        if (idx < 0) return false;
        if (!isRedo) action.removed = { ...track[idx] };
        track.splice(idx, 1);
        if (track.length === 0) delete anim.tracks[action.bone];
        return true;
      }

      case 'keyframe-move': {
        if (!anim || !action.bone) return false;
        const toF = Math.round(clampNum(
          action.toF !== undefined ? action.toF : action.to, 0, anim.length - 1, 0,
        ));
        action.toF = toF;
        const track = anim.tracks[action.bone];
        if (!track) return false;
        const idx = track.findIndex((kf) => kf.f === action.f);
        if (idx < 0 || toF === action.f) return false;
        if (!isRedo) {
          action.moved = { ...track[idx] };
          const dIdx = track.findIndex((kf) => kf.f === toF);
          action.displaced = dIdx >= 0 ? { ...track[dIdx] } : null;
        }
        anim.tracks[action.bone] = sortKeys(
          track.filter((kf) => kf.f !== action.f && kf.f !== toF)
            .concat([{ ...action.moved, f: toF }]),
        );
        return true;
      }

      /* ---------- root ---------- */
      case 'root-key': {
        if (!anim) return false;
        const f = Math.round(clampNum(action.f, 0, anim.length - 1, 0));
        action.f = f;
        const idx = anim.root.findIndex((kf) => kf.f === f);
        if (!isRedo) action.prev = idx >= 0 ? { ...anim.root[idx] } : null;
        if (action.x == null && action.y == null) {
          // {x: null, y: null} => remover a chave de root neste frame
          if (idx < 0) return false;
          anim.root.splice(idx, 1);
          action.deleted = true;
          return true;
        }
        const kf = { f, x: Number(action.x) || 0, y: Number(action.y) || 0 };
        if (idx >= 0) anim.root[idx] = kf;
        else anim.root.push(kf);
        sortKeys(anim.root);
        return true;
      }

      case 'root-key-del':
      case 'root-del': {
        if (!anim) return false;
        const idx = anim.root.findIndex((kf) => kf.f === action.f);
        if (idx < 0) return false;
        if (!isRedo) action.removed = { ...anim.root[idx] };
        anim.root.splice(idx, 1);
        return true;
      }

      case 'root-move': {
        if (!anim) return false;
        const toF = Math.round(clampNum(
          action.toF !== undefined ? action.toF : action.to, 0, anim.length - 1, 0,
        ));
        action.toF = toF;
        const idx = anim.root.findIndex((kf) => kf.f === action.f);
        if (idx < 0 || toF === action.f) return false;
        if (!isRedo) {
          action.moved = { ...anim.root[idx] };
          const dIdx = anim.root.findIndex((kf) => kf.f === toF);
          action.displaced = dIdx >= 0 ? { ...anim.root[dIdx] } : null;
        }
        anim.root = sortKeys(
          anim.root.filter((kf) => kf.f !== action.f && kf.f !== toF)
            .concat([{ ...action.moved, f: toF }]),
        );
        return true;
      }

      /* ---------- swaps ---------- */
      case 'swap-set': {
        if (!anim || !action.bone) return false;
        const f = Math.round(clampNum(action.f, 0, anim.length - 1, 0));
        action.f = f;
        if (!anim.swaps[action.bone]) anim.swaps[action.bone] = [];
        const list = anim.swaps[action.bone];
        const idx = list.findIndex((s) => s.f === f);
        if (!isRedo) action.prev = idx >= 0 ? { ...list[idx] } : null;
        const entry = { f, part: action.part == null ? null : String(action.part) };
        if (idx >= 0) list[idx] = entry;
        else list.push(entry);
        sortKeys(list);
        return true;
      }

      case 'swap-del': {
        if (!anim || !action.bone) return false;
        const list = anim.swaps[action.bone];
        if (!list) return false;
        const idx = list.findIndex((s) => s.f === action.f);
        if (idx < 0) return false;
        if (!isRedo) action.removed = { ...list[idx] };
        list.splice(idx, 1);
        if (list.length === 0) delete anim.swaps[action.bone];
        return true;
      }

      /* ---------- bones ---------- */
      case 'bone-add': {
        if (!this.rig || !action.bone) return false;
        if (!isRedo) {
          action.bone.name = this._uniqueBoneName(slugify(action.bone.name));
        }
        const b = action.bone;
        if (this._bone(b.name)) return false;
        if (b.parent != null && !this._bone(b.parent)) b.parent = null;
        this.rig.bones.push({
          name: b.name,
          parent: b.parent == null ? null : String(b.parent),
          x: Number(b.x) || 0,
          y: Number(b.y) || 0,
          length: Math.max(0, Number(b.length) || 0),
          angle: Number(b.angle) || 0,
        });
        return true;
      }

      case 'bone-del': {
        const bone = this._bone(action.name);
        if (!bone) return false;
        if (!isRedo) {
          action.removedBone = { ...bone };
          action.boneIndex = this.rig.bones.indexOf(bone);
          action.children = this.rig.bones.filter((b) => b.parent === bone.name).map((b) => b.name);
          const parts = this.rig.parts.filter((p) => p.bone === bone.name);
          action.removedParts = parts.map((p) => ({
            part: { ...p },
            index: this.rig.parts.indexOf(p),
            mask: this._masks.get(p.name) || null,
            changed: this._changedMasks.has(p.name),
          }));
          // tracks/swaps capturados pertencem à animação CORRENTE: guarda o
          // id para o revert/redo não injetá-los em outra animação
          action.animId = this.currentAnimId;
          action.removedTrack = anim && anim.tracks[bone.name]
            ? anim.tracks[bone.name].map((kf) => ({ ...kf })) : null;
          action.removedSwaps = anim && anim.swaps[bone.name]
            ? anim.swaps[bone.name].map((s) => ({ ...s })) : null;
        }
        // reparenta filhos no pai do bone excluído
        for (const name of action.children) {
          const child = this._bone(name);
          if (child) child.parent = action.removedBone.parent;
        }
        this.rig.parts = this.rig.parts.filter((p) => p.bone !== bone.name);
        for (const rp of action.removedParts) {
          this._masks.delete(rp.part.name);
          this._changedMasks.delete(rp.part.name);
        }
        this.rig.bones = this.rig.bones.filter((b) => b.name !== bone.name);
        if (anim && action.animId === this.currentAnimId) {
          delete anim.tracks[bone.name];
          delete anim.swaps[bone.name];
        }
        if (this.selection.bone === bone.name) this.select(null, null);
        return true;
      }

      case 'bone-rename': {
        const bone = this._bone(action.name);
        if (!bone) return false;
        if (!isRedo) action.to = this._uniqueBoneName(slugify(action.to));
        if (!action.to || action.to === action.name) return false;
        this._renameBone(action.name, action.to);
        return true;
      }

      case 'bone-move': {
        const bone = this._bone(action.name);
        if (!bone) return false;
        if (!isRedo) {
          action.before = {
            x: bone.x, y: bone.y, length: bone.length, angle: bone.angle, parent: bone.parent,
          };
        }
        if (action.parent !== undefined) {
          const target = action.parent == null ? null : String(action.parent);
          if (target !== null) {
            if (target === bone.name || !this._bone(target)
              || this._isDescendant(target, bone.name)) return false;
          }
          bone.parent = target;
        }
        if (action.x !== undefined) bone.x = Number(action.x) || 0;
        if (action.y !== undefined) bone.y = Number(action.y) || 0;
        if (action.length !== undefined) bone.length = Math.max(0, Number(action.length) || 0);
        if (action.angle !== undefined) bone.angle = Number(action.angle) || 0;
        return true;
      }

      /* ---------- parts ---------- */
      case 'part-add': {
        if (!this.rig || !action.part) return false;
        const spec = action.part;
        if (!isRedo) {
          spec.name = this._uniquePartName(slugify(spec.name));
        }
        const bone = this._bone(spec.bone);
        if (!bone || this._part(spec.name)) return false;
        const siblings = this.rig.parts.filter((p) => p.bone === spec.bone);
        const makeDefault = siblings.length === 0 || spec.default === true;
        if (!isRedo) {
          const prevDef = siblings.find((p) => p.default);
          action.prevDefault = makeDefault && prevDef ? prevDef.name : null;
          spec.default = makeDefault;
        }
        if (spec.default) siblings.forEach((p) => { p.default = false; });
        this.rig.parts.push({
          name: spec.name,
          bone: spec.bone,
          source: String(spec.source || 'base'),
          image: null,
          mask: null,
          width: 0,
          height: 0,
          offset_x: 0,
          offset_y: 0,
          pivot_x: 0,
          pivot_y: 0,
          z: Number(spec.z !== undefined ? spec.z : (siblings[0] ? siblings[0].z : 1)) || 0,
          default: Boolean(spec.default),
        });
        // materializa a máscara (mesmo vazia) na próxima gravação
        if (action.maskCanvas) this._masks.set(spec.name, action.maskCanvas);
        else action.maskCanvas = this.ensureMask(spec.name);
        this._touchMask(spec.name);
        return true;
      }

      /* ---------- asset (imagem -> canvas, PARTE 7.1) ---------- */
      // Cria a subárvore mínima de um asset numa ÚNICA action desfazível
      // (reusa a máquina de bone/part/máscara): um bone parentado ao root com a
      // junta no ponto do drop + uma part cuja máscara é o alfa da imagem
      // inteira (z no topo). A imagem só é recortada de fato no saveRig normal.
      case 'asset-add': {
        if (!this.rig || !action.bone || !action.part) return false;
        if (!isRedo) {
          action.bone.name = this._uniqueBoneName(slugify(action.bone.name));
          action.part.name = this._uniquePartName(slugify(action.part.name));
          action.part.bone = action.bone.name;
        }
        const b = action.bone;
        if (this._bone(b.name) || this._part(action.part.name)) return false;
        const parent = (b.parent != null && this._bone(b.parent)) ? String(b.parent) : null;
        this.rig.bones.push({
          name: b.name,
          parent,
          x: Number(b.x) || 0,
          y: Number(b.y) || 0,
          length: Math.max(0, Number(b.length) || 0),
          angle: Number(b.angle) || 0,
        });
        const p = action.part;
        const maxZ = this.rig.parts.reduce((m, q) => Math.max(m, Number(q.z) || 0), -1);
        this.rig.parts.push({
          name: p.name,
          bone: b.name,
          source: String(p.source || 'base'),
          image: null,
          mask: null,
          width: 0,
          height: 0,
          offset_x: 0,
          offset_y: 0,
          pivot_x: 0,
          pivot_y: 0,
          z: Number(p.z !== undefined ? p.z : maxZ + 1) || 0,
          default: true,
          hidden: false,
        });
        if (action.maskCanvas) this._masks.set(p.name, action.maskCanvas);
        else action.maskCanvas = this.ensureMask(p.name);
        this._touchMask(p.name);
        return true;
      }

      case 'part-del': {
        const part = this._part(action.name);
        if (!part) return false;
        if (!isRedo) {
          action.removedPart = { ...part };
          action.partIndex = this.rig.parts.indexOf(part);
          action.mask = this._masks.get(part.name) || null;
          action.maskChanged = this._changedMasks.has(part.name);
          const siblings = this.rig.parts.filter((p) => p.bone === part.bone && p !== part);
          action.promoted = (part.default && siblings.length > 0) ? siblings[0].name : null;
          // idem bone-del: entradas de swap pertencem à animação corrente
          action.animId = this.currentAnimId;
          action.removedSwapEntries = [];
          if (anim) {
            for (const [bone, list] of Object.entries(anim.swaps)) {
              list.forEach((entry, i) => {
                if (entry.part === part.name) {
                  action.removedSwapEntries.push({ bone, index: i, entry: { ...entry } });
                }
              });
            }
          }
        }
        this.rig.parts = this.rig.parts.filter((p) => p !== part);
        if (action.promoted) {
          const promoted = this._part(action.promoted);
          if (promoted) promoted.default = true;
        }
        this._masks.delete(part.name);
        this._changedMasks.delete(part.name);
        if (anim && action.animId === this.currentAnimId) {
          for (const bone of Object.keys(anim.swaps)) {
            anim.swaps[bone] = anim.swaps[bone].filter((s) => s.part !== part.name);
            if (anim.swaps[bone].length === 0) delete anim.swaps[bone];
          }
        }
        if (this.selection.part === part.name) this.select(this.selection.bone, null);
        return true;
      }

      case 'part-default': {
        const part = this._part(action.name);
        if (!part || part.default) return false;
        if (!isRedo) {
          const prev = this.rig.parts.find((p) => p.bone === part.bone && p.default);
          action.prev = prev ? prev.name : null;
        }
        this.rig.parts.forEach((p) => {
          if (p.bone === part.bone) p.default = (p.name === part.name);
        });
        return true;
      }

      /* ---------- camadas (z-index / visibilidade) — PARTE 5 ---------- */
      // Escolha de design (5.2): DUAS formas de action, ambas com undo simples.
      //  - `part-z {name, z}`: define o z inteiro de UMA part; undo guarda o z
      //    anterior em action.prev. Usada para ajustes pontuais.
      //  - `parts-reorder {order: [names asc-z]}`: reescreve os z de TODAS as
      //    parts de forma densa (0..N-1) numa única entrada atômica; undo
      //    restaura o snapshot {name, z} de todas as parts (action.prev). É a
      //    forma usada pelo arrasto e pelos atalhos ▲/▼ do painel Camadas,
      //    porque uma reordenação vira UM passo de undo e nunca deixa empates
      //    ou buracos nos z.
      case 'part-z': {
        const part = this._part(action.name);
        if (!part) return false;
        if (!isRedo) action.prev = part.z;
        part.z = Math.round(Number(action.z) || 0);
        return true;
      }

      case 'parts-reorder': {
        if (!this.rig) return false;
        const order = Array.isArray(action.order) ? action.order : [];
        if (order.length === 0) return false;
        if (!isRedo) {
          action.prev = this.rig.parts.map((p) => ({ name: p.name, z: p.z }));
        }
        // z densos e crescentes na ordem recebida (index 0 = fundo/menor z).
        order.forEach((name, i) => {
          const part = this._part(name);
          if (part) part.z = i;
        });
        return true;
      }

      case 'part-visibility': {
        const part = this._part(action.name);
        if (!part) return false;
        if (!isRedo) action.prev = Boolean(part.hidden);
        part.hidden = Boolean(action.hidden);
        return true;
      }

      /* ---------- propriedades da animação ---------- */
      case 'anim-props': {
        if (!anim) return false;
        if (!isRedo) {
          action.before = { fps: anim.fps, length: anim.length };
          action.dropped = null;
        }
        if (action.fps !== undefined) anim.fps = Math.round(clampNum(action.fps, 1, 30, anim.fps));
        if (action.length !== undefined) {
          const newLen = Math.round(clampNum(action.length, 1, 64, anim.length));
          if (newLen < anim.length && !isRedo) {
            // keys além do novo length seriam rejeitadas na validação — remove e guarda
            const dropped = { tracks: {}, root: [], swaps: {} };
            for (const [bone, list] of Object.entries(anim.tracks)) {
              const out = list.filter((kf) => kf.f >= newLen);
              if (out.length) dropped.tracks[bone] = out;
            }
            dropped.root = anim.root.filter((kf) => kf.f >= newLen);
            for (const [bone, list] of Object.entries(anim.swaps)) {
              const out = list.filter((s) => s.f >= newLen);
              if (out.length) dropped.swaps[bone] = out;
            }
            action.dropped = dropped;
          }
          if (newLen < anim.length) {
            for (const bone of Object.keys(anim.tracks)) {
              anim.tracks[bone] = anim.tracks[bone].filter((kf) => kf.f < newLen);
              if (anim.tracks[bone].length === 0) delete anim.tracks[bone];
            }
            anim.root = anim.root.filter((kf) => kf.f < newLen);
            for (const bone of Object.keys(anim.swaps)) {
              anim.swaps[bone] = anim.swaps[bone].filter((s) => s.f < newLen);
              if (anim.swaps[bone].length === 0) delete anim.swaps[bone];
            }
          }
          anim.length = newLen;
          if (this.frame > newLen - 1) this.setFrame(newLen - 1);
        }
        return true;
      }

      /* ---------- semente de rig (interno da frente A) ---------- */
      case 'rig-init': {
        if (!this.rig) return false;
        if (!isRedo) {
          action.before = {
            bones: this.rig.bones.map((b) => ({ ...b })),
            parts: this.rig.parts.map((p) => ({ ...p })),
            masks: new Map(this._masks),
            changed: new Set(this._changedMasks),
          };
        }
        this.rig.bones = action.bones.map((b) => ({ ...b }));
        this.rig.parts = action.parts.map((p) => ({ ...p }));
        this._masks = new Map(action.masks);
        for (const name of action.masks.keys()) this._touchMask(name);
        this.select(null, null);
        return true;
      }

      default:
        console.warn('Action desconhecida:', action.type);
        return false;
    }
  },

  /* eslint-disable-next-line complexity */
  _revertImpl(action) {
    const anim = this.currentAnim;
    switch (action.type) {
      case 'paint-stroke': {
        const canvas = this.ensureMask(action.part);
        canvas.getContext('2d', { willReadFrequently: true }).putImageData(action.maskBefore, 0, 0);
        this._touchMask(action.part);
        return;
      }

      case 'keyframe-set': {
        if (!anim) return;
        if (!anim.tracks[action.bone]) anim.tracks[action.bone] = [];
        const track = anim.tracks[action.bone];
        const idx = track.findIndex((kf) => kf.f === action.f);
        if (action.prev) {
          if (idx >= 0) track[idx] = { ...action.prev };
          else track.push({ ...action.prev });
          sortKeys(track);
        } else if (idx >= 0) {
          track.splice(idx, 1);
        }
        if (track.length === 0) delete anim.tracks[action.bone];
        return;
      }

      case 'keyframe-del': {
        if (!anim || !action.removed) return;
        if (!anim.tracks[action.bone]) anim.tracks[action.bone] = [];
        anim.tracks[action.bone].push({ ...action.removed });
        sortKeys(anim.tracks[action.bone]);
        return;
      }

      case 'keyframe-move': {
        if (!anim) return;
        if (!anim.tracks[action.bone]) anim.tracks[action.bone] = [];
        let track = anim.tracks[action.bone].filter((kf) => kf.f !== action.toF);
        track.push({ ...action.moved });
        if (action.displaced) track.push({ ...action.displaced });
        anim.tracks[action.bone] = sortKeys(track);
        return;
      }

      case 'root-key': {
        if (!anim) return;
        const idx = anim.root.findIndex((kf) => kf.f === action.f);
        if (action.prev) {
          if (idx >= 0) anim.root[idx] = { ...action.prev };
          else anim.root.push({ ...action.prev });
          sortKeys(anim.root);
        } else if (idx >= 0) {
          anim.root.splice(idx, 1);
        }
        return;
      }

      case 'root-key-del':
      case 'root-del': {
        if (!anim || !action.removed) return;
        anim.root.push({ ...action.removed });
        sortKeys(anim.root);
        return;
      }

      case 'root-move': {
        if (!anim) return;
        let root = anim.root.filter((kf) => kf.f !== action.toF);
        root.push({ ...action.moved });
        if (action.displaced) root.push({ ...action.displaced });
        anim.root = sortKeys(root);
        return;
      }

      case 'swap-set': {
        if (!anim) return;
        if (!anim.swaps[action.bone]) anim.swaps[action.bone] = [];
        const list = anim.swaps[action.bone];
        const idx = list.findIndex((s) => s.f === action.f);
        if (action.prev) {
          if (idx >= 0) list[idx] = { ...action.prev };
          else list.push({ ...action.prev });
          sortKeys(list);
        } else if (idx >= 0) {
          list.splice(idx, 1);
        }
        if (list.length === 0) delete anim.swaps[action.bone];
        return;
      }

      case 'swap-del': {
        if (!anim || !action.removed) return;
        if (!anim.swaps[action.bone]) anim.swaps[action.bone] = [];
        anim.swaps[action.bone].push({ ...action.removed });
        sortKeys(anim.swaps[action.bone]);
        return;
      }

      case 'bone-add': {
        this.rig.bones = this.rig.bones.filter((b) => b.name !== action.bone.name);
        if (this.selection.bone === action.bone.name) this.select(null, null);
        return;
      }

      case 'bone-del': {
        this.rig.bones.splice(
          Math.min(action.boneIndex, this.rig.bones.length), 0, { ...action.removedBone },
        );
        for (const name of action.children) {
          const child = this._bone(name);
          if (child) child.parent = action.removedBone.name;
        }
        for (const rp of action.removedParts) {
          this.rig.parts.splice(Math.min(rp.index, this.rig.parts.length), 0, { ...rp.part });
          if (rp.mask) this._masks.set(rp.part.name, rp.mask);
          if (rp.changed) this._changedMasks.add(rp.part.name);
          this._touchMask(rp.part.name);
          if (!rp.changed) this._changedMasks.delete(rp.part.name);
        }
        // só restaura tracks/swaps na MESMA animação de onde foram removidos
        if (anim && action.animId === this.currentAnimId) {
          if (action.removedTrack) anim.tracks[action.removedBone.name] = action.removedTrack.map((kf) => ({ ...kf }));
          if (action.removedSwaps) anim.swaps[action.removedBone.name] = action.removedSwaps.map((s) => ({ ...s }));
        }
        return;
      }

      case 'bone-rename': {
        this._renameBone(action.to, action.name);
        return;
      }

      case 'bone-move': {
        const bone = this._bone(action.name);
        if (!bone || !action.before) return;
        bone.x = action.before.x;
        bone.y = action.before.y;
        bone.length = action.before.length;
        bone.angle = action.before.angle;
        bone.parent = action.before.parent;
        return;
      }

      case 'part-add': {
        this.rig.parts = this.rig.parts.filter((p) => p.name !== action.part.name);
        this._masks.delete(action.part.name);
        this._changedMasks.delete(action.part.name);
        if (action.prevDefault) {
          const prev = this._part(action.prevDefault);
          if (prev) prev.default = true;
        }
        if (this.selection.part === action.part.name) this.select(this.selection.bone, null);
        return;
      }

      case 'asset-add': {
        const partName = action.part.name;
        const boneName = action.bone.name;
        this.rig.parts = this.rig.parts.filter((p) => p.name !== partName);
        this.rig.bones = this.rig.bones.filter((b) => b.name !== boneName);
        this._masks.delete(partName);
        this._changedMasks.delete(partName);
        if (this.selection.bone === boneName || this.selection.part === partName) {
          this.select(null, null);
        }
        return;
      }

      case 'part-del': {
        this.rig.parts.splice(
          Math.min(action.partIndex, this.rig.parts.length), 0, { ...action.removedPart },
        );
        if (action.promoted) {
          const promoted = this._part(action.promoted);
          if (promoted && action.removedPart.default) promoted.default = false;
        }
        if (action.mask) this._masks.set(action.removedPart.name, action.mask);
        if (action.maskChanged) this._changedMasks.add(action.removedPart.name);
        this._touchMask(action.removedPart.name);
        if (!action.maskChanged) this._changedMasks.delete(action.removedPart.name);
        if (anim && action.animId === this.currentAnimId && action.removedSwapEntries) {
          for (const { bone, index, entry } of action.removedSwapEntries) {
            if (!anim.swaps[bone]) anim.swaps[bone] = [];
            anim.swaps[bone].splice(Math.min(index, anim.swaps[bone].length), 0, { ...entry });
            sortKeys(anim.swaps[bone]);
          }
        }
        return;
      }

      case 'part-default': {
        const part = this._part(action.name);
        if (!part) return;
        this.rig.parts.forEach((p) => {
          if (p.bone === part.bone) p.default = (p.name === action.prev);
        });
        if (!action.prev) part.default = false;
        return;
      }

      /* ---------- camadas (z-index / visibilidade) — PARTE 5 ---------- */
      case 'part-z': {
        const part = this._part(action.name);
        if (part && action.prev !== undefined) part.z = action.prev;
        return;
      }

      case 'parts-reorder': {
        if (!Array.isArray(action.prev)) return;
        for (const { name, z } of action.prev) {
          const part = this._part(name);
          if (part) part.z = z;
        }
        return;
      }

      case 'part-visibility': {
        const part = this._part(action.name);
        if (part) part.hidden = Boolean(action.prev);
        return;
      }

      case 'anim-props': {
        if (!anim || !action.before) return;
        anim.fps = action.before.fps;
        anim.length = action.before.length;
        if (action.dropped) {
          for (const [bone, list] of Object.entries(action.dropped.tracks)) {
            if (!anim.tracks[bone]) anim.tracks[bone] = [];
            anim.tracks[bone] = sortKeys(anim.tracks[bone].concat(list.map((kf) => ({ ...kf }))));
          }
          anim.root = sortKeys(anim.root.concat(action.dropped.root.map((kf) => ({ ...kf }))));
          for (const [bone, list] of Object.entries(action.dropped.swaps)) {
            if (!anim.swaps[bone]) anim.swaps[bone] = [];
            anim.swaps[bone] = sortKeys(anim.swaps[bone].concat(list.map((s) => ({ ...s }))));
          }
        }
        return;
      }

      case 'rig-init': {
        if (!action.before) return;
        this.rig.bones = action.before.bones.map((b) => ({ ...b }));
        this.rig.parts = action.before.parts.map((p) => ({ ...p }));
        this._masks = new Map(action.before.masks);
        this._changedMasks = new Set(action.before.changed);
        for (const name of this._masks.keys()) this._maskStamps.set(name, (this._maskStamps.get(name) || 0) + 1);
        this.select(null, null);
        return;
      }

      default:
    }
  },

  _renameBone(from, to) {
    const bone = this._bone(from);
    if (!bone) return;
    bone.name = to;
    for (const b of this.rig.bones) {
      if (b.parent === from) b.parent = to;
    }
    for (const p of this.rig.parts) {
      if (p.bone === from) p.bone = to;
    }
    const anim = this.currentAnim;
    if (anim) {
      if (anim.tracks[from]) {
        anim.tracks[to] = anim.tracks[from];
        delete anim.tracks[from];
      }
      if (anim.swaps[from]) {
        anim.swaps[to] = anim.swaps[from];
        delete anim.swaps[from];
      }
    }
    if (this.selection.bone === from) {
      this.selection = { bone: to, part: this.selection.part };
      this._emit('selection', this.selection);
    }
  },

  _uniqueBoneName(base) {
    let name = base || 'bone';
    let i = 1;
    while (this._bone(name)) {
      i += 1;
      name = `${base}-${i}`;
    }
    return name;
  },

  _uniquePartName(base) {
    let name = base || 'part';
    let i = 1;
    while (this._part(name)) {
      i += 1;
      name = `${base}-${i}`;
    }
    return name;
  },

  /** Aplica a semente de rig humanoide (bones canônicos + máscaras capsulares). */
  seedHumanoidRig() {
    if (!this.rig) return false;
    const { width, height } = this.rig.canvas;
    const seed = buildHumanoidSeed(this.rig.keypoints, width, height);
    return this.applyAction({
      type: 'rig-init', bones: seed.bones, parts: seed.parts, masks: seed.masks,
    });
  },

  /* ================= assets (PARTE 7.1) ================= */

  /** Bone raiz para pendurar novos assets: um bone "root" se existir; senão o
   *  primeiro bone sem pai; senão null (o próprio asset vira raiz). */
  _assetRootBoneName() {
    if (!this.rig || this.rig.bones.length === 0) return null;
    if (this._bone('root')) return 'root';
    const top = this.rig.bones.find((b) => b.parent == null);
    return top ? top.name : null;
  },

  /**
   * PARTE 7.1 — cria um ASSET a partir de uma imagem da coleção solta no canvas:
   * um bone novo (slug do id da imagem, único) parentado ao root, com a junta no
   * ponto do drop (coords de mundo), length ~40 e angle -90; e uma part nova
   * ligada a esse bone com source = a imagem e MÁSCARA = alfa da imagem inteira,
   * z = maior z atual + 1. UMA action (asset-add), desfazível. Seleciona o asset.
   * A part só é recortada de fato no saveRig normal (a máscara vai como base64).
   * Retorna {bone, part} (nomes finais) ou null.
   */
  createAssetFromImage(imageId, worldX, worldY) {
    if (!this.rig) return null;
    const id = String(imageId);
    const img = this.imageEls[id];
    if (!img) throw new Error(`Imagem "${id}" indisponível para criar o asset.`);
    const { width, height } = this.rig.canvas;
    const maskCanvas = fullAlphaMaskCanvas(img, width, height);
    const maxZ = this.rig.parts.reduce((m, p) => Math.max(m, Number(p.z) || 0), -1);
    const base = slugify(id);
    const action = {
      type: 'asset-add',
      bone: {
        name: base,
        parent: this._assetRootBoneName(),
        x: Number(worldX) || 0,
        y: Number(worldY) || 0,
        length: 40,
        angle: -90,
      },
      part: {
        name: base, bone: base, source: id, z: maxZ + 1,
      },
      maskCanvas,
    };
    if (!this.applyAction(action)) return null;
    this.select(action.bone.name, action.part.name);
    return { bone: action.bone.name, part: action.part.name };
  },

  /* ================= gravação ================= */

  /** PUT /api/projects/{slug}/rig — bones + metadados das parts + masks alteradas. */
  async saveRig() {
    if (!this.project || !this.rig) return null;
    const enc = encodeURIComponent(this.project);
    const currentParts = new Set(this.rig.parts.map((p) => p.name));
    const currentBones = new Set(this.rig.bones.map((b) => b.name));

    const masks = {};
    for (const name of this._changedMasks) {
      if (!currentParts.has(name)) continue;
      const canvas = this._masks.get(name);
      if (canvas) masks[name] = maskToBase64(canvas);
    }

    const body = {
      bones: this.rig.bones.map((b) => ({
        name: b.name,
        parent: b.parent,
        x: Math.round(b.x * 100) / 100,
        y: Math.round(b.y * 100) / 100,
        length: Math.round(b.length * 100) / 100,
        angle: Math.round(b.angle * 100) / 100,
      })),
      parts: this.rig.parts.map((p) => {
        const out = {
          name: p.name,
          bone: p.bone,
          source: p.source,
          z: p.z,
          default: Boolean(p.default),
        };
        // PARTE 5.5: só envia hidden quando true (ausente = visível) — o
        // backend preserva o campo no skeleton.json v2 e o render pula a part.
        if (p.hidden) out.hidden = true;
        return out;
      }),
      masks,
      deleted_parts: [...this._savedParts].filter((n) => !currentParts.has(n)),
      deleted_bones: [...this._savedBones].filter((n) => !currentBones.has(n)),
    };

    const resp = await fetchJson(`/api/projects/${enc}/rig`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const tag = (resp && resp.version_tag) ? String(resp.version_tag) : String(Date.now());
    this.version = tag;

    // recarrega o rig gravado (parts recortadas, offsets/pivôs recalculados)
    try {
      const fresh = await fetchJson(`/api/projects/${enc}/rig?v=${encodeURIComponent(tag)}`);
      const keepMasks = this._masks; // máscaras locais são a verdade recém-gravada
      this._setRig(fresh);
      this._masks = keepMasks;
      await this._loadPartAssets(`?v=${encodeURIComponent(tag)}`);
    } catch (err) {
      console.warn('Rig salvo, mas a releitura falhou:', err);
    }

    this.dirty.rig = false;
    this._changedMasks.clear();
    this._snapshotSaved();
    // após a gravação as referências antigas do stack ficam obsoletas
    this._undo = this._undo.filter((a) => isAnimAction(a));
    this._redo = [];
    this._emit('change', null);
    return resp;
  },

  /** PUT /api/projects/{slug}/animations/{anim} — documento atual. */
  async saveAnim() {
    if (!this.project || !this.currentAnim || !this.currentAnimId) return null;
    const a = this.currentAnim;
    const doc = {
      version: 1,
      name: a.name,
      fps: a.fps,
      length: a.length,
      tracks: a.tracks,
      root: a.root,
      swaps: a.swaps,
    };
    const enc = encodeURIComponent(this.project);
    const resp = await fetchJson(
      `/api/projects/${enc}/animations/${encodeURIComponent(this.currentAnimId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(doc),
      },
    );
    const entry = this.animations.find((x) => x.id === this.currentAnimId);
    if (entry) {
      entry.name = a.name;
      entry.fps = a.fps;
      entry.length = a.length;
    }
    this.dirty.anim = false;
    this._emit('change', null);
    return resp;
  },
};

function isAnimAction(action) {
  return /^(keyframe-|root-|swap-|anim-props)/.test(action.type);
}
