/**
 * renderer.js — funções PURAS de amostragem e desenho de poses do Estúdio.
 *
 * Espelha a semântica de backend/core/renderer.py (contrato:
 * docs/ARCHITECTURE.md, PARTE 2 + easing da PARTE 3 §3.1) — a prévia do
 * estúdio e a exportação do servidor devem produzir exatamente o mesmo
 * movimento:
 *
 * - Interpolação entre keyframes com EASING por keyframe: o campo opcional
 *   `ease` de um keyframe governa o SEGMENTO que PARTE dele (até o próximo).
 *   "linear" (default) | "in" (t³) | "out" (1-(1-t)³) |
 *   "in-out" (t<0.5 ? 4t³ : 1-((-2t+2)³)/2) | "hold" (degrau).
 *   Antes do primeiro / depois do último keyframe: hold (clamp).
 *   Swaps são função DEGRAU (não têm ease).
 * - FK com deltas em coordenadas de MUNDO: filhos herdam a rotação do pai;
 *   `scale` estica o EIXO do bone (reposiciona os filhos ao longo do eixo
 *   esticado e estica a part na direção do eixo; largura inalterada).
 * - Convenções: y para BAIXO, ângulos em graus, 0° = +x, positivo = HORÁRIO.
 * - `rot` de cada track é DELTA sobre a pose de descanso do próprio bone.
 *
 * Sem estado global e sem DOM além do `ctx` recebido em drawPose.
 */

const DEG = Math.PI / 180;

/* ------------------------------------------------------------------ *
 * easing (contrato 3.1 — IDÊNTICO a backend/core/renderer.py)        *
 * ------------------------------------------------------------------ */

/** Valores válidos do campo opcional `ease` de um keyframe. */
export const EASINGS = ['linear', 'in', 'out', 'in-out', 'hold'];

/**
 * Função de easing aplicada a `t` (normalizado [0,1] dentro do segmento).
 * O easing vem do keyframe de onde o segmento PARTE e vale para TODOS os
 * canais interpolados desse segmento. Espelha `apply_ease` do backend:
 *   linear: t | in: t³ | out: 1-(1-t)³ |
 *   in-out: t<0.5 ? 4t³ : 1-((-2t+2)³)/2 | hold: degrau (0).
 */
export function applyEase(t, ease) {
  if (ease === 'in') return t * t * t;
  if (ease === 'out') return 1 - (1 - t) ** 3;
  if (ease === 'in-out') {
    return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
  }
  if (ease === 'hold') return 0;
  return t; // "linear" e qualquer valor desconhecido (compat: sem ease = linear)
}

/* ------------------------------------------------------------------ *
 * sampleAnimation                                                     *
 * ------------------------------------------------------------------ */

/**
 * Amostra um documento de animação (animations/<anim>.json) num frame.
 *
 * @param {object|null} anim documento {fps, length, tracks, root, swaps}
 * @param {number} frame frame (pode ser fracionário; interpolação linear)
 * @returns {{pose: Object<string,{rot:number,scale:number}>,
 *            root: {x:number,y:number},
 *            visible: Object<string,(string|null)>}}
 *   `pose`: delta de rotação (graus) e escala de eixo por bone com track;
 *   `root`: deslocamento do corpo inteiro em px;
 *   `visible`: SÓ os bones com swap ativo no frame — valor é o nome da
 *   part visível ou null (oculto). Bones fora do mapa usam a variante
 *   default.
 */
export function sampleAnimation(anim, frame) {
  const out = { pose: {}, root: { x: 0, y: 0 }, visible: {} };
  if (!anim || typeof anim !== 'object') return out;
  const f = Number.isFinite(frame) ? frame : 0;

  const tracks = anim.tracks || {};
  for (const bone of Object.keys(tracks)) {
    const keys = tracks[bone];
    if (!Array.isArray(keys) || keys.length === 0) continue;
    out.pose[bone] = {
      rot: sampleValue(keys, f, 'rot', 0),
      scale: sampleValue(keys, f, 'scale', 1),
    };
  }

  if (Array.isArray(anim.root) && anim.root.length > 0) {
    out.root = {
      x: sampleValue(anim.root, f, 'x', 0),
      y: sampleValue(anim.root, f, 'y', 0),
    };
  }

  const swaps = anim.swaps || {};
  for (const bone of Object.keys(swaps)) {
    const keys = swaps[bone];
    if (!Array.isArray(keys)) continue;
    // Degrau: vale o último keyframe com kf.f <= frame. Antes do primeiro
    // keyframe de swap nada foi trocado ainda -> variante default.
    let active = null;
    for (const k of keys) {
      if (!k || typeof k.f !== 'number' || k.f > f) continue;
      if (active === null || k.f >= active.f) active = k;
    }
    if (active !== null) {
      out.visible[bone] = active.part == null ? null : active.part;
    }
  }
  return out;
}

/**
 * Valor interpolado de `field` numa lista de keyframes [{f, ...}].
 * Linear entre keyframes; hold antes do primeiro e depois do último.
 * Robusto a listas fora de ordem (varredura, sem exigir sort).
 */
function sampleValue(keys, frame, field, fallback) {
  let prev = null;
  let next = null;
  let first = null;
  for (const k of keys) {
    if (!k || typeof k.f !== 'number' || !Number.isFinite(k.f)) continue;
    if (first === null || k.f < first.f) first = k;
    if (k.f <= frame && (prev === null || k.f > prev.f)) prev = k;
    if (k.f > frame && (next === null || k.f < next.f)) next = k;
  }
  const val = (k) => {
    const v = k[field];
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  };
  if (prev === null) return first !== null ? val(first) : fallback; // hold antes do 1º
  if (next === null) return val(prev);                              // hold depois do último
  const span = next.f - prev.f;
  if (span <= 0) return val(prev);
  // Easing do segmento = ease do keyframe inicial (prev); default linear.
  const t = applyEase(
    (frame - prev.f) / span,
    typeof prev.ease === 'string' ? prev.ease : 'linear',
  );
  return val(prev) + (val(next) - val(prev)) * t;
}

/* ------------------------------------------------------------------ *
 * computeFK                                                           *
 * ------------------------------------------------------------------ */

/**
 * FK: posição de mundo da junta inicial de cada bone + delta de rotação
 * acumulado + escala de eixo do próprio bone.
 *
 * @param {object} rig skeleton.json v2 ({bones: [{name,parent,x,y,length,angle}]})
 * @param {object} pose {bone: {rot, scale}} (deltas locais; ausente = identidade)
 * @param {{x:number,y:number}|[number,number]|null} root deslocamento do corpo (px)
 * @returns {Object<string,{x:number,y:number,rotDelta:number,scale:number}>}
 */
export function computeFK(rig, pose, root) {
  const bones = rig && Array.isArray(rig.bones) ? rig.bones : [];
  const p = pose || {};
  let rx = 0;
  let ry = 0;
  if (Array.isArray(root)) {
    rx = Number(root[0]) || 0;
    ry = Number(root[1]) || 0;
  } else if (root && typeof root === 'object') {
    rx = Number(root.x) || 0;
    ry = Number(root.y) || 0;
  }

  const byName = new Map();
  for (const b of bones) byName.set(b.name, b);

  const children = new Map();
  const roots = [];
  for (const b of bones) {
    if (b.parent != null && b.parent !== b.name && byName.has(b.parent)) {
      if (!children.has(b.parent)) children.set(b.parent, []);
      children.get(b.parent).push(b);
    } else {
      roots.push(b); // parent null (ou inválido): tratado como raiz
    }
  }

  const rotOf = (name) => {
    const t = p[name];
    return t && Number.isFinite(t.rot) ? t.rot : 0;
  };
  const scaleOf = (name) => {
    const t = p[name];
    return t && Number.isFinite(t.scale) ? t.scale : 1;
  };

  const fk = {};
  const stack = [];
  for (const b of roots) {
    fk[b.name] = {
      x: b.x + rx,
      y: b.y + ry,
      rotDelta: rotOf(b.name),
      scale: scaleOf(b.name),
    };
    stack.push(b);
  }

  while (stack.length > 0) {
    const parent = stack.pop();
    const pw = fk[parent.name];
    const kids = children.get(parent.name);
    if (!kids) continue;
    for (const child of kids) {
      if (fk[child.name]) continue; // proteção contra dados malformados
      // Offset de descanso do início do filho em relação ao início do pai.
      const ox = child.x - parent.x;
      const oy = child.y - parent.y;
      // Estica o componente AXIAL do offset pelo scale do pai
      // (eixo = ângulo de descanso do pai; largura/perpendicular inalterada).
      const restRad = (parent.angle || 0) * DEG;
      const ux = Math.cos(restRad);
      const uy = Math.sin(restRad);
      const axial = ox * ux + oy * uy;
      const sx = ox + ux * axial * (pw.scale - 1);
      const sy = oy + uy * axial * (pw.scale - 1);
      // Gira pelo delta de mundo acumulado do pai (horário, y para baixo).
      const rad = pw.rotDelta * DEG;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      fk[child.name] = {
        x: pw.x + sx * c - sy * s,
        y: pw.y + sx * s + sy * c,
        rotDelta: pw.rotDelta + rotOf(child.name), // herança de rotação
        scale: scaleOf(child.name),
      };
      stack.push(child);
    }
  }

  // Bones inalcançáveis (ciclos em dados corrompidos — proibidos na gravação,
  // mas nunca travar o render): identidade na posição de descanso.
  for (const b of bones) {
    if (!fk[b.name]) {
      fk[b.name] = { x: b.x + rx, y: b.y + ry, rotDelta: rotOf(b.name), scale: scaleOf(b.name) };
    }
  }
  return fk;
}

/* ------------------------------------------------------------------ *
 * drawPose                                                            *
 * ------------------------------------------------------------------ */

/**
 * Desenha uma pose no contexto 2D dado. NÃO limpa o canvas (permite onion
 * skin: chame com {alpha} antes da pose atual).
 *
 * Cada part é girada/esticada em torno do próprio pivô (pivot_x/pivot_y) e
 * desenhada com o pivô sobre a posição de mundo da junta inicial do bone —
 * mesma regra do renderer do servidor. Transformações via ctx.setTransform
 * compostas sobre a transformação atual do contexto (preserva escala de DPI
 * ou zoom aplicada pelo chamador).
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} rig skeleton.json v2
 * @param {Map<string,CanvasImageSource>|Object<string,CanvasImageSource>} imageEls
 *   imagens por NOME da part (part.name)
 * @param {object} fk resultado de computeFK
 * @param {Object<string,(string|null)>} visible resultado de sampleAnimation
 * @param {{alpha?: number, flipX?: boolean}} [opts]
 */
export function drawPose(ctx, rig, imageEls, fk, visible, opts = {}) {
  if (!ctx || !rig || !Array.isArray(rig.parts)) return;
  const alpha = opts.alpha == null ? 1 : Math.max(0, Math.min(1, opts.alpha));
  const flipX = Boolean(opts.flipX);
  const world = fk || {};
  const vis = visible || {};
  const canvasW = (rig.canvas && Number(rig.canvas.width)) || ctx.canvas.width;

  const boneByName = new Map();
  if (Array.isArray(rig.bones)) {
    for (const b of rig.bones) boneByName.set(b.name, b);
  }

  // Variante default por bone: a marcada "default": true (contrato garante
  // exatamente uma); fallback defensivo = primeira part do bone.
  const defaults = {};
  for (const part of rig.parts) {
    if (!(part.bone in defaults)) defaults[part.bone] = part.name;
    if (part.default) defaults[part.bone] = part.name;
  }

  // Ordenação por z ascendente, estável (desempate pela ordem do rig).
  const order = rig.parts
    .map((part, i) => [part, i])
    .sort((a, b) => ((a[0].z || 0) - (b[0].z || 0)) || (a[1] - b[1]));

  for (const [part] of order) {
    // PARTE 5.5: a camada oculta (`hidden` no rig) NUNCA é desenhada — vale no
    // canvas do estúdio, no onion skin da timeline e em qualquer chamador de
    // drawPose (mesma regra do backend render_pose). Estado do rig (editor),
    // aplicado sempre; não se confunde com os swaps por keyframe da animação.
    if (part.hidden) continue;
    const boneName = part.bone;
    const w = world[boneName];
    if (!w) continue;

    // Visibilidade: bone com swap ativo mostra apenas a variante do swap
    // (null = oculto); sem swap, mostra a variante default.
    let show;
    if (Object.prototype.hasOwnProperty.call(vis, boneName)) {
      show = vis[boneName] === part.name;
    } else {
      show = defaults[boneName] === part.name;
    }
    if (!show) continue;

    const img = imageEls instanceof Map ? imageEls.get(part.name)
      : imageEls ? imageEls[part.name] : null;
    if (!img) continue;
    // HTMLImageElement ainda não carregada: naturalWidth 0 -> pula.
    if ('naturalWidth' in img && img.naturalWidth === 0) continue;

    const bone = boneByName.get(boneName);
    const restDeg = bone ? bone.angle || 0 : 0;

    // pivô no mundo -> rotação -> esticamento axial -> origem no pivô local
    const m = ctx.getTransform();
    if (flipX) {
      m.translateSelf(canvasW, 0);
      m.scaleSelf(-1, 1);
    }
    m.translateSelf(w.x, w.y);
    m.rotateSelf(w.rotDelta); // graus; positivo = horário (y para baixo)
    if (w.scale !== 1) {
      m.rotateSelf(restDeg);
      m.scaleSelf(w.scale, 1); // estica só o eixo do bone
      m.rotateSelf(-restDeg);
    }
    m.translateSelf(-(part.pivot_x || 0), -(part.pivot_y || 0));

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.setTransform(m);
    ctx.drawImage(img, 0, 0);
    ctx.restore();
  }
}
