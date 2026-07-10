/**
 * lora.js — painel "Identidade (LoRA)" do Estúdio (frente PRO-LORA, Parte 3.6).
 *
 * Monta a UI DENTRO do container #lora-panel (criado por outra frente no
 * index.html). O container é selecionado em runtime: se ainda não existir
 * quando este módulo carrega, um MutationObserver espera ele aparecer —
 * este arquivo nunca cria o container nem toca no index.html.
 *
 * Fluxo:
 *   - studio.on("open")  -> GET /api/projects/{slug}/lora -> render do estado
 *   - "Treinar identidade (LoRA)" -> POST /api/projects/{slug}/lora/train
 *     ({steps}) -> job; barra de progresso via polling de /api/jobs/{id};
 *     "Cancelar" -> POST /api/jobs/{id}/cancel
 *   - treinado: data/passos/duração + "Treinar novamente" e "Excluir"
 *     (DELETE /api/projects/{slug}/lora, com confirmação)
 *   - erros do backend viram toast (#toast-container)
 *
 * Segurança: nenhum innerHTML com dados do servidor — só createElement /
 * textContent.
 */

import { studio } from './studio/state.js';

const POLL_INTERVAL_MS = 700;
const MIN_DATASET_IMAGES = 4;
const STEP_CHOICES = [
  { value: 400, label: 'Rápido (400 passos)' },
  { value: 800, label: 'Padrão (800 passos)' },
  { value: 1200, label: 'Alto (1200 passos)' },
];
const DEFAULT_STEPS = 800;

const state = {
  panel: null,       // o container #lora-panel (quando encontrado)
  slug: null,        // projeto aberto no Estúdio
  status: null,      // resposta do GET /lora ({trained, train?}) ou null
  loading: false,
  unavailable: false, // GET /lora falhou (ex.: backend antigo sem o endpoint)
  mockMode: null,    // null = ainda não consultou /api/system
  stepsChoice: DEFAULT_STEPS,
  stopPoll: null,    // função que interrompe o polling do job atual
  training: null,    // {jobId, progress, message} durante o treino
  initialized: false,
};

// jobs de treino em andamento por projeto — permite fechar/reabrir o
// Estúdio sem perder a barra de progresso do treino que continua no server
const activeTrainJobs = new Map(); // slug -> jobId

/* ---------------- utilitários (locais; app.js não exporta os dele) ------- */

function showToast(message, type = 'error') {
  const container = document.getElementById('toast-container');
  if (!container) return;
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
    // corpo não era JSON — mensagem genérica abaixo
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

/** Polling de /api/jobs/{id}; retorna função de parada (sem vazamentos). */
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
        stop();
        onError(await readDetail(res));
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
        onCancelled(job);
      } else if (job.status === 'error') {
        stop();
        onError(job.error || 'Erro desconhecido durante o treino.');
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

function fmtDuration(totalSeconds) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  const rest = s % 60;
  return rest > 0 ? `${min} min ${rest} s` : `${min} min`;
}

function fmtDate(iso) {
  try {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString('pt-BR', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
      });
    }
  } catch (err) {
    // cai no texto cru abaixo
  }
  return String(iso || '');
}

function el(tag, className, textContent) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textContent !== undefined) node.textContent = textContent;
  return node;
}

function button(label, className, onClick) {
  const btn = el('button', className, label);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}

/* ---------------- dados ---------------- */

async function ensureSystemInfo() {
  if (state.mockMode !== null) return;
  try {
    const sys = await fetchJson('/api/system');
    state.mockMode = Boolean(sys.mock_mode);
  } catch (err) {
    state.mockMode = false; // sem resposta: deixa o backend decidir no POST
  }
}

async function loadStatus(slug) {
  state.loading = true;
  state.unavailable = false;
  state.status = null;
  render();
  try {
    await ensureSystemInfo();
    const status = await fetchJson(
      `/api/projects/${encodeURIComponent(slug)}/lora?v=${Date.now()}`
    );
    if (state.slug !== slug) return; // trocou de projeto durante o fetch
    state.status = status && typeof status === 'object' ? status : { trained: false };
  } catch (err) {
    if (state.slug !== slug) return;
    state.unavailable = true;
  } finally {
    if (state.slug === slug) {
      state.loading = false;
      render();
    }
  }
}

/* ---------------- treino ---------------- */

async function startTraining() {
  const slug = state.slug;
  if (!slug || state.training) return;
  try {
    const resp = await fetchJson(
      `/api/projects/${encodeURIComponent(slug)}/lora/train`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steps: state.stepsChoice }),
      }
    );
    attachToJob(slug, String(resp.job_id));
  } catch (err) {
    showToast(err.message);
  }
}

/** Conecta o painel a um job de treino (novo ou retomado ao reabrir). */
function attachToJob(slug, jobId) {
  activeTrainJobs.set(slug, jobId);
  if (state.stopPoll) state.stopPoll();
  state.training = { jobId, progress: 0, message: 'Iniciando o treino...' };
  render();

  state.stopPoll = pollJob(jobId, {
    onUpdate(job) {
      if (state.slug !== slug || !state.training) return;
      state.training.progress = Number(job.progress) || 0;
      state.training.message = String(job.message || '');
      renderProgressOnly();
    },
    onDone() {
      activeTrainJobs.delete(slug);
      state.stopPoll = null;
      if (state.slug !== slug) return;
      state.training = null;
      showToast('Identidade LoRA treinada com sucesso.', 'success');
      loadStatus(slug);
    },
    onError(message) {
      activeTrainJobs.delete(slug);
      state.stopPoll = null;
      if (state.slug !== slug) return;
      state.training = null;
      showToast(message);
      loadStatus(slug);
    },
    onCancelled() {
      activeTrainJobs.delete(slug);
      state.stopPoll = null;
      if (state.slug !== slug) return;
      state.training = null;
      showToast('Treino de identidade cancelado.', 'success');
      loadStatus(slug);
    },
  });
}

async function cancelTraining() {
  if (!state.training) return;
  try {
    await fetchJson(
      `/api/jobs/${encodeURIComponent(state.training.jobId)}/cancel`,
      { method: 'POST' }
    );
    // o polling percebe o status "cancelled" e finaliza o fluxo
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteLora() {
  const slug = state.slug;
  if (!slug) return;
  const ok = window.confirm(
    'Excluir a identidade LoRA treinada deste projeto? ' +
    'Será preciso treinar de novo para usá-la.'
  );
  if (!ok) return;
  try {
    await fetchJson(`/api/projects/${encodeURIComponent(slug)}/lora`, {
      method: 'DELETE',
    });
    showToast('Identidade LoRA excluída.', 'success');
    loadStatus(slug);
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------------- render ---------------- */

function collectionCount() {
  return Array.isArray(studio.images) ? studio.images.length : 0;
}

function renderProgressOnly() {
  if (!state.panel || !state.training) return;
  const bar = state.panel.querySelector('.lora-progress-fill');
  const label = state.panel.querySelector('.lora-progress-label');
  if (bar) bar.style.width = `${Math.max(0, Math.min(100, state.training.progress))}%`;
  if (label) {
    label.textContent =
      `${state.training.message} (${Math.round(state.training.progress)}%)`;
  }
}

function render() {
  const panel = state.panel;
  if (!panel) return;
  panel.textContent = ''; // limpa (sem innerHTML)
  panel.classList.add('lora-panel-ready');

  const title = el('h3', 'lora-title', 'Identidade (LoRA)');
  title.style.margin = '0 0 4px';
  panel.appendChild(title);

  if (!state.slug) {
    panel.appendChild(el('p', 'lora-hint', 'Abra um projeto para treinar a identidade.'));
    return;
  }
  if (state.loading) {
    panel.appendChild(el('p', 'lora-hint', 'Carregando informações da identidade...'));
    return;
  }
  if (state.unavailable) {
    panel.appendChild(el(
      'p', 'lora-hint',
      'O recurso de identidade LoRA não está disponível no servidor.'
    ));
    return;
  }

  // ---------------- treino em andamento
  if (state.training) {
    panel.appendChild(el(
      'p', 'lora-hint',
      'Treinando a identidade do personagem. Você pode continuar animando — o treino roda em segundo plano.'
    ));

    const track = el('div', 'lora-progress');
    track.style.cssText =
      'height:8px;border-radius:4px;background:rgba(139,92,246,.18);overflow:hidden;margin:8px 0 4px;';
    const fill = el('div', 'lora-progress-fill');
    fill.style.cssText =
      'height:100%;width:0%;border-radius:4px;background:#8b5cf6;transition:width .4s;';
    track.appendChild(fill);
    panel.appendChild(track);

    const label = el('p', 'lora-progress-label', 'Iniciando o treino...');
    label.style.cssText = 'font-size:12px;opacity:.8;margin:0 0 8px;';
    panel.appendChild(label);

    panel.appendChild(button('Cancelar treino', 'btn btn-outline lora-cancel', cancelTraining));
    renderProgressOnly();
    return;
  }

  const trained = Boolean(state.status && state.status.trained);

  // ---------------- já treinado: status + excluir + retreinar
  if (trained) {
    const badge = el('p', 'lora-status-ok', 'Identidade treinada ✓');
    badge.style.cssText = 'color:#34d399;font-weight:600;margin:0 0 6px;';
    panel.appendChild(badge);

    const train = (state.status && state.status.train) || null;
    if (train) {
      const list = el('ul', 'lora-train-info');
      list.style.cssText =
        'list-style:none;padding:0;margin:0 0 8px;font-size:12px;opacity:.85;';
      const rows = [];
      if (train.finished_at) rows.push(`Treinada em: ${fmtDate(train.finished_at)}`);
      if (train.steps) rows.push(`Passos: ${train.steps}`);
      if (train.duration_s) rows.push(`Duração: ${fmtDuration(train.duration_s)}`);
      if (train.num_images) rows.push(`Imagens no dataset: ${train.num_images}`);
      rows.forEach((row) => list.appendChild(el('li', null, row)));
      panel.appendChild(list);
    }

    panel.appendChild(el(
      'p', 'lora-hint',
      'Na geração de personagem, escolha este projeto no campo "Identidade" para manter cores e traje.'
    ));

    const actions = el('div', 'lora-actions');
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;';
    actions.appendChild(button('Treinar novamente', 'btn btn-outline lora-retrain', startTraining));
    const remove = button('Excluir identidade', 'btn studio-btn-danger lora-delete', deleteLora);
    actions.appendChild(remove);
    panel.appendChild(actions);
    return;
  }

  // ---------------- ainda não treinado
  panel.appendChild(el(
    'p', 'lora-hint',
    'Treine um LoRA com as imagens da coleção para manter a identidade do personagem (capacete, cores, traje) em novas gerações.'
  ));

  const count = collectionCount();
  const enoughImages = count >= MIN_DATASET_IMAGES;
  if (!enoughImages) {
    const warn = el(
      'p', 'lora-warn',
      `A coleção tem ${count} imagem(ns); o treino precisa de pelo menos ` +
      `${MIN_DATASET_IMAGES}. Dica: use "Gerar 4 variações" e adicione as ` +
      'imagens à coleção.'
    );
    warn.style.cssText = 'color:#fbbf24;font-size:12px;margin:6px 0;';
    panel.appendChild(warn);
  }
  if (state.mockMode) {
    const warn = el(
      'p', 'lora-warn',
      'O treino de LoRA requer a geração por IA real (GPU). Execute install_ai.bat e reinicie o servidor.'
    );
    warn.style.cssText = 'color:#fbbf24;font-size:12px;margin:6px 0;';
    panel.appendChild(warn);
  }

  const stepsRow = el('label', 'lora-steps-row');
  stepsRow.style.cssText =
    'display:flex;align-items:center;gap:6px;font-size:12px;margin:6px 0;';
  stepsRow.appendChild(el('span', null, 'Qualidade:'));
  const select = document.createElement('select');
  select.className = 'lora-steps';
  STEP_CHOICES.forEach(({ value, label }) => {
    const opt = document.createElement('option');
    opt.value = String(value);
    opt.textContent = label;
    if (value === state.stepsChoice) opt.selected = true;
    select.appendChild(opt);
  });
  select.addEventListener('change', () => {
    state.stepsChoice = Number(select.value) || DEFAULT_STEPS;
  });
  stepsRow.appendChild(select);
  panel.appendChild(stepsRow);

  const trainBtn = button(
    'Treinar identidade (LoRA)', 'btn btn-primary lora-train', startTraining
  );
  trainBtn.disabled = !enoughImages || Boolean(state.mockMode);
  panel.appendChild(trainBtn);

  const warning = el(
    'p', 'lora-duration-hint',
    'Aviso: o treino demora cerca de 10 a 20 minutos e usa a GPU de forma intensa. A geração de novos sprites fica em espera enquanto ele roda.'
  );
  warning.style.cssText = 'font-size:12px;opacity:.75;margin:8px 0 0;';
  panel.appendChild(warning);
}

/* ---------------- montagem / ciclo de vida ---------------- */

function onProjectOpen(slug) {
  state.slug = typeof slug === 'string' && slug ? slug : studio.project;
  if (state.stopPoll) {
    state.stopPoll(); // para o polling do projeto anterior (job continua no server)
    state.stopPoll = null;
  }
  state.training = null;
  if (!state.slug) {
    render();
    return;
  }
  const runningJob = activeTrainJobs.get(state.slug);
  if (runningJob) {
    attachToJob(state.slug, runningJob); // retoma a barra do treino em curso
  } else {
    loadStatus(state.slug);
  }
}

function tryMountPanel() {
  if (state.panel && document.contains(state.panel)) return true;
  const panel = document.getElementById('lora-panel');
  if (!panel) return false;
  state.panel = panel;
  render();
  return true;
}

function watchForPanel() {
  if (tryMountPanel()) return;
  const observer = new MutationObserver(() => {
    if (tryMountPanel()) observer.disconnect();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
}

/** Idempotente: chamada automática no import; pode ser chamada por app.js. */
export function initLoraPanel() {
  if (state.initialized) {
    tryMountPanel();
    return;
  }
  state.initialized = true;
  studio.on('open', onProjectOpen);
  // coleção muda (imagens adicionadas) => reavalia o mínimo de 4 imagens
  studio.on('change', () => {
    if (state.slug && !state.training && !state.loading) render();
  });
  // ao FECHAR o Estúdio: interrompe o polling (sem vazamentos) mas mantém o
  // jobId em activeTrainJobs — reabrir o mesmo projeto retoma a barra. O treino
  // continua no servidor; só paramos de consultar enquanto o painel some.
  window.addEventListener('studio-closed', () => {
    if (state.stopPoll) {
      state.stopPoll();
      state.stopPoll = null;
    }
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watchForPanel, { once: true });
  } else {
    watchForPanel();
  }
  if (studio.project) onProjectOpen(studio.project);
}

initLoraPanel();
