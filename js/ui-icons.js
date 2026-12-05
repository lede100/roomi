// 统一单色线性 SVG 图标库（与顶栏 1.85px 线宽视觉保持一致，零循环依赖）
const SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

export const UI_ICONS = {
  copy: `${SVG_OPEN}<rect x="9" y="9" width="13" height="13" rx="2.2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  edit: `${SVG_OPEN}<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  quote: `${SVG_OPEN}<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>`,
  star: `${SVG_OPEN}<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  starFilled: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  refresh: `${SVG_OPEN}<path d="M3 12a9 9 0 0 1 15.36-6.36L21 8"/><polyline points="21 3 21 8 16 8"/><path d="M21 12a9 9 0 0 1-15.36 6.36L3 16"/><polyline points="3 21 3 16 8 16"/></svg>`,
  volume: `${SVG_OPEN}<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  branch: `${SVG_OPEN}<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`,
  checkSquare: `${SVG_OPEN}<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
  scissors: `${SVG_OPEN}<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>`,
  trash: `${SVG_OPEN}<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
  chevronRight: `${SVG_OPEN}<polyline points="9 18 15 12 9 6"/></svg>`,
  camera: `${SVG_OPEN}<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`,
  sparkles: `${SVG_OPEN}<path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z"/><path d="M19 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1z"/></svg>`,
  brain: `${SVG_OPEN}<path d="M9.5 3a3.5 3.5 0 0 0-3.42 4.25A3.5 3.5 0 0 0 4.5 13.5 3.5 3.5 0 0 0 8 19a3 3 0 0 0 4 0"/><path d="M14.5 3a3.5 3.5 0 0 1 3.42 4.25A3.5 3.5 0 0 1 19.5 13.5 3.5 3.5 0 0 1 16 19a3 3 0 0 1-4 0"/><line x1="12" y1="3" x2="12" y2="20"/></svg>`,
  hourglass: `${SVG_OPEN}<path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.17a2 2 0 0 0-.59-1.42L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22"/><path d="M7 2v4.17a2 2 0 0 0 .59 1.42L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2"/></svg>`,
  book: `${SVG_OPEN}<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`,
  image: `${SVG_OPEN}<rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
  idCard: `${SVG_OPEN}<rect x="2" y="4" width="20" height="16" rx="2.5"/><circle cx="8" cy="11" r="2.2"/><path d="M4.8 16.5a3.5 3.5 0 0 1 6.4 0"/><line x1="14" y1="10" x2="19" y2="10"/><line x1="14" y1="14" x2="18" y2="14"/></svg>`,
  lock: `${SVG_OPEN}<rect x="4" y="11" width="16" height="10" rx="2.2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`,
  download: `${SVG_OPEN}<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  upload: `${SVG_OPEN}<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  zap: `${SVG_OPEN}<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`,
  fingerprint: `${SVG_OPEN}<path d="M4 10a8 8 0 0 1 16 0M8 21c2-3 2-6 2-10a2 2 0 0 1 4 0c0 4 .3 7 2 10M4 14c0 3-.5 4-1 6M6 17c1-2 0-5 1-8a5 5 0 0 1 10 2c0 3 0 5 2 7M12 17v5"/></svg>`,
  clock: `${SVG_OPEN}<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/></svg>`,
  screen: `${SVG_OPEN}<rect x="3" y="4" width="18" height="13" rx="3"/><path d="M12 17v4M8 21h8"/></svg>`,
  list: `${SVG_OPEN}<path d="M9 6h12M9 12h12M9 18h12M3 6h.01M3 12h.01M3 18h.01"/></svg>`,
  shield: `${SVG_OPEN}<path d="M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z"/><path d="M8 12l3 3 5-6"/></svg>`,
  heart: `${SVG_OPEN}<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"/></svg>`,
  cloud: `${SVG_OPEN}<path d="M7 17a4 4 0 0 1-1-7.9A6 6 0 0 1 17.5 8a4.5 4.5 0 0 1 .5 9Z"/><path d="M6 20h.01M3 22h.01"/></svg>`,
  search: `${SVG_OPEN}<circle cx="10.5" cy="10.5" r="7.5"/><path d="M16 16l5 5"/></svg>`,
  calendar: `${SVG_OPEN}<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4M17 3v4M3 11h18M8 15h.01M12 15h.01M16 15h.01"/></svg>`,
  users: `${SVG_OPEN}<circle cx="9" cy="8" r="3"/><path d="M3 21v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6M18 15a5 5 0 0 1 3 4v2"/></svg>`,
  message: `${SVG_OPEN}<path d="M21 11a9 9 0 0 1-9 9H3l2-5a9 9 0 1 1 16-4Z"/></svg>`,
  headphones: `${SVG_OPEN}<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="3" y="12" width="4" height="9" rx="2"/><rect x="17" y="12" width="4" height="9" rx="2"/></svg>`,
  moon: `${SVG_OPEN}<path d="M21 13a9 9 0 0 1-10-10A9 9 0 1 0 21 13Z"/></svg>`,
  rain: `${SVG_OPEN}<path d="M5 14a4 4 0 0 1 0-8 6 6 0 0 1 11-1 4.5 4.5 0 0 1 2 9M8 18l-1 3M13 18l-1 3M18 18l-1 3"/></svg>`,
  leaf: `${SVG_OPEN}<path d="M20 3C5 2 2 10 6 17s15 3 14-14ZM5 21l10-12"/></svg>`,
  home: `${SVG_OPEN}<path d="M3 10l9-7 9 7v10H3ZM9 20v-8h6v8"/></svg>`,
  theatre: `${SVG_OPEN}<path d="M4 4l15 2-1 9a7 7 0 0 1-14-2Z"/><path d="M7 9h2M13 10h2M7 13c1 4 6 4 7 1"/></svg>`,
  plus: `${SVG_OPEN}<path d="M12 4v16M4 12h16"/></svg>`,
  pin: `${SVG_OPEN}<path d="M12 22v-7M7 3h10l-2 8 4 4H5l4-4Z"/></svg>`,
  smile: `${SVG_OPEN}<circle cx="12" cy="12" r="9"/><path d="M8 9h.01M16 9h.01M8 14q4 5 8 0"/></svg>`,
  sad: `${SVG_OPEN}<circle cx="12" cy="12" r="9"/><path d="M8 9h.01M16 9h.01M8 17q4-5 8 0"/></svg>`,
  close: `${SVG_OPEN}<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`
};

export function getIconSvg(name, fallback = '') {
  return UI_ICONS[name] || fallback || '';
}

export function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = getIconSvg(el.dataset.icon); });
}

// 胶囊保留 input.value/change 契约，既可键盘操作，也兼容既有读写逻辑。
export function syncSegmentedControl(id, value) {
  const input = document.getElementById(id);
  if (!input) return;
  input.value = String(value);
  document.querySelectorAll(`[data-segment-for="${id}"] [data-value]`).forEach(btn => {
    const active = btn.dataset.value === input.value;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

export function initSegmentedControls() {
  document.querySelectorAll('[data-segment-for]').forEach(group => {
    const input = document.getElementById(group.dataset.segmentFor);
    if (!input || group.dataset.bound) return;
    group.dataset.bound = '1';
    group.querySelectorAll('[data-value]').forEach(btn => {
      btn.setAttribute('role', 'radio');
      btn.onclick = () => {
        syncSegmentedControl(input.id, btn.dataset.value);
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
    });
    group.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const buttons = [...group.querySelectorAll('[data-value]')];
      const index = buttons.indexOf(document.activeElement);
      if (index < 0) return;
      e.preventDefault();
      const next = buttons[(index + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
      next.click(); next.focus();
    });
    syncSegmentedControl(input.id, input.value);
  });
}
