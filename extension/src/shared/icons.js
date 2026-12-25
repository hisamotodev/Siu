// Inline SVG icon set (stroke-based, currentColor). No external assets or fonts.

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICONS = {
  arrows: [['path', { d: 'M4 8h15l-3-3M20 16H5l3 3' }]],
  history: [
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7' }],
    ['polyline', { points: '3 4 3 9 8 9' }],
    ['polyline', { points: '12 7 12 12 15.5 14' }],
  ],
  clock: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['polyline', { points: '12 7 12 12 15.5 14' }],
  ],
  bookmark: [['path', { d: 'M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z' }]],
  extensions: [
    ['rect', { x: 3, y: 3, width: 7, height: 7, rx: 1.5 }],
    ['rect', { x: 14, y: 3, width: 7, height: 7, rx: 1.5 }],
    ['rect', { x: 3, y: 14, width: 7, height: 7, rx: 1.5 }],
    ['path', { d: 'M17.5 14v7M14 17.5h7' }],
  ],
  settings: [
    ['circle', { cx: 12, cy: 12, r: 3 }],
    [
      'path',
      {
        d: 'M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1',
      },
    ],
  ],
  lock: [
    ['rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }],
    ['path', { d: 'M8 11V8a4 4 0 0 1 8 0v3' }],
  ],
  unlock: [
    ['rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }],
    ['path', { d: 'M8 11V8a4 4 0 0 1 7.5-2' }],
  ],
  refresh: [
    ['path', { d: 'M20 12a8 8 0 1 1-2.3-5.6' }],
    ['polyline', { points: '20 4 20 9 15 9' }],
  ],
  search: [
    ['circle', { cx: 11, cy: 11, r: 7 }],
    ['path', { d: 'm20 20-3.5-3.5' }],
  ],
  inbox: [
    ['path', { d: 'M4 13l2.5-8h11L20 13v6H4z' }],
    ['path', { d: 'M4 13h4l1.5 3h5L16 13h4' }],
  ],
  send: [
    ['path', { d: 'M21 3 10.5 13.5' }],
    ['path', { d: 'M21 3l-7 18-3.5-7.5L3 10z' }],
  ],
  monitor: [
    ['rect', { x: 3, y: 4, width: 18, height: 12, rx: 2 }],
    ['path', { d: 'M8 20h8M12 16v4' }],
  ],
  x: [['path', { d: 'M6 6l12 12M18 6 6 18' }]],
  check: [['path', { d: 'm5 12.5 4.5 4.5L19 7.5' }]],
  chevronRight: [['path', { d: 'm9 5 7 7-7 7' }]],
  copy: [
    ['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }],
    ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }],
  ],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  folder: [['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }]],
  external: [
    ['path', { d: 'M14 4h6v6' }],
    ['path', { d: 'M20 4 10 14' }],
    ['path', { d: 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5' }],
  ],
  alert: [
    ['path', { d: 'M12 3 2.5 20h19z' }],
    ['path', { d: 'M12 9v5M12 17h.01' }],
  ],
  trash: [['path', { d: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13' }]],
  upload: [['path', { d: 'M12 16V4M7 9l5-5 5 5' }], ['path', { d: 'M4 20h16' }]],
  download: [['path', { d: 'M12 4v12M7 11l5 5 5-5' }], ['path', { d: 'M4 20h16' }]],
  key: [
    ['circle', { cx: 8, cy: 15, r: 4 }],
    ['path', { d: 'M11 12l9-9M17 6l3 3M14 9l2 2' }],
  ],
};

export function icon(name, { size = 16, className = '' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className ? `icon ${className}` : 'icon');
  for (const [tag, attrs] of ICONS[name] || []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    svg.appendChild(node);
  }
  return svg;
}

/** Replace the legacy text logo with an SVG mark on pages that import ui.js. */
export function decorateBrand() {
  if (typeof document === 'undefined') return;
  for (const el of document.querySelectorAll('.logo')) {
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(icon('arrows', { size: 16 }));
  }
}
