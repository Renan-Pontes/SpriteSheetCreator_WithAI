/**
 * timeline.js — timeline do Estúdio: grade de frames por bone, keyframes
 * (losangos), playback com RAF + acumulador de fps, onion skin e edição de
 * fps/length.
 *
 * Montado em #studio-timeline (container criado pelo shell do Estúdio).
 * TODA mutação passa por studio.applyAction (nunca mutação direta do doc):
 *   keyframe-set  {bone, f, rot, scale}   keyframe-del {bone, f}
 *   keyframe-move {bone, f, to}
 *   root-key      {f, x, y}               root-key-del {f}
 *   swap-set      {bone, f, part}         swap-del {bone, f}
 *   anim-props    {fps?, length?}
 * Mover chaves de root/swap = set no destino + del na origem (duas actions,
 * dois passos de undo).
 *
 * Onion skin: desenha o frame anterior (30%) e o próximo (15%) num canvas
 * próprio inserido ANTES de #studio-canvas em #studio-canvas-wrap — fica
 * atrás da pose atual desenhada pelo controlador do canvas.
 *
 * Frame atual sempre sincronizado via studio.on('frame'); espaço dá
 * play/pause; Delete remove o keyframe selecionado.
 */

import { studio } from './state.js';
import { sampleAnimation, computeFK, drawPose } from './renderer.js';
import { showToast } from './anim-io.js';

const CELL_W = 22;        // px por frame (mesma medida no CSS via --tl-cell)
const FPS_MIN = 1;
const FPS_MAX = 30;
const LEN_MIN = 1;
const LEN_MAX = 64;
const DRAG_THRESHOLD = 4; // px antes de considerar arrasto

const T = {
  root: null,          // #studio-timeline
  bar: {},             // refs da barra (play, contador, fps, length, onion…)
  gridWrap: null,      // área rolável da grade
  framesEl: null,      // coluna de frames (posicionamento do playhead)
  playheadEl: null,
  sel: null,           // {kind: 'track'|'root'|'swap', bone: string|null, f}
  drag: null,          // arrasto de keyframe em andamento
  onion: false,
  onionCanvas: null,
  imgs: new Map(),     // part.name -> HTMLImageElement (para o onion skin)
  imgsRig: null,       // rig para o qual T.imgs foi carregado
  imgsVersion: 0,
  raf: null,
  acc: 0,
  lastT: 0,
  popup: null,         // popover de variante de swap
};

/* ------------------------------------------------------------------ *
 * helpers                                                              *
 * ------------------------------------------------------------------ */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function capturePointer(el, ev) {
  try {
    el.setPointerCapture(ev.pointerId);
  } catch (err) {
    /* ponteiro já liberado (touch cancelado etc.) — arrasto segue sem captura */
  }
}

function anim() {
  return studio.currentAnim || null;
}

function animLength() {
  const a = anim();
  return a ? clamp(Math.round(a.length) || 1, LEN_MIN, LEN_MAX) : 0;
}

function currentFrame() {
  const L = animLength();
  if (L < 1) return 0;
  const f = Math.round(studio.frame) || 0;
  return ((f % L) + L) % L;
}

function projectSlug() {
  const p = studio.project;
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') return p.slug || p.project || p.name || null;
  return null;
}

function dispatch(action) {
  try {
    studio.applyAction(action);
  } catch (err) {
    showToast(err && err.message ? err.message : 'Não foi possível aplicar a alteração.');
  }
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function studioVisible() {
  const sec = document.getElementById('studio-section');
  return Boolean(sec && !sec.classList.contains('hidden') && sec.offsetParent !== null);
}

/** Keyframes de uma linha (sempre uma cópia rasa, nunca mutar o doc). */
function rowKeys(row) {
  const a = anim();
  if (!a) return [];
  if (row.kind === 'root') return Array.isArray(a.root) ? a.root : [];
  if (row.kind === 'swap') {
    return (a.swaps && Array.isArray(a.swaps[row.bone])) ? a.swaps[row.bone] : [];
  }
  return (a.tracks && Array.isArray(a.tracks[row.bone])) ? a.tracks[row.bone] : [];
}

function defaultPartOf(bone) {
  const rig = studio.rig;
  if (!rig || !Array.isArray(rig.parts)) return null;
  let first = null;
  for (const p of rig.parts) {
    if (p.bone !== bone) continue;
    if (first === null) first = p.name;
    if (p.default) return p.name;
  }
  return first;
}

function partsOf(bone) {
  const rig = studio.rig;
  if (!rig || !Array.isArray(rig.parts)) return [];
  return rig.parts.filter((p) => p.bone === bone).map((p) => p.name);
}

/* ------------------------------------------------------------------ *
 * barra de transporte                                                  *
 * ------------------------------------------------------------------ */

function buildBar() {
  const bar = document.createElement('div');
  bar.className = 'tl-bar';

  const btnStart = document.createElement('button');
  btnStart.type = 'button';
  btnStart.className = 'btn btn-small tl-transport';
  btnStart.textContent = '⏮';
  btnStart.title = 'Ir para o quadro 0';
  btnStart.addEventListener('click', () => studio.setFrame(0));

  const btnPlay = document.createElement('button');
  btnPlay.type = 'button';
  btnPlay.className = 'btn btn-small tl-transport tl-play';
  btnPlay.textContent = '▶';
  btnPlay.title = 'Play/Pause (espaço)';
  btnPlay.addEventListener('click', () => togglePlay());

  const counter = document.createElement('span');
  counter.className = 'tl-counter';
  counter.title = 'Quadro atual / total de quadros';
  counter.textContent = '0 / 0';

  const btnKey = document.createElement('button');
  btnKey.type = 'button';
  btnKey.className = 'btn btn-small btn-outline tl-record';
  btnKey.textContent = '◆ Gravar keyframe';
  btnKey.title = 'Grava a pose atual do bone selecionado (ou de todos os bones alterados) no quadro atual';
  btnKey.addEventListener('click', recordKeyframe);

  const fpsField = document.createElement('label');
  fpsField.className = 'tl-field';
  const fpsLabel = document.createElement('span');
  fpsLabel.textContent = 'FPS';
  const fpsInput = document.createElement('input');
  fpsInput.type = 'number';
  fpsInput.min = String(FPS_MIN);
  fpsInput.max = String(FPS_MAX);
  fpsInput.step = '1';
  fpsInput.addEventListener('change', () => {
    const a = anim();
    if (!a) return;
    const fps = clamp(parseInt(fpsInput.value, 10) || a.fps || 8, FPS_MIN, FPS_MAX);
    fpsInput.value = String(fps);
    if (fps !== a.fps) dispatch({ type: 'anim-props', fps });
  });
  fpsField.append(fpsLabel, fpsInput);

  const lenField = document.createElement('label');
  lenField.className = 'tl-field';
  const lenLabel = document.createElement('span');
  lenLabel.textContent = 'Quadros';
  const lenInput = document.createElement('input');
  lenInput.type = 'number';
  lenInput.min = String(LEN_MIN);
  lenInput.max = String(LEN_MAX);
  lenInput.step = '1';
  lenInput.addEventListener('change', () => {
    const a = anim();
    if (!a) return;
    const length = clamp(parseInt(lenInput.value, 10) || a.length || 1, LEN_MIN, LEN_MAX);
    lenInput.value = String(length);
    if (length !== a.length) dispatch({ type: 'anim-props', length });
  });
  lenField.append(lenLabel, lenInput);

  const onionCheck = document.createElement('label');
  onionCheck.className = 'check tl-onion-check';
  const onionInput = document.createElement('input');
  onionInput.type = 'checkbox';
  const onionText = document.createElement('span');
  onionText.textContent = 'Onion skin';
  onionCheck.title = 'Mostra o quadro anterior (30%) e o próximo (15%) atrás da pose atual';
  onionCheck.append(onionInput, onionText);
  onionInput.addEventListener('change', () => {
    T.onion = onionInput.checked;
    drawOnion();
  });

  const hint = document.createElement('span');
  hint.className = 'hint tl-hint';
  hint.textContent = 'Duplo clique cria uma chave · arraste move · Delete exclui · espaço play/pause';

  bar.append(btnStart, btnPlay, counter, btnKey, fpsField, lenField, onionCheck, hint);
  T.root.appendChild(bar);
  T.bar = { btnPlay, counter, fpsInput, lenInput, onionInput, btnKey, btnStart };
}

function togglePlay() {
  if (!anim()) {
    showToast('Crie ou selecione uma animação para reproduzir.');
    return;
  }
  studio.setPlaying(!studio.playing);
}

function updateBar() {
  const a = anim();
  const has = Boolean(a);
  const { btnPlay, counter, fpsInput, lenInput, btnKey, btnStart } = T.bar;
  btnPlay.disabled = !has;
  btnStart.disabled = !has;
  btnKey.disabled = !has;
  fpsInput.disabled = !has;
  lenInput.disabled = !has;
  btnPlay.textContent = studio.playing ? '⏸' : '▶';
  btnPlay.classList.toggle('playing', Boolean(studio.playing));
  if (has) {
    counter.textContent = `${currentFrame()} / ${animLength()}`;
    if (document.activeElement !== fpsInput) fpsInput.value = String(a.fps || 8);
    if (document.activeElement !== lenInput) lenInput.value = String(a.length || 1);
  } else {
    counter.textContent = '– / –';
  }
}

/* ------------------------------------------------------------------ *
 * gravação de keyframe (botão)                                         *
 * ------------------------------------------------------------------ */

function recordKeyframe() {
  const a = anim();
  if (!a) {
    showToast('Crie ou selecione uma animação primeiro.');
    return;
  }
  const f = currentFrame();
  const sampled = typeof studio.currentPose === 'function'
    ? studio.currentPose()
    : sampleAnimation(a, f);
  const pose = (sampled && sampled.pose) || {};
  const selBone = studio.selection && studio.selection.bone;

  const setKey = (bone) => {
    const p = pose[bone] || { rot: 0, scale: 1 };
    dispatch({
      type: 'keyframe-set',
      bone,
      f,
      rot: Number.isFinite(p.rot) ? p.rot : 0,
      scale: Number.isFinite(p.scale) ? p.scale : 1,
    });
  };

  if (selBone) {
    setKey(selBone);
    return;
  }
  // sem bone selecionado: grava todos os bones com pose alterada no frame
  const changed = Object.keys(pose).filter((b) => {
    const p = pose[b];
    return (p.rot || 0) !== 0 || (p.scale == null ? 1 : p.scale) !== 1;
  });
  if (changed.length === 0) {
    showToast('Selecione um bone (ou altere a pose) antes de gravar um keyframe.');
    return;
  }
  changed.forEach(setKey);
}

/* ------------------------------------------------------------------ *
 * grade                                                                *
 * ------------------------------------------------------------------ */

function buildRows() {
  const rows = [{ kind: 'root', bone: null, label: 'Deslocamento (corpo)' }];
  const rig = studio.rig;
  if (rig && Array.isArray(rig.bones)) {
    for (const b of rig.bones) {
      rows.push({ kind: 'track', bone: b.name, label: b.name });
      if (partsOf(b.name).length > 0) {
        rows.push({ kind: 'swap', bone: b.name, label: '↳ troca de parte' });
      }
    }
  }
  return rows;
}

function rebuildGrid() {
  closeSwapPopup();
  if (T.gridWrap) T.gridWrap.remove();
  T.gridWrap = null;
  T.framesEl = null;
  T.playheadEl = null;

  const a = anim();
  const wrap = document.createElement('div');
  wrap.className = 'tl-scroll';
  T.gridWrap = wrap;

  if (!a) {
    const empty = document.createElement('p');
    empty.className = 'hint tl-empty';
    empty.textContent = 'Crie ou selecione uma animação no painel “Animações” para editar a timeline.';
    wrap.appendChild(empty);
    T.root.appendChild(wrap);
    updateBar();
    drawOnion();
    return;
  }

  const L = animLength();
  const rows = buildRows();

  // valida a seleção atual contra o doc
  if (T.sel && !rowKeys(T.sel).some((k) => k && k.f === T.sel.f)) T.sel = null;

  const body = document.createElement('div');
  body.className = 'tl-body';

  const labels = document.createElement('div');
  labels.className = 'tl-labels';
  const corner = document.createElement('div');
  corner.className = 'tl-label tl-corner';
  labels.appendChild(corner);

  const frames = document.createElement('div');
  frames.className = 'tl-frames';
  frames.style.width = `${L * CELL_W}px`;
  T.framesEl = frames;

  // régua clicável
  const ruler = document.createElement('div');
  ruler.className = 'tl-ruler';
  for (let f = 0; f < L; f += 1) {
    const cell = document.createElement('span');
    cell.className = 'tl-ruler-cell';
    cell.style.width = `${CELL_W}px`;
    cell.textContent = String(f);
    ruler.appendChild(cell);
  }
  bindRulerScrub(ruler);
  frames.appendChild(ruler);

  const selBone = studio.selection && studio.selection.bone;
  for (const row of rows) {
    const labelEl = document.createElement('div');
    labelEl.className = `tl-label tl-label-${row.kind}`;
    labelEl.textContent = row.label;
    labelEl.title = row.kind === 'swap' ? `Trocas de variante do bone ${row.bone}` : row.label;
    if (row.bone && row.bone === selBone) labelEl.classList.add('selected');
    if (row.kind === 'track' && row.bone && typeof studio.select === 'function') {
      labelEl.addEventListener('click', () => studio.select(row.bone, null));
    }
    labels.appendChild(labelEl);

    const rowEl = document.createElement('div');
    rowEl.className = `tl-row tl-row-${row.kind}`;
    rowEl.style.width = `${L * CELL_W}px`;
    if (row.bone && row.bone === selBone) rowEl.classList.add('selected');
    bindRowCreate(rowEl, row);

    for (const key of rowKeys(row)) {
      if (!key || typeof key.f !== 'number' || key.f < 0 || key.f >= L) continue;
      rowEl.appendChild(makeKeyEl(row, key));
    }
    frames.appendChild(rowEl);
  }

  const playhead = document.createElement('div');
  playhead.className = 'tl-playhead';
  playhead.style.width = `${CELL_W}px`;
  frames.appendChild(playhead);
  T.playheadEl = playhead;

  body.append(labels, frames);
  wrap.appendChild(body);
  T.root.appendChild(wrap);

  updateBar();
  updatePlayhead();
  drawOnion();
}

function makeKeyEl(row, key) {
  const el = document.createElement('div');
  el.className = `tl-key tl-key-${row.kind}`;
  el.style.left = `${key.f * CELL_W + CELL_W / 2}px`;
  el.tabIndex = -1;
  if (row.kind === 'track') {
    el.title = `${row.bone} · quadro ${key.f} · rot ${round1(key.rot)}° · escala ${round2(key.scale == null ? 1 : key.scale)}`;
  } else if (row.kind === 'root') {
    el.title = `deslocamento · quadro ${key.f} · x ${round1(key.x)} · y ${round1(key.y)}`;
  } else {
    el.title = `quadro ${key.f} · ${key.part == null ? '(oculta)' : key.part}`;
  }
  if (T.sel && T.sel.kind === row.kind && T.sel.bone === row.bone && T.sel.f === key.f) {
    el.classList.add('selected');
  }
  bindKeyDrag(el, row, key.f);
  return el;
}

const round1 = (v) => Math.round((Number(v) || 0) * 10) / 10;
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function selectKey(row, f) {
  T.sel = { kind: row.kind, bone: row.bone, f };
  refreshKeySelection();
}

function refreshKeySelection() {
  if (!T.framesEl) return;
  T.framesEl.querySelectorAll('.tl-key.selected').forEach((el) => el.classList.remove('selected'));
  if (!T.sel) return;
  // re-renderização completa marca a seleção via makeKeyEl; aqui só o caso
  // leve (seleção mudou sem mudança no doc)
  const rows = T.framesEl.querySelectorAll('.tl-row');
  const defs = buildRows();
  defs.forEach((row, i) => {
    if (row.kind !== T.sel.kind || row.bone !== T.sel.bone) return;
    const rowEl = rows[i];
    if (!rowEl) return;
    rowEl.querySelectorAll('.tl-key').forEach((el) => {
      if (Math.round((parseFloat(el.style.left) - CELL_W / 2) / CELL_W) === T.sel.f) {
        el.classList.add('selected');
      }
    });
  });
}

/* ---------------- interações da grade ---------------- */

function frameFromEvent(container, ev) {
  const rect = container.getBoundingClientRect();
  const x = ev.clientX - rect.left;
  return clamp(Math.floor(x / CELL_W), 0, animLength() - 1);
}

function bindRulerScrub(ruler) {
  ruler.addEventListener('pointerdown', (ev) => {
    if (!anim()) return;
    ev.preventDefault();
    capturePointer(ruler, ev);
    studio.setFrame(frameFromEvent(ruler, ev));
    const move = (e) => studio.setFrame(frameFromEvent(ruler, e));
    const up = () => {
      ruler.removeEventListener('pointermove', move);
      ruler.removeEventListener('pointerup', up);
      ruler.removeEventListener('pointercancel', up);
    };
    ruler.addEventListener('pointermove', move);
    ruler.addEventListener('pointerup', up);
    ruler.addEventListener('pointercancel', up);
  });
}

function bindRowCreate(rowEl, row) {
  rowEl.addEventListener('dblclick', (ev) => {
    if (ev.target !== rowEl) return; // duplo clique num losango não cria outro
    const a = anim();
    if (!a) return;
    const f = frameFromEvent(rowEl, ev);
    const sampled = sampleAnimation(a, f);
    if (row.kind === 'track') {
      const p = sampled.pose[row.bone] || { rot: 0, scale: 1 };
      dispatch({ type: 'keyframe-set', bone: row.bone, f, rot: p.rot || 0, scale: p.scale == null ? 1 : p.scale });
    } else if (row.kind === 'root') {
      dispatch({ type: 'root-key', f, x: sampled.root.x || 0, y: sampled.root.y || 0 });
    } else {
      const cur = Object.prototype.hasOwnProperty.call(sampled.visible, row.bone)
        ? sampled.visible[row.bone]
        : defaultPartOf(row.bone);
      dispatch({ type: 'swap-set', bone: row.bone, f, part: cur });
      // popover para escolher a variante logo após criar
      requestAnimationFrame(() => openSwapPopupAt(row.bone, f));
    }
    T.sel = { kind: row.kind, bone: row.bone, f };
  });
}

function bindKeyDrag(el, row, f) {
  el.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    capturePointer(el, ev);
    selectKey(row, f);
    const startX = ev.clientX;
    let target = f;
    let moved = false;

    const move = (e) => {
      if (!moved && Math.abs(e.clientX - startX) < DRAG_THRESHOLD) return;
      moved = true;
      el.classList.add('dragging');
      const rowEl = el.parentElement;
      target = frameFromEvent(rowEl, e);
      el.style.left = `${target * CELL_W + CELL_W / 2}px`;
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (!moved || target === f) {
        el.style.left = `${f * CELL_W + CELL_W / 2}px`;
        if (row.kind === 'swap') openSwapPopupAt(row.bone, f, el);
        return;
      }
      moveKey(row, f, target);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}

function moveKey(row, from, to) {
  T.sel = { kind: row.kind, bone: row.bone, f: to };
  if (row.kind === 'track') {
    dispatch({ type: 'keyframe-move', bone: row.bone, f: from, to });
  } else if (row.kind === 'root') {
    // root: recria no destino e remove a origem (duas entradas de undo)
    const key = rowKeys(row).find((k) => k && k.f === from);
    dispatch({ type: 'root-key', f: to, x: key ? key.x || 0 : 0, y: key ? key.y || 0 : 0 });
    dispatch({ type: 'root-key-del', f: from });
  } else {
    // swaps: mover = recriar no destino e remover a origem (ambas as actions
    // existem no contrato; duas entradas de undo)
    const key = rowKeys(row).find((k) => k && k.f === from);
    const part = key ? (key.part == null ? null : key.part) : defaultPartOf(row.bone);
    dispatch({ type: 'swap-set', bone: row.bone, f: to, part });
    dispatch({ type: 'swap-del', bone: row.bone, f: from });
  }
}

function deleteSelectedKey() {
  if (!T.sel) return;
  const { kind, bone, f } = T.sel;
  T.sel = null;
  if (kind === 'track') dispatch({ type: 'keyframe-del', bone, f });
  else if (kind === 'root') dispatch({ type: 'root-key-del', f });
  else dispatch({ type: 'swap-del', bone, f });
}

/* ---------------- popover de variante (swap) ---------------- */

function closeSwapPopup() {
  if (T.popup) {
    T.popup.remove();
    T.popup = null;
  }
}

function openSwapPopupAt(bone, f, anchorEl) {
  closeSwapPopup();
  const a = anim();
  if (!a) return;
  let anchor = anchorEl;
  if (!anchor && T.framesEl) {
    anchor = Array.from(T.framesEl.querySelectorAll('.tl-key-swap.selected'))[0] || null;
  }

  const pop = document.createElement('div');
  pop.className = 'tl-popup';

  const title = document.createElement('span');
  title.className = 'tl-popup-title';
  title.textContent = `${bone} · quadro ${f}`;

  const select = document.createElement('select');
  const optNone = document.createElement('option');
  optNone.value = '__none__';
  optNone.textContent = '(ocultar parts do bone)';
  select.appendChild(optNone);
  for (const name of partsOf(bone)) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    select.appendChild(opt);
  }
  const keys = (a.swaps && a.swaps[bone]) || [];
  const key = keys.find((k) => k && k.f === f);
  select.value = key && key.part != null ? key.part : '__none__';
  if (key && key.part == null) select.value = '__none__';
  select.addEventListener('change', () => {
    dispatch({
      type: 'swap-set',
      bone,
      f,
      part: select.value === '__none__' ? null : select.value,
    });
  });

  const btnDel = document.createElement('button');
  btnDel.type = 'button';
  btnDel.className = 'btn btn-small btn-ghost tl-popup-del';
  btnDel.textContent = 'Remover troca';
  btnDel.addEventListener('click', () => {
    closeSwapPopup();
    dispatch({ type: 'swap-del', bone, f });
  });

  pop.append(title, select, btnDel);
  document.body.appendChild(pop);
  T.popup = pop;

  // posiciona perto do losango (ou do centro da timeline como fallback)
  const ref = anchor ? anchor.getBoundingClientRect() : T.root.getBoundingClientRect();
  const w = pop.offsetWidth || 220;
  pop.style.left = `${clamp(ref.left - w / 2 + 8, 8, window.innerWidth - w - 8)}px`;
  pop.style.top = `${Math.max(8, ref.top - pop.offsetHeight - 10)}px`;

  const dismiss = (ev) => {
    if (T.popup && !T.popup.contains(ev.target)) {
      closeSwapPopup();
      document.removeEventListener('pointerdown', dismiss, true);
    }
  };
  setTimeout(() => document.addEventListener('pointerdown', dismiss, true), 0);
}

/* ------------------------------------------------------------------ *
 * playhead + playback                                                  *
 * ------------------------------------------------------------------ */

function updatePlayhead() {
  updateBar();
  if (!T.playheadEl) return;
  const f = currentFrame();
  T.playheadEl.style.left = `${f * CELL_W}px`;
  // mantém o playhead visível durante o playback
  const scroll = T.gridWrap;
  if (scroll && studio.playing) {
    const x = f * CELL_W;
    const labelW = scroll.querySelector('.tl-labels')?.offsetWidth || 0;
    const viewLeft = scroll.scrollLeft;
    const viewRight = viewLeft + scroll.clientWidth - labelW;
    if (x < viewLeft || x + CELL_W > viewRight) {
      scroll.scrollLeft = Math.max(0, x - CELL_W * 3);
    }
  }
}

function startLoop() {
  if (T.raf != null) return;
  T.acc = 0;
  T.lastT = performance.now();
  T.raf = requestAnimationFrame(tick);
}

function tick(now) {
  T.raf = null;
  if (!studio.playing) return;
  const a = anim();
  if (!a) {
    studio.setPlaying(false);
    return;
  }
  const dt = Math.min(0.25, (now - T.lastT) / 1000); // aba em segundo plano: sem salto gigante
  T.lastT = now;
  const fps = clamp(a.fps || 8, FPS_MIN, FPS_MAX);
  const spf = 1 / fps;
  T.acc += dt;
  const steps = Math.floor(T.acc / spf);
  if (steps > 0) {
    T.acc -= steps * spf;
    const L = animLength();
    studio.setFrame((currentFrame() + steps) % L);
  }
  T.raf = requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ *
 * onion skin                                                           *
 * ------------------------------------------------------------------ */

function ensureOnionCanvas() {
  const wrapEl = document.getElementById('studio-canvas-wrap');
  const main = document.getElementById('studio-canvas');
  if (!wrapEl || !main) return null;
  if (!T.onionCanvas || !wrapEl.contains(T.onionCanvas)) {
    const cv = document.createElement('canvas');
    cv.id = 'studio-onion-canvas';
    // inserido ANTES do canvas principal: os fantasmas ficam ATRÁS da pose
    // atual (ambos posicionados; ordem de pintura segue a ordem do DOM)
    wrapEl.insertBefore(cv, main);
    if (getComputedStyle(wrapEl).position === 'static') {
      wrapEl.style.position = 'relative';
    }
    T.onionCanvas = cv;
  }
  // espelha o backing e o box de #studio-canvas: com o MESMO transform de
  // view (studio.view), os fantasmas caem exatamente sob a pose atual
  const w = main.width || 512;
  const h = main.height || 512;
  if (T.onionCanvas.width !== w) T.onionCanvas.width = w;
  if (T.onionCanvas.height !== h) T.onionCanvas.height = h;
  T.onionCanvas.style.left = `${main.offsetLeft}px`;
  T.onionCanvas.style.top = `${main.offsetTop}px`;
  T.onionCanvas.style.width = `${main.offsetWidth}px`;
  T.onionCanvas.style.height = `${main.offsetHeight}px`;
  return T.onionCanvas;
}

function ensureImages(rig) {
  if (T.imgsRig !== rig) {
    T.imgs.clear();
    T.imgsRig = rig;
    T.imgsVersion = Date.now();
  }
  const slug = projectSlug();
  if (!slug || !rig || !Array.isArray(rig.parts)) return;
  for (const part of rig.parts) {
    if (T.imgs.has(part.name) || !part.image) continue;
    const img = new Image();
    img.decoding = 'async';
    img.addEventListener('load', () => drawOnion());
    img.src = `/output/${encodeURIComponent(slug)}/rig/${part.image}?v=${T.imgsVersion}`;
    T.imgs.set(part.name, img);
  }
}

function drawOnion() {
  const cv = ensureOnionCanvas();
  if (!cv) return;
  const ctx = cv.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);

  const a = anim();
  const rig = studio.rig;
  if (!T.onion || !a || !rig) return;
  const L = animLength();
  if (L < 2) return;

  ensureImages(rig);

  // mesmo mapeamento mundo->tela do canvas principal (ver studio.js/render)
  const v = studio.view;
  if (v && Number.isFinite(v.scale) && v.scale > 0) {
    ctx.setTransform(
      v.dpr * v.scale, 0, 0, v.dpr * v.scale,
      v.dpr * v.tx, v.dpr * v.ty,
    );
  }

  const cur = currentFrame();
  const ghosts = [
    [(cur - 1 + L) % L, 0.3],   // quadro anterior, 30%
    [(cur + 1) % L, 0.15],      // próximo quadro, 15%
  ];
  for (const [gf, alpha] of ghosts) {
    if (gf === cur) continue;
    const s = sampleAnimation(a, gf);
    const fk = computeFK(rig, s.pose, s.root);
    drawPose(ctx, rig, T.imgs, fk, s.visible, { alpha });
  }
}

/* ------------------------------------------------------------------ *
 * teclado                                                              *
 * ------------------------------------------------------------------ */

function onKeyDown(ev) {
  if (isTypingTarget(ev.target) || !studioVisible()) return;
  if (ev.key === ' ' || ev.code === 'Space') {
    if (!anim()) return;
    ev.preventDefault();
    togglePlay();
  } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
    if (!T.sel) return;
    ev.preventDefault();
    closeSwapPopup();
    deleteSelectedKey();
  }
}

/* ------------------------------------------------------------------ *
 * inicialização                                                        *
 * ------------------------------------------------------------------ */

function whenContainer(id, cb) {
  const run = () => {
    const el = document.getElementById(id);
    if (el) {
      cb(el);
      return true;
    }
    return false;
  };
  if (run()) return;
  const mo = new MutationObserver(() => {
    if (run()) mo.disconnect();
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
}

function ensureCss() {
  if (!document.querySelector('link[href$="timeline.css"]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'css/timeline.css';
    document.head.appendChild(link);
  }
}

let initialized = false;

/** Monta a timeline em #studio-timeline e conecta ao store. Idempotente. */
export function initTimeline() {
  if (initialized) return;
  initialized = true;

  whenContainer('studio-timeline', (el) => {
    T.root = el;
    el.classList.add('tl');
    ensureCss();
    buildBar();
    rebuildGrid();

    studio.on('open', () => {
      T.sel = null;
      T.imgs.clear();
      T.imgsRig = null;
      rebuildGrid();
    });
    studio.on('change', () => rebuildGrid());
    studio.on('frame', () => {
      updatePlayhead();
      drawOnion();
    });
    // zoom/pan/resize do canvas principal: redesenha os fantasmas alinhados
    studio.on('view', () => {
      if (T.onion) drawOnion();
    });
    studio.on('selection', () => rebuildGrid());
    studio.on('playing', () => {
      updateBar();
      if (studio.playing) startLoop();
    });
    // troca de animação corrente feita pelo anim-io (CRUD, fora do store)
    document.addEventListener('studio:anim', () => {
      T.sel = null;
      rebuildGrid();
    });
    document.addEventListener('keydown', onKeyDown);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initTimeline);
} else {
  initTimeline();
}
