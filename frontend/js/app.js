/**
 * app.js — lógica principal: status do sistema, upload (com espelhar X/Y e
 * importação de sprite), geração de personagem (fidelidade, variações,
 * cancelamento), resultado, rig + editor de bones, galeria (abrir no
 * Estúdio / excluir) e integração com o Estúdio de Rig & Animação.
 *
 * Segurança: nunca usar innerHTML com dados vindos do servidor —
 * todo o DOM é construído com createElement/textContent.
 */

import { AnimationPlayer } from './preview.js';
import { RigViewer, BoneEditor, withVersion } from './rig-viewer.js';

const POLL_INTERVAL_MS = 700;

const $ = (id) => document.getElementById(id);

// rótulos pt-BR usados na galeria quando /api/animations não responde
const FALLBACK_ANIMATION_LABELS = {
  idle: 'Parado (idle)',
  walk: 'Andando',
  run: 'Correndo',
  attack_melee: 'Ataque corpo a corpo',
  attack_ranged: 'Ataque à distância / magia',
  jump: 'Pulando',
  hurt: 'Tomando dano',
  death: 'Morrendo',
  imported: 'Importado',
};

const state = {
  file: null,
  previewUrl: null,
  flipX: false,
  flipY: false,
  animations: [],
  player: null,
  rigViewer: null,
  boneEditor: null,
  currentProject: null, // slug do projeto exibido no resultado (para POST do rig)
  currentResult: null,  // último result exibido (urls SEM cache-buster)
  assetsVersion: 0,     // cache-buster global após edição de rig
  cancelGenerateJob: null,
  cancelModelsJob: null,
  currentJobId: null,   // job de geração em andamento (para cancelar)
  pixelPreviewImg: null, // Image da prévia de pixel art (do upload atual)
};

/* ---------------- utilitários ---------------- */

function showToast(message, type = 'error') {
  const container = $('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const text = document.createElement('span');
  text.textContent = message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Fechar aviso');
  close.addEventListener('click', () => toast.remove());

  toast.append(text, close);
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 8000);
}

async function readDetail(res) {
  try {
    const data = await res.json();
    if (data && typeof data.detail === 'string') return data.detail;
  } catch (err) {
    // corpo não era JSON — usa mensagem genérica
  }
  return `Erro ${res.status} do servidor.`;
}

async function fetchJson(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    throw new Error('Falha de comunicação com o servidor.');
  }
  if (!res.ok) throw new Error(await readDetail(res));
  return res.json();
}

/**
 * Consulta /api/jobs/{id} a cada POLL_INTERVAL_MS até done/error/cancelled.
 * Retorna uma função de cancelamento (limpa o interval, sem vazamentos).
 */
function pollJob(jobId, { onUpdate, onDone, onError, onCancelled }) {
  let stopped = false;
  let inFlight = false;

  const timer = setInterval(async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (stopped) return;
      if (!res.ok) {
        const msg = await readDetail(res);
        stop();
        onError(msg);
        return;
      }
      const job = await res.json();
      if (stopped) return;
      if (onUpdate) onUpdate(job);
      if (job.status === 'done') {
        stop();
        onDone(job);
      } else if (job.status === 'cancelled') {
        stop();
        if (onCancelled) onCancelled(job);
        else onError('Geração cancelada');
      } else if (job.status === 'error') {
        stop();
        onError(job.error || 'Erro desconhecido durante o processamento.');
      }
    } catch (err) {
      if (!stopped) {
        stop();
        onError('Falha de comunicação com o servidor.');
      }
    } finally {
      inFlight = false;
    }
  }, POLL_INTERVAL_MS);

  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}

/* ---------------- status do sistema ---------------- */

async function loadSystem() {
  const badge = $('status-badge');
  const btn = $('btn-download-models');
  const mockHint = $('mock-hint');
  try {
    const sys = await fetchJson('/api/system');
    if (sys.mock_mode) {
      badge.className = 'badge badge-mock';
      badge.textContent = 'Modo recorte (sem IA)';
    } else if (sys.device === 'cuda') {
      badge.className = 'badge badge-gpu';
      badge.textContent = 'GPU (cuda)';
    } else {
      badge.className = 'badge badge-cpu';
      badge.textContent = 'CPU';
    }
    mockHint.classList.toggle('hidden', !sys.mock_mode);
    btn.classList.toggle('hidden', !(sys.torch_available && !sys.models_ready));
  } catch (err) {
    badge.className = 'badge badge-error';
    badge.textContent = 'Servidor indisponível';
    mockHint.classList.add('hidden');
    showToast(err.message);
  }
}

async function downloadModels() {
  const btn = $('btn-download-models');
  const box = $('models-progress');
  const fill = $('models-progress-fill');
  const msg = $('models-progress-msg');

  const restoreBtn = () => {
    btn.disabled = false;
    btn.textContent = 'Baixar modelos de IA';
  };

  btn.disabled = true;
  btn.textContent = 'Baixando modelos…';

  let data;
  try {
    data = await fetchJson('/api/models/download', { method: 'POST' });
  } catch (err) {
    restoreBtn();
    showToast(err.message);
    return;
  }

  box.classList.remove('hidden');
  fill.style.width = '0%';
  msg.textContent = 'Iniciando download…';

  if (state.cancelModelsJob) state.cancelModelsJob();
  state.cancelModelsJob = pollJob(data.job_id, {
    onUpdate(job) {
      fill.style.width = `${job.progress}%`;
      msg.textContent = job.message || '';
    },
    onDone() {
      state.cancelModelsJob = null;
      box.classList.add('hidden');
      restoreBtn();
      showToast('Modelos de IA baixados com sucesso!', 'success');
      loadSystem();
    },
    onError(message) {
      state.cancelModelsJob = null;
      box.classList.add('hidden');
      restoreBtn();
      showToast(message);
    },
  });
}

/* ---------------- upload ---------------- */

function setFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    showToast('Selecione um arquivo de imagem (PNG ou JPG).');
    return;
  }
  state.file = file;
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = URL.createObjectURL(file);
  $('upload-preview').src = state.previewUrl;
  $('dropzone-empty').classList.add('hidden');
  $('dropzone-preview').classList.remove('hidden');
  loadPixelPreviewImage(state.previewUrl);
}

function clearFile() {
  state.file = null;
  if (state.previewUrl) {
    URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
  }
  $('upload-preview').removeAttribute('src');
  $('dropzone-preview').classList.add('hidden');
  $('dropzone-empty').classList.remove('hidden');
  state.pixelPreviewImg = null;
  setFlip(false, false);
  renderPixelPreview();
}

/** Espelhar X/Y: prévia client-side (CSS) + flip_x/flip_y nos POSTs. */
function setFlip(x, y) {
  state.flipX = Boolean(x);
  state.flipY = Boolean(y);
  const img = $('upload-preview');
  img.classList.toggle('flip-x', state.flipX);
  img.classList.toggle('flip-y', state.flipY);
  $('btn-flip-x').classList.toggle('selected', state.flipX);
  $('btn-flip-y').classList.toggle('selected', state.flipY);
  renderPixelPreview();
}

function setupDropzone() {
  const dz = $('dropzone');
  const input = $('file-input');

  dz.addEventListener('click', () => input.click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => {
    if (input.files && input.files.length > 0) setFile(input.files[0]);
    input.value = '';
  });
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragging');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragging'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragging');
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      setFile(e.dataTransfer.files[0]);
    }
  });
  $('btn-clear-upload').addEventListener('click', (e) => {
    e.stopPropagation();
    clearFile();
  });
  $('btn-flip-x').addEventListener('click', (e) => {
    e.stopPropagation();
    setFlip(!state.flipX, state.flipY);
  });
  $('btn-flip-y').addEventListener('click', (e) => {
    e.stopPropagation();
    setFlip(state.flipX, !state.flipY);
  });
}

/* ---------------- animações (rótulos p/ galeria) ---------------- */

async function loadAnimations() {
  try {
    state.animations = await fetchJson('/api/animations');
  } catch (err) {
    state.animations = [];
  }
}

function animationLabel(id) {
  const anim = state.animations.find((a) => a.id === id);
  if (anim) return anim.label;
  return FALLBACK_ANIMATION_LABELS[id] || id;
}

/* ---------------- pixel art + identidade (LoRA) no formulário ----------------
 *
 * Os containers do contrato (4.2) — #pixelart-section (com #pixelate-size,
 * #pixel-colors, #pixel-dither) e #lora-identity-select — são criados pela
 * frente FRONTEND-SHELL no index.html. Como app.js não pode tocar o index.html
 * e precisa funcionar mesmo enquanto o shell não os cria, cada helper abaixo
 * PRIMEIRO procura o container pelo id do contrato e só CRIA (dentro de
 * #section-generate) se ele ainda não existir — nunca duplica. Quando o shell
 * os adicionar, o app apenas os "fia" (lê valores + envia no POST). */

const PIXELATE_OPTIONS = [
  { value: '0', label: 'Desligado' },
  { value: '32', label: '32 px' },
  { value: '48', label: '48 px' },
  { value: '64', label: '64 px' },
  { value: '96', label: '96 px' },
  { value: '128', label: '128 px' },
];
const PIXEL_PREVIEW_MAX = 220; // lado máximo do canvas de prévia (px de tela)

let generateExtrasReady = false;

function ensureGenerateExtras() {
  if (generateExtrasReady) return;
  generateExtrasReady = true;
  ensureLoraField();
  ensurePixelArtSection();
}

/* ---- select de identidade LoRA ---- */

function ensureLoraField() {
  let select = $('lora-identity-select');
  if (!select) {
    const gen = $('section-generate');
    const grid = gen ? gen.querySelector('.params-grid') : null;
    if (!grid) return; // reportar: sem .params-grid para inserir o campo
    const field = document.createElement('label');
    field.className = 'field lora-identity-field';
    const label = document.createElement('span');
    label.textContent = 'Identidade (LoRA)';
    select = document.createElement('select');
    select.id = 'lora-identity-select';
    const hint = document.createElement('span');
    hint.className = 'hint lora-identity-hint';
    hint.textContent = 'Mantém cores e traje de um projeto com identidade treinada.';
    field.append(label, select, hint);
    grid.appendChild(field);
  }
  const opt0 = document.createElement('option');
  opt0.value = '';
  opt0.textContent = 'nenhuma';
  select.replaceChildren(opt0);
}

/**
 * Alimenta #lora-identity-select com os projetos que têm LoRA treinado
 * (/api/projects cruzado com GET /api/projects/{slug}/lora). Preserva a
 * seleção atual. Silencioso em caso de falha (mantém só "nenhuma").
 */
async function refreshLoraIdentities() {
  const select = $('lora-identity-select');
  if (!select) return;
  const previous = select.value;
  let projects;
  try {
    projects = await fetchJson('/api/projects');
  } catch (err) {
    return;
  }
  const seen = new Set();
  const entries = [];
  for (const p of projects) {
    const slug = projectSlug(p);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    entries.push({ slug, name: p.name || slug });
  }
  const checks = await Promise.all(entries.map(async (e) => {
    try {
      const st = await fetchJson(
        `/api/projects/${encodeURIComponent(e.slug)}/lora?v=${Date.now()}`,
      );
      return st && st.trained ? e : null;
    } catch (err) {
      return null; // 404/sem endpoint => tratado como "não treinado"
    }
  }));
  const trained = checks.filter(Boolean);
  // se a seleção mudou enquanto buscávamos, não sobrescreve o usuário
  const current = select.value;
  const opt0 = document.createElement('option');
  opt0.value = '';
  opt0.textContent = trained.length > 0 ? 'nenhuma' : 'nenhuma (treine no Estúdio)';
  select.replaceChildren(opt0);
  for (const e of trained) {
    const opt = document.createElement('option');
    opt.value = e.slug;
    opt.textContent = e.name;
    select.appendChild(opt);
  }
  const keep = current || previous;
  if (keep && trained.some((e) => e.slug === keep)) select.value = keep;
}

/* ---- seção de pixel art ---- */

function ensurePixelArtSection() {
  let section = $('pixelart-section');
  if (!section) {
    const gen = $('section-generate');
    if (!gen) return; // reportar: sem #section-generate para inserir a seção
    section = buildPixelArtSection();
    const actions = gen.querySelector('.generate-actions');
    if (actions) gen.insertBefore(section, actions);
    else gen.appendChild(section);
  } else {
    // seção criada pelo shell (index.html): garante o canvas de prévia, que
    // não faz parte dos ids do contrato (4.2), para a prévia client-side rodar
    ensurePixelPreviewCanvas(section);
  }
  wirePixelArtControls(section);
}

/** Garante um #pixelart-preview dentro da seção (caso o shell não o crie). */
function ensurePixelPreviewCanvas(section) {
  if ($('pixelart-preview')) return;
  const wrap = document.createElement('div');
  wrap.className = 'pixelart-preview-wrap checker-bg';
  const canvas = document.createElement('canvas');
  canvas.id = 'pixelart-preview';
  canvas.className = 'pixelated pixelart-preview hidden';
  const hint = document.createElement('span');
  hint.className = 'hint pixelart-preview-hint';
  hint.textContent = 'Envie uma imagem e escolha uma resolução para ver a prévia aproximada.';
  wrap.append(canvas, hint);
  (section.querySelector('.pixelart-body') || section).appendChild(wrap);
}

function buildPixelArtSection() {
  const section = document.createElement('section');
  section.id = 'pixelart-section';
  section.className = 'pixelart-section';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'pixelart-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  const tLabel = document.createElement('span');
  tLabel.textContent = 'Pixel art (pós-processo)';
  const chevron = document.createElement('span');
  chevron.className = 'pixelart-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '▸';
  toggle.append(tLabel, chevron);

  const body = document.createElement('div');
  body.className = 'pixelart-body hidden';

  const controls = document.createElement('div');
  controls.className = 'pixelart-controls';

  // resolução
  const sizeField = document.createElement('label');
  sizeField.className = 'field';
  const sizeLabel = document.createElement('span');
  sizeLabel.textContent = 'Resolução (lado maior)';
  const sizeSelect = document.createElement('select');
  sizeSelect.id = 'pixelate-size';
  for (const { value, label } of PIXELATE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    if (value === '0') opt.selected = true;
    sizeSelect.appendChild(opt);
  }
  sizeField.append(sizeLabel, sizeSelect);

  // cores
  const colorsField = document.createElement('label');
  colorsField.className = 'field';
  const colorsLabel = document.createElement('span');
  colorsLabel.append(document.createTextNode('Cores: '));
  const colorsValue = document.createElement('span');
  colorsValue.id = 'pixel-colors-value';
  colorsValue.className = 'pixelart-value';
  colorsValue.textContent = '24';
  colorsLabel.appendChild(colorsValue);
  const colorsInput = document.createElement('input');
  colorsInput.type = 'range';
  colorsInput.id = 'pixel-colors';
  colorsInput.min = '8';
  colorsInput.max = '64';
  colorsInput.step = '1';
  colorsInput.value = '24';
  colorsField.append(colorsLabel, colorsInput);

  // dither
  const ditherCheck = document.createElement('label');
  ditherCheck.className = 'check pixelart-dither';
  const ditherInput = document.createElement('input');
  ditherInput.type = 'checkbox';
  ditherInput.id = 'pixel-dither';
  const ditherText = document.createElement('span');
  ditherText.textContent = 'Dithering (Floyd–Steinberg)';
  ditherCheck.append(ditherInput, ditherText);

  controls.append(sizeField, colorsField, ditherCheck);

  const previewWrap = document.createElement('div');
  previewWrap.className = 'pixelart-preview-wrap checker-bg';
  const canvas = document.createElement('canvas');
  canvas.id = 'pixelart-preview';
  canvas.className = 'pixelated pixelart-preview hidden';
  const hint = document.createElement('span');
  hint.className = 'hint pixelart-preview-hint';
  hint.textContent = 'Envie uma imagem e escolha uma resolução para ver a prévia aproximada.';
  previewWrap.append(canvas, hint);

  body.append(controls, previewWrap);
  section.append(toggle, body);
  return section;
}

function wirePixelArtControls(section) {
  const toggle = section.querySelector('.pixelart-toggle');
  const body = section.querySelector('.pixelart-body');
  if (toggle && body && !toggle.dataset.wired) {
    toggle.dataset.wired = '1';
    toggle.addEventListener('click', () => {
      const open = body.classList.toggle('hidden') === false;
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      section.classList.toggle('open', open);
      if (open) renderPixelPreview();
    });
  }
  const sizeSelect = $('pixelate-size');
  if (sizeSelect && !sizeSelect.dataset.wired) {
    sizeSelect.dataset.wired = '1';
    sizeSelect.addEventListener('change', renderPixelPreview);
  }
  const colorsInput = $('pixel-colors');
  if (colorsInput && !colorsInput.dataset.wired) {
    colorsInput.dataset.wired = '1';
    colorsInput.addEventListener('input', () => {
      const valEl = $('pixel-colors-value');
      if (valEl) valEl.textContent = String(colorsInput.value);
      renderPixelPreview();
    });
  }
  const ditherInput = $('pixel-dither');
  if (ditherInput && !ditherInput.dataset.wired) {
    ditherInput.dataset.wired = '1';
    ditherInput.addEventListener('change', renderPixelPreview);
  }
}

function loadPixelPreviewImage(url) {
  if (!url) {
    state.pixelPreviewImg = null;
    renderPixelPreview();
    return;
  }
  const img = new Image();
  img.onload = () => {
    if (state.previewUrl === url) {
      state.pixelPreviewImg = img;
      renderPixelPreview();
    }
  };
  img.onerror = () => {
    if (state.previewUrl === url) {
      state.pixelPreviewImg = null;
      renderPixelPreview();
    }
  };
  img.src = url;
}

// Bayer 4×4 (0..15) para um dithering ordenado aproximado na prévia.
const BAYER_4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/**
 * Posteriza a imagem no local (RGB) e binariza o alfa em 128 — espelha, de
 * forma aproximada, o que backend/core/pixelize.py faz (quantização de paleta
 * + alfa binário). `colors` (8–64) vira níveis por canal via raiz cúbica
 * (cubo RGB): 8→2³, 64→4³.
 */
function posterizeImageData(imageData, colors, dither) {
  const levels = Math.max(2, Math.min(6, Math.round(Math.cbrt(Math.max(8, colors)))));
  const step = 255 / (levels - 1);
  const d = imageData.data;
  const w = imageData.width;
  for (let i = 0; i < d.length; i += 4) {
    const px = i >> 2;
    let bias = 0;
    if (dither) {
      const x = px % w;
      const y = (px / w) | 0;
      bias = (BAYER_4[(y & 3) * 4 + (x & 3)] / 16 - 0.5) * step;
    }
    for (let c = 0; c < 3; c += 1) {
      const v = Math.round((d[i + c] + bias) / step) * step;
      d[i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    d[i + 3] = d[i + 3] >= 128 ? 255 : 0;
  }
}

/** Desenha a prévia aproximada (nearest + posterize) do upload atual. */
function renderPixelPreview() {
  const canvas = $('pixelart-preview');
  if (!canvas) return;
  const hint = document.querySelector('.pixelart-preview-hint');
  const sizeSelect = $('pixelate-size');
  const target = sizeSelect ? parseInt(sizeSelect.value, 10) || 0 : 0;
  const img = state.pixelPreviewImg;

  if (!target || !img || !img.complete || !img.naturalWidth) {
    canvas.classList.add('hidden');
    if (hint) {
      hint.classList.remove('hidden');
      hint.textContent = !img
        ? 'Envie uma imagem e escolha uma resolução para ver a prévia aproximada.'
        : 'Escolha uma resolução (32–128) para ver a prévia aproximada.';
    }
    return;
  }
  if (hint) hint.classList.add('hidden');
  canvas.classList.remove('hidden');

  const colorsInput = $('pixel-colors');
  const colors = colorsInput ? parseInt(colorsInput.value, 10) || 24 : 24;
  const dither = $('pixel-dither') ? $('pixel-dither').checked : false;

  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  const dscale = target / Math.max(nw, nh);
  const dw = Math.max(1, Math.round(nw * dscale));
  const dh = Math.max(1, Math.round(nh * dscale));

  const small = document.createElement('canvas');
  small.width = dw;
  small.height = dh;
  const sctx = small.getContext('2d');
  sctx.imageSmoothingEnabled = false;
  sctx.save();
  sctx.translate(state.flipX ? dw : 0, state.flipY ? dh : 0);
  sctx.scale(state.flipX ? -1 : 1, state.flipY ? -1 : 1);
  sctx.drawImage(img, 0, 0, dw, dh);
  sctx.restore();
  try {
    const data = sctx.getImageData(0, 0, dw, dh);
    posterizeImageData(data, colors, dither);
    sctx.putImageData(data, 0, 0);
  } catch (err) {
    // getImageData pode falhar se a origem for "tainted"; mantém o downscale sem posterizar
  }

  const upscale = PIXEL_PREVIEW_MAX / Math.max(dw, dh);
  canvas.width = Math.max(1, Math.round(dw * upscale));
  canvas.height = Math.max(1, Math.round(dh * upscale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
}

/** Anexa os campos de pixel art + identidade LoRA ao FormData do generate. */
function appendGenerateExtras(form) {
  const sizeSelect = $('pixelate-size');
  if (sizeSelect) {
    form.append('pixelate', sizeSelect.value || '0');
    const colorsInput = $('pixel-colors');
    if (colorsInput) form.append('pixel_colors', String(parseInt(colorsInput.value, 10) || 24));
    const ditherInput = $('pixel-dither');
    if (ditherInput) form.append('pixel_dither', ditherInput.checked ? 'true' : 'false');
  }
  const loraSelect = $('lora-identity-select');
  if (loraSelect && loraSelect.value) form.append('lora_project', loraSelect.value);
}

/* ---------------- geração ---------------- */

function setGenerateBusy(busy, label) {
  const btnGen = $('btn-generate');
  const btnVar = $('btn-variations');
  btnGen.disabled = busy;
  btnVar.disabled = busy;
  btnGen.textContent = busy ? (label || 'Gerando…') : 'Gerar personagem';
}

async function cancelGenerate() {
  if (!state.currentJobId) return;
  const btn = $('btn-cancel-generate');
  btn.disabled = true;
  try {
    await fetchJson(`/api/jobs/${encodeURIComponent(state.currentJobId)}/cancel`, {
      method: 'POST',
    });
    // o polling detecta o status "cancelled" e encerra a UI
  } catch (err) {
    showToast(err.message);
    btn.disabled = false;
  }
}

/**
 * Gera o personagem (animation=idle, frames=1 — o movimento agora nasce no
 * Estúdio). `opts.seed` força uma seed (fluxo "Usar esta" das variações);
 * `opts.variations` > 1 gera N variações sem criar projeto.
 */
async function generate(opts = {}) {
  if (!state.file) {
    showToast('Selecione uma imagem do personagem primeiro.');
    return;
  }
  const variations = opts.variations || 1;

  const form = new FormData();
  form.append('image', state.file);
  form.append('animation', 'idle');
  form.append('frames', '1');
  form.append('size', $('input-size').value);
  form.append('prompt', $('input-prompt').value.trim());
  form.append('fidelity', $('input-fidelity').value);
  const seedRaw = opts.seed !== undefined ? String(opts.seed) : $('input-seed').value.trim();
  if (seedRaw !== '' && !Number.isNaN(parseInt(seedRaw, 10))) {
    form.append('seed', String(parseInt(seedRaw, 10)));
  }
  form.append('remove_bg', $('input-remove-bg').checked ? 'true' : 'false');
  form.append('make_rig', 'true');
  form.append('flip_x', state.flipX ? 'true' : 'false');
  form.append('flip_y', state.flipY ? 'true' : 'false');
  appendGenerateExtras(form); // pixel art (pixelate/pixel_colors/pixel_dither) + lora_project
  if (variations > 1) form.append('variations', String(variations));
  const projectName = $('input-project-name').value.trim();
  if (projectName !== '') form.append('project_name', projectName);

  const box = $('generate-progress');
  const fill = $('generate-progress-fill');
  const msg = $('generate-progress-msg');
  const btnCancel = $('btn-cancel-generate');

  const finishUi = () => {
    state.currentJobId = null;
    setGenerateBusy(false);
    box.classList.add('hidden');
  };

  hideVariations();
  setGenerateBusy(true, variations > 1 ? 'Gerando variações…' : 'Gerando…');
  box.classList.remove('hidden');
  fill.style.width = '0%';
  msg.textContent = 'Enviando imagem…';
  btnCancel.disabled = true;

  let data;
  try {
    data = await fetchJson('/api/generate', { method: 'POST', body: form });
  } catch (err) {
    finishUi();
    showToast(err.message);
    return;
  }

  state.currentJobId = data.job_id;
  btnCancel.disabled = false;

  if (state.cancelGenerateJob) state.cancelGenerateJob();
  state.cancelGenerateJob = pollJob(data.job_id, {
    onUpdate(job) {
      fill.style.width = `${job.progress}%`;
      msg.textContent = job.message || '';
    },
    onDone(job) {
      state.cancelGenerateJob = null;
      finishUi();
      const result = job.result || {};
      if (variations > 1 && Array.isArray(result.variations)) {
        showVariations(result.variations);
      } else {
        showResult(result);
        loadProjects();
      }
    },
    onCancelled() {
      state.cancelGenerateJob = null;
      finishUi();
      showToast('Geração cancelada', 'success');
    },
    onError(message) {
      state.cancelGenerateJob = null;
      finishUi();
      showToast(message);
    },
  });
}

/* ---------------- variações ---------------- */

function hideVariations() {
  const grid = $('variations-grid');
  grid.replaceChildren();
  grid.classList.add('hidden');
}

function showVariations(variations) {
  const grid = $('variations-grid');
  grid.replaceChildren();
  grid.classList.remove('hidden');
  for (const variant of variations) {
    const card = document.createElement('div');
    card.className = 'variation-card';

    const img = document.createElement('img');
    img.src = variant.url;
    img.alt = `Variação com seed ${variant.seed}`;
    img.loading = 'lazy';

    const seed = document.createElement('span');
    seed.className = 'variation-seed';
    seed.textContent = `seed ${variant.seed}`;

    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'btn btn-primary btn-small';
    use.textContent = 'Usar esta';
    use.addEventListener('click', () => {
      $('input-seed').value = String(variant.seed);
      generate({ seed: variant.seed });
    });

    card.append(img, seed, use);
    grid.appendChild(card);
  }
  grid.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ---------------- importar sprite ---------------- */

async function importSprite() {
  if (!state.file) {
    showToast('Selecione a imagem do sprite primeiro (área acima).');
    return;
  }
  const btn = $('btn-import-sprite');
  btn.disabled = true;
  btn.textContent = 'Importando…';
  try {
    const form = new FormData();
    form.append('image', state.file);
    const projectName = $('input-project-name').value.trim();
    if (projectName !== '') form.append('project_name', projectName);
    form.append('remove_bg', $('input-remove-bg').checked ? 'true' : 'false');
    form.append('flip_x', state.flipX ? 'true' : 'false');
    form.append('flip_y', state.flipY ? 'true' : 'false');
    form.append('base_rig', 'humanoid');
    const result = await fetchJson('/api/import', { method: 'POST', body: form });
    showResult(result, { scroll: false });
    loadProjects();
    showToast('Sprite importado! Abrindo no Estúdio…', 'success');
    if (result.project) await openInStudio(result.project);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Importar sprite';
  }
}

/* ---------------- Estúdio ---------------- */

async function openInStudio(slug) {
  if (!slug) return;
  try {
    // lora.js (painel #lora-panel) não é importado por studio.js — carregamos
    // aqui, em paralelo, para que initLoraPanel() registre studio.on('open')
    // ANTES de openStudio emitir "open".
    const [mod] = await Promise.all([
      import('./studio/studio.js'),
      import('./lora.js').catch((err) => {
        console.error('Falha ao carregar o painel de identidade (LoRA):', err);
      }),
    ]);
    await mod.openStudio(slug);
  } catch (err) {
    console.error(err);
    showToast('Não foi possível abrir o Estúdio: módulos ainda indisponíveis.');
  }
}

/* ---------------- resultado ---------------- */

function makeDownloadLink(url, label) {
  const a = document.createElement('a');
  a.className = 'download-link';
  a.href = url;
  a.setAttribute('download', '');
  a.textContent = label;
  return a;
}

/**
 * Exibe um resultado (do job de geração ou de um projeto da galeria).
 * @param {object} result contrato do job: {project, spritesheet_url, base_url,
 *   frame_urls, rig_url, metadata?} — urls SEM cache-buster.
 * @param {{version?: number|null, scroll?: boolean}} [opts] `version` aplica
 *   `?v=` em todas as urls carregadas (após edição de rig); `scroll: false`
 *   evita rolar até a seção (ex.: recarga após salvar bones).
 */
function showResult(result, opts = {}) {
  if (!result) {
    showToast('O processamento terminou sem resultado.');
    return;
  }
  const version = opts.version || null;
  const v = (url) => (version && url ? withVersion(url, version) : url);

  closeBoneEditor();

  const slugMatch = /^\/output\/([^/]+)\//.exec(result.base_url || result.spritesheet_url || '');
  state.currentProject = result.project || (slugMatch ? slugMatch[1] : null);
  state.currentResult = result;

  const section = $('section-result');
  section.classList.remove('hidden');

  // player de animação
  if (!state.player) state.player = new AnimationPlayer($('player-container'));
  state.player
    .setFrames((result.frame_urls || []).map((url) => v(url)))
    .catch((err) => showToast(err.message));

  // spritesheet
  const sheet = $('result-spritesheet');
  if (result.spritesheet_url) sheet.src = v(result.spritesheet_url);
  else sheet.removeAttribute('src');

  // downloads
  const downloads = $('download-links');
  downloads.replaceChildren();
  if (result.spritesheet_url) {
    downloads.appendChild(makeDownloadLink(v(result.spritesheet_url), 'spritesheet.png'));
  }
  if (result.rig_url) {
    downloads.appendChild(makeDownloadLink(v(result.rig_url), 'skeleton.json'));
  }
  (result.frame_urls || []).forEach((url, i) => {
    downloads.appendChild(makeDownloadLink(v(url), `frame ${String(i).padStart(2, '0')}`));
  });

  // rig
  const rigSection = $('rig-section');
  const rigContainer = $('rig-container');
  // Cancela a carga pendente do viewer anterior antes de criar um novo —
  // evita que um load atrasado sobrescreva/apague o rig mais recente.
  if (state.rigViewer) {
    state.rigViewer.destroy();
    state.rigViewer = null;
  }
  rigContainer.replaceChildren();
  if (result.rig_url) {
    rigSection.classList.remove('hidden');
    const viewer = new RigViewer(rigContainer);
    state.rigViewer = viewer;
    viewer.load(result.rig_url, { version }).catch((err) => {
      if (state.rigViewer !== viewer) return; // erro de uma carga antiga: ignora
      rigSection.classList.add('hidden');
      showToast(err.message);
    });
  } else {
    rigSection.classList.add('hidden');
    state.rigViewer = null;
  }
  $('btn-edit-bones').classList.toggle('hidden', !canEditBones());
  $('btn-open-studio').classList.toggle('hidden', !state.currentProject);

  if (opts.scroll !== false) {
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

/* ---------------- editor de bones ---------------- */

function canEditBones() {
  const r = state.currentResult;
  return Boolean(r && r.rig_url && r.base_url && state.currentProject);
}

/** Fecha o modo de edição (se aberto) e volta a exibir o rig viewer. */
function closeBoneEditor() {
  if (state.boneEditor) {
    state.boneEditor.destroy();
    state.boneEditor = null;
  }
  $('bone-editor').classList.add('hidden');
  $('rig-container').classList.remove('hidden');
  $('rig-viewer-hint').classList.remove('hidden');
  const btn = $('btn-edit-bones');
  btn.disabled = false;
  btn.classList.toggle('hidden', !canEditBones());
}

async function enterBoneEdit() {
  if (!canEditBones() || state.boneEditor) return;
  // Captura o resultado exibido AGORA: se outro projeto for aberto durante os
  // awaits abaixo (clique na galeria ou fim de uma geração chamando
  // showResult), aborta em vez de misturar os keypoints de um projeto com a
  // imagem base/rig de outro — e de salvar no projeto errado depois.
  const project = state.currentProject;
  const result = state.currentResult;
  const stale = () =>
    state.currentProject !== project || state.currentResult !== result;
  const btnEdit = $('btn-edit-bones');
  btnEdit.disabled = true;
  try {
    // busca o skeleton.json sempre fresco (os keypoints podem ter sido editados)
    const data = await fetchJson(withVersion(result.rig_url, Date.now()));
    if (stale()) return; // showResult já restaurou o botão para o novo resultado
    const kps = data.keypoints;
    if (!Array.isArray(kps) || kps.length !== 18) {
      throw new Error('Este rig não tem articulações editáveis. Gere o projeto novamente para habilitar o editor.');
    }
    const canvas = data.canvas || { width: 512, height: 512 };
    const editor = new BoneEditor($('bone-editor-canvas'));
    await editor.load({
      baseUrl: result.base_url,
      keypoints: kps,
      width: canvas.width,
      height: canvas.height,
    });
    if (stale() || state.boneEditor) {
      editor.destroy();
      return;
    }
    state.boneEditor = editor;
    $('rig-container').classList.add('hidden');
    $('rig-viewer-hint').classList.add('hidden');
    $('bone-editor').classList.remove('hidden');
    btnEdit.classList.add('hidden');
    btnEdit.disabled = false;
    editor.render(); // re-renderiza já com o layout visível (escala correta)
  } catch (err) {
    if (stale()) return; // erro de uma carga que já não interessa: ignora
    btnEdit.disabled = false;
    showToast(err.message);
  }
}

function cancelBoneEdit() {
  if (state.boneEditor) state.boneEditor.reset(); // restaura os keypoints carregados
  closeBoneEditor();
}

async function saveBones() {
  if (!state.boneEditor || !state.currentProject) return;
  const btnSave = $('btn-save-bones');
  const btnCancel = $('btn-cancel-bones');
  btnSave.disabled = true;
  btnCancel.disabled = true;
  btnSave.textContent = 'Salvando…';
  try {
    const keypoints = state.boneEditor.getKeypoints();
    const resp = await fetchJson(`/api/projects/${encodeURIComponent(state.currentProject)}/rig`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keypoints }),
    });
    const ts = Date.now();
    state.assetsVersion = ts;
    const updated = {
      ...state.currentResult,
      rig_url: resp.rig_url || state.currentResult.rig_url,
      spritesheet_url: resp.spritesheet_url || state.currentResult.spritesheet_url,
      frame_urls: (Array.isArray(resp.frame_urls) && resp.frame_urls.length > 0)
        ? resp.frame_urls
        : state.currentResult.frame_urls,
    };
    // recarrega rig viewer, spritesheet, frames do player e downloads com ?v=<timestamp>
    showResult(updated, { version: ts, scroll: false });
    showToast('Rig atualizado', 'success');
    loadProjects();
  } catch (err) {
    showToast(err.message);
  } finally {
    btnSave.disabled = false;
    btnCancel.disabled = false;
    btnSave.textContent = 'Salvar bones';
  }
}

/* ---------------- projetos ---------------- */

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function openProject(project) {
  const anyUrl = project.base_url || project.spritesheet_url || '';
  const match = /^\/output\/([^/]+)\//.exec(anyUrl);
  if (!match) {
    showToast('Não foi possível localizar os arquivos deste projeto.');
    return;
  }
  const slug = match[1];
  let frameUrls = Array.isArray(project.frame_urls) ? project.frame_urls.slice() : [];
  if (frameUrls.length === 0) {
    for (let i = 0; i < project.frames; i += 1) {
      frameUrls.push(`/output/${slug}/frames/frame_${String(i).padStart(2, '0')}.png`);
    }
  }
  showResult({
    project: slug,
    spritesheet_url: project.spritesheet_url,
    base_url: project.base_url || `/output/${slug}/base.png`,
    frame_urls: frameUrls,
    rig_url: project.has_rig ? project.rig_url : null,
    engine: project.engine,
    size: project.size,
  }, { version: state.assetsVersion || null });
}

function projectSlug(project) {
  const anyUrl = project.base_url || project.spritesheet_url || '';
  const match = /^\/output\/([^/]+)\//.exec(anyUrl);
  return match ? match[1] : null;
}

async function deleteProject(project) {
  const slug = projectSlug(project);
  if (!slug) {
    showToast('Não foi possível localizar os arquivos deste projeto.');
    return;
  }
  if (!window.confirm(`Excluir o projeto "${project.name}"? Esta ação não pode ser desfeita.`)) {
    return;
  }
  try {
    await fetchJson(`/api/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    showToast('Projeto excluído.', 'success');
    if (state.currentProject === slug) {
      $('section-result').classList.add('hidden');
      state.currentProject = null;
      state.currentResult = null;
    }
    loadProjects();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadProjects() {
  const grid = $('projects-grid');
  const empty = $('projects-empty');
  let projects;
  try {
    projects = await fetchJson('/api/projects');
  } catch (err) {
    showToast(err.message);
    return;
  }

  grid.replaceChildren();
  empty.classList.toggle('hidden', projects.length > 0);

  for (const project of projects) {
    const card = document.createElement('div');
    card.className = 'project-card';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;

    const thumb = document.createElement('div');
    thumb.className = 'project-thumb checker-bg';
    const img = document.createElement('img');
    img.className = 'pixelated';
    img.src = state.assetsVersion
      ? withVersion(project.spritesheet_url, state.assetsVersion)
      : project.spritesheet_url;
    img.alt = `Spritesheet do projeto ${project.name}`;
    img.loading = 'lazy';
    thumb.appendChild(img);

    const name = document.createElement('span');
    name.className = 'project-name';
    name.textContent = project.name;

    const meta = document.createElement('span');
    meta.className = 'project-meta';
    const metaParts = [animationLabel(project.animation), `${project.frames} frames`];
    if (project.size) metaParts.push(`${project.size}px`);
    const dateStr = formatDate(project.created_at);
    if (dateStr) metaParts.push(dateStr);
    meta.textContent = metaParts.join(' · ');

    card.append(thumb, name, meta);

    const animCount = Number(
      project.animations !== undefined ? project.animations : project.animations_count,
    );
    const isCutout = project.engine ? project.engine === 'cutout' : Boolean(project.mock);
    if (project.has_rig || isCutout || animCount > 0) {
      const tags = document.createElement('span');
      tags.className = 'project-tags';
      if (project.has_rig) {
        const tag = document.createElement('span');
        tag.className = 'project-tag';
        tag.textContent = 'rig';
        tags.appendChild(tag);
      }
      if (isCutout) {
        const tag = document.createElement('span');
        tag.className = 'project-tag tag-cutout';
        tag.textContent = 'recorte';
        tags.appendChild(tag);
      }
      if (animCount > 0) {
        const tag = document.createElement('span');
        tag.className = 'project-tag';
        tag.textContent = animCount === 1 ? '1 animação' : `${animCount} animações`;
        tags.appendChild(tag);
      }
      card.appendChild(tags);
    }

    const actions = document.createElement('div');
    actions.className = 'project-actions';
    const btnStudio = document.createElement('button');
    btnStudio.type = 'button';
    btnStudio.className = 'btn btn-outline';
    btnStudio.textContent = 'Abrir no Estúdio';
    btnStudio.addEventListener('click', (e) => {
      e.stopPropagation();
      const slug = projectSlug(project);
      if (slug) openInStudio(slug);
      else showToast('Não foi possível localizar os arquivos deste projeto.');
    });
    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'btn btn-ghost btn-danger-soft';
    btnDelete.textContent = 'Excluir';
    btnDelete.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteProject(project);
    });
    actions.append(btnStudio, btnDelete);
    card.appendChild(actions);

    card.addEventListener('click', () => openProject(project));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openProject(project);
      }
    });
    grid.appendChild(card);
  }
}

/* ---------------- inicialização ---------------- */

async function init() {
  setupDropzone();
  ensureGenerateExtras(); // seção pixel art + select de identidade LoRA no formulário
  $('btn-generate').addEventListener('click', () => generate());
  $('btn-variations').addEventListener('click', () => generate({ variations: 4 }));
  $('btn-cancel-generate').addEventListener('click', cancelGenerate);
  $('btn-import-sprite').addEventListener('click', importSprite);
  $('btn-download-models').addEventListener('click', downloadModels);
  $('btn-edit-bones').addEventListener('click', enterBoneEdit);
  $('btn-save-bones').addEventListener('click', saveBones);
  $('btn-cancel-bones').addEventListener('click', cancelBoneEdit);
  $('btn-open-studio').addEventListener('click', () => {
    if (state.currentProject) openInStudio(state.currentProject);
  });
  const fidelity = $('input-fidelity');
  fidelity.addEventListener('input', () => {
    $('fidelity-value').textContent = Number(fidelity.value).toFixed(2);
  });
  // ao voltar do Estúdio, a galeria pode ter novos assets/animações e uma
  // identidade LoRA pode ter sido treinada -> reavalia o select de identidade
  window.addEventListener('studio-closed', () => {
    loadProjects();
    refreshLoraIdentities();
  });
  loadSystem();
  await loadAnimations();
  await loadProjects();
  refreshLoraIdentities();
}

init();
