function formatMetric(value, key = "") {
  if (key.endsWith("_examples")) return String(value ?? "-");
  return typeof value === "number" ? value.toFixed(3) : String(value ?? "-");
}

/** Render the available per-script metrics without fabricating unavailable scores. */
export function renderMetricsCards(container, analysis, script = "ru") {
  container.innerHTML = "";
  const result = analysis.scripts?.[script];
  if (result?.status === "success") {
    const entries = [
      ["accuracy", "Точность"],
      ["macro_f1", "Macro F1"],
      ["top3_accuracy", "Точность top-3"],
      ["train_examples", "Обучающих примеров"],
      ["test_examples", "Тестовых примеров"],
    ].filter(([key]) => Object.hasOwn(result.metrics, key));
    for (const [key, label] of entries) {
      const card = document.createElement("div");
      card.className = "metric-card";
      card.innerHTML = `<div class="value">${formatMetric(result.metrics[key], key)}</div><div class="label">${label}</div>`;
      container.appendChild(card);
    }
  }
  if (!container.childElementCount) container.textContent = "Для этой раскладки недостаточно данных.";
}

function canvasPoint(canvas, event) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * (canvas.width / rect.width), y: (event.clientY - rect.top) * (canvas.height / rect.height) };
}

function correlationColor(value) {
  const clamped = Math.max(-1, Math.min(1, value));
  const red = clamped > 0 ? Math.round(58 + 170 * clamped) : 58;
  const green = Math.round(74 + 110 * (1 - Math.abs(clamped)));
  const blue = clamped < 0 ? Math.round(80 + 175 * -clamped) : 105;
  return `rgb(${red}, ${green}, ${blue})`;
}

function displayLabel(label) { return label === " " ? "sp" : label; }

/** Canvas controller with mouse/touch pan, wheel zoom, keyboard focus and reset. */
export class CorrelationCanvasController {
  constructor(canvas, correlation = { labels: [], matrix: [] }, { resetButton = null, tooltip = null } = {}) {
    this.canvas = canvas;
    this.tooltip = tooltip || document.createElement("div");
    this.ownsTooltip = !tooltip;
    this.correlation = correlation;
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.focus = null;
    this.drag = null;
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("role", "application");
    this.canvas.setAttribute("aria-label", "Матрица корреляций центроидов классов. Стрелки перемещают фокус, колесо меняет масштаб, перетаскивание сдвигает матрицу.");
    if (this.ownsTooltip) {
      this.tooltip.className = "correlation-tooltip";
      this.tooltip.hidden = true;
      this.tooltip.setAttribute("role", "status");
      this.canvas.insertAdjacentElement("afterend", this.tooltip);
    }
    this.handlers = {
      wheel: (event) => this.onWheel(event),
      pointerdown: (event) => this.onPointerDown(event),
      pointermove: (event) => this.onPointerMove(event),
      pointerup: (event) => this.onPointerUp(event),
      pointercancel: () => this.onPointerUp(),
      pointerleave: () => { if (!this.drag) this.hideValue(); },
      dblclick: () => this.reset(),
      keydown: (event) => this.onKeyDown(event),
      reset: () => this.reset(),
    };
    canvas.addEventListener("wheel", this.handlers.wheel, { passive: false });
    for (const name of ["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerleave", "dblclick", "keydown"]) {
      canvas.addEventListener(name, this.handlers[name]);
    }
    this.resetButton = resetButton;
    resetButton?.addEventListener("click", this.handlers.reset);
    this.render();
  }

  setCorrelation(correlation) { this.correlation = correlation || { labels: [], matrix: [] }; this.reset(); }
  reset() { this.zoom = 1; this.panX = 0; this.panY = 0; this.focus = null; this.hideValue(); this.render(); }
  zoomBy(factor) { this.zoom = Math.max(0.6, Math.min(12, this.zoom * factor)); this.render(); }
  destroy() {
    this.canvas.removeEventListener("wheel", this.handlers.wheel);
    for (const name of ["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerleave", "dblclick", "keydown"]) {
      this.canvas.removeEventListener(name, this.handlers[name]);
    }
    this.resetButton?.removeEventListener("click", this.handlers.reset);
    if (this.ownsTooltip) this.tooltip.remove();
  }

  geometry() {
    const size = this.correlation.labels?.length || 0;
    const margin = 56;
    const plot = Math.max(1, Math.min(this.canvas.width, this.canvas.height) - margin - 8);
    return { size, margin, plot, baseCell: size ? plot / size : 0 };
  }

  cellAt(point) {
    const { size, margin, baseCell } = this.geometry();
    const cell = baseCell * this.zoom;
    const col = Math.floor((point.x - margin - this.panX) / cell);
    const row = Math.floor((point.y - margin - this.panY) / cell);
    return row >= 0 && row < size && col >= 0 && col < size ? { row, col } : null;
  }

  valueText(cell) {
    const labels = this.correlation.labels;
    const value = this.correlation.matrix[cell.row][cell.col];
    return `${displayLabel(labels[cell.row])} / ${displayLabel(labels[cell.col])}: ${value.toFixed(6)}`;
  }

  showValue(cell, point = null) {
    if (!cell) return this.hideValue();
    this.focus = cell;
    const text = this.valueText(cell);
    this.canvas.setAttribute("aria-description", text);
    this.tooltip.textContent = text;
    this.tooltip.hidden = false;
    this.tooltip.classList.remove("hidden");
    if (point) {
      this.tooltip.style.left = `${Math.round(point.x)}px`;
      this.tooltip.style.top = `${Math.round(point.y)}px`;
    }
    this.render();
  }

  hideValue() { this.tooltip.hidden = true; this.tooltip.classList.add("hidden"); this.canvas.removeAttribute("aria-description"); this.render(); }

  onWheel(event) {
    event.preventDefault();
    const point = canvasPoint(this.canvas, event);
    const before = this.cellAt(point);
    this.zoom = Math.max(0.6, Math.min(12, this.zoom * (event.deltaY < 0 ? 1.16 : 1 / 1.16)));
    if (before) {
      const { margin, baseCell } = this.geometry();
      const cell = baseCell * this.zoom;
      this.panX = point.x - margin - (before.col + 0.5) * cell;
      this.panY = point.y - margin - (before.row + 0.5) * cell;
    }
    this.render();
  }

  onPointerDown(event) {
    this.canvas.focus();
    this.drag = { point: canvasPoint(this.canvas, event), panX: this.panX, panY: this.panY, moved: false };
    this.canvas.setPointerCapture?.(event.pointerId);
  }
  onPointerMove(event) {
    const point = canvasPoint(this.canvas, event);
    if (this.drag) {
      this.drag.moved ||= point.x !== this.drag.point.x || point.y !== this.drag.point.y;
      this.panX = this.drag.panX + point.x - this.drag.point.x; this.panY = this.drag.panY + point.y - this.drag.point.y; this.render();
    }
    else this.showValue(this.cellAt(point), point);
  }
  onPointerUp(event) {
    const drag = this.drag;
    this.drag = null;
    if (drag && !drag.moved && event) {
      const point = canvasPoint(this.canvas, event);
      this.showValue(this.cellAt(point), point);
    }
  }

  onKeyDown(event) {
    const { size } = this.geometry();
    if (!size) return;
    const current = this.focus || { row: 0, col: 0 };
    const movement = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key];
    if (event.key === "Home") { event.preventDefault(); this.showValue({ row: 0, col: 0 }); return; }
    if (event.key === "End") { event.preventDefault(); this.showValue({ row: size - 1, col: size - 1 }); return; }
    if (!movement) return;
    event.preventDefault();
    this.showValue({ row: Math.max(0, Math.min(size - 1, current.row + movement[0])), col: Math.max(0, Math.min(size - 1, current.col + movement[1])) });
  }

  render() {
    const ctx = this.canvas.getContext("2d");
    const { labels = [], matrix = [] } = this.correlation;
    const { size, margin, plot, baseCell } = this.geometry();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const styles = getComputedStyle(document.documentElement);
    const surface = styles.getPropertyValue("--surface-alt").trim() || "#edf1ef";
    const ink = styles.getPropertyValue("--ink").trim() || "#202725";
    const muted = styles.getPropertyValue("--muted").trim() || "#62716d";
    ctx.fillStyle = surface; ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (!size) { ctx.fillStyle = muted; ctx.font = "14px sans-serif"; ctx.fillText("Недостаточно данных", 20, 30); return; }
    ctx.save();
    ctx.beginPath(); ctx.rect(margin, margin, plot, plot); ctx.clip();
    const cell = baseCell * this.zoom;
    for (let row = 0; row < size; row += 1) for (let col = 0; col < size; col += 1) {
      const x = margin + this.panX + col * cell; const y = margin + this.panY + row * cell;
      if (x > margin + plot || y > margin + plot || x + cell < margin || y + cell < margin) continue;
      const value = matrix[row][col];
      ctx.fillStyle = correlationColor(value); ctx.fillRect(x, y, Math.max(1, cell - 1), Math.max(1, cell - 1));
      if (cell > 34) { ctx.fillStyle = "#ffffff"; ctx.font = `${Math.min(12, cell * 0.32)}px monospace`; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(value.toFixed(2), x + cell / 2, y + cell / 2); }
    }
    if (this.focus) { const x = margin + this.panX + this.focus.col * cell; const y = margin + this.panY + this.focus.row * cell; ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2; ctx.strokeRect(x + 1, y + 1, cell - 2, cell - 2); }
    ctx.restore();
    ctx.fillStyle = muted; ctx.font = "11px monospace"; ctx.textAlign = "center";
    for (let index = 0; index < size; index += 1) {
      const coordinate = margin + this.panX + (index + 0.5) * cell;
      if (coordinate < margin || coordinate > margin + plot) continue;
      ctx.fillText(displayLabel(labels[index]), coordinate, margin - 9);
      ctx.save(); ctx.translate(margin - 10, margin + this.panY + (index + 0.5) * cell); ctx.rotate(-Math.PI / 2); ctx.fillText(displayLabel(labels[index]), 0, 0); ctx.restore();
    }
    ctx.fillStyle = ink; ctx.font = "12px sans-serif"; ctx.textAlign = "left"; ctx.fillText("Корреляция Пирсона между обучающими центроидами", margin, 18);
  }
}

export function renderCorrelationCanvas(canvas, correlation, options = {}) {
  return new CorrelationCanvasController(canvas, correlation, options);
}

/** Render summary metrics and a selectable script's correlation matrix. */
export function renderResults({ analysis, metricsContainer, correlationCanvas, correlationResetButton, correlationTooltip, metricsJson, resultsPanel, script = "en" }) {
  resultsPanel?.classList.remove("hidden");
  renderMetricsCards(metricsContainer, analysis, script);
  const chosen = analysis.scripts?.[script];
  const controller = correlationCanvas ? renderCorrelationCanvas(correlationCanvas, chosen?.correlation || { labels: [], matrix: [] }, { resetButton: correlationResetButton, tooltip: correlationTooltip }) : null;
  if (metricsJson) metricsJson.textContent = JSON.stringify(analysis, null, 2);
  return controller;
}
