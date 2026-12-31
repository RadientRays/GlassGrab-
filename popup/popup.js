let activeTab = null;
let currentState = null;

const els = {
  masterToggle: document.getElementById('masterToggle'),
  helperBadge: document.getElementById('helperBadge'),
  videoCount: document.getElementById('videoCount'),
  siteHost: document.getElementById('siteHost'),
  toggleSiteBtn: document.getElementById('toggleSiteBtn'),
  clearListBtn: document.getElementById('clearListBtn'),
  fetchHelperBtn: document.getElementById('fetchHelperBtn'),
  sendPageFdmBtn: document.getElementById('sendPageFdmBtn'),
  videoList: document.getElementById('videoList'),
  emptyState: document.getElementById('emptyState'),
  statusToast: document.getElementById('statusToast'),
  optTheme: document.getElementById('optTheme'),
  optCollapseToIcon: document.getElementById('optCollapseToIcon'),
  optShowMode: document.getElementById('optShowMode'),
  optDownloadMode: document.getElementById('optDownloadMode'),
  optOpenOnHover: document.getElementById('optOpenOnHover'),
  optPreferHelperHls: document.getElementById('optPreferHelperHls'),
  optSaveAs: document.getElementById('optSaveAs'),
  optMinSizeKB: document.getElementById('optMinSizeKB'),
  recheckHelperBtn: document.getElementById('recheckHelperBtn'),
  updateYtdlpBtn: document.getElementById('updateYtdlpBtn'),
  helperDetails: document.getElementById('helperDetails'),
  extIdCode: document.getElementById('extIdCode'),
  copyExtIdBtn: document.getElementById('copyExtIdBtn'),
  disabledSitesBox: document.getElementById('disabledSitesBox'),
  disabledSitesList: document.getElementById('disabledSitesList')
};

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

function formatBitrate(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(n / 1000)} kbps`;
}

function getHost(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.toLowerCase();
  } catch {
    return '';
  }
}

let toastTimer = null;
function showToast(text, isError = false) {
  els.statusToast.textContent = text;
  els.statusToast.className = isError ? 'toast error' : 'toast';
  els.statusToast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.statusToast.style.display = 'none';
  }, 3500);
}

// Tab switching
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`panel-${btn.dataset.tab}`).classList.add('active');
  });
});

function renderAll() {
  if (!currentState) return;
  const { settings, helperStatus, items = [], helperFormats = [], pageUrl = '' } = currentState;
  const host = getHost(pageUrl || activeTab?.url || '');

  els.masterToggle.checked = Boolean(settings.enabled);
  els.siteHost.textContent = host || 'Current Tab';

  // Helper status badge
  if (helperStatus?.connected) {
    els.helperBadge.textContent = helperStatus.hasYtdlp
      ? 'Helper Connected • FDM + yt-dlp'
      : 'Helper Connected • FDM Ready';
    els.helperBadge.className = 'helper-badge connected';
  } else {
    els.helperBadge.textContent = 'Browser + FDM Extension Mode';
    els.helperBadge.className = 'helper-badge';
  }

  // Site disable button
  const disabledList = settings.disabledDomains || [];
  const siteDisabled = host && disabledList.includes(host);
  els.toggleSiteBtn.textContent = siteDisabled ? 'Enable on site' : 'Hide on site';
  els.toggleSiteBtn.className = siteDisabled ? 'chip-btn danger' : 'chip-btn';
  els.toggleSiteBtn.disabled = !host;

  // Show helper format loader on YouTube / video platforms when helper + yt-dlp available
  els.fetchHelperBtn.style.display =
    helperStatus?.connected && helperStatus?.hasYtdlp && host ? 'block' : 'none';

  // Combined list
  const combined = [...helperFormats, ...items];
  els.videoCount.textContent = String(combined.length);

  els.videoList.innerHTML = '';
  if (combined.length === 0) {
    els.emptyState.style.display = 'block';
  } else {
    els.emptyState.style.display = 'none';
    combined.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'video-item';

      const meta = document.createElement('div');
      meta.className = 'video-meta';

      const title = document.createElement('div');
      title.className = 'video-title';
      const qual = item.quality ? ` — ${item.quality}` : '';
      title.textContent = `${idx + 1}. ${(item.format || item.ext || 'MP4').toUpperCase()}${qual}`;
      title.title = item.url;

      const sub = document.createElement('div');
      sub.className = 'video-sub';
      const badge = document.createElement('span');
      badge.className =
        item.canSendToFdm
          ? 'badge hls'
          : item.source === 'helper'
            ? 'badge helper'
            : item.kind === 'hls'
              ? 'badge hls'
              : 'badge';
      badge.textContent =
        item.canSendToFdm
          ? 'FDM READY'
          : item.source === 'helper'
            ? 'yt-dlp'
            : item.kind === 'hls'
              ? 'HLS'
              : item.kind === 'dash'
                ? 'DASH'
                : 'DIRECT';
      sub.appendChild(badge);

      const infoParts = [];
      if (item.size > 0) infoParts.push(formatBytes(item.size));
      else if (item.bandwidth > 0) infoParts.push(formatBitrate(item.bandwidth));
      if (item.width && item.height) infoParts.push(`${item.width}×${item.height}`);

      const infoSpan = document.createElement('span');
      infoSpan.textContent = infoParts.join(' • ') || (item.title || 'Ready to download');
      sub.appendChild(infoSpan);

      meta.appendChild(title);
      meta.appendChild(sub);

      const btns = document.createElement('div');
      btns.className = 'video-btns';

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'dl-btn';
      dlBtn.textContent = 'Download';
      dlBtn.addEventListener('click', () => triggerDownload(item));

      btns.appendChild(dlBtn);

      if (item.canSendToFdm || (item.source !== 'helper' && (item.kind === 'video' || item.kind === 'audio'))) {
        const fdmBtn = document.createElement('button');
        fdmBtn.type = 'button';
        fdmBtn.className = 'copy-btn';
        fdmBtn.title = 'Open ported direct link directly in Free Download Manager';
        fdmBtn.textContent = 'FDM';
        fdmBtn.addEventListener('click', () => triggerDownload(item, { forceAction: 'fdm-direct' }));
        btns.appendChild(fdmBtn);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'copy-btn';
      copyBtn.title = 'Copy direct video URL for FDM';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(item.directUrl || item.url).then(() => {
          showToast(item.directUrl ? 'Ported direct link copied — paste into FDM (+)' : 'Video URL copied — paste into FDM (+)');
        });
      });

      btns.appendChild(copyBtn);

      card.appendChild(meta);
      card.appendChild(btns);
      els.videoList.appendChild(card);
    });
  }

  // Settings values
  els.optTheme.value = settings.theme || 'liquid-glass-dark';
  els.optCollapseToIcon.checked = settings.collapseToIcon !== false;
  els.optShowMode.value = settings.showMode || 'always';
  els.optDownloadMode.value = settings.downloadMode || 'auto-fdm';
  els.optOpenOnHover.checked = Boolean(settings.openOnHover);
  els.optPreferHelperHls.checked = Boolean(settings.preferHelperForHls);
  els.optSaveAs.checked = Boolean(settings.saveAsPrompt);
  els.optMinSizeKB.value = settings.minSizeKB ?? 120;

  // Helper details card
  els.extIdCode.textContent = chrome.runtime.id;
  els.updateYtdlpBtn.style.display = helperStatus?.connected ? 'inline-block' : 'none';
  if (helperStatus?.connected) {
    els.helperDetails.innerHTML = [
      `<b>Status:</b> Connected (v${helperStatus.version || '1.0'})`,
      `<b>FDM:</b> ${helperStatus.fdmPath ? 'Found ✓' : 'Not auto-detected'}`,
      `<b>yt-dlp:</b> ${helperStatus.hasYtdlp ? 'Ready ✓' : 'Not installed'}`,
      `<b>FFmpeg:</b> ${helperStatus.hasFfmpeg ? 'Ready ✓ (4K/1080p merge enabled)' : 'Not found'}`,
      `<b>JS Runtime:</b> ${helperStatus.jsRuntime ? 'Ready ✓' : 'Not found (install Node or Deno)'}`
    ].join('<br>');
  } else {
    els.helperDetails.innerHTML =
      'Not installed. Direct MP4/WebM videos (via Free Download Manager extension) and in-browser HLS streams work without it. ' +
      'Run <code>native-host\\install-helper.bat</code> to add 1-click YouTube/TikTok/4K quality menus and direct FDM launch.';
  }

  // Disabled sites chips
  if (disabledList.length > 0) {
    els.disabledSitesBox.style.display = 'block';
    els.disabledSitesList.innerHTML = '';
    for (const domain of disabledList) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip-btn';
      btn.textContent = `${domain} ×`;
      btn.title = `Re-enable on ${domain}`;
      btn.addEventListener('click', async () => {
        await chrome.runtime.sendMessage({ type: 'TOGGLE_SITE_DISABLED', domain });
        await loadState();
      });
      els.disabledSitesList.appendChild(btn);
    }
  } else {
    els.disabledSitesBox.style.display = 'none';
  }
}

async function triggerDownload(item, options = {}) {
  if (!activeTab?.id) return;
  const res = await chrome.runtime.sendMessage({
    type: 'DOWNLOAD_ITEM',
    tabId: activeTab.id,
    item,
    options
  });

  if (!res || !res.ok) {
    showToast(res?.error || 'Download failed', true);
    return;
  }

  if (res.via === 'browser-hls') {
    await chrome.tabs.sendMessage(activeTab.id, {
      type: 'TRIGGER_HLS_DOWNLOAD',
      item,
      filename: res.filename,
      jobId: res.jobId
    }).catch(() => {});
    showToast('HLS download started — see progress on the video tab!');
    return;
  }

  if (res.via === 'helper-stream') {
    showToast(`Downloading ${item.quality || 'video'} — watch live progress on the video tab!`);
    return;
  }

  if (res.via === 'helper-fdm') {
    if (res.directUrl) navigator.clipboard.writeText(res.directUrl).catch(() => {});
    showToast(res.detail || 'Opened ported direct link in Free Download Manager ✓');
  } else if (res.via === 'helper') {
    showToast('Saved via Companion Helper ✓');
  } else {
    showToast(item.canSendToFdm ? 'Ported direct video → FDM / Brave ✓' : 'Download started → FDM / Brave ✓');
  }
}

async function loadState(refreshHelper = false) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;
  const res = await chrome.runtime.sendMessage({
    type: 'GET_TAB_STATE',
    tabId: activeTab?.id || -1,
    refreshHelper
  });
  if (res && res.ok) {
    currentState = res;
    renderAll();
  }
}

async function patchSettings(patch) {
  const res = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch });
  if (res && res.ok && currentState) {
    currentState.settings = res.settings;
    renderAll();
  }
}

// Event listeners
els.masterToggle.addEventListener('change', () => patchSettings({ enabled: els.masterToggle.checked }));
els.optTheme.addEventListener('change', () => patchSettings({ theme: els.optTheme.value }));
els.optCollapseToIcon.addEventListener('change', () => patchSettings({ collapseToIcon: els.optCollapseToIcon.checked }));
els.optShowMode.addEventListener('change', () => patchSettings({ showMode: els.optShowMode.value }));
els.optDownloadMode.addEventListener('change', () => patchSettings({ downloadMode: els.optDownloadMode.value }));
els.optOpenOnHover.addEventListener('change', () => patchSettings({ openOnHover: els.optOpenOnHover.checked }));
els.optPreferHelperHls.addEventListener('change', () => patchSettings({ preferHelperForHls: els.optPreferHelperHls.checked }));
els.optSaveAs.addEventListener('change', () => patchSettings({ saveAsPrompt: els.optSaveAs.checked }));
els.optMinSizeKB.addEventListener('change', () => {
  const v = Math.max(0, Math.min(50000, Number(els.optMinSizeKB.value) || 0));
  patchSettings({ minSizeKB: v });
});

els.toggleSiteBtn.addEventListener('click', async () => {
  const host = getHost(currentState?.pageUrl || activeTab?.url || '');
  if (!host) return;
  await chrome.runtime.sendMessage({ type: 'TOGGLE_SITE_DISABLED', domain: host });
  await loadState();
});

els.clearListBtn.addEventListener('click', async () => {
  if (!activeTab?.id) return;
  await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: activeTab.id });
  await loadState();
  showToast('Cleared detected streams for this tab');
});

els.fetchHelperBtn.addEventListener('click', async () => {
  if (!activeTab?.id || !activeTab?.url) return;
  els.fetchHelperBtn.disabled = true;
  els.fetchHelperBtn.textContent = 'Detecting qualities…';
  const res = await chrome.runtime.sendMessage({
    type: 'FETCH_HELPER_FORMATS',
    tabId: activeTab.id,
    url: activeTab.url
  });
  els.fetchHelperBtn.disabled = false;
  els.fetchHelperBtn.textContent = 'Load Qualities (4K / 1080p / MP3)';
  if (res && res.ok) {
    showToast(`Found ${res.formats.length} quality options!`);
    await loadState();
  } else {
    showToast(res?.error || 'Could not detect qualities on this page', true);
  }
});

els.sendPageFdmBtn.addEventListener('click', async () => {
  const url = currentState?.pageUrl || activeTab?.url || '';
  if (!url) return;

  if (!currentState?.helperStatus?.connected) {
    showToast('Double-click native-host\\install-helper.bat first to port YouTube/video links for FDM!', true);
    return;
  }

  els.sendPageFdmBtn.disabled = true;
  els.sendPageFdmBtn.textContent = 'Porting link…';
  const res = await chrome.runtime.sendMessage({
    type: 'PORT_AND_OPEN_FDM',
    tabId: activeTab?.id || -1,
    url,
    title: activeTab?.title || 'video',
    launchFdm: true
  }).catch((e) => ({ ok: false, error: String(e?.message || e) }));

  els.sendPageFdmBtn.disabled = false;
  els.sendPageFdmBtn.textContent = 'Port & Open in FDM';

  if (res && res.ok) {
    if (res.directUrl) navigator.clipboard.writeText(res.directUrl).catch(() => {});
    showToast(res.detail || 'Ported & opened in Free Download Manager ✓');
  } else {
    showToast(res?.error || 'Could not port link for FDM', true);
  }
});

els.recheckHelperBtn.addEventListener('click', async () => {
  els.helperDetails.textContent = 'Checking…';
  await loadState(true);
});

els.updateYtdlpBtn.addEventListener('click', async () => {
  els.updateYtdlpBtn.disabled = true;
  els.updateYtdlpBtn.textContent = 'Updating…';
  const res = await chrome.runtime.sendMessage({ type: 'UPDATE_YTDLP' }).catch((e) => ({ ok: false, error: e.message }));
  els.updateYtdlpBtn.disabled = false;
  els.updateYtdlpBtn.textContent = 'Update yt-dlp';
  if (res && res.ok) {
    els.helperDetails.innerHTML = '<b>yt-dlp &amp; EJS updated ✓</b> — refresh YouTube and click any quality!';
  } else {
    els.helperDetails.innerHTML = `<b>Update error:</b> ${res?.error || 'Could not update yt-dlp'}`;
  }
});

els.copyExtIdBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(chrome.runtime.id).then(() => {
    els.copyExtIdBtn.textContent = 'Copied!';
    setTimeout(() => {
      els.copyExtIdBtn.textContent = 'Copy';
    }, 1500);
  });
});

loadState();
