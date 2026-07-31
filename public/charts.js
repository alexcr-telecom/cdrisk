/* CDRisk charts — dependency-free SVG.
   Conventions: thin marks, recessive grid, 2px lines, 4px rounded data-ends
   anchored to the baseline, a legend whenever there are two or more series,
   and a hover layer on every plot. */
(function (global) {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const el = (name, attrs = {}, parent) => {
    const n = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== null && v !== undefined) n.setAttribute(k, v);
    }
    if (parent) parent.appendChild(n);
    return n;
  };

  /* --------------------------------------------------------------- tooltip */
  let tip = null;
  function showTip(html, x, y) {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'tooltip';
      document.body.appendChild(tip);
    }
    tip.innerHTML = html;
    tip.style.display = 'block';
    const r = tip.getBoundingClientRect();
    const pad = 14;
    let left = x + pad;
    let top = y + pad;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - pad;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - pad;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  }
  const hideTip = () => { if (tip) tip.style.display = 'none'; };
  const tipRow = (color, key, value) =>
    `<div class="tt-row"><span class="k">${color ? `<i class="swatch" style="background:${color}"></i>` : ''}${key}</span><span class="v">${value}</span></div>`;

  /* ----------------------------------------------------------------- scale */
  function niceTicks(max, count = 4) {
    if (!(max > 0)) return { top: 1, ticks: [0, 1] };
    const raw = max / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || mag * 10;
    const top = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);
    return { top, ticks };
  }

  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const SERIES = () => [cssVar('--series-1'), cssVar('--series-2'), cssVar('--series-3')];
  const STATUS = () => ({
    good: cssVar('--good'), warning: cssVar('--warning'),
    serious: cssVar('--serious'), critical: cssVar('--critical'),
  });
  const SEQ = () => [100, 200, 300, 400, 500, 600, 700].map((s) => cssVar(`--seq-${s}`));

  /** Re-render on container resize so charts stay crisp in a fluid layout. */
  function autoRender(host, draw) {
    const run = () => {
      const w = host.clientWidth;
      if (w > 0) { host.innerHTML = ''; draw(w); }
    };
    run();
    if (host._ro) host._ro.disconnect();
    host._ro = new ResizeObserver(() => {
      clearTimeout(host._rt);
      host._rt = setTimeout(run, 80);
    });
    host._ro.observe(host);
  }

  /* ------------------------------------------------------------ line chart */
  /**
   * opts: { rows, x(row)->label, series:[{key,label,color,area}], height,
   *         formatValue, formatX }
   */
  function lineChart(host, opts) {
    const rows = opts.rows || [];
    autoRender(host, (width) => {
      const height = opts.height || 220;
      const m = { l: 46, r: 14, t: 12, b: 26 };
      const iw = Math.max(40, width - m.l - m.r);
      const ih = height - m.t - m.b;
      const svg = el('svg', { class: 'chart', width, height, viewBox: `0 0 ${width} ${height}` }, host);
      if (!rows.length) {
        el('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle' }, svg).textContent = opts.emptyText || '—';
        return;
      }

      const max = Math.max(1, ...opts.series.flatMap((s) => rows.map((r) => +r[s.key] || 0)));
      const { top, ticks } = niceTicks(max);
      const xAt = (i) => m.l + (rows.length === 1 ? iw / 2 : (i * iw) / (rows.length - 1));
      const yAt = (v) => m.t + ih - (v / top) * ih;
      const fmtV = opts.formatValue || ((v) => v);

      for (const t of ticks) {
        const y = yAt(t);
        el('line', { class: 'grid-line', x1: m.l, x2: m.l + iw, y1: y, y2: y }, svg);
        el('text', { x: m.l - 8, y: y + 4, 'text-anchor': 'end' }, svg).textContent = fmtV(t);
      }
      el('line', { class: 'axis-line', x1: m.l, x2: m.l + iw, y1: m.t + ih, y2: m.t + ih }, svg);

      // x labels: at most 8, evenly spaced
      const step = Math.max(1, Math.ceil(rows.length / 8));
      rows.forEach((r, i) => {
        if (i % step && i !== rows.length - 1) return;
        el('text', { x: xAt(i), y: m.t + ih + 16, 'text-anchor': 'middle' }, svg)
          .textContent = (opts.formatX || opts.x)(r, i);
      });

      const colors = SERIES();
      opts.series.forEach((s, si) => {
        const color = s.color || colors[si % colors.length];
        const pts = rows.map((r, i) => [xAt(i), yAt(+r[s.key] || 0)]);
        if (s.area) {
          const d = `M ${pts[0][0]} ${m.t + ih} ` + pts.map((p) => `L ${p[0]} ${p[1]}`).join(' ') +
                    ` L ${pts[pts.length - 1][0]} ${m.t + ih} Z`;
          el('path', { d, fill: color, 'fill-opacity': .10, stroke: 'none' }, svg);
        }
        el('path', {
          class: 'series-line', stroke: color,
          d: pts.map((p, i) => `${i ? 'L' : 'M'} ${p[0]} ${p[1]}`).join(' '),
        }, svg);
        if (rows.length <= 24) {
          pts.forEach((p) => el('circle', {
            cx: p[0], cy: p[1], r: 3, fill: color, stroke: cssVar('--surface-1'), 'stroke-width': 2,
          }, svg));
        }
      });

      // hover layer: crosshair + tooltip on the nearest x
      const hoverLine = el('line', { class: 'hover-line', y1: m.t, y2: m.t + ih, opacity: 0 }, svg);
      const dots = opts.series.map((s, si) => el('circle', {
        r: 4.5, fill: s.color || colors[si % colors.length],
        stroke: cssVar('--surface-1'), 'stroke-width': 2, opacity: 0,
      }, svg));
      const hit = el('rect', { class: 'hit', x: m.l, y: m.t, width: iw, height: ih }, svg);
      hit.addEventListener('mousemove', (ev) => {
        const bb = svg.getBoundingClientRect();
        const rel = ev.clientX - bb.left - m.l;
        const i = Math.max(0, Math.min(rows.length - 1,
          Math.round((rel / iw) * (rows.length - 1))));
        const row = rows[i];
        hoverLine.setAttribute('x1', xAt(i));
        hoverLine.setAttribute('x2', xAt(i));
        hoverLine.setAttribute('opacity', 1);
        opts.series.forEach((s, si) => {
          dots[si].setAttribute('cx', xAt(i));
          dots[si].setAttribute('cy', yAt(+row[s.key] || 0));
          dots[si].setAttribute('opacity', 1);
        });
        const body = opts.series
          .map((s, si) => tipRow(s.color || colors[si % colors.length], s.label, fmtV(+row[s.key] || 0)))
          .join('');
        showTip(`<div class="tt-title">${opts.x(row, i)}</div>${body}`, ev.clientX, ev.clientY);
      });
      hit.addEventListener('mouseleave', () => {
        hoverLine.setAttribute('opacity', 0);
        dots.forEach((d) => d.setAttribute('opacity', 0));
        hideTip();
      });
    });
  }

  /* ------------------------------------------------------------- bar chart */
  /** Horizontal bars. opts: { rows, label(row), value(row), color, formatValue, max } */
  function barChart(host, opts) {
    const rows = opts.rows || [];
    autoRender(host, (width) => {
      const barH = opts.barHeight || 18;
      const gap = 8;
      const labelW = opts.labelWidth || 110;
      const valueW = 62;
      const height = Math.max(40, rows.length * (barH + gap));
      const svg = el('svg', { class: 'chart', width, height, viewBox: `0 0 ${width} ${height}` }, host);
      if (!rows.length) {
        el('text', { x: width / 2, y: 24, 'text-anchor': 'middle' }, svg).textContent = opts.emptyText || '—';
        return;
      }
      const iw = Math.max(30, width - labelW - valueW);
      const max = opts.max || Math.max(1, ...rows.map((r) => +opts.value(r) || 0));
      const fmtV = opts.formatValue || ((v) => v);
      const colors = SERIES();

      rows.forEach((r, i) => {
        const v = +opts.value(r) || 0;
        const y = i * (barH + gap);
        const w = Math.max(2, (v / max) * iw);
        const color = (typeof opts.color === 'function' ? opts.color(r, i) : opts.color) || colors[0];
        el('text', { x: labelW - 10, y: y + barH - 4, 'text-anchor': 'end', class: 'label-strong' }, svg)
          .textContent = opts.label(r);
        // rounded far end only — the baseline end stays square
        const rx = Math.min(4, w / 2);
        const path = `M ${labelW} ${y} H ${labelW + w - rx} A ${rx} ${rx} 0 0 1 ${labelW + w} ${y + rx}` +
                     ` V ${y + barH - rx} A ${rx} ${rx} 0 0 1 ${labelW + w - rx} ${y + barH} H ${labelW} Z`;
        const bar = el('path', { d: path, fill: color }, svg);
        el('text', { x: labelW + w + 8, y: y + barH - 4 }, svg).textContent = fmtV(v);
        const hit = el('rect', { class: 'hit', x: labelW, y, width: iw, height: barH }, svg);
        const enter = (ev) => {
          bar.setAttribute('fill-opacity', .82);
          showTip(
            `<div class="tt-title">${opts.label(r)}</div>` +
            (opts.tooltip ? opts.tooltip(r) : tipRow(color, opts.valueLabel || '', fmtV(v))),
            ev.clientX, ev.clientY
          );
        };
        hit.addEventListener('mousemove', enter);
        hit.addEventListener('mouseleave', () => { bar.setAttribute('fill-opacity', 1); hideTip(); });
        if (opts.onClick) { hit.style.cursor = 'pointer'; hit.addEventListener('click', () => opts.onClick(r)); }
      });
    });
  }

  /* ----------------------------------------------------------------- donut */
  /** opts: { slices:[{label,value,color}], centerLabel, centerValue, formatValue } */
  function donut(host, opts) {
    const slices = (opts.slices || []).filter((s) => s.value > 0);
    autoRender(host, (width) => {
      const size = Math.min(width, opts.size || 200);
      const height = size;
      const svg = el('svg', { class: 'chart', width, height, viewBox: `0 0 ${width} ${height}` }, host);
      const cx = width / 2;
      const cy = height / 2;
      const r = size / 2 - 6;
      const inner = r * 0.62;
      const total = slices.reduce((a, s) => a + s.value, 0);
      if (!total) {
        el('text', { x: cx, y: cy, 'text-anchor': 'middle' }, svg).textContent = opts.emptyText || '—';
        return;
      }
      const fmtV = opts.formatValue || ((v) => v);
      let a0 = -Math.PI / 2;
      slices.forEach((s) => {
        const a1 = a0 + (s.value / total) * Math.PI * 2;
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const p = (ang, rad) => [cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad];
        const [x0, y0] = p(a0, r);
        const [x1, y1] = p(a1, r);
        const [x2, y2] = p(a1, inner);
        const [x3, y3] = p(a0, inner);
        const seg = el('path', {
          d: `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1} L ${x2} ${y2} A ${inner} ${inner} 0 ${large} 0 ${x3} ${y3} Z`,
          fill: s.color, stroke: cssVar('--surface-1'), 'stroke-width': 2,
        }, svg);
        seg.addEventListener('mousemove', (ev) => {
          seg.setAttribute('fill-opacity', .82);
          showTip(
            `<div class="tt-title">${s.label}</div>` +
            tipRow(s.color, `${Math.round((s.value / total) * 100)}%`, fmtV(s.value)),
            ev.clientX, ev.clientY
          );
        });
        seg.addEventListener('mouseleave', () => { seg.setAttribute('fill-opacity', 1); hideTip(); });
        a0 = a1;
      });
      if (opts.centerValue !== undefined) {
        el('text', { x: cx, y: cy + 2, 'text-anchor': 'middle', class: 'label-strong', 'font-size': 20, 'font-weight': 650 }, svg)
          .textContent = opts.centerValue;
        el('text', { x: cx, y: cy + 20, 'text-anchor': 'middle', 'font-size': 11 }, svg)
          .textContent = opts.centerLabel || '';
      }
    });
  }

  /* --------------------------------------------------------------- heatmap */
  /** opts: { cells:[{row,col,value}], rowLabels, colLabels, formatValue } */
  function heatmap(host, opts) {
    autoRender(host, (width) => {
      const rowsN = opts.rowLabels.length;
      const colsN = opts.colLabels.length;
      const labelW = 34;
      const gap = 2;
      const cell = Math.max(8, Math.floor((width - labelW - gap * colsN) / colsN));
      const height = rowsN * (cell + gap) + 20;
      const svg = el('svg', { class: 'chart', width, height, viewBox: `0 0 ${width} ${height}` }, host);
      const max = Math.max(1, ...opts.cells.map((c) => c.value));
      const ramp = SEQ();
      const colorFor = (v) => {
        if (!v) return cssVar('--grid');
        const idx = Math.min(ramp.length - 1, Math.floor((v / max) * ramp.length));
        return ramp[idx];
      };
      const index = new Map(opts.cells.map((c) => [`${c.row}:${c.col}`, c]));
      const fmtV = opts.formatValue || ((v) => v);

      opts.colLabels.forEach((cl, ci) => {
        if (ci % 2) return;
        el('text', { x: labelW + ci * (cell + gap) + cell / 2, y: 10, 'text-anchor': 'middle', 'font-size': 10 }, svg)
          .textContent = cl;
      });
      opts.rowLabels.forEach((rl, ri) => {
        const y = 18 + ri * (cell + gap);
        el('text', { x: labelW - 8, y: y + cell / 2 + 4, 'text-anchor': 'end' }, svg).textContent = rl;
        opts.colLabels.forEach((cl, ci) => {
          const c = index.get(`${ri}:${ci}`);
          const v = c ? c.value : 0;
          const rect = el('rect', {
            x: labelW + ci * (cell + gap), y, width: cell, height: cell, rx: 3,
            fill: colorFor(v),
          }, svg);
          rect.addEventListener('mousemove', (ev) => {
            rect.setAttribute('stroke', cssVar('--text-2'));
            rect.setAttribute('stroke-width', 1.5);
            showTip(
              `<div class="tt-title">${rl}, ${cl}</div>` +
              (opts.tooltip && c ? opts.tooltip(c) : tipRow(colorFor(v), opts.valueLabel || '', fmtV(v))),
              ev.clientX, ev.clientY
            );
          });
          rect.addEventListener('mouseleave', () => { rect.removeAttribute('stroke'); hideTip(); });
        });
      });
    });
  }

  /* -------------------------------------------------------------- timeline */
  /**
   * Gantt-style call timeline with a real time axis.
   * opts: {
   *   rows: [{ label, sublabel, segments:[{from,to,kind,title}], markers:[{at,label,title}] }],
   *   t0, t1            epoch ms of the call start / end
   *   labelWidth, rowHeight
   *   formatClock(ms)   absolute time for tooltips/axis
   *   kinds: { ring:{color,label}, talk:{...}, … }
   * }
   */
  function timeline(host, opts) {
    const rows = opts.rows || [];
    const t0 = opts.t0;
    const span = Math.max(1000, (opts.t1 || t0 + 1000) - t0);

    autoRender(host, (width) => {
      const labelW = opts.labelWidth || Math.min(220, Math.max(120, Math.round(width * 0.26)));
      const rowH = opts.rowHeight || 26;
      const gap = 6;
      const axisH = 22;
      const rightPad = 56; // room for the duration label
      const iw = Math.max(60, width - labelW - rightPad);
      const height = axisH + rows.length * (rowH + gap) + 6;
      const svg = el('svg', { class: 'chart', width, height, viewBox: `0 0 ${width} ${height}` }, host);
      if (!rows.length) {
        el('text', { x: width / 2, y: 24, 'text-anchor': 'middle' }, svg).textContent = opts.emptyText || '—';
        return;
      }

      const x = (t) => labelW + ((t - t0) / span) * iw;
      const secs = span / 1000;
      // a tick roughly every 90px, snapped to a human step
      const target = (secs * 90) / iw;
      const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find((s) => s >= target) || 3600;
      const rel = (ms) => {
        const s = Math.round(ms / 1000);
        return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      };
      const clock = opts.formatClock || ((ms) => new Date(ms).toISOString().slice(11, 19));

      // axis + gridlines
      for (let s = 0; s <= secs + 0.001; s += step) {
        const gx = x(t0 + s * 1000);
        el('line', { class: 'grid-line', x1: gx, x2: gx, y1: axisH - 6, y2: height - 4 }, svg);
        el('text', { x: gx, y: axisH - 10, 'text-anchor': s === 0 ? 'start' : 'middle' }, svg)
          .textContent = rel(s * 1000);
      }
      el('line', { class: 'axis-line', x1: labelW, x2: labelW + iw, y1: axisH - 4, y2: axisH - 4 }, svg);

      const kinds = opts.kinds || {};
      rows.forEach((r, i) => {
        const y = axisH + i * (rowH + gap);
        const barY = y + 4;
        const barH = rowH - 8;

        el('text', { x: labelW - 10, y: barY + barH - 3, 'text-anchor': 'end', class: 'label-strong' }, svg)
          .textContent = r.label;
        if (r.sublabel) {
          el('text', { x: labelW - 10, y: barY - 2, 'text-anchor': 'end', 'font-size': 10 }, svg)
            .textContent = r.sublabel;
        }
        // track
        el('rect', { x: labelW, y: barY, width: iw, height: barH, rx: 4, fill: cssVar('--plane') }, svg);

        for (const seg of r.segments || []) {
          const sx = Math.max(labelW, x(seg.from));
          const ex = Math.min(labelW + iw, x(seg.to));
          const w = Math.max(2, ex - sx);
          const kind = kinds[seg.kind] || {};
          const rect = el('rect', {
            x: sx, y: barY, width: w, height: barH, rx: 3,
            fill: kind.color || cssVar('--series-1'),
            'fill-opacity': kind.opacity || 1,
            stroke: cssVar('--surface-1'), 'stroke-width': 1,
          }, svg);
          const dur = Math.max(0, Math.round((seg.to - seg.from) / 1000));
          const tip = `<div class="tt-title">${seg.title || kind.label || ''}</div>` +
            tipRow(kind.color, `${clock(seg.from)} → ${clock(seg.to)}`, `${dur}s`);
          rect.addEventListener('mousemove', (ev) => {
            rect.setAttribute('stroke', cssVar('--text-2'));
            showTip(`<div class="tt-title">${r.label}</div>${tip}`, ev.clientX, ev.clientY);
          });
          rect.addEventListener('mouseleave', () => {
            rect.setAttribute('stroke', cssVar('--surface-1'));
            hideTip();
          });
        }

        for (const mk of r.markers || []) {
          const mx = x(mk.at);
          el('line', {
            x1: mx, x2: mx, y1: barY - 2, y2: barY + barH + 2,
            stroke: cssVar('--text-2'), 'stroke-width': 1.5,
          }, svg);
          const dot = el('circle', { cx: mx, cy: barY - 3, r: 3, fill: cssVar('--text-2') }, svg);
          dot.addEventListener('mousemove', (ev) => showTip(
            `<div class="tt-title">${mk.label}</div>${tipRow(null, clock(mk.at), mk.title || '')}`,
            ev.clientX, ev.clientY
          ));
          dot.addEventListener('mouseleave', hideTip);
        }

        if (r.duration !== undefined) {
          el('text', { x: labelW + iw + 8, y: barY + barH - 3, class: 'label-strong' }, svg)
            .textContent = rel(r.duration);
        }
      });
    });
  }

  /* ------------------------------------------------------- stacked columns */
  /** opts: { rows, x(row), series:[{key,label,color}], height, formatValue } */
  function stackedBars(host, opts) {
    const rows = opts.rows || [];
    autoRender(host, (width) => {
      const height = opts.height || 200;
      const m = { l: 42, r: 12, t: 10, b: 26 };
      const iw = Math.max(30, width - m.l - m.r);
      const ih = height - m.t - m.b;
      const svg = el('svg', { class: 'chart', width, height, viewBox: `0 0 ${width} ${height}` }, host);
      if (!rows.length) {
        el('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle' }, svg).textContent = opts.emptyText || '—';
        return;
      }
      const totals = rows.map((r) => opts.series.reduce((a, s) => a + (+r[s.key] || 0), 0));
      const { top, ticks } = niceTicks(Math.max(1, ...totals));
      const bw = Math.max(3, Math.min(28, (iw / rows.length) - 4));
      const xAt = (i) => m.l + (i + 0.5) * (iw / rows.length) - bw / 2;
      const yAt = (v) => m.t + ih - (v / top) * ih;
      const fmtV = opts.formatValue || ((v) => v);

      for (const t of ticks) {
        const y = yAt(t);
        el('line', { class: 'grid-line', x1: m.l, x2: m.l + iw, y1: y, y2: y }, svg);
        el('text', { x: m.l - 8, y: y + 4, 'text-anchor': 'end' }, svg).textContent = fmtV(t);
      }
      const step = Math.max(1, Math.ceil(rows.length / 8));
      rows.forEach((r, i) => {
        if (i % step && i !== rows.length - 1) return;
        el('text', { x: xAt(i) + bw / 2, y: m.t + ih + 16, 'text-anchor': 'middle' }, svg).textContent = opts.x(r, i);
      });

      rows.forEach((r, i) => {
        let acc = 0;
        opts.series.forEach((s) => {
          const v = +r[s.key] || 0;
          if (!v) return;
          const y1 = yAt(acc + v);
          const y0 = yAt(acc);
          // 2px surface gap between stacked segments
          el('rect', {
            x: xAt(i), y: y1, width: bw, height: Math.max(1, y0 - y1 - 2), rx: 2, fill: s.color,
          }, svg);
          acc += v;
        });
        const hit = el('rect', { class: 'hit', x: xAt(i) - 2, y: m.t, width: bw + 4, height: ih }, svg);
        hit.addEventListener('mousemove', (ev) => showTip(
          `<div class="tt-title">${opts.x(r, i)}</div>` +
          opts.series.map((s) => tipRow(s.color, s.label, fmtV(+r[s.key] || 0))).join('') +
          tipRow(null, opts.totalLabel || 'Σ', fmtV(totals[i])),
          ev.clientX, ev.clientY
        ));
        hit.addEventListener('mouseleave', hideTip);
      });
    });
  }

  global.Charts = {
    lineChart, barChart, donut, heatmap, stackedBars, timeline,
    SERIES, STATUS, SEQ, cssVar, hideTip,
  };
})(window);
