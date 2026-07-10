/**
 * anim-io.js — CRUD de animações nomeadas + modal de exportação do Estúdio.
 *
 * Endpoints (contrato docs/ARCHITECTURE.md, PARTE 2):
 *   GET    /api/projects/{slug}/animations                -> [{id,name,fps,length,exported}]
 *   GET    /api/projects/{slug}/animations/{anim}         -> doc
 *   PUT    /api/projects/{slug}/animations/{anim}         -> doc salvo (nome slugificado no server)
 *   DELETE /api/projects/{slug}/animations/{anim}         -> {ok: true}
 *   POST   /api/projects/{slug}/animations/{anim}/export  -> {spritesheet_url, frame_urls, gif_url, descriptor_url}
 *
 * O painel de animações é montado dentro de #studio-right; o modal de
 * exportação dentro de #studio-export-modal (containers criados pelo shell).
 * Toda mutação de keyframes passa pelo store (state.js); este módulo só cuida
 * de carregar/salvar documentos inteiros e da exportação.
 *
 * Ao trocar a animação corrente este módulo também dispara o evento DOM
 * "studio:anim" em document (ouvido por timeline.js), além de usar a API do
 * store quando disponível.
 */

import { studio } from './state.js';

/* ------------------------------------------------------------------ *
 * utilitários compartilhados (timeline.js importa showToast daqui)     *
 * ------------------------------------------------------------------ */

/** Toast no padrão do app (usa #toast-container; cria se não existir). */
export function showToast(message, type = 'error') {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.setAttribute('aria-live', 'polite');
    document.body.appendChild(container);
  }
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
    /* corpo não era JSON */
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

function slugify(name) {
  const slug = String(name)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'animacao';
}

function projectSlug() {
  const p = studio.project;
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') return p.slug || p.project || p.name || null;
  return null;
}

function withVersion(url, v) {
  if (!url) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${v}`;
}

/** Aguarda um container do contrato existir no DOM (shell é montado por outro módulo). */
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

/* ------------------------------------------------------------------ *
 * estado do módulo                                                     *
 * ------------------------------------------------------------------ */

const A = {
  panel: null,       // <section> do painel de animações
  listEl: null,
  newForm: null,
  exportBtn: null,
  list: [],          // [{id,name,fps,length,exported}]
  currentId: null,   // id (slug) da animação carregada no store
  modal: null,       // refs do modal de exportação
  busy: false,
};

/** id da animação atualmente carregada (usado pelo POST de export). */
export function currentAnimId() {
  return A.currentId;
}

/* ------------------------------------------------------------------ *
 * integração com o store                                               *
 * ------------------------------------------------------------------ */

function announceAnimChange() {
  document.dispatchEvent(new CustomEvent('studio:anim', { detail: { id: A.currentId } }));
}

/**
 * Carrega uma animação no store. Usa studio.loadAnim(id) quando o store a
 * expõe (state.js); senão instala o doc diretamente e avisa via emit/evento.
 */
async function setCurrentAnim(doc, id) {
  A.currentId = id || null;
  if (typeof studio.setPlaying === 'function') studio.setPlaying(false);
  if (id && typeof studio.loadAnim === 'function') {
    await studio.loadAnim(id);
    A.currentId = studio.currentAnimId !== undefined ? studio.currentAnimId : id;
  } else {
    studio.currentAnim = doc;
    if ('currentAnimId' in studio) studio.currentAnimId = id || null;
    if (studio.dirty && typeof studio.dirty === 'object') studio.dirty.anim = false;
    if (typeof studio.setFrame === 'function') studio.setFrame(0);
    if (typeof studio.emit === 'function') {
      try {
        studio.emit('change', null);
      } catch (err) {
        /* store sem emit público */
      }
    }
  }
  announceAnimChange();
  renderList();
}

function confirmDiscardDirty() {
  if (studio.dirty && studio.dirty.anim) {
    return window.confirm('Há alterações não salvas na animação atual. Descartar?');
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * CRUD                                                                 *
 * ------------------------------------------------------------------ */

async function refreshList() {
  const slug = projectSlug();
  if (!slug) return;
  A.list = await fetchJson(`/api/projects/${encodeURIComponent(slug)}/animations`);
  renderList();
}

async function selectAnim(id) {
  if (id === A.currentId) return;
  if (!confirmDiscardDirty()) return;
  const slug = projectSlug();
  try {
    let doc = null;
    if (typeof studio.loadAnim !== 'function') {
      doc = await fetchJson(
        `/api/projects/${encodeURIComponent(slug)}/animations/${encodeURIComponent(id)}`,
      );
    }
    await setCurrentAnim(doc, id);
  } catch (err) {
    showToast(err.message);
  }
}

async function createAnim(name) {
  const slug = projectSlug();
  if (!slug) return;
  try {
    let saved = null;
    let id = slugify(name);
    if (typeof studio.createAnim === 'function') {
      // o store cria (PUT), instala e seleciona
      await studio.createAnim(name);
      id = studio.currentAnimId !== undefined ? studio.currentAnimId : id;
      A.currentId = id;
      announceAnimChange();
    } else {
      const doc = {
        version: 1,
        name: String(name).trim() || id,
        fps: 8,
        length: 8,
        tracks: {},
        root: [],
        swaps: {},
      };
      saved = await fetchJson(
        `/api/projects/${encodeURIComponent(slug)}/animations/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(doc),
        },
      );
      await setCurrentAnim(saved && saved.tracks ? saved : doc, id);
    }
    await refreshList();
    // exibe o que o servidor devolveu (nome slugificado no server)
    const entry = A.list.find((a) => a.id === A.currentId)
      || A.list.find((a) => a.name === (saved && saved.name));
    const shown = entry ? entry.name
      : (saved && saved.name) || (studio.currentAnim && studio.currentAnim.name) || id;
    showToast(`Animação "${shown}" criada.`, 'success');
  } catch (err) {
    showToast(err.message);
  }
}

async function renameAnim(id, newName) {
  const slug = projectSlug();
  const clean = String(newName).trim();
  if (!clean) return;
  try {
    // animação corrente: o PUT parte do doc LOCAL (studio.currentAnim) para
    // não descartar edições não salvas — o refetch do servidor as perderia
    const isCurrent = A.currentId === id && studio.currentAnim
      && studio.currentAnimId === id;
    let doc;
    if (isCurrent) {
      doc = { ...studio.currentAnim, name: clean };
    } else {
      doc = await fetchJson(
        `/api/projects/${encodeURIComponent(slug)}/animations/${encodeURIComponent(id)}`,
      );
      doc.name = clean;
    }
    const saved = await fetchJson(
      `/api/projects/${encodeURIComponent(slug)}/animations/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(doc),
      },
    );
    await refreshList();
    if (isCurrent) {
      // não reinstala o documento (isso zeraria a edição em curso): só
      // atualiza o nome; o doc local inteiro acabou de ser persistido
      studio.currentAnim.name = (saved && saved.name) || clean;
      if (studio.dirty && typeof studio.dirty === 'object') studio.dirty.anim = false;
      if (Array.isArray(studio.animations)) {
        const entry = studio.animations.find((a) => a.id === id);
        if (entry) entry.name = studio.currentAnim.name;
      }
      if (typeof studio.emit === 'function') {
        try {
          studio.emit('change', null);
        } catch (err) {
          /* store sem emit público */
        }
      }
      announceAnimChange();
      renderList();
    } else if (A.currentId === id) {
      // caso residual (store sem doc carregado): comportamento anterior
      const entry = A.list.find((a) => a.id === id)
        || A.list.find((a) => a.name === (saved && saved.name));
      await setCurrentAnim(saved && saved.tracks ? saved : doc, entry ? entry.id : id);
    }
    showToast('Animação renomeada.', 'success');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteAnim(id, name) {
  const slug = projectSlug();
  if (!window.confirm(`Excluir a animação "${name || id}"? A exportação dela também será removida.`)) {
    return;
  }
  try {
    await fetchJson(
      `/api/projects/${encodeURIComponent(slug)}/animations/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    await refreshList();
    if (A.currentId === id) {
      await setCurrentAnim(null, null);
    }
    showToast('Animação excluída.', 'success');
  } catch (err) {
    showToast(err.message);
  }
}

/* ------------------------------------------------------------------ *
 * painel (lista) — montado em #studio-right                            *
 * ------------------------------------------------------------------ */

function buildPanel(right) {
  if (A.panel && right.contains(A.panel)) return;
  ensureCss();

  const panel = document.createElement('section');
  panel.className = 'anim-panel';
  panel.id = 'studio-anims';

  const head = document.createElement('div');
  head.className = 'anim-panel-head';
  const title = document.createElement('h3');
  title.textContent = 'Animações';
  const btnNew = document.createElement('button');
  btnNew.type = 'button';
  btnNew.className = 'btn btn-small btn-outline';
  btnNew.textContent = '+ Nova';
  head.append(title, btnNew);

  // formulário inline de criação
  const form = document.createElement('div');
  form.className = 'anim-new-form hidden';
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 60;
  input.placeholder = 'nome da animação';
  const btnOk = document.createElement('button');
  btnOk.type = 'button';
  btnOk.className = 'btn btn-small btn-primary';
  btnOk.textContent = 'Criar';
  const btnCancel = document.createElement('button');
  btnCancel.type = 'button';
  btnCancel.className = 'btn btn-small btn-ghost';
  btnCancel.textContent = 'Cancelar';
  form.append(input, btnOk, btnCancel);

  const list = document.createElement('ul');
  list.className = 'anim-list';

  const empty = document.createElement('p');
  empty.className = 'hint anim-empty';
  empty.textContent = 'Nenhuma animação ainda. Crie a primeira!';

  const foot = document.createElement('div');
  foot.className = 'anim-panel-foot';
  const btnExport = document.createElement('button');
  btnExport.type = 'button';
  btnExport.className = 'btn btn-small btn-primary';
  btnExport.textContent = 'Exportar…';
  btnExport.disabled = true;
  foot.appendChild(btnExport);

  panel.append(head, form, list, empty, foot);
  right.appendChild(panel);

  const openForm = () => {
    form.classList.remove('hidden');
    input.value = '';
    input.focus();
  };
  const closeForm = () => form.classList.add('hidden');
  const submit = () => {
    const name = input.value.trim();
    if (!name) {
      showToast('Digite um nome para a animação.');
      return;
    }
    closeForm();
    createAnim(name);
  };
  btnNew.addEventListener('click', openForm);
  btnOk.addEventListener('click', submit);
  btnCancel.addEventListener('click', closeForm);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
    if (e.key === 'Escape') closeForm();
  });
  btnExport.addEventListener('click', () => openExportModal());

  A.panel = panel;
  A.listEl = list;
  A.newForm = form;
  A.exportBtn = btnExport;
  A.emptyEl = empty;
}

function renderList() {
  if (!A.listEl) return;
  A.listEl.replaceChildren();
  A.emptyEl.classList.toggle('hidden', A.list.length > 0);
  if (A.exportBtn) A.exportBtn.disabled = !A.currentId;

  for (const anim of A.list) {
    const li = document.createElement('li');
    li.className = 'anim-item';
    if (anim.id === A.currentId) li.classList.add('active');

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'anim-open';
    const nm = document.createElement('span');
    nm.className = 'anim-name';
    nm.textContent = anim.name;
    const meta = document.createElement('span');
    meta.className = 'anim-meta';
    const bits = [`${anim.fps} fps`, `${anim.length} quadros`];
    if (anim.exported) bits.push('exportada');
    meta.textContent = bits.join(' · ');
    open.append(nm, meta);
    open.addEventListener('click', () => selectAnim(anim.id));

    const btnRen = document.createElement('button');
    btnRen.type = 'button';
    btnRen.className = 'anim-icon-btn';
    btnRen.title = 'Renomear';
    btnRen.setAttribute('aria-label', `Renomear animação ${anim.name}`);
    btnRen.textContent = '✎';
    btnRen.addEventListener('click', (e) => {
      e.stopPropagation();
      startInlineRename(li, anim);
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'anim-icon-btn anim-del';
    btnDel.title = 'Excluir';
    btnDel.setAttribute('aria-label', `Excluir animação ${anim.name}`);
    btnDel.textContent = '×';
    btnDel.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteAnim(anim.id, anim.name);
    });

    li.append(open, btnRen, btnDel);
    A.listEl.appendChild(li);
  }
}

function startInlineRename(li, anim) {
  li.replaceChildren();
  li.classList.add('renaming');
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 60;
  input.value = anim.name;
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'btn btn-small btn-primary';
  ok.textContent = 'Ok';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-small btn-ghost';
  cancel.textContent = '×';
  li.append(input, ok, cancel);
  input.focus();
  input.select();

  const done = () => renameAnim(anim.id, input.value);
  ok.addEventListener('click', done);
  cancel.addEventListener('click', () => renderList());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') done();
    if (e.key === 'Escape') renderList();
  });
}

/* ------------------------------------------------------------------ *
 * modal de exportação — #studio-export-modal                           *
 * ------------------------------------------------------------------ */

function buildModal(container) {
  if (A.modal && A.modal.container === container) return;
  ensureCss();
  container.classList.add('tl-modal');
  container.replaceChildren();

  const backdrop = document.createElement('div');
  backdrop.className = 'tl-modal-backdrop';

  const dialog = document.createElement('div');
  dialog.className = 'tl-modal-dialog card';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Exportar animação');

  const head = document.createElement('div');
  head.className = 'tl-modal-head';
  const title = document.createElement('h3');
  title.textContent = 'Exportar animação';
  const animName = document.createElement('span');
  animName.className = 'tl-modal-anim accent';
  const btnClose = document.createElement('button');
  btnClose.type = 'button';
  btnClose.className = 'btn btn-ghost btn-small';
  btnClose.textContent = 'Fechar';
  head.append(title, animName, btnClose);

  const fields = document.createElement('div');
  fields.className = 'tl-modal-fields';

  const colField = document.createElement('label');
  colField.className = 'field';
  const colLabel = document.createElement('span');
  colLabel.textContent = 'Colunas do spritesheet';
  const colInput = document.createElement('input');
  colInput.type = 'number';
  colInput.min = '1';
  colInput.max = '64';
  colInput.step = '1';
  colInput.placeholder = 'todas em 1 linha';
  colField.append(colLabel, colInput);

  const flipXCheck = document.createElement('label');
  flipXCheck.className = 'check';
  const flipXInput = document.createElement('input');
  flipXInput.type = 'checkbox';
  const flipXText = document.createElement('span');
  flipXText.textContent = 'Espelhar X';
  flipXCheck.append(flipXInput, flipXText);

  const flipYCheck = document.createElement('label');
  flipYCheck.className = 'check';
  const flipYInput = document.createElement('input');
  flipYInput.type = 'checkbox';
  const flipYText = document.createElement('span');
  flipYText.textContent = 'Espelhar Y';
  flipYCheck.append(flipYInput, flipYText);

  fields.append(colField, flipXCheck, flipYCheck);

  const actions = document.createElement('div');
  actions.className = 'tl-modal-actions';
  const btnExport = document.createElement('button');
  btnExport.type = 'button';
  btnExport.className = 'btn btn-primary';
  btnExport.textContent = 'Exportar';
  const status = document.createElement('span');
  status.className = 'progress-msg';
  actions.append(btnExport, status);

  const result = document.createElement('div');
  result.className = 'tl-modal-result hidden';

  const gifBox = document.createElement('div');
  gifBox.className = 'tl-modal-gif';
  const gifTitle = document.createElement('h3');
  gifTitle.textContent = 'Prévia (GIF)';
  const gifWrap = document.createElement('div');
  gifWrap.className = 'checker-bg tl-modal-gif-wrap';
  const gifImg = document.createElement('img');
  gifImg.alt = 'Prévia animada exportada (GIF)';
  gifWrap.appendChild(gifImg);
  gifBox.append(gifTitle, gifWrap);

  const sheetBox = document.createElement('div');
  sheetBox.className = 'tl-modal-sheet';
  const sheetTitle = document.createElement('h3');
  sheetTitle.textContent = 'Spritesheet';
  const sheetWrap = document.createElement('div');
  sheetWrap.className = 'checker-bg sheet-wrap';
  const sheetImg = document.createElement('img');
  sheetImg.className = 'pixelated';
  sheetImg.alt = 'Spritesheet exportado';
  sheetWrap.appendChild(sheetImg);
  sheetBox.append(sheetTitle, sheetWrap);

  const linksTitle = document.createElement('h3');
  linksTitle.textContent = 'Downloads';
  const links = document.createElement('div');
  links.className = 'downloads';

  result.append(gifBox, sheetBox, linksTitle, links);
  dialog.append(head, fields, actions, result);
  container.append(backdrop, dialog);

  const close = () => closeExportModal();
  btnClose.addEventListener('click', close);
  backdrop.addEventListener('click', close);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && container.classList.contains('open')) close();
  });
  btnExport.addEventListener('click', () => doExport());

  A.modal = {
    container,
    animName,
    colInput,
    flipXInput,
    flipYInput,
    btnExport,
    status,
    result,
    gifImg,
    sheetImg,
    links,
  };
}

/** Abre o modal de exportação para a animação corrente. */
export function openExportModal() {
  if (!A.modal) {
    showToast('O Estúdio ainda não terminou de carregar.');
    return;
  }
  if (!A.currentId) {
    showToast('Crie ou selecione uma animação antes de exportar.');
    return;
  }
  const entry = A.list.find((a) => a.id === A.currentId);
  A.modal.animName.textContent = entry ? entry.name
    : (studio.currentAnim && studio.currentAnim.name) || A.currentId;
  A.modal.status.textContent = '';
  A.modal.result.classList.add('hidden');
  A.modal.container.classList.remove('hidden');
  A.modal.container.classList.add('open');
}

function closeExportModal() {
  if (!A.modal) return;
  A.modal.container.classList.remove('open');
}

function makeLink(url, label) {
  const a = document.createElement('a');
  a.className = 'download-link';
  a.href = url;
  a.setAttribute('download', '');
  a.textContent = label;
  return a;
}

async function doExport() {
  if (A.busy || !A.currentId) return;
  const slug = projectSlug();
  const m = A.modal;
  A.busy = true;
  m.btnExport.disabled = true;
  m.status.textContent = 'Exportando…';

  try {
    // garante que a exportação use o documento mais recente
    if (studio.dirty && studio.dirty.anim && typeof studio.saveAnim === 'function') {
      await studio.saveAnim();
    }
    const body = {
      flip_x: m.flipXInput.checked,
      flip_y: m.flipYInput.checked,
    };
    const columns = parseInt(m.colInput.value, 10);
    if (!Number.isNaN(columns) && columns >= 1) body.columns = columns;

    const resp = await fetchJson(
      `/api/projects/${encodeURIComponent(slug)}/animations/${encodeURIComponent(A.currentId)}/export`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );

    const v = Date.now();
    m.gifImg.src = withVersion(resp.gif_url, v);
    m.sheetImg.src = withVersion(resp.spritesheet_url, v);
    m.links.replaceChildren();
    if (resp.gif_url) m.links.appendChild(makeLink(withVersion(resp.gif_url, v), 'preview.gif'));
    if (resp.spritesheet_url) {
      m.links.appendChild(makeLink(withVersion(resp.spritesheet_url, v), 'spritesheet.png'));
    }
    if (resp.descriptor_url) {
      m.links.appendChild(makeLink(withVersion(resp.descriptor_url, v), 'spritesheet.json'));
    }
    (resp.frame_urls || []).forEach((url, i) => {
      m.links.appendChild(makeLink(withVersion(url, v), `frame ${String(i).padStart(2, '0')}`));
    });
    m.result.classList.remove('hidden');
    m.status.textContent = '';
    showToast('Animação exportada.', 'success');
    refreshList().catch(() => {}); // atualiza o marcador "exportada"
  } catch (err) {
    m.status.textContent = '';
    showToast(err.message);
  } finally {
    A.busy = false;
    m.btnExport.disabled = false;
  }
}

/* ------------------------------------------------------------------ *
 * inicialização                                                        *
 * ------------------------------------------------------------------ */

let initialized = false;

/** Monta painel + modal e conecta ao store. Idempotente. */
export function initAnimIO() {
  if (initialized) return;
  initialized = true;

  whenContainer('studio-right', (right) => buildPanel(right));
  whenContainer('studio-export-modal', (modal) => buildModal(modal));

  studio.on('open', () => {
    A.currentId = studio.currentAnimId !== undefined ? studio.currentAnimId : null;
    A.list = [];
    renderList();
    refreshList().catch((err) => showToast(err.message));
  });

  // mantém o destaque da lista em sincronia quando a animação corrente é
  // trocada por outro módulo através do store
  studio.on('change', () => {
    if (studio.currentAnimId !== undefined && studio.currentAnimId !== A.currentId) {
      A.currentId = studio.currentAnimId;
      renderList();
    }
  });

  // projeto já aberto antes deste módulo iniciar
  if (projectSlug()) {
    refreshList().catch(() => {});
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initAnimIO);
} else {
  initAnimIO();
}
