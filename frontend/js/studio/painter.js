/**
 * painter.js — pincel/borracha de máscaras do Estúdio (frente A).
 *
 * A máscara de cada part é um canvas offscreen (studio.ensureMask): pixels
 * pintados = branco opaco, resto transparente. O pincel desenha em coordenadas
 * de MUNDO (px do canvas do projeto) — o chamador (studio.js) converte os
 * eventos de tela para mundo antes de delegar.
 *
 * Um traço (pointerdown -> pointerup) vira UMA action `paint-stroke` com
 * snapshots before/after (ImageData) para undo/redo.
 */

import { studio } from './state.js';

export const BRUSH_MIN = 2;
export const BRUSH_MAX = 160;

/** Paleta de overlay por índice de part (cores distintas, alto contraste). */
const OVERLAY_COLORS = [
  '#8b5cf6', '#34d399', '#f59e0b', '#38bdf8', '#f472b6', '#a3e635',
  '#fb7185', '#22d3ee', '#c084fc', '#fbbf24', '#4ade80', '#818cf8',
];

export function partColor(index) {
  return OVERLAY_COLORS[((index % OVERLAY_COLORS.length) + OVERLAY_COLORS.length) % OVERLAY_COLORS.length];
}

export class Painter {
  constructor() {
    this.tool = 'brush';       // 'brush' | 'eraser'
    this.brushSize = 24;       // diâmetro em px de mundo
    this._stroke = null;       // {part, canvas, ctx, before, lastX, lastY}
    this._tintCache = new Map(); // partName -> {canvas, stamp, color}
  }

  setTool(tool) {
    if (tool === 'brush' || tool === 'eraser') this.tool = tool;
  }

  setBrushSize(px) {
    this.brushSize = Math.min(BRUSH_MAX, Math.max(BRUSH_MIN, Math.round(Number(px) || BRUSH_MIN)));
  }

  /** Ajuste relativo (atalhos [ e ]). */
  adjustBrush(factor) {
    this.setBrushSize(Math.max(this.brushSize + (factor > 1 ? 1 : -1) * 2, this.brushSize * factor));
  }

  get active() {
    return this._stroke !== null;
  }

  /* ---------------- traço ---------------- */

  /** Inicia um traço na part indicada (coordenadas de mundo). */
  begin(partName, wx, wy) {
    if (!partName) return false;
    const canvas = studio.ensureMask(partName);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const before = ctx.getImageData(0, 0, canvas.width, canvas.height);
    this._stroke = { part: partName, canvas, ctx, before, lastX: wx, lastY: wy };
    this._dab(wx, wy, wx, wy);
    return true;
  }

  move(wx, wy) {
    if (!this._stroke) return;
    this._dab(this._stroke.lastX, this._stroke.lastY, wx, wy);
    this._stroke.lastX = wx;
    this._stroke.lastY = wy;
  }

  /** Encerra o traço e empilha a action paint-stroke (com before/after). */
  end() {
    const s = this._stroke;
    if (!s) return null;
    this._stroke = null;
    const after = s.ctx.getImageData(0, 0, s.canvas.width, s.canvas.height);
    const action = {
      type: 'paint-stroke',
      part: s.part,
      maskBefore: s.before,
      maskAfter: after,
    };
    studio.applyAction(action);
    return action;
  }

  /** Cancela o traço em andamento restaurando a máscara. */
  cancel() {
    const s = this._stroke;
    if (!s) return;
    this._stroke = null;
    s.ctx.putImageData(s.before, 0, 0);
    this._invalidate(s.part);
  }

  _dab(x1, y1, x2, y2) {
    const s = this._stroke;
    if (!s) return;
    const ctx = s.ctx;
    ctx.save();
    ctx.globalCompositeOperation = this.tool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = this.brushSize;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    // um "ponto" precisa de um segmento mínimo para o lineCap desenhar o círculo
    ctx.lineTo(x2 + (x1 === x2 && y1 === y2 ? 0.01 : 0), y2);
    ctx.stroke();
    ctx.restore();
    this._invalidate(s.part);
  }

  _invalidate(partName) {
    this._tintCache.delete(partName);
  }

  /**
   * Descarta TODOS os canvases tingidos. Necessário ao trocar de projeto:
   * os stamps recomeçam do zero e nomes/dimensões de parts podem coincidir
   * entre projetos, fazendo o cache devolver a máscara do projeto anterior.
   */
  invalidateAll() {
    this._tintCache.clear();
  }

  /* ---------------- overlays ---------------- */

  /** Canvas da máscara tingido com a cor da part (cache por stamp). */
  _tinted(partName, color) {
    const mask = studio.getMask(partName);
    if (!mask) return null;
    const stamp = studio.getMaskStamp(partName);
    const cached = this._tintCache.get(partName);
    if (cached && cached.stamp === stamp && cached.color === color
      && cached.canvas.width === mask.width && cached.canvas.height === mask.height) {
      return cached.canvas;
    }
    const c = document.createElement('canvas');
    c.width = mask.width;
    c.height = mask.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(mask, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, c.width, c.height);
    this._tintCache.set(partName, { canvas: c, stamp, color });
    return c;
  }

  /**
   * Desenha os overlays translúcidos das parts (ctx já em transformação de
   * mundo). `parts` = lista de parts do rig a exibir (mesma imagem source);
   * a part selecionada ganha alpha maior.
   */
  drawOverlays(ctx, parts, selectedPart) {
    parts.forEach((part) => {
      const idx = studio.rig ? studio.rig.parts.indexOf(part) : 0;
      const tinted = this._tinted(part.name, partColor(idx));
      if (!tinted) return;
      ctx.save();
      ctx.globalAlpha = part.name === selectedPart ? 0.55 : 0.28;
      ctx.drawImage(tinted, 0, 0);
      ctx.restore();
    });
  }

  /** Círculo do pincel na posição do cursor (coordenadas de mundo). */
  drawCursor(ctx, wx, wy, viewScale) {
    ctx.save();
    ctx.lineWidth = 1.5 / viewScale;
    ctx.strokeStyle = this.tool === 'eraser' ? '#f87171' : '#ffffff';
    ctx.setLineDash([4 / viewScale, 3 / viewScale]);
    ctx.beginPath();
    ctx.arc(wx, wy, this.brushSize / 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}
