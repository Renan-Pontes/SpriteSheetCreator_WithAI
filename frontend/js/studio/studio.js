/**
 * studio.js — shell do Estúdio de Rig & Animação (frente A).
 *
 * Monta topbar/painéis dentro dos containers fixados pelo contrato
 * (#studio-topbar, #studio-bones, #studio-canvas-wrap > #studio-canvas,
 * #studio-right) e controla o canvas nos três modos:
 *   Pose   — arrastar gira o bone selecionado (Shift estica), corpo move o
 *            root, clique numa part pintada seleciona (hit test via alpha);
 *   Pintar — delega o traço a painter.js;
 *   Bones  — arrasta juntas (início/fim), cria bone com clique+arrasto.
 *
 * Zoom com roda (0.25x–4x) + pan com botão do meio: a transformação
 * canvas->mundo é CENTRALIZADA (view + worldFromEvent) e usada por todos os
 * modos, com devicePixelRatio tratado no backing store.
 *
 * O personagem é desenhado por renderer.drawPose (frente B); por cima este
 * módulo desenha handles/bones/overlays conforme o modo.
 * Segurança: nenhum innerHTML com dados do servidor — só createElement/textContent.
 */

import { studio, slugify } from './state.js';
import { Painter, BRUSH_MIN, BRUSH_MAX, partColor } from './painter.js';
import { computeFK, drawPose } from './renderer.js';

/* ------------------------------------------------------------------ */
/* estado local do shell                                                */
/* ------------------------------------------------------------------ */

let built = false;
let companionsLoaded = false;
let animIoModule = null;
let timelineModule = null;

const painter = new Painter();

const view = {
  scale: 1, tx: 0, ty: 0, dpr: 1, cssW: 0, cssH: 0, fitted: false,
};
// exposto no store (extra, fora do contrato mínimo) para o onion skin da
// timeline (B) desenhar os fantasmas com o MESMO mapeamento mundo->tela da
// pose atual; mudanças são anunciadas via studio.emit('view', view).
studio.view = view;

function notifyView() {
  studio.emit('view', view);
}

let drag = null;          // gesto em andamento no canvas
let layerDragName = null; // part sendo arrastada no painel Camadas (5.3)
let armNewBone = false;   // próximo clique no canvas cria um bone
let pointerWorld = null;  // último ponto (mundo) p/ cursor do pincel
let pickedImage = 'base'; // imagem selecionada no painel direito (source de novas parts)
let needsRender = false;

const el = {};            // referências de DOM construídas uma vez
const alphaCache = new Map(); // partName -> {img, data, w, h}

const DEG = 180 / Math.PI;

// MIME custom do arrasto de um card de imagem -> canvas (PARTE 7.1). Distingue
// o drop de um card (cria asset) de um arquivo do SO (Files) ou de texto solto.
const IMAGE_DND_TYPE = 'application/x-spriteai-image';

/* ------------------------------------------------------------------ */
/* utilitários                                                          */
/* ------------------------------------------------------------------ */

function toast(message, type = 'error') {
  const container = document.getElementById('toast-container');
  if (!container) {
    console[type === 'error' ? 'error' : 'log'](message);
    return;
  }
  const box = document.createElement('div');
  box.className = `toast toast-${type}`;
  const text = document.createElement('span');
  text.textContent = message;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Fechar aviso');
  close.addEventListener('click', () => box.remove());
  box.append(text, close);
  container.appendChild(box);
  setTimeout(() => box.remove(), 8000);
}

function button(label, className, onClick, title) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = label;
  if (title) b.title = title;
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

function isTyping(target) {
  return target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
    || target.tagName === 'SELECT' || target.isContentEditable);
}

function rootToXY(root) {
  if (Array.isArray(root)) return { x: Number(root[0]) || 0, y: Number(root[1]) || 0 };
  if (root && typeof root === 'object') return { x: Number(root.x) || 0, y: Number(root.y) || 0 };
  return { x: 0, y: 0 };
}

function shiftRoot(root, dx, dy) {
  const { x, y } = rootToXY(root);
  if (Array.isArray(root)) return [x + dx, y + dy];
  return { x: x + dx, y: y + dy };
}

function defaultPartOf(boneName) {
  if (!studio.rig) return null;
  return studio.rig.parts.find((p) => p.bone === boneName && p.default) || null;
}

/** Nome da part visível de um bone, respeitando os swaps do frame atual. */
function visiblePartName(boneName, visible) {
  if (visible && Object.prototype.hasOwnProperty.call(visible, boneName)) {
    return visible[boneName]; // pode ser null (oculto)
  }
  const def = defaultPartOf(boneName);
  return def ? def.name : null;
}

/* ------------------------------------------------------------------ */
/* transformação canvas -> mundo (única para todos os modos)            */
/* ------------------------------------------------------------------ */

function worldFromEvent(e) {
  const rect = el.canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  return {
    x: (sx - view.tx) / view.scale,
    y: (sy - view.ty) / view.scale,
    sx,
    sy,
  };
}

function zoomAt(sx, sy, factor) {
  const next = Math.min(4, Math.max(0.25, view.scale * factor));
  const k = next / view.scale;
  view.tx = sx - (sx - view.tx) * k;
  view.ty = sy - (sy - view.ty) * k;
  view.scale = next;
  updateZoomLabel();
  notifyView();
  requestRender();
}

function fitView() {
  if (!studio.rig) return;
  const { width, height } = studio.rig.canvas;
  if (view.cssW < 10 || view.cssH < 10) return;
  const scale = Math.min(view.cssW / width, view.cssH / height) * 0.92;
  view.scale = Math.min(4, Math.max(0.25, scale));
  view.tx = (view.cssW - width * view.scale) / 2;
  view.ty = (view.cssH - height * view.scale) / 2;
  view.fitted = true;
  updateZoomLabel();
  notifyView();
  requestRender();
}

function resizeCanvas() {
  const wrap = el.canvasWrap;
  const rect = wrap.getBoundingClientRect();
  view.dpr = window.devicePixelRatio || 1;
  view.cssW = Math.max(1, rect.width);
  view.cssH = Math.max(1, rect.height);
  el.canvas.width = Math.round(view.cssW * view.dpr);
  el.canvas.height = Math.round(view.cssH * view.dpr);
  if (!view.fitted) fitView();
  notifyView();
  requestRender();
}

function updateZoomLabel() {
  if (el.zoomLabel) el.zoomLabel.textContent = `${Math.round(view.scale * 100)}%`;
}

/* ------------------------------------------------------------------ */
/* hit test de parts (alpha da part transformada)                       */
/* ------------------------------------------------------------------ */

function alphaDataFor(partName) {
  const img = studio.partImages[partName];
  if (!img) return null;
  const cached = alphaCache.get(partName);
  if (cached && cached.img === img) return cached;
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  let data = null;
  try {
    data = ctx.getImageData(0, 0, c.width, c.height).data;
  } catch (err) {
    return null;
  }
  const entry = { img, data, w: c.width, h: c.height };
  alphaCache.set(partName, entry);
  return entry;
}

/** Alpha (0-255) da part sob o ponto de mundo, desfazendo delta/scale do FK. */
function partAlphaAt(part, bone, fkB, wx, wy) {
  const entry = alphaDataFor(part.name);
  if (!entry || !fkB) return 0;
  const restRad = (bone.angle || 0) / DEG;
  const ax = Math.cos(restRad);
  const ay = Math.sin(restRad);
  const rot = -((fkB.rotDelta || 0) / DEG);
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  const vx = wx - fkB.x;
  const vy = wy - fkB.y;
  const rx = vx * cs - vy * sn;
  const ry = vx * sn + vy * cs;
  const s = fkB.scale || 1;
  const ca = (rx * ax + ry * ay) / (s || 1);
  const cp = -rx * ay + ry * ax;
  const ox = ax * ca - ay * cp;
  const oy = ay * ca + ax * cp;
  const ix = Math.round((part.pivot_x || 0) + ox);
  const iy = Math.round((part.pivot_y || 0) + oy);
  if (ix < 0 || iy < 0 || ix >= entry.w || iy >= entry.h) return 0;
  return entry.data[(iy * entry.w + ix) * 4 + 3];
}

/** Part visível mais acima sob o ponto (ordem z desc, depois ordem inversa). */
function hitTestPart(wx, wy, fk, visible) {
  if (!studio.rig) return null;
  const parts = studio.rig.parts
    .map((part, index) => ({ part, index }))
    .sort((a, b) => (b.part.z - a.part.z) || (b.index - a.index));
  for (const { part } of parts) {
    if (visiblePartName(part.bone, visible) !== part.name) continue;
    const bone = studio.rig.bones.find((b) => b.name === part.bone);
    const fkB = fk ? fk[part.bone] : null;
    if (!bone || !fkB) continue;
    if (partAlphaAt(part, bone, fkB, wx, wy) >= 32) return part;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* pose atual (com override do gesto em andamento)                      */
/* ------------------------------------------------------------------ */

function currentPoseWithDrag() {
  const sampled = studio.currentPose();
  let pose = sampled.pose || {};
  let root = sampled.root;
  const visible = sampled.visible || {};
  if (drag && drag.kind === 'rotate-stretch' && drag.moved) {
    pose = { ...pose, [drag.bone]: { rot: drag.curRot, scale: drag.curScale } };
  }
  if (drag && drag.kind === 'root' && drag.moved) {
    root = shiftRoot(root, drag.dx, drag.dy);
  }
  return { pose, root, visible };
}

function computeFKSafe(pose, root) {
  if (!studio.rig || studio.rig.bones.length === 0) return {};
  try {
    return computeFK(studio.rig, pose, root) || {};
  } catch (err) {
    console.error('computeFK falhou:', err);
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* composição multi-imagem (PARTE 5.1) + visibilidade de camada (5.5)   */
/* ------------------------------------------------------------------ */

/**
 * Deriva de um mapa `visible` (dos swaps do frame) um novo mapa que também
 * OCULTA os bones cuja part atualmente visível está marcada `hidden` no rig.
 * Assim `drawPose` (que recebe o rig completo) pula as camadas ocultas sem
 * precisar de alteração — o bone recebe visible=null. hidden é estado do rig
 * (editor), aplicado sempre; não se confunde com os swaps da animação.
 */
function applyHiddenToVisible(visible) {
  const out = { ...(visible || {}) };
  if (!studio.rig) return out;
  const byBone = new Map();
  for (const p of studio.rig.parts) {
    if (!byBone.has(p.bone)) byBone.set(p.bone, []);
    byBone.get(p.bone).push(p);
  }
  for (const [bone, parts] of byBone) {
    let shownName;
    if (Object.prototype.hasOwnProperty.call(out, bone)) {
      shownName = out[bone];
    } else {
      const def = parts.find((p) => p.default) || parts[0];
      shownName = def ? def.name : null;
    }
    if (shownName == null) continue;
    const shown = parts.find((p) => p.name === shownName);
    if (shown && shown.hidden) out[bone] = null;
  }
  return out;
}

/** Há ao menos uma part com imagem recortada carregada? (senão: fallback). */
function hasPartImages() {
  return Boolean(studio.rig) && studio.rig.parts.some((p) => studio.partImages[p.name]);
}

/**
 * Desenha o PERSONAGEM MONTADO em pose de descanso (todas as variantes
 * default, respeitando `hidden`) via drawPose com FK de descanso (pose vazia
 * = rotDelta 0, scale 1, root (0,0)). Retorna true se a composição foi
 * tentada. O chamador decide o alpha e o fallback quando não há parts.
 */
function drawRestMontage(ctx, alpha) {
  if (!hasPartImages()) return false;
  const fk = computeFKSafe({}, { x: 0, y: 0 });
  const visible = applyHiddenToVisible({});
  try {
    drawPose(ctx, studio.rig, studio.partImages, fk, visible, { alpha });
    return true;
  } catch (err) {
    console.error('montagem (drawPose) falhou:', err);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* desenho                                                              */
/* ------------------------------------------------------------------ */

export function requestRender() {
  if (needsRender) return;
  needsRender = true;
  requestAnimationFrame(() => {
    needsRender = false;
    render();
  });
}

function render() {
  if (!built || !el.canvas) return;
  const ctx = el.canvas.getContext('2d');
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  ctx.clearRect(0, 0, view.cssW, view.cssH);
  if (!studio.rig) return;

  ctx.setTransform(
    view.dpr * view.scale, 0, 0, view.dpr * view.scale,
    view.dpr * view.tx, view.dpr * view.ty,
  );
  const { width, height } = studio.rig.canvas;

  // limites do canvas do projeto
  ctx.save();
  ctx.fillStyle = 'rgba(20, 20, 31, 0.55)';
  ctx.fillRect(0, 0, width, height);
  ctx.lineWidth = 1 / view.scale;
  ctx.strokeStyle = 'rgba(139, 92, 246, 0.5)';
  ctx.strokeRect(0, 0, width, height);
  ctx.restore();

  if (studio.mode === 'paint') renderPaintMode(ctx);
  else if (studio.mode === 'bones') renderBonesMode(ctx);
  else renderPoseMode(ctx);
}

function renderPoseMode(ctx) {
  const { pose, root, visible } = currentPoseWithDrag();
  const fk = computeFKSafe(pose, root);
  try {
    // PARTE 5.5: camadas ocultas somem também na Animação.
    drawPose(ctx, studio.rig, studio.partImages, fk, applyHiddenToVisible(visible), { alpha: 1 });
  } catch (err) {
    console.error('drawPose falhou:', err);
  }

  // handle do bone selecionado: pivô + eixo até a ponta
  const sel = studio.selection.bone;
  const bone = sel ? studio.rig.bones.find((b) => b.name === sel) : null;
  const fkB = bone && fk ? fk[bone.name] : null;
  if (bone && fkB) {
    const ang = ((bone.angle || 0) + (fkB.rotDelta || 0)) / DEG;
    const len = (bone.length || 0) * (fkB.scale || 1);
    const ex = fkB.x + Math.cos(ang) * len;
    const ey = fkB.y + Math.sin(ang) * len;
    ctx.save();
    ctx.lineWidth = 2 / view.scale;
    ctx.strokeStyle = '#a78bfa';
    ctx.fillStyle = '#8b5cf6';
    ctx.beginPath();
    ctx.moveTo(fkB.x, fkB.y);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(fkB.x, fkB.y, 5 / view.scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(ex, ey, 4 / view.scale, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

function paintSourceId() {
  const part = studio.selection.part ? studio.rig.parts.find((p) => p.name === studio.selection.part) : null;
  return part ? part.source : 'base';
}

function renderPaintMode(ctx) {
  // PARTE 5.1: personagem montado ESMAECIDO (~0.35) como contexto de TODAS as
  // imagens; por cima, a imagem-fonte da part ativa em opacidade cheia (para
  // pintar); por cima, o overlay da máscara e o cursor. Fallback: sem parts,
  // só a imagem-fonte (comportamento antigo).
  const montaged = drawRestMontage(ctx, 0.35);

  const sourceId = paintSourceId();
  const img = studio.imageEls[sourceId];
  if (img) {
    ctx.drawImage(img, 0, 0);
  } else if (!montaged) {
    ctx.save();
    ctx.fillStyle = '#9a9ab4';
    ctx.font = `${16 / view.scale}px sans-serif`;
    ctx.fillText('Imagem indisponível', 20, 40);
    ctx.restore();
  }
  const parts = studio.rig.parts.filter((p) => p.source === sourceId);
  painter.drawOverlays(ctx, parts, studio.selection.part);
  if (pointerWorld && studio.selection.part) {
    painter.drawCursor(ctx, pointerWorld.x, pointerWorld.y, view.scale);
  }
}

function boneDisplayGeom(bone) {
  // aplica o override do arrasto em andamento (modo Bones)
  let { x, y, length, angle } = bone;
  if (drag && drag.kind === 'bone-joint' && drag.bone === bone.name) {
    if (drag.x !== undefined) { x = drag.x; y = drag.y; }
    if (drag.length !== undefined) { length = drag.length; angle = drag.angle; }
  }
  const rad = (angle || 0) / DEG;
  return { x, y, ex: x + Math.cos(rad) * (length || 0), ey: y + Math.sin(rad) * (length || 0) };
}

function renderBonesMode(ctx) {
  // PARTE 5.1: no Rigging, compõe o PERSONAGEM MONTADO (todas as parts em
  // descanso, respeitando hidden) a ~0.9 de alpha; o esqueleto vem por cima.
  // Fallback seguro: imagem única a 0.85 enquanto não há parts recortadas.
  if (!drawRestMontage(ctx, 0.9)) {
    const img = studio.imageEls[paintSourceId()] || studio.imageEls.base;
    if (img) {
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.drawImage(img, 0, 0);
      ctx.restore();
    }
  }

  ctx.save();
  const byName = new Map(studio.rig.bones.map((b) => [b.name, b]));
  // Conectores pai->filho: quando a base de um bone não coincide com a ponta
  // do pai (braços no ombro, coxas no quadril), desenha o "elo" que liga a
  // cadeia — assim o esqueleto lê como uma estrutura conectada, não solta.
  ctx.lineWidth = 2 / view.scale;
  ctx.strokeStyle = 'rgba(139, 92, 246, 0.55)';
  for (const bone of studio.rig.bones) {
    if (!bone.parent) continue;
    const parent = byName.get(bone.parent);
    if (!parent) continue;
    const g = boneDisplayGeom(bone);
    const pg = boneDisplayGeom(parent);
    if (Math.hypot(g.x - pg.ex, g.y - pg.ey) <= 0.5) continue; // já conectado
    ctx.beginPath();
    ctx.moveTo(pg.ex, pg.ey);
    ctx.lineTo(g.x, g.y);
    ctx.stroke();
  }
  for (const bone of studio.rig.bones) {
    const g = boneDisplayGeom(bone);
    const selected = studio.selection.bone === bone.name;
    ctx.lineWidth = (selected ? 3 : 2) / view.scale;
    ctx.strokeStyle = selected ? '#a78bfa' : 'rgba(233, 233, 244, 0.75)';
    ctx.beginPath();
    ctx.moveTo(g.x, g.y);
    ctx.lineTo(g.ex, g.ey);
    ctx.stroke();
  }
  const starts = studio.rig.bones.map((b) => boneDisplayGeom(b));
  for (const bone of studio.rig.bones) {
    const g = boneDisplayGeom(bone);
    const selected = studio.selection.bone === bone.name;
    // junta inicial (círculo) — a "bolinha" compartilhada entre pai e filhos
    ctx.fillStyle = selected ? '#8b5cf6' : '#e9e9f4';
    ctx.strokeStyle = '#14141f';
    ctx.lineWidth = 1.5 / view.scale;
    ctx.beginPath();
    ctx.arc(g.x, g.y, 6 / view.scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // ponta: só vira quadrado se for uma EXTREMIDADE livre. Se outro bone começa
    // perto desta ponta, a bolinha dele já marca a junta (nada de quadrado
    // sobreposto). Tolerância generosa (10px) porque as juntas filhas podem cair
    // alguns pixels fora por causa do encaixe; bones de comprimento ~0 (pivôs,
    // como o root) nunca ganham quadrado.
    const isEnd = (bone.length || 0) > 1e-6 && !starts.some((p, i) =>
      studio.rig.bones[i].name !== bone.name
      && Math.hypot(p.x - g.ex, p.y - g.ey) <= 10);
    if (isEnd) {
      const r = 4 / view.scale;
      ctx.fillStyle = selected ? '#a78bfa' : 'rgba(233, 233, 244, 0.8)';
      ctx.fillRect(g.ex - r, g.ey - r, r * 2, r * 2);
    }
  }
  ctx.restore();

  if (drag && drag.kind === 'new-bone') {
    ctx.save();
    ctx.lineWidth = 2 / view.scale;
    ctx.strokeStyle = '#34d399';
    ctx.setLineDash([5 / view.scale, 4 / view.scale]);
    ctx.beginPath();
    ctx.moveTo(drag.x0, drag.y0);
    ctx.lineTo(drag.x1, drag.y1);
    ctx.stroke();
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* interação no canvas                                                  */
/* ------------------------------------------------------------------ */

function findBoneHandle(wx, wy) {
  if (!studio.rig) return null;
  const hitR = 12 / view.scale;
  let best = null;
  for (const bone of studio.rig.bones) {
    const rad = (bone.angle || 0) / DEG;
    const ex = bone.x + Math.cos(rad) * (bone.length || 0);
    const ey = bone.y + Math.sin(rad) * (bone.length || 0);
    const dStart = Math.hypot(wx - bone.x, wy - bone.y);
    const dEnd = Math.hypot(wx - ex, wy - ey);
    // início tem prioridade sobre a ponta na mesma distância
    if (dStart <= hitR && (!best || dStart < best.dist)) {
      best = { bone: bone.name, end: 'start', dist: dStart };
    }
    if (dEnd <= hitR && (!best || dEnd < best.dist - 1e-9)) {
      best = { bone: bone.name, end: 'end', dist: dEnd };
    }
  }
  return best;
}

function onPointerDown(e) {
  if (!studio.rig) return;
  const w = worldFromEvent(e);
  try {
    el.canvas.setPointerCapture(e.pointerId);
  } catch (err) {
    // ponteiro já liberado (touch cancelado / evento sintético) — segue sem captura
  }

  if (e.button === 1) { // pan com botão do meio, em qualquer modo
    e.preventDefault();
    drag = { kind: 'pan', sx: w.sx, sy: w.sy, tx0: view.tx, ty0: view.ty, pointerId: e.pointerId };
    return;
  }
  if (e.button !== 0) return;

  if (studio.mode === 'paint') {
    if (!studio.selection.part) {
      toast('Selecione uma part no painel direito para pintar.', 'error');
      return;
    }
    drag = { kind: 'paint', pointerId: e.pointerId };
    painter.begin(studio.selection.part, w.x, w.y);
    requestRender();
    return;
  }

  if (studio.mode === 'bones') {
    if (armNewBone) {
      drag = {
        kind: 'new-bone', pointerId: e.pointerId, x0: w.x, y0: w.y, x1: w.x, y1: w.y,
      };
      return;
    }
    const handle = findBoneHandle(w.x, w.y);
    if (handle) {
      const bone = studio.rig.bones.find((b) => b.name === handle.bone);
      studio.select(handle.bone, defaultPartOf(handle.bone) ? defaultPartOf(handle.bone).name : null);
      drag = {
        kind: 'bone-joint', pointerId: e.pointerId, bone: handle.bone, end: handle.end,
        startX: bone.x, startY: bone.y, moved: false,
      };
      return;
    }
    return;
  }

  // ---- modo Pose ----
  if (!studio.currentAnim) {
    const { visible } = studio.currentPose();
    const fk = computeFKSafe({}, { x: 0, y: 0 });
    const hit = hitTestPart(w.x, w.y, fk, visible);
    if (hit) studio.select(hit.bone, hit.name);
    else studio.select(null, null);
    toast('Crie ou selecione uma animação para gravar keyframes.', 'error');
    return;
  }

  const sampled = studio.currentPose();
  const fk = computeFKSafe(sampled.pose, sampled.root);
  const selBone = studio.selection.bone;
  const fkSel = selBone ? fk[selBone] : null;

  if (selBone && fkSel) {
    const distScreen = Math.hypot(w.x - fkSel.x, w.y - fkSel.y) * view.scale;
    if (distScreen > 16) {
      const cur = (sampled.pose && sampled.pose[selBone]) || {};
      drag = {
        kind: 'rotate-stretch',
        pointerId: e.pointerId,
        bone: selBone,
        stretch: e.shiftKey,
        pivot: { x: fkSel.x, y: fkSel.y },
        baseRot: Number(cur.rot) || 0,
        baseScale: Number(cur.scale) || 1,
        curRot: Number(cur.rot) || 0,
        curScale: Number(cur.scale) || 1,
        lastAngle: Math.atan2(w.y - fkSel.y, w.x - fkSel.x),
        startDist: Math.max(1e-3, Math.hypot(w.x - fkSel.x, w.y - fkSel.y)),
        accum: 0,
        moved: false,
        downWorld: { x: w.x, y: w.y },
        visible: sampled.visible,
        fk,
      };
      return;
    }
  }

  const hit = hitTestPart(w.x, w.y, fk, sampled.visible);
  if (!selBone && hit) {
    // arrastar dentro do corpo com nada selecionado move o root
    const base = rootToXY(sampled.root);
    drag = {
      kind: 'root',
      pointerId: e.pointerId,
      baseX: base.x,
      baseY: base.y,
      dx: 0,
      dy: 0,
      moved: false,
      downWorld: { x: w.x, y: w.y },
      hit,
    };
    return;
  }
  drag = {
    kind: 'click', pointerId: e.pointerId, downWorld: { x: w.x, y: w.y }, hit,
  };
}

function onPointerMove(e) {
  const w = worldFromEvent(e);
  pointerWorld = { x: w.x, y: w.y };
  if (studio.mode === 'paint') requestRender(); // cursor do pincel

  if (!drag || e.pointerId !== drag.pointerId) return;

  switch (drag.kind) {
    case 'pan': {
      view.tx = drag.tx0 + (w.sx - drag.sx);
      view.ty = drag.ty0 + (w.sy - drag.sy);
      notifyView();
      requestRender();
      return;
    }
    case 'paint': {
      painter.move(w.x, w.y);
      requestRender();
      return;
    }
    case 'rotate-stretch': {
      const dx = w.x - drag.pivot.x;
      const dy = w.y - drag.pivot.y;
      if (Math.hypot(w.x - drag.downWorld.x, w.y - drag.downWorld.y) * view.scale > 3) {
        drag.moved = true;
      }
      if (drag.stretch) {
        const dist = Math.max(1e-3, Math.hypot(dx, dy));
        drag.curScale = Math.min(4, Math.max(0.25, drag.baseScale * (dist / drag.startDist)));
      } else {
        const ang = Math.atan2(dy, dx);
        let diff = ang - drag.lastAngle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        drag.accum += diff;
        drag.lastAngle = ang;
        drag.curRot = Math.min(3600, Math.max(-3600, drag.baseRot + drag.accum * DEG));
      }
      requestRender();
      return;
    }
    case 'root': {
      drag.dx = w.x - drag.downWorld.x;
      drag.dy = w.y - drag.downWorld.y;
      if (Math.hypot(drag.dx, drag.dy) * view.scale > 3) drag.moved = true;
      requestRender();
      return;
    }
    case 'bone-joint': {
      const bone = studio.rig.bones.find((b) => b.name === drag.bone);
      if (!bone) return;
      drag.moved = true;
      if (drag.end === 'start') {
        drag.x = w.x;
        drag.y = w.y;
      } else {
        const dx = w.x - bone.x;
        const dy = w.y - bone.y;
        drag.length = Math.hypot(dx, dy);
        drag.angle = Math.atan2(dy, dx) * DEG;
      }
      requestRender();
      return;
    }
    case 'new-bone': {
      drag.x1 = w.x;
      drag.y1 = w.y;
      requestRender();
      return;
    }
    default:
  }
}

function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = drag;
  drag = null;

  switch (d.kind) {
    case 'pan':
      return;

    case 'paint': {
      painter.end();
      requestRender();
      return;
    }

    case 'rotate-stretch': {
      if (!d.moved) {
        // foi um clique: seleciona a part sob o cursor (ou deseleciona)
        const hit = hitTestPart(d.downWorld.x, d.downWorld.y, d.fk, d.visible);
        if (hit) studio.select(hit.bone, hit.name);
        else studio.select(null, null);
        requestRender();
        return;
      }
      const changed = d.stretch
        ? Math.abs(d.curScale - d.baseScale) > 1e-4
        : Math.abs(d.curRot - d.baseRot) > 1e-4;
      if (changed) {
        studio.applyAction({
          type: 'keyframe-set',
          bone: d.bone,
          f: studio.frame,
          rot: d.stretch ? d.baseRot : d.curRot,
          scale: d.stretch ? d.curScale : d.baseScale,
        });
      }
      requestRender();
      return;
    }

    case 'root': {
      if (!d.moved) {
        if (d.hit) studio.select(d.hit.bone, d.hit.name);
        requestRender();
        return;
      }
      studio.applyAction({
        type: 'root-key', f: studio.frame, x: d.baseX + d.dx, y: d.baseY + d.dy,
      });
      requestRender();
      return;
    }

    case 'click': {
      if (d.hit) studio.select(d.hit.bone, d.hit.name);
      else studio.select(null, null);
      requestRender();
      return;
    }

    case 'bone-joint': {
      if (!d.moved) { requestRender(); return; }
      if (d.end === 'start' && d.x !== undefined) {
        studio.applyAction({ type: 'bone-move', name: d.bone, x: d.x, y: d.y });
      } else if (d.end === 'end' && d.length !== undefined) {
        studio.applyAction({
          type: 'bone-move', name: d.bone, length: d.length, angle: d.angle,
        });
      }
      requestRender();
      return;
    }

    case 'new-bone': {
      const len = Math.hypot(d.x1 - d.x0, d.y1 - d.y0);
      const angle = len > 4 ? Math.atan2(d.y1 - d.y0, d.x1 - d.x0) * DEG : 0;
      const parent = studio.selection.bone;
      const action = {
        type: 'bone-add',
        bone: {
          name: 'bone', parent, x: d.x0, y: d.y0, length: len > 8 ? len : 40, angle,
        },
      };
      if (studio.applyAction(action)) {
        studio.select(action.bone.name, null);
        toast(`Bone "${action.bone.name}" criado.`, 'success');
      }
      setArmNewBone(false);
      requestRender();
      return;
    }
    default:
  }
}

function onWheel(e) {
  e.preventDefault();
  const rect = el.canvas.getBoundingClientRect();
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
  zoomAt(e.clientX - rect.left, e.clientY - rect.top, factor);
}

/* ------------------------------------------------------------------ */
/* arrastar imagem -> canvas = criar asset (PARTE 7.1)                  */
/* ------------------------------------------------------------------ */

/** O arrasto carrega uma imagem? (card da coleção ou arquivo do SO) */
function dropHasImage(e) {
  const dt = e.dataTransfer;
  if (!dt) return false;
  const types = dt.types ? Array.from(dt.types) : [];
  return types.includes(IMAGE_DND_TYPE) || types.includes('Files');
}

function setCanvasDropActive(on) {
  if (el.canvasWrap) el.canvasWrap.classList.toggle('drop-active', Boolean(on));
}

function onCanvasDragOver(e) {
  if (!studio.rig || !dropHasImage(e)) return;
  e.preventDefault(); // habilita o drop
  try { e.dataTransfer.dropEffect = 'copy'; } catch (err) { /* ignora */ }
  setCanvasDropActive(true);
}

function onCanvasDragLeave(e) {
  // ignora a "saída" ao passar para um filho do wrap (ex.: a barra do pincel)
  if (e.relatedTarget && el.canvasWrap && el.canvasWrap.contains(e.relatedTarget)) return;
  setCanvasDropActive(false);
}

/** Cria o asset a partir de uma imagem já na coleção e foca Modelagem/pintura. */
function createAssetAndFocus(imageId, wx, wy) {
  let res;
  try {
    res = studio.createAssetFromImage(imageId, wx, wy);
  } catch (err) {
    toast(err.message);
    return;
  }
  if (!res) {
    toast('Não foi possível criar o asset a partir da imagem.');
    return;
  }
  pickedImage = imageId;
  // traz o usuário para Modelagem/pintura com o novo asset selecionado
  setArea('modelagem');
  studio.select(res.bone, res.part);
  toast(`Asset "${res.part}" criado. Salve para recortar a imagem "${imageId}".`, 'success');
  requestRender();
}

async function onCanvasDrop(e) {
  if (!studio.rig || !dropHasImage(e)) return;
  e.preventDefault();
  setCanvasDropActive(false);
  const w = worldFromEvent(e); // coords de mundo do ponto do drop
  const dt = e.dataTransfer;
  const customId = dt.getData(IMAGE_DND_TYPE) || '';
  const cardId = customId || dt.getData('text/plain') || '';
  const file = dt.files && dt.files[0];

  // 1) card da coleção (imagem já carregada) -> cria o asset direto
  if (cardId && studio.imageEls[cardId]) {
    createAssetAndFocus(cardId, w.x, w.y);
    return;
  }
  // 2) arquivo de imagem do SO -> upload e então cria o asset no ponto do drop
  if (file && /^image\//.test(file.type || '')) {
    let entry;
    try {
      entry = await studio.uploadImage(file, {
        name: file.name ? file.name.replace(/\.[^.]+$/, '') : '',
        removeBg: true,
      });
    } catch (err) {
      toast(err.message);
      return;
    }
    createAssetAndFocus(entry.id, w.x, w.y);
    return;
  }
  // 3) arquivo que não é imagem -> feedback claro em vez de silêncio
  if (file) {
    toast('Solte um arquivo de imagem.');
    return;
  }
  if (customId) toast(`Imagem "${customId}" indisponível para criar o asset.`);
}

function setArmNewBone(on) {
  armNewBone = on;
  if (on) studio.setMode('bones');
  if (el.btnNewBone) el.btnNewBone.classList.toggle('armed', on);
  updateCanvasCursor();
}

function updateCanvasCursor() {
  if (!el.canvas) return;
  let cursor = 'default';
  if (studio.mode === 'paint') cursor = 'crosshair';
  else if (studio.mode === 'bones') cursor = armNewBone ? 'copy' : 'crosshair';
  else cursor = 'grab';
  el.canvas.style.cursor = cursor;
}

/* ------------------------------------------------------------------ */
/* topbar                                                               */
/* ------------------------------------------------------------------ */

function buildTopbar() {
  const bar = document.getElementById('studio-topbar');
  bar.replaceChildren();

  const left = document.createElement('div');
  left.className = 'studio-topbar-group';
  el.btnBack = button('◀ Voltar', 'btn btn-ghost btn-small', () => closeStudio());
  el.projectName = document.createElement('span');
  el.projectName.className = 'studio-project-name';
  left.append(el.btnBack, el.projectName);

  const animGroup = document.createElement('div');
  animGroup.className = 'studio-topbar-group studio-anim-only';
  const animLabel = document.createElement('span');
  animLabel.className = 'studio-topbar-label';
  animLabel.textContent = 'Animação';
  el.animSelect = document.createElement('select');
  el.animSelect.className = 'studio-anim-select';
  el.animSelect.setAttribute('aria-label', 'Animação atual');
  el.animSelect.addEventListener('change', async () => {
    const id = el.animSelect.value;
    if (!id || id === studio.currentAnimId) return;
    try {
      await studio.loadAnim(id);
    } catch (err) {
      toast(err.message);
      updateTopbar();
    }
  });
  el.btnNewAnim = button('+', 'btn btn-outline btn-small', async () => {
    const name = window.prompt('Nome da nova animação:', 'nova-animacao');
    if (!name) return;
    try {
      await studio.createAnim(name);
      toast(`Animação "${slugify(name)}" criada.`, 'success');
    } catch (err) {
      toast(err.message);
    }
  }, 'Criar nova animação');
  animGroup.append(animLabel, el.animSelect, el.btnNewAnim);

  const playGroup = document.createElement('div');
  playGroup.className = 'studio-topbar-group studio-anim-only';
  el.btnPlay = button('▶', 'btn btn-small studio-btn-play', () => {
    studio.setPlaying(!studio.playing);
  }, 'Reproduzir / pausar (espaço)');
  el.frameLabel = document.createElement('span');
  el.frameLabel.className = 'studio-frame-label';
  const fpsLabel = document.createElement('label');
  fpsLabel.className = 'studio-field-inline';
  const fpsText = document.createElement('span');
  fpsText.textContent = 'FPS';
  el.fpsInput = document.createElement('input');
  el.fpsInput.type = 'number';
  el.fpsInput.min = '1';
  el.fpsInput.max = '30';
  el.fpsInput.step = '1';
  el.fpsInput.addEventListener('change', () => {
    studio.applyAction({ type: 'anim-props', fps: parseInt(el.fpsInput.value, 10) });
    updateTopbar();
  });
  fpsLabel.append(fpsText, el.fpsInput);
  const lenLabel = document.createElement('label');
  lenLabel.className = 'studio-field-inline';
  const lenText = document.createElement('span');
  lenText.textContent = 'Frames';
  el.lengthInput = document.createElement('input');
  el.lengthInput.type = 'number';
  el.lengthInput.min = '1';
  el.lengthInput.max = '64';
  el.lengthInput.step = '1';
  el.lengthInput.addEventListener('change', () => {
    studio.applyAction({ type: 'anim-props', length: parseInt(el.lengthInput.value, 10) });
    updateTopbar();
  });
  lenLabel.append(lenText, el.lengthInput);
  playGroup.append(el.btnPlay, el.frameLabel, fpsLabel, lenLabel);

  // A antiga toolbar de modos (Pose/Pintar/Bones) foi REMOVIDA: o modo agora é
  // derivado da ÁREA ativa (Modelagem->paint, Rigging->bones, Animação->pose),
  // controlada pelas abas em #studio-workspace-tabs.

  const editGroup = document.createElement('div');
  editGroup.className = 'studio-topbar-group';
  el.btnUndo = button('↶', 'btn btn-small', () => studio.undo(), 'Desfazer (Ctrl+Z)');
  el.btnRedo = button('↷', 'btn btn-small', () => studio.redo(), 'Refazer (Ctrl+Y)');
  el.btnSave = button('Salvar', 'btn btn-primary btn-small studio-btn-save', saveAll,
    'Salvar rig e animação');
  el.btnExport = button('Exportar', 'btn btn-outline btn-small studio-anim-only', openExportModal,
    'Exportar spritesheet da animação');
  editGroup.append(el.btnUndo, el.btnRedo, el.btnSave, el.btnExport);

  el.zoomLabel = document.createElement('span');
  el.zoomLabel.className = 'studio-zoom-label';
  el.zoomLabel.title = 'Zoom (roda do mouse; arraste com o botão do meio para mover)';
  editGroup.appendChild(el.zoomLabel);

  bar.append(left, animGroup, playGroup, editGroup);
}

/* ------------------------------------------------------------------ */
/* abas de área (Modelagem · Rigging · Animação)                        */
/* ------------------------------------------------------------------ */

// modo interno derivado de cada área (state.mode continua existindo)
const AREA_MODE = { modelagem: 'paint', rigging: 'bones', animacao: 'pose' };
const AREA_KEY = 'spriteai:studio-area';
let currentArea = 'animacao';

function loadRememberedArea() {
  try {
    const a = sessionStorage.getItem(AREA_KEY);
    if (a && AREA_MODE[a]) return a;
  } catch (err) { /* sessionStorage indisponível — usa o padrão */ }
  return 'animacao';
}

function buildWorkspaceTabs() {
  const nav = document.getElementById('studio-workspace-tabs');
  if (!nav) return;
  nav.replaceChildren();
  el.wsTabs = {};
  const tabs = [
    ['modelagem', 'Modelagem', 'Recortar o personagem em partes (pintar máscaras)'],
    ['rigging', 'Rigging', 'Montar e ancorar o esqueleto na pose de descanso'],
    ['animacao', 'Animação', 'Mover o rig no tempo (keyframes, timeline)'],
  ];
  for (const [area, label, title] of tabs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'studio-ws-tab';
    b.textContent = label;
    b.title = title;
    b.dataset.area = area;
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => setArea(area));
    el.wsTabs[area] = b;
    nav.appendChild(b);
  }
}

/** Aplica visibilidade/estado da área ativa aos containers e abas. */
function applyAreaVisibility(area) {
  const section = el.section || document.getElementById('studio-section');
  if (section) {
    section.classList.remove('area-modelagem', 'area-rigging', 'area-animacao');
    section.classList.add(`area-${area}`);
  }
  const wraps = {
    modelagem: document.getElementById('ws-modelagem'),
    rigging: document.getElementById('ws-rigging'),
    animacao: document.getElementById('ws-animacao'),
  };
  for (const [name, node] of Object.entries(wraps)) {
    if (!node) continue;
    const active = name === area;
    node.hidden = !active;
    node.classList.toggle('active', active);
  }
  if (el.wsTabs) {
    for (const [name, btn] of Object.entries(el.wsTabs)) {
      const active = name === area;
      btn.classList.toggle('selected', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }
}

/**
 * Troca a ÁREA ativa do Estúdio (Modelagem/Rigging/Animação).
 * Preserva projeto/rig/animação carregados — só muda a UI visível e o modo do
 * canvas. state.mode é derivado da área. A escolha é lembrada por sessão.
 */
export function setArea(area, { remember = true } = {}) {
  if (!AREA_MODE[area]) return;
  currentArea = area;
  if (remember) {
    try { sessionStorage.setItem(AREA_KEY, area); } catch (err) { /* ignora */ }
  }
  applyAreaVisibility(area);
  // fora de Rigging não se cria bone; fora de Animação, para o playback
  if (area !== 'rigging') setArmNewBone(false);
  if (area !== 'animacao') studio.setPlaying(false);
  // o modo do canvas segue a área (troca handler de input + camadas desenhadas)
  studio.setMode(AREA_MODE[area]);
  updatePaintToolbar();
  updateCanvasCursor();
  resizeCanvas();
  requestRender();
}

async function saveAll() {
  el.btnSave.disabled = true;
  try {
    let saved = false;
    if (studio.dirty.rig) {
      await studio.saveRig();
      saved = true;
    }
    if (studio.dirty.anim) {
      await studio.saveAnim();
      saved = true;
    }
    toast(saved ? 'Alterações salvas.' : 'Nada para salvar.', 'success');
  } catch (err) {
    toast(err.message);
  } finally {
    el.btnSave.disabled = false;
    updateTopbar();
    requestRender();
  }
}

function updateTopbar() {
  if (!built) return;
  el.projectName.textContent = studio.project || '';

  // seletor de animações
  el.animSelect.replaceChildren();
  if (studio.animations.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'sem animações';
    el.animSelect.appendChild(opt);
    el.animSelect.disabled = true;
  } else {
    el.animSelect.disabled = false;
    for (const anim of studio.animations) {
      const opt = document.createElement('option');
      opt.value = anim.id;
      opt.textContent = anim.name;
      el.animSelect.appendChild(opt);
    }
    if (studio.currentAnimId) el.animSelect.value = studio.currentAnimId;
  }

  const hasAnim = Boolean(studio.currentAnim);
  el.btnPlay.disabled = !hasAnim;
  el.fpsInput.disabled = !hasAnim;
  el.lengthInput.disabled = !hasAnim;
  if (hasAnim) {
    el.fpsInput.value = String(studio.currentAnim.fps);
    el.lengthInput.value = String(studio.currentAnim.length);
    el.frameLabel.textContent = `${studio.frame + 1}/${studio.currentAnim.length}`;
  } else {
    el.fpsInput.value = '';
    el.lengthInput.value = '';
    el.frameLabel.textContent = '–';
  }
  el.btnPlay.textContent = studio.playing ? '⏸' : '▶';

  el.btnUndo.disabled = !studio.canUndo();
  el.btnRedo.disabled = !studio.canRedo();

  const dirty = studio.dirty.rig || studio.dirty.anim;
  el.btnSave.classList.toggle('dirty', dirty);
  el.btnSave.textContent = dirty ? 'Salvar •' : 'Salvar';
  updateZoomLabel();
}

/* ------------------------------------------------------------------ */
/* painel esquerdo — bones                                              */
/* ------------------------------------------------------------------ */

function buildBonesPanel() {
  const panel = document.getElementById('studio-bones');
  panel.replaceChildren();

  const title = document.createElement('h3');
  title.textContent = 'Bones';
  el.bonesTree = document.createElement('div');
  el.bonesTree.className = 'studio-bones-tree';
  // soltar num espaço vazio da árvore = tornar o bone uma raiz (sem pai)
  el.bonesTree.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  el.bonesTree.addEventListener('drop', (e) => {
    e.preventDefault();
    const dragged = e.dataTransfer.getData('text/plain');
    if (!dragged) return;
    if (studio.applyAction({ type: 'bone-move', name: dragged, parent: null })) renderBonesPanel();
  });

  el.btnHumanoid = button('Rig base humanoide', 'btn btn-primary studio-btn-humanoid', () => {
    if (studio.rig && studio.rig.bones.length > 0
      && !window.confirm('Substituir o rig atual pelo rig base humanoide?')) return;
    if (studio.seedHumanoidRig()) {
      toast('Rig humanoide criado. Arraste as juntas para ajustar o esqueleto e salve para recortar as parts.', 'success');
    }
  });

  const actions = document.createElement('div');
  actions.className = 'studio-bones-actions';
  el.btnNewBone = button('+ Novo bone', 'btn btn-outline btn-small', () => {
    setArmNewBone(!armNewBone);
    if (armNewBone) {
      toast('Clique (e arraste) no canvas para posicionar o novo bone.', 'success');
    }
  }, 'Cria um bone filho do selecionado com clique no canvas');
  el.btnRenameBone = button('Renomear', 'btn btn-small', () => {
    const name = studio.selection.bone;
    if (!name) return;
    const to = window.prompt(`Novo nome para o bone "${name}":`, name);
    if (!to || to === name) return;
    studio.applyAction({ type: 'bone-rename', name, to });
  });
  el.btnDeleteBone = button('Excluir', 'btn btn-small studio-btn-danger', () => {
    const name = studio.selection.bone;
    if (!name) return;
    if (!window.confirm(`Excluir o bone "${name}" e suas parts? Os filhos serão religados ao pai.`)) return;
    studio.applyAction({ type: 'bone-del', name });
  });
  actions.append(el.btnNewBone, el.btnRenameBone, el.btnDeleteBone);

  const reparentRow = document.createElement('label');
  reparentRow.className = 'studio-field-inline studio-reparent';
  const repText = document.createElement('span');
  repText.textContent = 'Pai';
  el.reparentSelect = document.createElement('select');
  el.reparentSelect.setAttribute('aria-label', 'Novo pai do bone selecionado');
  el.reparentSelect.addEventListener('change', () => {
    const name = studio.selection.bone;
    if (!name) return;
    const parent = el.reparentSelect.value === '' ? null : el.reparentSelect.value;
    const ok = studio.applyAction({ type: 'bone-move', name, parent });
    if (!ok) toast('Não é possível criar ciclos na hierarquia.');
    renderBonesPanel();
  });
  reparentRow.append(repText, el.reparentSelect);

  panel.append(title, el.btnHumanoid, el.bonesTree, actions, reparentRow);
}

function renderBonesPanel() {
  if (!built || !studio.rig) return;
  const bones = studio.rig.bones;
  const empty = bones.length === 0;
  el.btnHumanoid.classList.toggle('hidden', !empty);
  el.bonesTree.replaceChildren();

  if (empty) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Nenhum bone ainda. Comece pelo rig humanoide ou crie bones no canvas.';
    el.bonesTree.appendChild(hint);
  } else {
    const byParent = new Map();
    const names = new Set(bones.map((b) => b.name));
    for (const b of bones) {
      const key = (b.parent != null && names.has(b.parent)) ? b.parent : null;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(b);
    }
    const addRows = (parentKey, depth) => {
      for (const b of byParent.get(parentKey) || []) {
        const row = button(b.name, 'studio-bone-row', () => {
          const def = defaultPartOf(b.name);
          studio.select(b.name, def ? def.name : null);
        });
        row.style.paddingLeft = `${8 + depth * 14}px`;
        row.classList.toggle('selected', studio.selection.bone === b.name);
        // arrastar um bone sobre outro na árvore = torná-lo filho (hierarquia)
        row.draggable = true;
        row.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', b.name);
          e.dataTransfer.effectAllowed = 'move';
        });
        row.addEventListener('dragover', (e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          row.classList.add('drop-target');
        });
        row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          e.stopPropagation();
          row.classList.remove('drop-target');
          const dragged = e.dataTransfer.getData('text/plain');
          if (!dragged || dragged === b.name) return;
          const ok = studio.applyAction({ type: 'bone-move', name: dragged, parent: b.name });
          if (!ok) toast('Não é possível criar ciclos na hierarquia.');
          else renderBonesPanel();
        });
        const partCount = studio.rig.parts.filter((p) => p.bone === b.name).length;
        if (partCount > 0) {
          const tag = document.createElement('span');
          tag.className = 'studio-bone-count';
          tag.textContent = String(partCount);
          row.appendChild(tag);
        }
        el.bonesTree.appendChild(row);
        if (depth < 32) addRows(b.name, depth + 1);
      }
    };
    addRows(null, 0);
  }

  const sel = studio.selection.bone;
  el.btnRenameBone.disabled = !sel;
  el.btnDeleteBone.disabled = !sel;

  el.reparentSelect.replaceChildren();
  const optNone = document.createElement('option');
  optNone.value = '';
  optNone.textContent = '(raiz)';
  el.reparentSelect.appendChild(optNone);
  if (sel) {
    const selBone = bones.find((b) => b.name === sel);
    for (const b of bones) {
      if (b.name === sel || studio._isDescendant(b.name, sel)) continue;
      const opt = document.createElement('option');
      opt.value = b.name;
      opt.textContent = b.name;
      el.reparentSelect.appendChild(opt);
    }
    el.reparentSelect.value = selBone && selBone.parent != null ? selBone.parent : '';
    el.reparentSelect.disabled = false;
  } else {
    el.reparentSelect.disabled = true;
  }
}

/* ------------------------------------------------------------------ */
/* painel direito — imagens + parts                                     */
/* ------------------------------------------------------------------ */

function buildRightPanel() {
  // Painéis de Modelagem (coleção de imagens + parts + pincel). Vivem na área
  // Modelagem (#ws-modelagem); a lista de animações (anim-io) fica em
  // #studio-right, dentro da área Animação.
  const panel = document.getElementById('ws-modelagem');
  panel.replaceChildren();

  const imgTitle = document.createElement('h3');
  imgTitle.textContent = 'Imagens';
  el.imagesList = document.createElement('div');
  el.imagesList.className = 'studio-images-list';

  const uploadBox = document.createElement('div');
  uploadBox.className = 'studio-upload-box';
  el.imageFile = document.createElement('input');
  el.imageFile.type = 'file';
  el.imageFile.accept = 'image/*';
  el.imageFile.hidden = true;
  const checkRow = document.createElement('div');
  checkRow.className = 'studio-upload-checks';
  const makeCheck = (label, checked) => {
    const lab = document.createElement('label');
    lab.className = 'check studio-check-small';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    const span = document.createElement('span');
    span.textContent = label;
    lab.append(input, span);
    checkRow.appendChild(lab);
    return input;
  };
  el.upFlipX = makeCheck('Espelhar X', false);
  el.upFlipY = makeCheck('Espelhar Y', false);
  el.upRemoveBg = makeCheck('Remover fundo', true);
  el.btnUpload = button('+ Adicionar imagem', 'btn btn-outline btn-small', () => el.imageFile.click());
  el.imageFile.addEventListener('change', async () => {
    const file = el.imageFile.files && el.imageFile.files[0];
    el.imageFile.value = '';
    if (!file) return;
    const name = window.prompt('Nome da imagem (ex.: costas, ataque):', '');
    if (name === null) return;
    el.btnUpload.disabled = true;
    el.btnUpload.textContent = 'Enviando…';
    try {
      const entry = await studio.uploadImage(file, {
        name,
        removeBg: el.upRemoveBg.checked,
        flipX: el.upFlipX.checked,
        flipY: el.upFlipY.checked,
      });
      pickedImage = entry.id;
      toast(`Imagem "${entry.id}" adicionada.`, 'success');
    } catch (err) {
      toast(err.message);
    } finally {
      el.btnUpload.disabled = false;
      el.btnUpload.textContent = '+ Adicionar imagem';
      renderImagesPanel();
    }
  });
  uploadBox.append(checkRow, el.btnUpload, el.imageFile);

  const paintBonesTitle = document.createElement('h3');
  paintBonesTitle.textContent = 'Bones — selecione para pintar';
  el.paintBonesList = document.createElement('div');
  el.paintBonesList.className = 'studio-bones-tree studio-paint-bones';

  const partsTitle = document.createElement('h3');
  partsTitle.textContent = 'Parts do bone';
  el.partsList = document.createElement('div');
  el.partsList.className = 'studio-parts-list';

  // Painel "Camadas" (PARTE 5.3): TODAS as parts como camadas com z editável.
  const layersTitle = document.createElement('h3');
  layersTitle.textContent = 'Camadas';
  layersTitle.title = 'Todas as parts ordenadas por z (frente no topo). Arraste para reordenar.';
  el.layersHint = document.createElement('p');
  el.layersHint.className = 'hint studio-layers-hint';
  el.layersHint.textContent = 'Arraste para reordenar (frente no topo); 👁 oculta a camada.';
  el.layersList = document.createElement('div');
  el.layersList.className = 'studio-layers-list';
  // soltar no espaço vazio (após a última linha) = enviar a camada para o fundo
  el.layersList.addEventListener('dragover', (e) => {
    if (!layerDragName) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  el.layersList.addEventListener('drop', (e) => {
    if (!layerDragName) return;
    // só trata o drop "no vazio" (linhas têm seu próprio handler que para a propagação)
    e.preventDefault();
    const dragged = layerDragName;
    clearLayerDropMarkers();
    reorderToEnd(dragged);
  });
  el.btnNewPart = button('+ Nova part', 'btn btn-outline btn-small', () => {
    const bone = studio.selection.bone;
    if (!bone) {
      toast('Selecione um bone para criar uma part.');
      return;
    }
    const name = window.prompt('Nome da nova part:', `${bone}-variante`);
    if (!name) return;
    const action = {
      type: 'part-add',
      part: { name, bone, source: pickedImage || 'base' },
    };
    if (studio.applyAction(action)) {
      studio.select(bone, action.part.name);
      studio.setMode('paint');
      toast(`Part "${action.part.name}" criada — pinte a máscara sobre a imagem "${action.part.source}".`, 'success');
    }
  });

  // Modelagem: selecionar e pintar bones existentes — sem criar novos aqui
  // (a criação de bones/parts fica na aba Rigging). btnNewPart continua criado
  // acima só para renderPartsPanel referenciá-lo, mas não é anexado.
  panel.append(imgTitle, el.imagesList, uploadBox, paintBonesTitle, el.paintBonesList,
    partsTitle, el.partsList, layersTitle, el.layersHint, el.layersList);
}

function renderImagesPanel() {
  if (!built) return;
  el.imagesList.replaceChildren();
  for (const im of studio.images) {
    const wrap = document.createElement('div');
    wrap.className = 'studio-image-card-wrap';

    const card = button('', 'studio-image-card', () => {
      pickedImage = im.id;
      renderImagesPanel();
    });
    card.classList.toggle('selected', pickedImage === im.id);
    card.title = 'Arraste para o canvas para criar um asset';
    // PARTE 7.1: o card é arrastável — soltar no #studio-canvas cria o asset.
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(IMAGE_DND_TYPE, im.id);
      e.dataTransfer.setData('text/plain', im.id);
      e.dataTransfer.effectAllowed = 'copy';
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));

    const imgEl = studio.imageEls[im.id];
    if (imgEl) {
      const thumb = imgEl.cloneNode();
      thumb.className = 'studio-image-thumb';
      thumb.alt = `Imagem ${im.id}`;
      thumb.draggable = false; // o arrasto é do card, não da <img> nativa
      card.appendChild(thumb);
    }
    const label = document.createElement('span');
    label.textContent = im.id;
    card.appendChild(label);
    wrap.appendChild(card);

    // PARTE 7.2: botão × em todas as imagens menos a base (imagem primária).
    if (im.id !== 'base') {
      const del = button('×', 'studio-image-del', (e) => {
        if (e) e.stopPropagation();
        deleteImage(im.id);
      }, `Excluir imagem "${im.id}"`);
      del.draggable = false;
      wrap.appendChild(del);
    }

    el.imagesList.appendChild(wrap);
  }
}

/**
 * PARTE 7.2 — confirma e exclui uma imagem da coleção (menos a base). Conta as
 * parts com source==id, chama o DELETE, e ao sucesso o store recarrega
 * imagens+rig e emite "change" (os painéis re-renderizam). Se a imagem era a
 * pickedImage, volta para "base".
 */
async function deleteImage(id) {
  if (id === 'base') return;
  const count = studio.rig
    ? studio.rig.parts.filter((p) => p.source === id).length : 0;
  if (!window.confirm(`Excluir a imagem "${id}" e as ${count} partes que a usam?`)) return;
  // PARTE 7.2: a exclusão recarrega o rig autoritativo do servidor e purga a
  // pilha de undo de rig — edições de bones/parts não salvas se perderiam sem
  // aviso e sem como desfazer (máscaras pintadas em parts sobreviventes são
  // preservadas, então não avisamos por elas). Deixa o usuário salvar antes.
  if (studio.hasUnsavedRigEdits()
    && !window.confirm(
      'Há edições de bones/parts não salvas que serão descartadas ao excluir a '
      + 'imagem (não dá para desfazer). Continuar?',
    )) {
    return;
  }
  try {
    await studio.deleteImage(id);
  } catch (err) {
    toast(err.message);
    return;
  }
  if (pickedImage === id) pickedImage = 'base';
  toast(`Imagem "${id}" excluída.`, 'success');
  renderImagesPanel();
}

function renderPartsPanel() {
  if (!built || !studio.rig) return;
  el.partsList.replaceChildren();
  const bone = studio.selection.bone;
  if (!bone) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Selecione um bone para ver as variantes de part.';
    el.partsList.appendChild(hint);
    el.btnNewPart.disabled = true;
    return;
  }
  el.btnNewPart.disabled = false;
  const parts = studio.rig.parts.filter((p) => p.bone === bone);
  if (parts.length === 0) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Este bone ainda não tem parts. Crie uma e pinte a máscara.';
    el.partsList.appendChild(hint);
  }
  for (const part of parts) {
    const row = document.createElement('div');
    row.className = 'studio-part-row';
    row.classList.toggle('selected', studio.selection.part === part.name);

    const chip = document.createElement('span');
    chip.className = 'studio-part-chip';
    chip.style.background = partColor(studio.rig.parts.indexOf(part));

    const pick = button(part.name, 'studio-part-name', () => {
      studio.select(bone, part.name);
    });
    const srcTag = document.createElement('span');
    srcTag.className = 'studio-part-src';
    srcTag.textContent = part.source;

    const btnDefault = button(part.default ? '★' : '☆', 'btn btn-ghost btn-small', () => {
      if (!part.default) studio.applyAction({ type: 'part-default', name: part.name });
    }, part.default ? 'Variante padrão' : 'Tornar variante padrão');
    const btnDel = button('×', 'btn btn-ghost btn-small studio-btn-danger', () => {
      if (!window.confirm(`Excluir a part "${part.name}"?`)) return;
      studio.applyAction({ type: 'part-del', name: part.name });
    }, 'Excluir part');

    row.append(chip, pick, srcTag, btnDefault, btnDel);
    el.partsList.appendChild(row);
  }
}

/* ------------------------------------------------------------------ */
/* painel "Camadas" (PARTE 5.3) — z editável por arrasto + visibilidade  */
/* ------------------------------------------------------------------ */

/** Parts ordenadas FRENTE -> FUNDO (z desc; desempate estável pela ordem do
 *  rig, do mais-frente ao menos): espelha a ordem real de desenho de drawPose
 *  (z asc + index asc => frontmost = maior z, maior index). */
function currentDisplayOrder() {
  if (!studio.rig) return [];
  return studio.rig.parts
    .map((part, index) => ({ part, index }))
    .sort((a, b) => (b.part.z - a.part.z) || (b.index - a.index))
    .map((e) => e.part);
}

/** Despacha uma reordenação atômica (parts-reorder) a partir de uma lista em
 *  ordem de EXIBIÇÃO (frente->fundo). O contrato pede z densos 0..N-1: o
 *  índice 0 (fundo) recebe z 0, então a ordem ascendente = reverso da exibição. */
function dispatchReorderFromDisplay(displayList) {
  const order = displayList.map((p) => p.name).reverse();
  // Não sujar o rig nem empilhar undo se a ordem não mudou (ex.: soltar no
  // mesmo lugar).
  const current = currentDisplayOrder().map((p) => p.name).reverse();
  if (order.length === current.length && order.every((n, i) => n === current[i])) return;
  studio.applyAction({ type: 'parts-reorder', order });
}

/** Move uma camada para frente (delta -1, sobe na lista) ou para trás
 *  (delta +1) — atalho acessível ▲/▼; usa parts-reorder (uma entrada de undo). */
function moveLayer(partName, delta) {
  const list = currentDisplayOrder();
  const i = list.findIndex((p) => p.name === partName);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  const tmp = list[i];
  list[i] = list[j];
  list[j] = tmp;
  dispatchReorderFromDisplay(list);
}

/** Reordena por ARRASTO: insere `draggedName` antes/depois de `targetName`. */
function reorderByDrop(draggedName, targetName, before) {
  if (!draggedName || draggedName === targetName) return;
  const list = currentDisplayOrder();
  const from = list.findIndex((p) => p.name === draggedName);
  if (from < 0) return;
  const [moved] = list.splice(from, 1);
  let ti = list.findIndex((p) => p.name === targetName);
  if (ti < 0) return;
  if (!before) ti += 1;
  list.splice(ti, 0, moved);
  dispatchReorderFromDisplay(list);
}

/** Solta no espaço vazio da lista = enviar a camada para o FUNDO. */
function reorderToEnd(draggedName) {
  const list = currentDisplayOrder();
  const from = list.findIndex((p) => p.name === draggedName);
  if (from < 0) return;
  const [moved] = list.splice(from, 1);
  list.push(moved); // último da exibição = fundo
  dispatchReorderFromDisplay(list);
}

function clearLayerDropMarkers() {
  if (!el.layersList) return;
  el.layersList.querySelectorAll('.drop-before, .drop-after')
    .forEach((n) => n.classList.remove('drop-before', 'drop-after'));
}

function renderLayersPanel() {
  if (!built || !studio.rig || !el.layersList) return;
  el.layersList.replaceChildren();
  const list = currentDisplayOrder();
  el.layersHint.classList.toggle('hidden', list.length === 0);
  if (list.length === 0) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Sem camadas ainda. Selecione um bone e pinte a máscara para criar parts.';
    el.layersList.appendChild(hint);
    return;
  }

  list.forEach((part, displayIdx) => {
    const rigIndex = studio.rig.parts.indexOf(part);
    const row = document.createElement('div');
    row.className = 'studio-layer-row';
    row.classList.toggle('selected', studio.selection.part === part.name);
    row.classList.toggle('layer-hidden', Boolean(part.hidden));
    row.dataset.part = part.name;
    row.draggable = true;

    row.addEventListener('dragstart', (e) => {
      layerDragName = part.name;
      e.dataTransfer.setData('text/plain', part.name);
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      layerDragName = null;
      row.classList.remove('dragging');
      clearLayerDropMarkers();
    });
    row.addEventListener('dragover', (e) => {
      if (!layerDragName || layerDragName === part.name) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const rect = row.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      clearLayerDropMarkers();
      row.classList.add(before ? 'drop-before' : 'drop-after');
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drop-before', 'drop-after');
    });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dragged = layerDragName || e.dataTransfer.getData('text/plain');
      const rect = row.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      clearLayerDropMarkers();
      reorderByDrop(dragged, part.name, before);
    });

    const grip = document.createElement('span');
    grip.className = 'studio-layer-grip';
    grip.textContent = '⠿';
    grip.title = 'Arraste para reordenar';

    const chip = document.createElement('span');
    chip.className = 'studio-layer-chip';
    chip.style.background = partColor(rigIndex);

    const info = document.createElement('button');
    info.type = 'button';
    info.className = 'studio-layer-info';
    const nm = document.createElement('span');
    nm.className = 'studio-layer-name';
    nm.textContent = part.name;
    const meta = document.createElement('span');
    meta.className = 'studio-layer-meta';
    meta.textContent = `${part.bone} · ${part.source}`;
    info.append(nm, meta);
    info.title = `Selecionar e pintar "${part.name}"`;
    info.addEventListener('click', () => {
      studio.select(part.bone, part.name);
      studio.setMode('paint');
    });

    const zTag = document.createElement('span');
    zTag.className = 'studio-layer-z';
    zTag.textContent = `z${part.z}`;
    zTag.title = 'Ordem de desenho (z)';

    // ▲/▼ atalho acessível OPCIONAL (o arrasto é o caminho principal)
    const up = button('▲', 'btn btn-ghost btn-small studio-layer-move',
      () => moveLayer(part.name, -1), 'Trazer para frente');
    up.disabled = displayIdx === 0;
    const down = button('▼', 'btn btn-ghost btn-small studio-layer-move',
      () => moveLayer(part.name, 1), 'Enviar para trás');
    down.disabled = displayIdx === list.length - 1;

    // olho de visibilidade (PARTE 5.5)
    const eye = button('👁', `btn btn-ghost btn-small studio-layer-eye${part.hidden ? ' off' : ''}`,
      () => studio.applyAction({ type: 'part-visibility', name: part.name, hidden: !part.hidden }),
      part.hidden ? 'Camada oculta — clique para mostrar' : 'Camada visível — clique para ocultar');
    eye.dataset.hidden = part.hidden ? 'true' : 'false';
    eye.setAttribute('aria-label',
      part.hidden ? `Mostrar camada ${part.name}` : `Ocultar camada ${part.name}`);

    row.append(grip, chip, info, zTag, up, down, eye);
    el.layersList.appendChild(row);
  });
}

/**
 * Seletor de bones da área Modelagem: lista os bones existentes para escolher
 * qual pintar. NÃO cria bones nem parts — só seleciona (a criação fica na
 * aba Rigging). Selecionar um bone escolhe sua part padrão e ativa o pincel.
 */
function renderPaintBonesList() {
  if (!built || !studio.rig || !el.paintBonesList) return;
  el.paintBonesList.replaceChildren();
  const bones = studio.rig.bones;
  if (bones.length === 0) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Sem bones ainda. Monte o esqueleto na aba Rigging.';
    el.paintBonesList.appendChild(hint);
    return;
  }
  const names = new Set(bones.map((b) => b.name));
  const byParent = new Map();
  for (const b of bones) {
    const key = (b.parent != null && names.has(b.parent)) ? b.parent : null;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(b);
  }
  const addRows = (parentKey, depth) => {
    for (const b of byParent.get(parentKey) || []) {
      const row = button(b.name, 'studio-bone-row', () => selectBoneForPaint(b.name));
      row.style.paddingLeft = `${8 + depth * 14}px`;
      row.classList.toggle('selected', studio.selection.bone === b.name);
      const partCount = studio.rig.parts.filter((p) => p.bone === b.name).length;
      if (partCount > 0) {
        const tag = document.createElement('span');
        tag.className = 'studio-bone-count';
        tag.textContent = String(partCount);
        row.appendChild(tag);
      }
      el.paintBonesList.appendChild(row);
      if (depth < 32) addRows(b.name, depth + 1);
    }
  };
  addRows(null, 0);
}

function selectBoneForPaint(boneName) {
  const parts = studio.rig.parts.filter((p) => p.bone === boneName);
  if (parts.length) {
    const def = parts.find((p) => p.default) || parts[0];
    studio.select(boneName, def.name);
  } else {
    // Bone ainda sem part: cria uma part padrão (transparente) para poder pintar.
    // O usuário só seleciona e pinta — não precisa "criar" manualmente.
    const taken = new Set(studio.rig.parts.map((p) => p.name));
    let name = boneName;
    let i = 1;
    while (taken.has(name)) { name = `${boneName}-${i++}`; }
    const action = { type: 'part-add', part: { name, bone: boneName, source: pickedImage || 'base' } };
    if (studio.applyAction(action)) studio.select(boneName, name);
    else studio.select(boneName, null);
  }
  if (studio.mode !== 'paint') studio.setMode('paint');
}

/* ------------------------------------------------------------------ */
/* barra do pincel (modo Pintar)                                        */
/* ------------------------------------------------------------------ */

function buildPaintToolbar() {
  const bar = document.createElement('div');
  bar.className = 'studio-paint-toolbar hidden';
  el.paintToolbar = bar;

  el.btnBrush = button('Pincel', 'btn btn-small selected', () => {
    painter.setTool('brush');
    updatePaintToolbar();
  }, 'Pincel (B)');
  el.btnEraser = button('Borracha', 'btn btn-small', () => {
    painter.setTool('eraser');
    updatePaintToolbar();
  }, 'Borracha (E)');

  const sizeWrap = document.createElement('label');
  sizeWrap.className = 'studio-brush-size';
  const sizeText = document.createElement('span');
  sizeText.textContent = 'Tamanho';
  el.brushSlider = document.createElement('input');
  el.brushSlider.type = 'range';
  el.brushSlider.min = String(BRUSH_MIN);
  el.brushSlider.max = String(BRUSH_MAX);
  el.brushSlider.step = '1';
  el.brushSlider.value = String(painter.brushSize);
  el.brushSlider.setAttribute('aria-label', 'Tamanho do pincel');
  el.brushSlider.addEventListener('input', () => {
    painter.setBrushSize(Number(el.brushSlider.value));
    updatePaintToolbar();
    requestRender();
  });
  el.brushValue = document.createElement('span');
  el.brushValue.className = 'studio-brush-value';
  sizeWrap.append(sizeText, el.brushSlider, el.brushValue);

  el.paintPartChip = document.createElement('span');
  el.paintPartChip.className = 'studio-paint-part';

  const hint = document.createElement('span');
  hint.className = 'hint';
  hint.textContent = 'Atalhos: [ e ] mudam o tamanho';

  bar.append(el.btnBrush, el.btnEraser, sizeWrap, el.paintPartChip, hint);
  el.canvasWrap.appendChild(bar);
}

function updatePaintToolbar() {
  if (!built) return;
  el.paintToolbar.classList.toggle('hidden', studio.mode !== 'paint');
  el.btnBrush.classList.toggle('selected', painter.tool === 'brush');
  el.btnEraser.classList.toggle('selected', painter.tool === 'eraser');
  el.brushSlider.value = String(painter.brushSize);
  el.brushValue.textContent = `${painter.brushSize}px`;
  const partName = studio.selection.part;
  if (partName && studio.rig) {
    const idx = studio.rig.parts.findIndex((p) => p.name === partName);
    el.paintPartChip.textContent = partName;
    el.paintPartChip.style.borderColor = partColor(idx);
    el.paintPartChip.classList.remove('hidden');
  } else {
    el.paintPartChip.textContent = 'nenhuma part selecionada';
    el.paintPartChip.style.borderColor = 'transparent';
  }
}

/* ------------------------------------------------------------------ */
/* módulos da frente B (timeline / anim-io)                             */
/* ------------------------------------------------------------------ */

async function loadCompanions() {
  if (companionsLoaded) return;
  companionsLoaded = true;
  try {
    timelineModule = await import('./timeline.js');
    const init = timelineModule.init || timelineModule.initTimeline
      || timelineModule.mount || timelineModule.default;
    if (typeof init === 'function') init(studio);
  } catch (err) {
    console.warn('timeline.js indisponível:', err);
    timelineModule = null;
  }
  try {
    animIoModule = await import('./anim-io.js');
    const init = animIoModule.init || animIoModule.initAnimIO
      || animIoModule.mount || animIoModule.default;
    if (typeof init === 'function') init(studio);
  } catch (err) {
    console.warn('anim-io.js indisponível:', err);
    animIoModule = null;
  }
}

function openExportModal() {
  const m = animIoModule;
  const fn = m && (m.openExportModal || m.showExportModal || m.openExport);
  if (typeof fn === 'function') {
    fn(studio);
    return;
  }
  // fallback: evento no container do contrato (a frente B pode escutar)
  const modal = document.getElementById('studio-export-modal');
  const ev = new CustomEvent('studio-export-open', {
    bubbles: true,
    detail: { project: studio.project, anim: studio.currentAnimId },
  });
  (modal || document).dispatchEvent(ev);
  if (!m) toast('Módulo de exportação ainda não está disponível.');
}

/* ------------------------------------------------------------------ */
/* teclado                                                              */
/* ------------------------------------------------------------------ */

function onKeyDown(e) {
  const section = document.getElementById('studio-section');
  if (!section || section.classList.contains('hidden')) return;
  if (isTyping(e.target)) return;

  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === 'z') {
      e.preventDefault();
      if (e.shiftKey) studio.redo();
      else studio.undo();
      return;
    }
    if (key === 'y') {
      e.preventDefault();
      studio.redo();
      return;
    }
  }
  if (e.key === '[') {
    painter.adjustBrush(1 / 1.25);
    updatePaintToolbar();
    requestRender();
    return;
  }
  if (e.key === ']') {
    painter.adjustBrush(1.25);
    updatePaintToolbar();
    requestRender();
    return;
  }
  if (studio.mode === 'paint' && (e.key === 'b' || e.key === 'B')) {
    painter.setTool('brush');
    updatePaintToolbar();
    return;
  }
  if (studio.mode === 'paint' && (e.key === 'e' || e.key === 'E')) {
    painter.setTool('eraser');
    updatePaintToolbar();
    return;
  }
  if (e.key === 'Escape') {
    if (armNewBone) setArmNewBone(false);
    else studio.select(null, null);
  }
}

/* ------------------------------------------------------------------ */
/* montagem / abertura                                                  */
/* ------------------------------------------------------------------ */

function buildOnce() {
  if (built) return;
  built = true;

  el.section = document.getElementById('studio-section');
  el.canvasWrap = document.getElementById('studio-canvas-wrap');
  el.canvas = document.getElementById('studio-canvas');

  currentArea = loadRememberedArea();
  buildTopbar();
  buildWorkspaceTabs();
  buildBonesPanel();
  buildRightPanel();
  buildPaintToolbar();

  el.canvas.addEventListener('pointerdown', onPointerDown);
  el.canvas.addEventListener('pointermove', onPointerMove);
  el.canvas.addEventListener('pointerup', onPointerUp);
  el.canvas.addEventListener('pointercancel', () => {
    if (drag && drag.kind === 'paint') painter.cancel();
    drag = null;
    requestRender();
  });
  el.canvas.addEventListener('wheel', onWheel, { passive: false });
  el.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('keydown', onKeyDown);

  // PARTE 7.1: soltar uma imagem (card da coleção ou arquivo) no canvas cria um
  // asset. Ouve no wrap (os eventos borbulham do canvas e da barra do pincel).
  el.canvasWrap.addEventListener('dragenter', onCanvasDragOver);
  el.canvasWrap.addEventListener('dragover', onCanvasDragOver);
  el.canvasWrap.addEventListener('dragleave', onCanvasDragLeave);
  el.canvasWrap.addEventListener('drop', onCanvasDrop);

  const ro = new ResizeObserver(() => resizeCanvas());
  ro.observe(el.canvasWrap);

  studio.on('open', () => {
    view.fitted = false;
    pickedImage = 'base';
    alphaCache.clear();
    painter.invalidateAll(); // máscaras tingidas do projeto anterior
    setArmNewBone(false);
    // studio.open() reseta mode para "pose"; reaplica a área lembrada para
    // manter Modelagem/Rigging/Animação consistentes ao reabrir/trocar projeto
    setArea(currentArea, { remember: false });
    resizeCanvas();
    fitView();
    updateTopbar();
    renderBonesPanel();
    renderImagesPanel();
    renderPartsPanel();
    renderLayersPanel();
    renderPaintBonesList();
    updatePaintToolbar();
    updateCanvasCursor();
    requestRender();
  });
  studio.on('change', () => {
    alphaCache.clear(); // imagens de part podem ter sido recarregadas
    updateTopbar();
    renderBonesPanel();
    renderImagesPanel();
    renderPartsPanel();
    renderLayersPanel();
    renderPaintBonesList();
    updatePaintToolbar();
    requestRender();
  });
  studio.on('selection', () => {
    renderBonesPanel();
    renderPartsPanel();
    renderLayersPanel();
    renderPaintBonesList();
    updatePaintToolbar();
    requestRender();
  });
  studio.on('mode', () => {
    updateTopbar();
    updatePaintToolbar();
    updateCanvasCursor();
    if (studio.mode !== 'bones') setArmNewBone(false);
    requestRender();
  });
  studio.on('frame', () => {
    updateTopbar();
    requestRender();
  });
  studio.on('playing', () => {
    updateTopbar();
  });
}

/** Abre o estúdio para um projeto (chamado pelo app.js). */
export async function openStudio(projectSlug) {
  buildOnce();
  document.body.classList.add('studio-open');
  el.section.classList.remove('hidden');
  setArea(currentArea, { remember: false }); // evita flash da área errada
  loadCompanions();
  try {
    await studio.open(projectSlug);
  } catch (err) {
    toast(err.message);
  }
  resizeCanvas();
}

/** Fecha o estúdio e devolve a página principal. */
export function closeStudio() {
  studio.setPlaying(false);
  if (el.section) el.section.classList.add('hidden');
  document.body.classList.remove('studio-open');
  window.dispatchEvent(new CustomEvent('studio-closed', {
    detail: { project: studio.project },
  }));
}
