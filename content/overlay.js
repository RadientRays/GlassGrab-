// IDM-style floating "Download this video" tab overlay (Shadow DOM isolated).
// Features Dark Liquid Glass UI, smooth icon-only collapsed state that fluidly expands
// on hover, spring animations, fullscreen auto-hide, and FDM / HLS / Helper routing.
(function () {
  'use strict';

  if (window.__FDMVideoTabOverlayLoaded) return;
  window.__FDMVideoTabOverlayLoaded = true;

  const MIN_VIDEO_WIDTH = 180;
  const MIN_VIDEO_HEIGHT = 100;

  const state = {
    settings: {
      enabled: true,
      theme: 'liquid-glass-dark',
      collapseToIcon: true,
      showMode: 'always',
      openOnHover: false,
      downloadMode: 'auto-fdm',
      preferHelperForHls: true,
      saveAsPrompt: false,
      minSizeKB: 120,
      disabledDomains: []
    },
    helperStatus: { connected: false, hasYtdlp: false, hasFfmpeg: false, fdmPath: '' },
    networkItems: [],
    helperFormats: [],
    pageHints: { title: '', duration: 0, items: [] },
    pageUrl: location.href,
    pageTitle: document.title || '',
    isHelperSite: false,
    isYouTube: false,
    helperQueryInFlight: false,
    helperQueryDoneUrl: '',
    activeJob: null
  };

  const videoControllers = new Map();
  const dismissedVideos = new WeakSet();
  const reportedDomUrls = new Set();

  // ---------------------------------------------------------------------------
  // Formatting helpers
  // ---------------------------------------------------------------------------
  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = n;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return '';
    return `${formatBytes(bps)}/s`;
  }

  function formatBitrate(bps) {
    const n = Number(bps) || 0;
    if (n <= 0) return '';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} Mbps`;
    return `${Math.round(n / 1000)} kbps`;
  }

  function heightToLabel(h) {
    const n = Number(h) || 0;
    if (n >= 2100) return '2160p 4K';
    if (n >= 1400) return '1440p QHD';
    if (n >= 1000) return '1080p HD';
    if (n >= 700) return '720p HD';
    if (n >= 520) return '540p';
    if (n >= 460) return '480p';
    if (n >= 340) return '360p';
    if (n >= 220) return '240p';
    if (n >= 120) return '144p';
    return n > 0 ? `${n}p` : '';
  }

  function getCurrentHostname() {
    try {
      return (window.top === window ? location.hostname : new URL(document.referrer || location.href).hostname).toLowerCase();
    } catch {
      return (location.hostname || '').toLowerCase();
    }
  }

  function isSiteDisabled() {
    if (!state.settings.enabled) return true;
    const host = getCurrentHostname();
    return (state.settings.disabledDomains || []).some(
      (d) => host === d || host.endsWith('.' + d)
    );
  }

  function getCleanTitle() {
    return (
      state.pageHints.title ||
      state.pageTitle ||
      document.title ||
      'video'
    ).replace(/\s+-\s+YouTube$/i, '').trim() || 'video';
  }

  function buildIdmRowLabel(item, index) {
    const fmt = (item.format || item.ext || 'MP4').toUpperCase();
    const isHls = item.kind === 'hls';
    const isDash = item.kind === 'dash';
    const typeText = isHls
      ? 'HLS stream'
      : isDash
        ? 'DASH stream'
        : `${fmt} file`;

    const parts = [`${index + 1}. ${typeText}`];
    if (item.quality) {
      parts.push(`quality ${item.quality}`);
    } else if (item.height > 0) {
      parts.push(`quality ${heightToLabel(item.height)}`);
    }

    let suffix = '';
    if (item.size > 0) {
      suffix = ` (${formatBytes(item.size)})`;
    } else if (item.bandwidth > 0) {
      suffix = ` (${formatBitrate(item.bandwidth)})`;
    }
    return parts.join(', ') + suffix;
  }

  function extractDirectVideoUrls(video) {
    const urls = [];
    const candidates = [];
    if (video.currentSrc && /^https?:\/\//i.test(video.currentSrc)) {
      candidates.push({ url: video.currentSrc, type: '' });
    }
    if (video.src && /^https?:\/\//i.test(video.src)) {
      candidates.push({ url: video.src, type: '' });
    }
    for (const srcEl of video.querySelectorAll('source[src]')) {
      const u = srcEl.src || srcEl.getAttribute('src');
      if (u && /^https?:\/\//i.test(u)) {
        candidates.push({ url: u, type: srcEl.type || '' });
      }
    }

    const seen = new Set();
    for (const c of candidates) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      const isM3u8 = /\.m3u8(\?|$)/i.test(c.url) || /mpegurl/i.test(c.type);
      const isMpd = /\.mpd(\?|$)/i.test(c.url) || /dash\+xml/i.test(c.type);
      let ext = 'mp4';
      const extMatch = c.url.match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i);
      if (extMatch && ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv', 'flv', '3gp'].includes(extMatch[1].toLowerCase())) {
        ext = extMatch[1].toLowerCase();
      } else if (c.type.includes('webm')) {
        ext = 'webm';
      }
      urls.push({
        url: c.url,
        kind: isM3u8 ? 'hls' : isMpd ? 'dash' : 'video',
        ext: isM3u8 || isMpd ? 'mp4' : ext,
        mime: c.type
      });
    }
    return urls;
  }

  function getCombinedItemsForVideo(video) {
    const map = new Map();
    for (const f of state.helperFormats || []) {
      map.set(f.id, f);
    }
    for (const item of state.networkItems || []) {
      const enriched = { ...item };
      if (!enriched.height && video?.videoHeight > 0 && state.networkItems.length === 1) {
        enriched.height = video.videoHeight;
        enriched.width = video.videoWidth;
        if (!enriched.quality) enriched.quality = heightToLabel(video.videoHeight);
      }
      if (!enriched.title) enriched.title = getCleanTitle();
      map.set(enriched.id || enriched.url, enriched);
    }
    const domUrls = extractDirectVideoUrls(video);
    for (const du of domUrls) {
      if (!map.has(du.url)) {
        map.set(du.url, {
          id: du.url,
          url: du.url,
          kind: du.kind,
          ext: du.ext,
          format: du.ext.toUpperCase(),
          width: video.videoWidth || 0,
          height: video.videoHeight || 0,
          quality: heightToLabel(video.videoHeight) || '',
          size: 0,
          title: getCleanTitle(),
          referer: location.href,
          source: 'dom'
        });
      }
    }
    return Array.from(map.values());
  }

  function reportDomVideosToBackground(video) {
    const list = extractDirectVideoUrls(video);
    const fresh = list.filter((x) => !reportedDomUrls.has(x.url));
    if (!fresh.length) return;
    fresh.forEach((x) => reportedDomUrls.add(x.url));

    chrome.runtime.sendMessage({
      type: 'REPORT_DOM_MEDIA',
      items: fresh.map((x) => ({
        ...x,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        title: getCleanTitle()
      }))
    }).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM Styles: Dark Liquid Glass (default), Modern Dark, Classic IDM
  // + Smooth Spring Collapse-to-Icon & Fluid Dropdown Animations
  // ---------------------------------------------------------------------------
  const SHADOW_STYLES = `
    :host {
      all: initial;
      position: fixed;
      z-index: 2147483646;
      pointer-events: none;
      font-family: "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif;
      font-size: 12px;
      line-height: 1.3;
      user-select: none;
      -webkit-font-smoothing: antialiased;
    }

    @keyframes shimmerSweep {
      0% { transform: translateX(-120%); }
      100% { transform: translateX(220%); }
    }

    @keyframes toastSlideIn {
      0% { opacity: 0; transform: translateY(-6px) scale(0.95); }
      100% { opacity: 1; transform: translateY(0) scale(1); }
    }

    @keyframes rowFadeIn {
      0% { opacity: 0; transform: translateY(-4px); }
      100% { opacity: 1; transform: translateY(0); }
    }

    @keyframes iconPulse {
      0%, 100% { filter: drop-shadow(0 0 5px rgba(52, 211, 153, 0.45)); }
      50% { filter: drop-shadow(0 0 11px rgba(52, 211, 153, 0.85)); }
    }

    .wrap {
      position: relative;
      display: inline-flex;
      flex-direction: column;
      align-items: flex-end;
      pointer-events: auto;
      transition: opacity 0.55s cubic-bezier(0.22, 1, 0.36, 1), transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
    }

    .wrap.dimmed {
      opacity: 0.92;
    }
    .wrap.idle-faded {
      opacity: 0.22;
    }
    .wrap.dimmed:hover,
    .wrap.idle-faded:hover,
    .wrap.expanded,
    .wrap.open {
      opacity: 1;
      transition: opacity 0.2s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .wrap.hidden {
      display: none !important;
    }

    /* ================= BAR + COLLAPSE-TO-ICON MECHANICS ================= */
    .bar {
      position: relative;
      display: inline-flex;
      align-items: center;
      height: 34px;
      border-radius: 999px;
      overflow: hidden;
      transition:
        box-shadow 0.34s cubic-bezier(0.22, 1, 0.36, 1),
        border-color 0.28s ease,
        background 0.28s ease,
        transform 0.3s cubic-bezier(0.22, 1, 0.36, 1);
    }

    /* Right-anchored stationary icon trigger so expanding leftward NEVER jumps away from cursor */
    .icon-trigger {
      position: relative;
      z-index: 2;
      width: 34px;
      height: 34px;
      flex-shrink: 0;
      border: none;
      background: transparent;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      transition: transform 0.32s cubic-bezier(0.34, 1.56, 0.64, 1);
    }

    .wrap.expanded .icon-trigger,
    .icon-trigger:hover {
      transform: scale(1.06);
    }

    .play-icon {
      width: 15px;
      height: 15px;
      display: block;
      transition: transform 0.32s cubic-bezier(0.34, 1.56, 0.64, 1), filter 0.25s ease;
    }

    .wrap.expanded .play-icon {
      transform: scale(1.08);
    }

    .wrap.downloading .play-icon {
      animation: iconPulse 1.4s ease-in-out infinite;
    }

    /* Tiny badge dot visible only while collapsed to icon */
    .mini-dot {
      position: absolute;
      right: 4px;
      bottom: 4px;
      min-width: 13px;
      height: 13px;
      padding: 0 3px;
      border-radius: 999px;
      font-size: 9px;
      font-weight: 800;
      line-height: 13px;
      text-align: center;
      color: #031f0e;
      background: linear-gradient(180deg, #6ee7b7 0%, #22c55e 100%);
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.65), 0 0 0 1.5px rgba(10, 14, 20, 0.85);
      pointer-events: none;
      transition: opacity 0.2s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
    }

    .wrap.expanded .mini-dot {
      opacity: 0;
      transform: scale(0.4);
    }

    /* Collapsible drawer that smoothly glides open to the LEFT of the icon */
    .expand-drawer {
      position: relative;
      z-index: 2;
      display: inline-flex;
      align-items: center;
      max-width: 0;
      opacity: 0;
      overflow: hidden;
      transform: translateX(10px);
      pointer-events: none;
      transition:
        max-width 0.38s cubic-bezier(0.22, 1, 0.36, 1),
        opacity 0.24s ease,
        transform 0.34s cubic-bezier(0.22, 1, 0.36, 1);
    }

    .wrap.expanded .expand-drawer {
      max-width: 310px;
      opacity: 1;
      transform: translateX(0);
      pointer-events: auto;
    }

    .main-label-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 34px;
      padding: 0 8px 0 6px;
      border: none;
      background: transparent;
      color: inherit;
      font: 600 12.2px/1 "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;
      letter-spacing: 0.01em;
      cursor: pointer;
      white-space: nowrap;
      transition: color 0.16s ease;
    }

    .count-pill {
      font-size: 10px;
      font-weight: 700;
      border-radius: 999px;
      padding: 2px 6px;
      line-height: 1.15;
    }

    .util-btn {
      width: 24px;
      height: 24px;
      margin-left: 3px;
      border-radius: 999px;
      border: none;
      background: transparent;
      color: inherit;
      font: 700 11.5px/1 "Segoe UI Variable", "Segoe UI", sans-serif;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      flex-shrink: 0;
      transition: background 0.18s ease, color 0.18s ease, transform 0.18s ease;
    }
    .util-btn:first-child {
      margin-left: 6px;
    }
    .util-btn:hover {
      transform: scale(1.08);
    }

    /* Animated dropdown container */
    .dropdown {
      margin-top: 7px;
      min-width: 285px;
      max-width: 410px;
      max-height: 350px;
      overflow-y: auto;
      transform-origin: top right;
      opacity: 0;
      transform: translateY(-8px) scale(0.96);
      pointer-events: none;
      visibility: hidden;
      transition:
        opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1),
        transform 0.28s cubic-bezier(0.22, 1, 0.36, 1),
        visibility 0.22s linear;
    }

    .dropdown.visible {
      opacity: 1;
      transform: translateY(0) scale(1);
      pointer-events: auto;
      visibility: visible;
    }

    .dropdown::-webkit-scrollbar {
      width: 5px;
    }
    .dropdown::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.2);
      border-radius: 99px;
    }

    /* ================= DARK LIQUID GLASS THEME (DEFAULT) ================= */
    .theme-liquid-glass-dark .bar {
      background: linear-gradient(
        145deg,
        rgba(17, 22, 32, 0.72) 0%,
        rgba(8, 11, 17, 0.84) 55%,
        rgba(16, 22, 33, 0.76) 100%
      );
      backdrop-filter: blur(22px) saturate(190%) contrast(108%);
      -webkit-backdrop-filter: blur(22px) saturate(190%) contrast(108%);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow:
        0 10px 28px rgba(0, 0, 0, 0.56),
        0 2px 8px rgba(0, 0, 0, 0.38),
        inset 0 1px 0 rgba(255, 255, 255, 0.26),
        inset 0 -1px 0 rgba(0, 0, 0, 0.5),
        inset 1px 0 0 rgba(255, 255, 255, 0.08);
      color: #eef4fc;
    }

    /* Refractive liquid specular gloss arc along top rim */
    .theme-liquid-glass-dark .bar::before {
      content: "";
      position: absolute;
      inset: 0;
      border-radius: inherit;
      background: linear-gradient(
        180deg,
        rgba(255, 255, 255, 0.16) 0%,
        rgba(255, 255, 255, 0.04) 42%,
        rgba(255, 255, 255, 0) 48%,
        rgba(52, 211, 153, 0.05) 100%
      );
      pointer-events: none;
      z-index: 1;
    }

    .theme-liquid-glass-dark .bar::after {
      content: "";
      position: absolute;
      top: 0;
      left: -60%;
      width: 55%;
      height: 100%;
      background: linear-gradient(
        105deg,
        transparent 0%,
        rgba(255, 255, 255, 0.12) 50%,
        transparent 100%
      );
      transform: skewX(-18deg);
      transition: left 0.65s cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
      z-index: 1;
    }

    .theme-liquid-glass-dark.expanded .bar::after {
      left: 120%;
    }

    .theme-liquid-glass-dark.expanded .bar {
      border-color: rgba(110, 231, 183, 0.32);
      box-shadow:
        0 14px 36px rgba(0, 0, 0, 0.64),
        0 0 22px rgba(34, 197, 94, 0.16),
        inset 0 1px 0 rgba(255, 255, 255, 0.32),
        inset 0 -1px 0 rgba(0, 0, 0, 0.55);
    }

    .theme-liquid-glass-dark .play-icon {
      filter: drop-shadow(0 0 7px rgba(52, 211, 153, 0.55));
    }

    .theme-liquid-glass-dark .count-pill {
      color: #032210;
      background: linear-gradient(180deg, #6ee7b7 0%, #22c55e 100%);
      box-shadow: 0 0 10px rgba(34, 197, 94, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.45);
    }

    .theme-liquid-glass-dark .util-btn {
      color: rgba(214, 226, 242, 0.72);
    }
    .theme-liquid-glass-dark .util-btn:hover {
      background: rgba(255, 255, 255, 0.13);
      color: #ffffff;
    }
    .theme-liquid-glass-dark .util-btn.close-btn:hover {
      background: rgba(239, 68, 68, 0.78);
      color: #ffffff;
    }

    .theme-liquid-glass-dark .dropdown {
      background: linear-gradient(
        160deg,
        rgba(14, 18, 27, 0.82) 0%,
        rgba(8, 10, 16, 0.90) 100%
      );
      backdrop-filter: blur(26px) saturate(195%) contrast(106%);
      -webkit-backdrop-filter: blur(26px) saturate(195%) contrast(106%);
      border: 1px solid rgba(255, 255, 255, 0.15);
      box-shadow:
        0 18px 44px rgba(0, 0, 0, 0.68),
        0 4px 12px rgba(0, 0, 0, 0.42),
        inset 0 1px 0 rgba(255, 255, 255, 0.22),
        inset 0 -1px 0 rgba(0, 0, 0, 0.5);
      color: #ecf3fc;
      border-radius: 14px;
      padding: 6px;
    }

    .theme-liquid-glass-dark .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 9px;
      cursor: pointer;
      font-size: 12px;
      color: rgba(236, 243, 252, 0.92);
      border: 1px solid transparent;
      transition: background 0.18s ease, border-color 0.18s ease, transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), color 0.15s ease;
    }

    .theme-liquid-glass-dark .row:hover {
      background: linear-gradient(90deg, rgba(52, 211, 153, 0.20) 0%, rgba(56, 189, 248, 0.10) 100%);
      border-color: rgba(110, 231, 183, 0.26);
      color: #ffffff;
      transform: translateX(2px);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
    }

    .theme-liquid-glass-dark .row.download-all {
      font-weight: 600;
      color: #86efac;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      margin-bottom: 3px;
    }

    .theme-liquid-glass-dark .divider {
      height: 1px;
      background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.14), transparent);
      margin: 5px 4px;
    }

    .theme-liquid-glass-dark .tag {
      font-size: 10px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 6px;
      background: rgba(96, 165, 250, 0.18);
      border: 1px solid rgba(147, 197, 253, 0.22);
      color: #bfdbfe;
      flex-shrink: 0;
    }
    .theme-liquid-glass-dark .tag.hls,
    .theme-liquid-glass-dark .tag.fdm {
      background: rgba(34, 197, 94, 0.18);
      border-color: rgba(110, 231, 183, 0.28);
      color: #86efac;
    }
    .theme-liquid-glass-dark .tag.helper {
      background: rgba(245, 158, 11, 0.18);
      border-color: rgba(252, 211, 77, 0.26);
      color: #fde68a;
    }

    .theme-liquid-glass-dark .fdm-quick-btn {
      border: 1px solid rgba(110, 231, 183, 0.42);
      background: rgba(34, 197, 94, 0.18);
      color: #86efac;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.16s ease;
    }
    .theme-liquid-glass-dark .fdm-quick-btn:hover {
      background: #22c55e;
      color: #032210;
    }

    /* ================= MODERN DARK THEME ================= */
    .theme-modern-dark .bar {
      background: rgba(18, 22, 29, 0.94);
      backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
      color: #f2f5f9;
    }

    .theme-modern-dark .count-pill {
      color: #062811;
      background: #4ade80;
    }

    .theme-modern-dark .util-btn {
      color: #9fb0c5;
    }
    .theme-modern-dark .util-btn:hover {
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
    }
    .theme-modern-dark .util-btn.close-btn:hover {
      background: #dc2626;
      color: #fff;
    }

    .theme-modern-dark .dropdown {
      background: rgba(16, 20, 27, 0.97);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.6);
      color: #edf2f7;
      border-radius: 10px;
      padding: 5px;
    }

    .theme-modern-dark .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 9px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      color: #e6ecf3;
      transition: background 0.15s ease;
    }
    .theme-modern-dark .row:hover {
      background: rgba(74, 222, 128, 0.16);
      color: #ffffff;
    }
    .theme-modern-dark .row.download-all {
      font-weight: 600;
      color: #86efac;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
      margin-bottom: 2px;
    }
    .theme-modern-dark .divider {
      height: 1px;
      background: rgba(255, 255, 255, 0.1);
      margin: 4px 0;
    }
    .theme-modern-dark .tag {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(96, 165, 250, 0.2);
      color: #93c5fd;
      flex-shrink: 0;
    }
    .theme-modern-dark .tag.hls,
    .theme-modern-dark .tag.fdm { background: rgba(74, 222, 128, 0.2); color: #86efac; }
    .theme-modern-dark .tag.helper { background: rgba(251, 191, 36, 0.2); color: #fcd34d; }
    .theme-modern-dark .fdm-quick-btn {
      border: 1px solid rgba(74, 222, 128, 0.55);
      background: rgba(34, 197, 94, 0.16);
      color: #86efac;
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      cursor: pointer;
    }
    .theme-modern-dark .fdm-quick-btn:hover {
      background: #22c55e;
      color: #052e16;
    }

    /* ================= CLASSIC IDM THEME ================= */
    .theme-classic-idm .bar {
      height: 29px;
      border-radius: 6px;
      background: linear-gradient(180deg, #f7fbff 0%, #dcebff 48%, #b9d5f4 52%, #cfe4fb 100%);
      border: 1px solid #6b91c0;
      box-shadow: 0 3px 10px rgba(0, 0, 0, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.9);
      color: #103868;
    }
    .theme-classic-idm .icon-trigger {
      width: 29px;
      height: 29px;
    }
    .theme-classic-idm .main-label-btn {
      height: 29px;
      color: #103868;
    }
    .theme-classic-idm .count-pill {
      color: #fff;
      background: #228b3b;
    }
    .theme-classic-idm .util-btn {
      color: #274c78;
    }
    .theme-classic-idm .util-btn:hover {
      background: rgba(255, 255, 255, 0.7);
      color: #0b2648;
    }
    .theme-classic-idm .util-btn.close-btn:hover {
      background: #df4d43;
      color: #fff;
    }
    .theme-classic-idm .dropdown {
      background: #ffffff;
      border: 1px solid #6b91c0;
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.3);
      color: #1c1c1c;
      border-radius: 6px;
      padding: 4px 0;
    }
    .theme-classic-idm .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 8px 5px 10px;
      cursor: pointer;
      font-size: 12px;
      color: #1b1b1b;
    }
    .theme-classic-idm .row:hover {
      background: #c7d9ee;
      color: #091d36;
    }
    .theme-classic-idm .row.download-all {
      font-weight: 600;
      color: #0d3a6e;
      border-bottom: 1px solid #dbe4f0;
      margin-bottom: 2px;
    }
    .theme-classic-idm .divider {
      height: 1px;
      background: #e1e8f0;
      margin: 3px 0;
    }
    .theme-classic-idm .tag {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 4px;
      border-radius: 3px;
      background: #e8f1fb;
      color: #1f538c;
      flex-shrink: 0;
    }
    .theme-classic-idm .tag.hls,
    .theme-classic-idm .tag.fdm { background: #e8f7ec; color: #176c2b; }
    .theme-classic-idm .tag.helper { background: #fff0db; color: #8c4d00; }
    .theme-classic-idm .fdm-quick-btn {
      border: 1px solid #4d9e64;
      background: #eaf8ee;
      color: #116228;
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 3px;
      cursor: pointer;
    }
    .theme-classic-idm .fdm-quick-btn:hover {
      background: #1d9a3d;
      color: #fff;
    }

    /* ================= SHARED ELEMENTS ================= */
    .row-anim {
      animation: rowFadeIn 0.22s cubic-bezier(0.22, 1, 0.36, 1) both;
    }

    .row-label {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .row-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .mini-icon-btn {
      border: none;
      background: transparent;
      color: inherit;
      opacity: 0.6;
      cursor: pointer;
      padding: 2px 5px;
      border-radius: 5px;
      font-size: 11px;
      line-height: 1;
      transition: opacity 0.15s ease, background 0.15s ease;
    }
    .mini-icon-btn:hover {
      opacity: 1;
      background: rgba(255, 255, 255, 0.14);
    }

    .status-banner {
      padding: 7px 10px;
      font-size: 11.5px;
      opacity: 0.88;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .progress-box {
      padding: 9px 11px;
      min-width: 260px;
    }
    .progress-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11.5px;
      font-weight: 600;
      margin-bottom: 7px;
      gap: 8px;
    }
    .progress-track {
      position: relative;
      width: 100%;
      height: 7px;
      border-radius: 99px;
      background: rgba(255, 255, 255, 0.12);
      overflow: hidden;
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.45);
    }
    .progress-fill {
      position: relative;
      height: 100%;
      background: linear-gradient(90deg, #16a34a 0%, #34d399 100%);
      border-radius: 99px;
      transition: width 0.2s cubic-bezier(0.22, 1, 0.36, 1);
      overflow: hidden;
      box-shadow: 0 0 10px rgba(52, 211, 153, 0.5);
    }
    .progress-fill::after {
      content: "";
      position: absolute;
      inset: 0;
      width: 45%;
      background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.45), transparent);
      animation: shimmerSweep 1.3s ease-in-out infinite;
    }
    .cancel-btn {
      border: 1px solid rgba(248, 113, 113, 0.45);
      background: rgba(220, 38, 38, 0.72);
      color: #fff;
      font-size: 10px;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .cancel-btn:hover {
      background: #ef4444;
    }

    .help-panel {
      padding: 10px 12px;
      max-width: 315px;
      font-size: 11.5px;
      line-height: 1.48;
    }
    .help-title {
      font-weight: 700;
      margin-bottom: 5px;
      font-size: 12.5px;
    }
    .help-meta {
      opacity: 0.85;
      margin-bottom: 9px;
    }
    .help-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .help-btn {
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: rgba(255, 255, 255, 0.08);
      color: inherit;
      font-size: 11px;
      font-weight: 600;
      padding: 5px 9px;
      border-radius: 7px;
      cursor: pointer;
      transition: background 0.16s ease, border-color 0.16s ease;
    }
    .help-btn:hover {
      background: rgba(52, 211, 153, 0.22);
      border-color: rgba(110, 231, 183, 0.35);
    }

    .toast-pill {
      margin-top: 6px;
      padding: 6px 11px;
      border-radius: 10px;
      font-size: 11.5px;
      font-weight: 600;
      background: linear-gradient(145deg, rgba(12, 42, 26, 0.86), rgba(8, 28, 18, 0.92));
      backdrop-filter: blur(18px) saturate(180%);
      -webkit-backdrop-filter: blur(18px) saturate(180%);
      color: #dcfce7;
      border: 1px solid rgba(74, 222, 128, 0.38);
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.2);
      max-width: 365px;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      animation: toastSlideIn 0.25s cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .toast-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .toast-open-btn {
      border: 1px solid rgba(255, 255, 255, 0.32);
      background: rgba(255, 255, 255, 0.14);
      color: #fff;
      font-size: 10.5px;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 0.15s ease;
    }
    .toast-open-btn:hover {
      background: rgba(255, 255, 255, 0.28);
    }
    .toast-pill.error {
      background: linear-gradient(145deg, rgba(64, 16, 20, 0.88), rgba(40, 10, 14, 0.94));
      color: #fee2e2;
      border-color: rgba(248, 113, 113, 0.42);
    }
  `;

  const PLAY_SVG = `
    <svg class="play-icon" viewBox="0 0 18 18" aria-hidden="true">
      <defs>
        <linearGradient id="fdmGlassGreen" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#86efac"/>
          <stop offset="50%" stop-color="#22c55e"/>
          <stop offset="100%" stop-color="#15803d"/>
        </linearGradient>
      </defs>
      <path d="M4.2 2.4 C4.2 1.6 5.1 1.15 5.8 1.55 L15.2 7.15 C15.9 7.55 15.9 8.55 15.2 8.95 L5.8 14.55 C5.1 14.95 4.2 14.5 4.2 13.7 Z"
            fill="url(#fdmGlassGreen)" stroke="rgba(255,255,255,0.28)" stroke-width="0.7" stroke-linejoin="round"/>
      <rect x="4.2" y="15.8" width="10.4" height="1.5" rx="0.75" fill="#4ade80" opacity="0.9"/>
    </svg>
  `;

  // ---------------------------------------------------------------------------
  // Overlay Controller per <video> element
  // ---------------------------------------------------------------------------
  class VideoTabController {
    constructor(video) {
      this.video = video;
      this.dropdownOpen = false;
      this.helpOpen = false;
      this.videoHovered = false;
      this.tabHovered = false;
      this.pinnedExpanded = false;
      this.idleFaded = false;
      this.idleFadeTimer = null;
      this.hoverOpenTimer = null;
      this.hoverCloseTimer = null;
      this.toastTimer = null;

      this.host = document.createElement('div');
      this.host.setAttribute('data-fdm-video-tab', '1');
      this.shadow = this.host.attachShadow({ mode: 'open' });

      const styleEl = document.createElement('style');
      styleEl.textContent = SHADOW_STYLES;
      this.shadow.appendChild(styleEl);

      this.wrap = document.createElement('div');
      this.wrap.className = `wrap dimmed theme-${state.settings.theme}`;
      this.shadow.appendChild(this.wrap);

      // Pill bar: [ collapsible left drawer: × | ? | Download this video (N) ] [ stationary ▶ icon ]
      this.bar = document.createElement('div');
      this.bar.className = 'bar';
      this.wrap.appendChild(this.bar);

      this.drawer = document.createElement('div');
      this.drawer.className = 'expand-drawer';
      this.bar.appendChild(this.drawer);

      this.closeBtn = document.createElement('button');
      this.closeBtn.type = 'button';
      this.closeBtn.className = 'util-btn close-btn';
      this.closeBtn.title = 'Hide for this video (Shift+Click to hide on this site)';
      this.closeBtn.textContent = '×';
      this.drawer.appendChild(this.closeBtn);

      this.helpBtn = document.createElement('button');
      this.helpBtn.type = 'button';
      this.helpBtn.className = 'util-btn';
      this.helpBtn.title = 'Theme & options';
      this.helpBtn.textContent = '?';
      this.drawer.appendChild(this.helpBtn);

      this.mainLabelBtn = document.createElement('button');
      this.mainLabelBtn.type = 'button';
      this.mainLabelBtn.className = 'main-label-btn';
      this.mainLabelBtn.innerHTML = `<span class="btn-label">Download this video</span><span class="count-pill" style="display:none"></span>`;
      this.drawer.appendChild(this.mainLabelBtn);

      this.iconTrigger = document.createElement('button');
      this.iconTrigger.type = 'button';
      this.iconTrigger.className = 'icon-trigger';
      this.iconTrigger.title = 'Download this video';
      this.iconTrigger.innerHTML = `${PLAY_SVG}<span class="mini-dot" style="display:none"></span>`;
      this.bar.appendChild(this.iconTrigger);

      this.dropdown = document.createElement('div');
      this.dropdown.className = 'dropdown';
      this.wrap.appendChild(this.dropdown);

      this.toastEl = document.createElement('div');
      this.toastEl.className = 'toast-pill';
      this.toastEl.style.display = 'none';
      this.wrap.appendChild(this.toastEl);

      this.labelSpan = this.mainLabelBtn.querySelector('.btn-label');
      this.countSpan = this.mainLabelBtn.querySelector('.count-pill');
      this.miniDot = this.iconTrigger.querySelector('.mini-dot');

      this.bindEvents();
      (document.documentElement || document.body).appendChild(this.host);
      this.render();
      this.updatePosition();
      this.scheduleIdleFade();
    }

    scheduleIdleFade() {
      clearTimeout(this.idleFadeTimer);
      if (this.isExpanded() || this.tabHovered) {
        this.idleFaded = false;
        return;
      }
      this.idleFadeTimer = setTimeout(() => {
        if (!this.isExpanded() && !this.tabHovered) {
          this.idleFaded = true;
          this.updateWrapClasses();
        }
      }, 5000);
    }

    wakeFromIdle() {
      clearTimeout(this.idleFadeTimer);
      if (this.idleFaded) {
        this.idleFaded = false;
        this.updateWrapClasses();
      }
    }

    isExpanded() {
      return (
        !state.settings.collapseToIcon ||
        (state.settings.openOnHover && this.tabHovered) ||
        this.dropdownOpen ||
        this.helpOpen ||
        this.pinnedExpanded ||
        Boolean(state.activeJob && state.activeJob.status === 'downloading')
      );
    }

    bindEvents() {
      const handleMainClick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.wakeFromIdle();
        this.helpOpen = false;
        if (!this.dropdownOpen) {
          this.pinnedExpanded = true;
          this.openDropdown();
        } else {
          this.pinnedExpanded = false;
          this.closeDropdown();
          this.scheduleIdleFade();
        }
      };

      this.iconTrigger.addEventListener('click', handleMainClick);
      this.mainLabelBtn.addEventListener('click', handleMainClick);

      this.helpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.wakeFromIdle();
        this.helpOpen = !this.helpOpen;
        this.dropdownOpen = this.helpOpen;
        this.pinnedExpanded = this.helpOpen;
        this.render();
        if (!this.helpOpen) this.scheduleIdleFade();
      });

      this.closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (e.shiftKey) {
          chrome.runtime.sendMessage({
            type: 'TOGGLE_SITE_DISABLED',
            domain: getCurrentHostname()
          }).catch(() => {});
          return;
        }
        dismissedVideos.add(this.video);
        this.destroy();
      });

      this.wrap.addEventListener('mouseenter', () => {
        this.tabHovered = true;
        this.wakeFromIdle();
        clearTimeout(this.hoverCloseTimer);
        this.updateWrapClasses();
        // Only expand/open on hover if the user explicitly enabled openOnHover in Settings
        if (state.settings.openOnHover && !this.helpOpen) {
          clearTimeout(this.hoverOpenTimer);
          this.hoverOpenTimer = setTimeout(() => {
            if (this.tabHovered && !this.helpOpen) {
              this.openDropdown();
            }
          }, state.settings.collapseToIcon ? 120 : 40);
        }
        this.updateVisibility();
      });

      this.wrap.addEventListener('mouseleave', () => {
        this.tabHovered = false;
        clearTimeout(this.hoverOpenTimer);
        if (state.settings.openOnHover) {
          this.hoverCloseTimer = setTimeout(() => {
            if (!this.tabHovered && !this.helpOpen && !this.pinnedExpanded) {
              this.closeDropdown();
              this.updateWrapClasses();
              this.scheduleIdleFade();
            }
            this.updateVisibility();
          }, 240);
        } else {
          this.updateWrapClasses();
          this.scheduleIdleFade();
          this.updateVisibility();
        }
      });

      this._onVideoEnter = () => {
        this.videoHovered = true;
        this.updateVisibility();
      };
      this._onVideoLeave = () => {
        this.videoHovered = false;
        setTimeout(() => this.updateVisibility(), 180);
      };
      this._onVideoLoadedMeta = () => {
        reportDomVideosToBackground(this.video);
        this.render();
        this.updatePosition();
      };
      this._onDocClick = (e) => {
        if ((this.dropdownOpen || this.pinnedExpanded) && !this.host.contains(e.target)) {
          this.helpOpen = false;
          this.pinnedExpanded = false;
          this.closeDropdown();
          this.updateWrapClasses();
          this.scheduleIdleFade();
        }
      };

      this.video.addEventListener('mouseenter', this._onVideoEnter);
      this.video.addEventListener('mouseleave', this._onVideoLeave);
      this.video.addEventListener('loadedmetadata', this._onVideoLoadedMeta);
      this.video.addEventListener('play', this._onVideoLoadedMeta);
      document.addEventListener('click', this._onDocClick, true);
    }

    updateWrapClasses() {
      const expanded = this.isExpanded();
      const downloading = Boolean(state.activeJob && state.activeJob.status === 'downloading');
      const hidden = this.wrap.classList.contains('hidden');
      const faded = !expanded && !this.tabHovered && this.idleFaded;
      this.wrap.className = [
        'wrap',
        expanded ? 'expanded' : (faded ? 'idle-faded' : 'dimmed'),
        this.dropdownOpen ? 'open' : '',
        downloading ? 'downloading' : '',
        `theme-${state.settings.theme || 'liquid-glass-dark'}`,
        hidden ? 'hidden' : ''
      ].filter(Boolean).join(' ');
    }

    openDropdown() {
      this.dropdownOpen = true;
      maybeQueryHelperFormats();
      this.render();
    }

    closeDropdown() {
      this.dropdownOpen = false;
      this.helpOpen = false;
      this.dropdown.classList.remove('visible');
      this.updateWrapClasses();
    }

    showToast(text, isError = false, ms = 3800, filePath = '', suggestUpdate = false) {
      this.toastEl.innerHTML = '';
      this.toastEl.className = isError ? 'toast-pill error' : 'toast-pill';

      const span = document.createElement('span');
      span.className = 'toast-text';
      span.textContent = text;
      this.toastEl.appendChild(span);

      if (filePath && !isError) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'toast-open-btn';
        openBtn.textContent = 'Show file';
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          chrome.runtime.sendMessage({ type: 'REVEAL_FILE', filePath }).catch(() => {});
        });
        this.toastEl.appendChild(openBtn);
        ms = Math.max(ms, 8500);
      } else if (suggestUpdate && isError) {
        const updBtn = document.createElement('button');
        updBtn.type = 'button';
        updBtn.className = 'toast-open-btn';
        updBtn.textContent = 'Update yt-dlp';
        updBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          updBtn.disabled = true;
          updBtn.textContent = 'Updating…';
          const r = await chrome.runtime.sendMessage({ type: 'UPDATE_YTDLP' }).catch(() => null);
          if (r && r.ok) {
            this.showToast('yt-dlp updated! Click the quality again ✓', false, 5000);
          } else {
            this.showToast(r?.error || 'Update failed — run: pip install -U "yt-dlp[default]"', true, 7000);
          }
        });
        this.toastEl.appendChild(updBtn);
        ms = Math.max(ms, 12000);
      }

      this.toastEl.style.display = 'inline-flex';
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => {
        this.toastEl.style.display = 'none';
      }, ms);
    }

    updateVisibility() {
      if (isSiteDisabled() || document.fullscreenElement || !this.video.isConnected) {
        this.wrap.classList.add('hidden');
        return;
      }

      const rect = this.video.getBoundingClientRect();
      const tooSmall = rect.width < MIN_VIDEO_WIDTH || rect.height < MIN_VIDEO_HEIGHT;
      const offScreen =
        rect.bottom < 12 ||
        rect.top > window.innerHeight - 12 ||
        rect.right < 24 ||
        rect.left > window.innerWidth - 12;

      if (tooSmall || offScreen) {
        this.wrap.classList.add('hidden');
        return;
      }

      if (
        state.settings.showMode === 'hover' &&
        !this.videoHovered &&
        !this.tabHovered &&
        !this.dropdownOpen &&
        !state.activeJob
      ) {
        this.wrap.classList.add('hidden');
        return;
      }

      this.wrap.classList.remove('hidden');
    }

    updatePosition() {
      this.updateVisibility();
      if (this.wrap.classList.contains('hidden')) return;

      const rect = this.video.getBoundingClientRect();
      const tabHeight = state.settings.theme === 'classic-idm' ? 29 : 34;

      // In collapsed liquid-glass mode, sit neatly tucked inside top-right corner for a sleek floating look;
      // in classic IDM mode, sit perched right above the top-right edge when room allows!
      let top;
      let rightOffset = 10;
      if (state.settings.theme === 'classic-idm' && rect.top - tabHeight >= 4) {
        top = rect.top - tabHeight;
        rightOffset = 0;
      } else {
        top = Math.max(8, rect.top + 10);
      }

      const right = Math.max(8, window.innerWidth - rect.right + rightOffset);
      this.host.style.top = `${Math.round(top)}px`;
      this.host.style.right = `${Math.round(right)}px`;
    }

    render() {
      this.updateWrapClasses();
      const items = getCombinedItemsForVideo(this.video);

      if (state.activeJob && state.activeJob.status === 'downloading') {
        const pct = Math.round(state.activeJob.percent || 0);
        const spd = state.activeJob.speed ? ` • ${state.activeJob.speed}` : '';
        this.labelSpan.textContent = `Downloading ${pct}%${spd}`;
        this.countSpan.style.display = 'none';
        this.miniDot.style.display = 'none';
      } else {
        this.labelSpan.textContent = 'Download this video';
        if (items.length > 0) {
          this.countSpan.textContent = String(items.length);
          this.countSpan.style.display = 'inline-block';
          this.miniDot.textContent = String(items.length);
          this.miniDot.style.display = 'block';
        } else {
          this.countSpan.style.display = 'none';
          this.miniDot.style.display = 'none';
        }
      }

      if (!this.dropdownOpen) {
        this.dropdown.classList.remove('visible');
        this.updateVisibility();
        return;
      }

      this.dropdown.innerHTML = '';

      if (this.helpOpen) {
        this.renderHelpPanel();
        this.dropdown.classList.add('visible');
        return;
      }

      if (state.activeJob && state.activeJob.status === 'downloading') {
        this.renderProgressPanel();
        this.dropdown.classList.add('visible');
        return;
      }

      if (state.helperQueryInFlight) {
        const loading = document.createElement('div');
        loading.className = 'status-banner';
        loading.textContent = 'Detecting video qualities…';
        this.dropdown.appendChild(loading);
      }

      const directDownloadable = items.filter(
        (i) => (i.kind === 'video' || i.kind === 'audio') && (i.source !== 'helper' || i.canSendToFdm)
      );
      if (directDownloadable.length >= 2) {
        const allRow = document.createElement('div');
        allRow.className = 'row download-all row-anim';
        allRow.textContent = `Download all (${directDownloadable.length})`;
        allRow.addEventListener('click', (e) => {
          e.stopPropagation();
          this.downloadAll(directDownloadable);
        });
        this.dropdown.appendChild(allRow);
      }

      items.forEach((item, idx) => {
        const row = document.createElement('div');
        row.className = 'row row-anim';
        row.style.animationDelay = `${Math.min(idx * 22, 160)}ms`;

        const label = document.createElement('span');
        label.className = 'row-label';
        label.textContent = buildIdmRowLabel(item, idx);
        label.title = item.directUrl || item.url;
        row.appendChild(label);

        const actions = document.createElement('span');
        actions.className = 'row-actions';

        const canLaunchDirectFdm =
          (item.source === 'helper' && item.canSendToFdm && item.directUrl) ||
          (item.source !== 'helper' && (item.kind === 'video' || item.kind === 'audio'));

        if (canLaunchDirectFdm) {
          const fdmBtn = document.createElement('button');
          fdmBtn.type = 'button';
          fdmBtn.className = 'fdm-quick-btn';
          fdmBtn.title = 'Open direct video link in Free Download Manager';
          fdmBtn.textContent = 'FDM';
          fdmBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.startDownload(item, { forceAction: 'fdm-direct' });
          });
          actions.appendChild(fdmBtn);
        } else if (item.source === 'helper') {
          const tag = document.createElement('span');
          tag.className = item.kind === 'audio' ? 'tag hls' : 'tag helper';
          tag.textContent = item.kind === 'audio' ? 'MP3' : (item.height >= 2100 ? '4K' : item.height >= 1000 ? 'HD' : 'MP4');
          actions.appendChild(tag);
        } else if (item.kind === 'hls') {
          const tag = document.createElement('span');
          tag.className = 'tag hls';
          tag.textContent = 'HLS';
          actions.appendChild(tag);
        }

        const copyTarget = item.directUrl || item.url;
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'mini-icon-btn';
        copyBtn.title = item.directUrl ? 'Copy direct link for Free Download Manager' : 'Copy video URL';
        copyBtn.textContent = '⧉';
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          copyText(copyTarget);
          this.showToast(item.directUrl ? 'Direct video link copied — paste into FDM (+)' : 'Video URL copied');
        });
        actions.appendChild(copyBtn);

        row.appendChild(actions);

        row.addEventListener('click', (e) => {
          e.stopPropagation();
          this.startDownload(item);
        });

        this.dropdown.appendChild(row);
      });

      if (items.length === 0 || state.isHelperSite) {
        if (items.length > 0) {
          const div = document.createElement('div');
          div.className = 'divider';
          this.dropdown.appendChild(div);
        }

        if (state.helperStatus.connected && state.helperStatus.hasYtdlp) {
          if (!state.isYouTube) {
            const portFdmRow = document.createElement('div');
            portFdmRow.className = 'row';
            portFdmRow.innerHTML = `<span class="row-label">Port link &amp; open directly in FDM</span><span class="tag fdm">FDM</span>`;
            portFdmRow.addEventListener('click', (e) => {
              e.stopPropagation();
              this.portAndOpenInFdm();
            });
            this.dropdown.appendChild(portFdmRow);
          }

          if (!state.helperQueryInFlight) {
            const loadRow = document.createElement('div');
            loadRow.className = 'row';
            loadRow.innerHTML = `<span class="row-label">${state.helperFormats.length ? 'Refresh video qualities' : 'Load all video qualities (4K / 1080p / 720p / MP3)'}</span><span class="tag helper">↻</span>`;
            loadRow.addEventListener('click', (e) => {
              e.stopPropagation();
              state.helperQueryDoneUrl = '';
              maybeQueryHelperFormats(true);
            });
            this.dropdown.appendChild(loadRow);
          }
        } else if (state.isHelperSite) {
          const notice = document.createElement('div');
          notice.className = 'status-banner';
          notice.style.flexDirection = 'column';
          notice.style.alignItems = 'flex-start';
          notice.style.gap = '4px';
          notice.innerHTML = `
            <div><b>Helper needed for ${getCurrentHostname()}</b></div>
            <div style="opacity:.82">Double-click <b>native-host\\install-helper.bat</b> once to unlock all qualities here.</div>
          `;
          this.dropdown.appendChild(notice);
        } else {
          const tip = document.createElement('div');
          tip.className = 'status-banner';
          tip.textContent = 'Press Play on the video to detect downloadable streams.';
          this.dropdown.appendChild(tip);
        }
      }

      this.dropdown.classList.add('visible');
    }

    renderProgressPanel() {
      const job = state.activeJob;
      const box = document.createElement('div');
      box.className = 'progress-box';

      const head = document.createElement('div');
      head.className = 'progress-head';
      const title = document.createElement('span');
      title.textContent = `${Math.round(job.percent || 0)}% — ${job.detail || 'Downloading…'}`;
      head.appendChild(title);

      if (job.abortController || job.isHelperJob) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'cancel-btn';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (job.abortController) {
            job.abortController.abort();
          } else if (job.isHelperJob) {
            chrome.runtime.sendMessage({ type: 'CANCEL_HELPER_JOB', jobId: job.jobId }).catch(() => {});
          }
          state.activeJob = null;
          this.pinnedExpanded = false;
          this.showToast('Download cancelled', true);
          this.render();
        });
        head.appendChild(cancelBtn);
      }

      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = `${Math.max(3, Math.min(100, job.percent || 0))}%`;
      track.appendChild(fill);

      box.appendChild(head);
      box.appendChild(track);
      this.dropdown.appendChild(box);
    }

    renderHelpPanel() {
      const panel = document.createElement('div');
      panel.className = 'help-panel';

      const themeNames = {
        'liquid-glass-dark': 'Dark Liquid Glass',
        'modern-dark': 'Modern Dark',
        'classic-idm': 'Classic IDM'
      };
      const curTheme = state.settings.theme || 'liquid-glass-dark';
      const helperLine = state.helperStatus.connected
        ? `Helper Connected (${state.helperStatus.hasFfmpeg ? 'yt-dlp + FFmpeg' : 'yt-dlp'})`
        : 'Browser + FDM Mode';

      panel.innerHTML = `
        <div class="help-title">GlassGrab</div>
        <div class="help-meta">
          <div><b>Style:</b> ${themeNames[curTheme] || curTheme}</div>
          <div><b>Engine:</b> ${helperLine}</div>
        </div>
      `;

      const actions = document.createElement('div');
      actions.className = 'help-actions';

      const cycleOrder = ['liquid-glass-dark', 'modern-dark', 'classic-idm'];
      const nextTheme = cycleOrder[(cycleOrder.indexOf(curTheme) + 1) % cycleOrder.length];
      const themeBtn = document.createElement('button');
      themeBtn.type = 'button';
      themeBtn.className = 'help-btn';
      themeBtn.textContent = `Theme: ${themeNames[nextTheme]}`;
      themeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch: { theme: nextTheme } }).catch(() => {});
      });

      const collapseBtn = document.createElement('button');
      collapseBtn.type = 'button';
      collapseBtn.className = 'help-btn';
      collapseBtn.textContent = state.settings.collapseToIcon ? 'Always Expanded' : 'Collapse to Icon';
      collapseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        chrome.runtime.sendMessage({
          type: 'UPDATE_SETTINGS',
          patch: { collapseToIcon: !state.settings.collapseToIcon }
        }).catch(() => {});
      });

      const hideSiteBtn = document.createElement('button');
      hideSiteBtn.type = 'button';
      hideSiteBtn.className = 'help-btn';
      hideSiteBtn.textContent = `Hide on ${getCurrentHostname()}`;
      hideSiteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        chrome.runtime.sendMessage({
          type: 'TOGGLE_SITE_DISABLED',
          domain: getCurrentHostname()
        }).catch(() => {});
      });

      actions.appendChild(themeBtn);
      actions.appendChild(collapseBtn);
      actions.appendChild(hideSiteBtn);
      panel.appendChild(actions);
      this.dropdown.appendChild(panel);
    }

    async portAndOpenInFdm() {
      const targetUrl = state.pageUrl || location.href;
      this.showToast('Porting direct video URL for FDM…', false, 8000);
      this.closeDropdown();

      const res = await chrome.runtime.sendMessage({
        type: 'PORT_AND_OPEN_FDM',
        url: targetUrl,
        title: getCleanTitle(),
        launchFdm: true
      }).catch((e) => ({ ok: false, error: String(e?.message || e) }));

      if (res && res.ok) {
        if (res.directUrl) copyText(res.directUrl);
        this.showToast(res.detail || 'Ported & opened in Free Download Manager ✓', false, 4500);
      } else {
        this.showToast(res?.error || 'Could not port link for FDM', true, 5500);
      }
    }

    async downloadAll(items) {
      this.pinnedExpanded = false;
      this.closeDropdown();
      const res = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_ALL',
        items
      }).catch(() => null);
      if (res && res.ok) {
        this.showToast(`Started ${res.count} download(s) → FDM / Brave ✓`);
      } else {
        this.showToast('Could not start batch download', true);
      }
    }

    async startDownload(item, extraOptions = {}) {
      const jobId = `job_${Date.now()}`;
      const payload = { ...item, title: item.title || getCleanTitle() };

      const res = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_ITEM',
        item: payload,
        options: { jobId, ...extraOptions }
      }).catch((err) => ({ ok: false, error: String(err?.message || err) }));

      if (!res || !res.ok) {
        this.showToast(res?.error || 'Download failed', true, 4800);
        return;
      }

      if (res.via === 'helper-stream') {
        state.activeJob = {
          jobId: res.jobId || jobId,
          status: 'downloading',
          percent: 1,
          speed: '',
          detail: `Starting ${item.quality || 'video'}…`,
          isHelperJob: true
        };
        broadcastRenderAll();
        return;
      }

      if (res.via === 'browser-hls') {
        await this.runInBrowserHls(payload, res.filename, jobId);
        return;
      }

      if (res.via === 'helper-fdm') {
        if (res.directUrl) copyText(res.directUrl);
        this.pinnedExpanded = false;
        this.showToast(res.detail || 'Opened ported link in Free Download Manager ✓', false, 4200);
        this.closeDropdown();
        return;
      }

      if (res.via === 'helper') {
        this.pinnedExpanded = false;
        this.showToast('Saved via Companion Helper ✓');
        this.closeDropdown();
        return;
      }

      this.pinnedExpanded = false;
      this.showToast(item.canSendToFdm ? 'Ported direct video → FDM / Brave ✓' : 'Download started → FDM / Brave ✓');
      this.closeDropdown();
    }

    async runInBrowserHls(item, filename, jobId) {
      if (!window.__FDMVideoTabHLS) {
        this.showToast('HLS engine unavailable', true);
        return;
      }
      const abortController = new AbortController();
      state.activeJob = {
        jobId,
        status: 'downloading',
        percent: 1,
        speed: '',
        detail: 'Starting HLS download…',
        abortController
      };
      this.render();

      try {
        const out = await window.__FDMVideoTabHLS.downloadHlsStream({
          url: item.url,
          filename,
          referer: item.referer || location.href,
          origin: item.origin || location.origin,
          concurrency: 6,
          signal: abortController.signal,
          onProgress: (p) => {
            if (!state.activeJob || state.activeJob.jobId !== jobId) return;
            state.activeJob.percent = p.percent || 0;
            state.activeJob.speed = p.speedBps ? formatSpeed(p.speedBps) : '';
            state.activeJob.detail = p.detail || '';
            broadcastRenderAll();
          }
        });

        state.activeJob = null;
        this.pinnedExpanded = false;
        this.closeDropdown();
        this.showToast(`Saved ${out.filename} (${formatBytes(out.totalBytes)}) ✓`, false, 4500);
        broadcastRenderAll();
      } catch (err) {
        const aborted = err?.name === 'AbortError';
        state.activeJob = null;
        this.pinnedExpanded = false;
        if (!aborted) {
          this.showToast(`HLS error: ${err?.message || err}`, true, 5000);
        }
        broadcastRenderAll();
      }
    }

    destroy() {
      clearTimeout(this.idleFadeTimer);
      clearTimeout(this.hoverOpenTimer);
      clearTimeout(this.hoverCloseTimer);
      clearTimeout(this.toastTimer);
      this.video.removeEventListener('mouseenter', this._onVideoEnter);
      this.video.removeEventListener('mouseleave', this._onVideoLeave);
      this.video.removeEventListener('loadedmetadata', this._onVideoLoadedMeta);
      this.video.removeEventListener('play', this._onVideoLoadedMeta);
      document.removeEventListener('click', this._onDocClick, true);
      this.host.remove();
      videoControllers.delete(this.video);
    }
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {}
    ta.remove();
  }

  function broadcastRenderAll() {
    for (const ctrl of videoControllers.values()) {
      ctrl.render();
      ctrl.updatePosition();
    }
  }

  async function maybeQueryHelperFormats(force = false) {
    if (!state.helperStatus.connected || !state.helperStatus.hasYtdlp) return;
    if (!state.isHelperSite && !force) return;
    const url = state.pageUrl || location.href;
    if (!force && (state.helperQueryInFlight || state.helperQueryDoneUrl === url)) return;

    state.helperQueryInFlight = true;
    state.helperQueryDoneUrl = url;
    broadcastRenderAll();

    try {
      const res = await chrome.runtime.sendMessage({
        type: 'FETCH_HELPER_FORMATS',
        url
      });
      if (res && res.ok && Array.isArray(res.formats)) {
        state.helperFormats = res.formats;
        if (res.title) state.pageTitle = res.title;
      }
    } catch {
      // ignore
    } finally {
      state.helperQueryInFlight = false;
      broadcastRenderAll();
    }
  }

  function collectVideos(root, out = []) {
    try {
      const vids = root.querySelectorAll('video');
      for (const v of vids) out.push(v);
      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot && el.getAttribute('data-fdm-video-tab') !== '1') {
          collectVideos(el.shadowRoot, out);
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  function scanForVideos() {
    const videos = collectVideos(document);
    const activeSet = new Set(videos);

    for (const [vid, ctrl] of videoControllers.entries()) {
      if (!activeSet.has(vid) || !vid.isConnected) {
        ctrl.destroy();
      }
    }

    if (isSiteDisabled()) {
      for (const ctrl of videoControllers.values()) ctrl.updateVisibility();
      return;
    }

    for (const vid of videos) {
      if (dismissedVideos.has(vid)) continue;
      if (!videoControllers.has(vid)) {
        const ctrl = new VideoTabController(vid);
        videoControllers.set(vid, ctrl);
        reportDomVideosToBackground(vid);
      }
    }
    syncPositions();
  }

  let rafScheduled = false;
  function syncPositions() {
    if (rafScheduled || videoControllers.size === 0) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      for (const ctrl of videoControllers.values()) {
        ctrl.updatePosition();
      }
    });
  }

  let scanTimer = null;
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanForVideos, 250);
  }

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || !ev.data.__fdmVideoTab) return;
    if (ev.data.type === 'PAGE_MEDIA_HINTS') {
      state.pageHints = {
        title: ev.data.title || state.pageHints.title,
        duration: ev.data.duration || 0,
        items: ev.data.items || state.pageHints.items || []
      };
      if (ev.data.playerPoToken || ev.data.visitorData) {
        chrome.runtime.sendMessage({
          type: 'REPORT_YT_TOKENS',
          playerPoToken: ev.data.playerPoToken || '',
          visitorData: ev.data.visitorData || ''
        }).catch(() => {});
      }
      if (ev.data.items?.length) {
        chrome.runtime.sendMessage({
          type: 'REPORT_DOM_MEDIA',
          items: ev.data.items
        }).catch(() => {});
      }
      broadcastRenderAll();
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'MEDIA_LIST_UPDATED') {
      state.networkItems = msg.items || [];
      state.helperFormats = msg.helperFormats || [];
      if (msg.helperStatus) state.helperStatus = msg.helperStatus;
      if (msg.pageUrl) state.pageUrl = msg.pageUrl;
      if (msg.pageTitle) state.pageTitle = msg.pageTitle;
      broadcastRenderAll();
    } else if (msg.type === 'SETTINGS_UPDATED') {
      state.settings = { ...state.settings, ...(msg.settings || {}) };
      scanForVideos();
      broadcastRenderAll();
    } else if (msg.type === 'DOWNLOAD_PROGRESS') {
      if (msg.status === 'downloading') {
        state.activeJob = {
          jobId: msg.jobId,
          status: 'downloading',
          percent: msg.percent || 0,
          speed: msg.speed || '',
          detail: msg.detail || 'Downloading…',
          isHelperJob: true
        };
        broadcastRenderAll();
      } else if (msg.status === 'handed_to_fdm') {
        state.activeJob = null;
        for (const ctrl of videoControllers.values()) {
          ctrl.pinnedExpanded = false;
          ctrl.showToast('Caught by Free Download Manager ✓');
          ctrl.scheduleIdleFade();
        }
        broadcastRenderAll();
      } else if (msg.status === 'done') {
        state.activeJob = null;
        for (const ctrl of videoControllers.values()) {
          ctrl.pinnedExpanded = false;
          ctrl.closeDropdown();
          ctrl.showToast(msg.detail || 'Saved to Downloads ✓', false, 8500, msg.filePath || '');
          ctrl.scheduleIdleFade();
        }
        broadcastRenderAll();
      } else if (msg.status === 'error') {
        state.activeJob = null;
        for (const ctrl of videoControllers.values()) {
          ctrl.pinnedExpanded = false;
          ctrl.showToast(msg.error || 'Download failed', true, 7500, '', Boolean(msg.suggestUpdate));
          ctrl.scheduleIdleFade();
        }
        broadcastRenderAll();
      }
    } else if (msg.type === 'TRIGGER_HLS_DOWNLOAD') {
      const ctrl = videoControllers.values().next().value;
      if (ctrl) {
        ctrl.runInBrowserHls(msg.item, msg.filename, msg.jobId || `job_${Date.now()}`);
      } else if (window.__FDMVideoTabHLS) {
        window.__FDMVideoTabHLS.downloadHlsStream({
          url: msg.item.url,
          filename: msg.filename,
          referer: msg.item.referer || location.href,
          origin: msg.item.origin || location.origin
        }).catch(() => {});
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------
  async function init() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_TAB_STATE' });
      if (res && res.ok) {
        state.settings = { ...state.settings, ...(res.settings || {}) };
        state.helperStatus = res.helperStatus || state.helperStatus;
        state.networkItems = res.items || [];
        state.helperFormats = res.helperFormats || [];
        state.pageUrl = res.pageUrl || location.href;
        state.pageTitle = res.pageTitle || document.title || '';
        state.isHelperSite = Boolean(res.isHelperSite);
        state.isYouTube = Boolean(res.isYouTube);
      }
    } catch {
      // ignore
    }

    scanForVideos();

    if (state.isHelperSite && state.helperStatus.connected && state.helperStatus.hasYtdlp) {
      maybeQueryHelperFormats();
    }

    let lastHref = location.href;
    const onUrlChange = () => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      state.pageUrl = location.href;
      state.pageTitle = document.title || '';
      state.helperFormats = [];
      state.helperQueryDoneUrl = '';
      if (state.isHelperSite && state.helperStatus.connected && state.helperStatus.hasYtdlp) {
        setTimeout(() => maybeQueryHelperFormats(), 600);
      }
      broadcastRenderAll();
    };
    window.addEventListener('yt-navigate-finish', onUrlChange);
    window.addEventListener('popstate', onUrlChange);

    const mo = new MutationObserver(scheduleScan);
    mo.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true
    });

    window.addEventListener('scroll', syncPositions, { passive: true, capture: true });
    window.addEventListener('resize', syncPositions, { passive: true });
    document.addEventListener('fullscreenchange', syncPositions);
    setInterval(() => {
      onUrlChange();
      if (videoControllers.size > 0) syncPositions();
    }, 900);
  }

  init();
})();
