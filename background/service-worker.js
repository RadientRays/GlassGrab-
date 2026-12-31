import {
  classifyMediaRequest,
  formatBitrate,
  formatBytes,
  heightToQualityLabel,
  inferQualityFromUrl,
  isHelperPreferredSite,
  isYouTubeUrl,
  normalizeMediaKey,
  parseContentRangeTotal,
  parseM3U8,
  parseMPD,
  sanitizeFilename
} from './parsers.js';

const NATIVE_HOST_NAMES = ['com.glassgrab.helper', 'com.fdmvideotab.helper'];
let activeNativeHostName = NATIVE_HOST_NAMES[0];
const SESSION_KEY_PREFIX = 'tab_media_';
const DNR_RULE_BASE = 24000;

export const DEFAULT_SETTINGS = {
  enabled: true,
  theme: 'liquid-glass-dark', // 'liquid-glass-dark' | 'modern-dark' | 'classic-idm'
  collapseToIcon: true,       // Collapse to compact icon until clicked/hovered
  showMode: 'always',         // 'always' | 'hover'
  openOnHover: false,         // Click-to-open by default (unchecked = click only)
  downloadMode: 'auto-fdm',   // 'auto-fdm' | 'browser' | 'helper-fdm' | 'helper-ytdlp'
  preferHelperForHls: true,   // Use yt-dlp/ffmpeg helper for HLS when connected
  saveAsPrompt: false,
  minSizeKB: 120,
  disabledDomains: [],
  uiVersion: 3
};

// In-memory hot caches (backed up to chrome.storage.session for MV3 SW restarts)
const tabMedia = new Map();       // tabId -> { url, title, items: Map<id, MediaItem>, helperFormats: [], helperLoading: false }
const requestHeaders = new Map(); // requestId -> { referer, origin, userAgent, url, tabId, frameId, ts }
const parsedManifests = new Map();// tabId -> Set<normalizedUrl>
const activeBrowserDownloads = new Map(); // downloadId -> { tabId, itemId, startedAt, url }
const activeHelperPorts = new Map(); // jobId -> chrome.runtime.Port
let dnrCounter = 0;

let cachedHelperStatus = {
  checked: false,
  connected: false,
  version: '',
  fdmPath: '',
  ffmpegPath: '',
  jsRuntime: '',
  hasYtdlp: false,
  hasFfmpeg: false,
  downloadDir: '',
  error: ''
};

// ---------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------
async function getSettings() {
  try {
    const res = await chrome.storage.sync.get('settings');
    const saved = res.settings || {};
    // One-time upgrade to v3 UI defaults (Dark Liquid Glass + click-to-open collapsed icon)
    if (!saved.uiVersion || saved.uiVersion < 3) {
      const migrated = {
        ...DEFAULT_SETTINGS,
        ...saved,
        theme: saved.uiVersion >= 2 ? (saved.theme || 'liquid-glass-dark') : 'liquid-glass-dark',
        collapseToIcon: true,
        openOnHover: false,
        uiVersion: 3
      };
      chrome.storage.sync.set({ settings: migrated }).catch(() => {});
      return migrated;
    }
    return { ...DEFAULT_SETTINGS, ...saved };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.sync.set({ settings: next });
  broadcastToAllTabs({ type: 'SETTINGS_UPDATED', settings: next });
  return next;
}

// ---------------------------------------------------------------------------
// Tab media store (memory + chrome.storage.session persistence)
// ---------------------------------------------------------------------------
function createEmptyTabBucket(url = '', title = '') {
  return {
    url,
    title,
    items: new Map(),
    helperFormats: [],
    helperCheckedUrl: '',
    helperError: '',
    ytGvsPoToken: '',
    ytPlayerPoToken: '',
    ytVisitorData: ''
  };
}

async function getOrLoadBucket(tabId) {
  if (tabMedia.has(tabId)) return tabMedia.get(tabId);
  try {
    const key = SESSION_KEY_PREFIX + tabId;
    const data = await chrome.storage.session.get(key);
    if (data[key]) {
      const saved = data[key];
      const bucket = createEmptyTabBucket(saved.url || '', saved.title || '');
      for (const item of saved.items || []) {
        bucket.items.set(item.id, item);
      }
      bucket.helperFormats = saved.helperFormats || [];
      bucket.helperCheckedUrl = saved.helperCheckedUrl || '';
      bucket.helperError = saved.helperError || '';
      tabMedia.set(tabId, bucket);
      return bucket;
    }
  } catch {
    // ignore
  }
  const bucket = createEmptyTabBucket();
  tabMedia.set(tabId, bucket);
  return bucket;
}

async function persistBucket(tabId) {
  const bucket = tabMedia.get(tabId);
  if (!bucket) return;
  try {
    const serialized = {
      url: bucket.url,
      title: bucket.title,
      items: Array.from(bucket.items.values()).slice(0, 60),
      helperFormats: (bucket.helperFormats || []).slice(0, 30),
      helperCheckedUrl: bucket.helperCheckedUrl || '',
      helperError: bucket.helperError || ''
    };
    await chrome.storage.session.set({ [SESSION_KEY_PREFIX + tabId]: serialized });
  } catch {
    // ignore quota errors
  }
}

async function clearTabBucket(tabId, newUrl = '', newTitle = '') {
  tabMedia.set(tabId, createEmptyTabBucket(newUrl, newTitle));
  parsedManifests.delete(tabId);
  try {
    await chrome.storage.session.remove(SESSION_KEY_PREFIX + tabId);
  } catch {
    // ignore
  }
  updateBadge(tabId, 0);
}

function getSortedItems(bucket) {
  const items = Array.from(bucket.items.values());
  // Rank: helper merged formats -> direct MP4/video with higher quality/size -> HLS variants -> audio
  const score = (item) => {
    let s = 0;
    if (item.source === 'helper') s += 5000;
    if (item.kind === 'video') s += 3000;
    else if (item.kind === 'hls') s += 2000;
    else if (item.kind === 'dash') s += 1500;
    else if (item.kind === 'audio') s += 500;
    s += (item.height || 0);
    if (item.size > 0) s += Math.min(400, Math.log10(item.size + 1) * 40);
    if (item.bandwidth > 0) s += Math.min(300, item.bandwidth / 50000);
    return s;
  };
  items.sort((a, b) => score(b) - score(a));
  return items;
}

function updateBadge(tabId, count) {
  try {
    chrome.action.setBadgeText({ tabId, text: count > 0 ? String(Math.min(count, 99)) : '' });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#1b9e3e' });
    }
  } catch {
    // tab may already be closed
  }
}

const notifyTimers = new Map();
function scheduleTabNotify(tabId) {
  if (notifyTimers.has(tabId)) return;
  const timer = setTimeout(async () => {
    notifyTimers.delete(tabId);
    const bucket = await getOrLoadBucket(tabId);
    const items = getSortedItems(bucket);
    const totalCount = items.length + (bucket.helperFormats?.length || 0);
    updateBadge(tabId, totalCount);
    await persistBucket(tabId);
    try {
      await chrome.tabs.sendMessage(tabId, {
        type: 'MEDIA_LIST_UPDATED',
        items,
        helperFormats: bucket.helperFormats || [],
        helperStatus: cachedHelperStatus,
        pageUrl: bucket.url,
        pageTitle: bucket.title
      });
    } catch {
      // content script not ready or chrome:// page
    }
  }, 180);
  notifyTimers.set(tabId, timer);
}

async function broadcastToAllTabs(message) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, message).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

async function addMediaItem(tabId, item) {
  if (!tabId || tabId < 0) return;
  const bucket = await getOrLoadBucket(tabId);

  if (!bucket.title || !bucket.url) {
    try {
      const tab = await chrome.tabs.get(tabId);
      bucket.url = tab.url || bucket.url;
      bucket.title = tab.title || bucket.title;
    } catch {
      // ignore
    }
  }

  const key = item.id || normalizeMediaKey(item.url);
  const existing = bucket.items.get(key);
  if (existing) {
    // Merge better metadata (total size, height, referer, etc.)
    bucket.items.set(key, {
      ...existing,
      ...item,
      id: key,
      size: Math.max(existing.size || 0, item.size || 0),
      width: item.width || existing.width || 0,
      height: item.height || existing.height || 0,
      bandwidth: Math.max(existing.bandwidth || 0, item.bandwidth || 0),
      quality: item.quality || existing.quality || '',
      referer: item.referer || existing.referer || '',
      origin: item.origin || existing.origin || '',
      duration: item.duration || existing.duration || 0,
      title: item.title || existing.title || bucket.title || ''
    });
  } else {
    if (bucket.items.size >= 60) {
      const oldestKey = bucket.items.keys().next().value;
      bucket.items.delete(oldestKey);
    }
    bucket.items.set(key, {
      ...item,
      id: key,
      title: item.title || bucket.title || '',
      detectedAt: Date.now()
    });
  }

  scheduleTabNotify(tabId);
}

// ---------------------------------------------------------------------------
// Temporary DeclarativeNetRequest session rules for Referer / Origin headers
// ---------------------------------------------------------------------------
async function withTempHeaderRule(targetUrl, referer, origin, fn) {
  if (!referer && !origin) {
    return await fn();
  }
  const ruleId = DNR_RULE_BASE + (++dnrCounter % 5000);
  const requestHeadersList = [];
  if (referer) {
    requestHeadersList.push({ header: 'Referer', operation: 'set', value: referer });
  }
  if (origin) {
    requestHeadersList.push({ header: 'Origin', operation: 'set', value: origin });
  }

  let urlFilter = targetUrl;
  try {
    const u = new URL(targetUrl);
    // Match the host+path cleanly without breaking long query strings
    urlFilter = `${u.origin}${u.pathname}`;
  } catch {
    // keep raw
  }

  let installed = false;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: requestHeadersList
          },
          condition: {
            urlFilter,
            resourceTypes: ['xmlhttprequest', 'other', 'media', 'main_frame', 'sub_frame']
          }
        }
      ]
    });
    installed = true;
  } catch {
    installed = false;
  }

  try {
    return await fn();
  } finally {
    if (installed) {
      setTimeout(() => {
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      }, 15000);
    }
  }
}

// ---------------------------------------------------------------------------
// Manifest fetching & variant expansion (HLS M3U8 + DASH MPD)
// ---------------------------------------------------------------------------
async function fetchAndExpandManifest(tabId, frameId, url, kind, headers) {
  const norm = normalizeMediaKey(url);
  if (!parsedManifests.has(tabId)) {
    parsedManifests.set(tabId, new Set());
  }
  const seen = parsedManifests.get(tabId);
  if (seen.has(norm)) return;
  seen.add(norm);

  try {
    const text = await withTempHeaderRule(url, headers.referer, headers.origin, async () => {
      const resp = await fetch(url, { credentials: 'include' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.text();
    });

    const bucket = await getOrLoadBucket(tabId);

    if (kind === 'hls') {
      const parsed = parseM3U8(text, url);
      if (parsed.isMaster && parsed.variants.length > 0) {
        // Add each resolved quality variant into the dropdown (just like IDM!)
        for (const v of parsed.variants) {
          await addMediaItem(tabId, {
            id: normalizeMediaKey(v.url),
            url: v.url,
            masterUrl: url,
            audioUrl: v.audioUrl || '',
            kind: 'hls',
            ext: 'mp4',
            format: 'HLS',
            width: v.width,
            height: v.height,
            bandwidth: v.bandwidth,
            fps: v.fps,
            codecs: v.codecs,
            quality: v.quality,
            size: 0,
            frameId,
            referer: headers.referer || bucket.url || '',
            origin: headers.origin || '',
            title: bucket.title || ''
          });
        }
        // Also expose standalone audio tracks if present
        for (const a of parsed.audioTracks.slice(0, 2)) {
          await addMediaItem(tabId, {
            id: normalizeMediaKey(a.url),
            url: a.url,
            masterUrl: url,
            kind: 'hls',
            isAudioOnly: true,
            ext: 'm4a',
            format: 'HLS AUDIO',
            quality: a.name || 'Audio',
            size: 0,
            frameId,
            referer: headers.referer || bucket.url || '',
            origin: headers.origin || '',
            title: bucket.title || ''
          });
        }
      } else if (parsed.segments.length > 0) {
        // Direct media playlist (single quality)
        await addMediaItem(tabId, {
          id: norm,
          url,
          kind: 'hls',
          ext: parsed.isFmp4 ? 'mp4' : 'ts',
          format: parsed.isLive ? 'HLS LIVE' : 'HLS',
          quality: inferQualityFromUrl(url) || (parsed.isLive ? 'Live' : 'Stream'),
          duration: parsed.duration,
          segmentCount: parsed.segments.length,
          isLive: parsed.isLive,
          size: 0,
          frameId,
          referer: headers.referer || bucket.url || '',
          origin: headers.origin || '',
          title: bucket.title || ''
        });
      }
    } else if (kind === 'dash') {
      const tracks = parseMPD(text, url);
      let addedDirect = false;
      for (const t of tracks) {
        if (t.directUrl) {
          addedDirect = true;
          await addMediaItem(tabId, {
            id: normalizeMediaKey(t.directUrl),
            url: t.directUrl,
            mpdUrl: url,
            kind: t.kind,
            ext: t.ext,
            format: t.format,
            width: t.width,
            height: t.height,
            bandwidth: t.bandwidth,
            quality: t.quality,
            size: 0,
            frameId,
            referer: headers.referer || bucket.url || '',
            origin: headers.origin || '',
            title: bucket.title || ''
          });
        }
      }
      if (!addedDirect) {
        await addMediaItem(tabId, {
          id: norm,
          url,
          kind: 'dash',
          ext: 'mp4',
          format: 'DASH',
          quality: tracks[0]?.quality || 'Stream',
          height: tracks[0]?.height || 0,
          size: 0,
          frameId,
          referer: headers.referer || bucket.url || '',
          origin: headers.origin || '',
          title: bucket.title || ''
        });
      }
    }
  } catch {
    // Still expose the manifest URL itself if fetch failed (e.g. token expired or strict server)
    await addMediaItem(tabId, {
      id: norm,
      url,
      kind,
      ext: 'mp4',
      format: kind.toUpperCase(),
      quality: inferQualityFromUrl(url) || 'Stream',
      size: 0,
      frameId,
      referer: headers.referer || '',
      origin: headers.origin || ''
    });
  }
}

// ---------------------------------------------------------------------------
// Passive Network Sniffer (chrome.webRequest)
// ---------------------------------------------------------------------------
function pruneRequestHeaders() {
  if (requestHeaders.size <= 500) return;
  const now = Date.now();
  for (const [id, rec] of requestHeaders.entries()) {
    if (now - rec.ts > 60000 || requestHeaders.size > 400) {
      requestHeaders.delete(id);
    }
  }
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;

    // Passively capture Brave's own live YouTube GVS PO-token (&pot=...) from active playback
    // so our local yt-dlp helper can authenticate identically to Brave if a web client fallback runs.
    if (details.url.includes('googlevideo.com/videoplayback') && details.url.includes('pot=')) {
      try {
        const u = new URL(details.url);
        const pot = u.searchParams.get('pot') || '';
        if (pot && pot.length >= 20) {
          getOrLoadBucket(details.tabId).then((b) => {
            b.ytGvsPoToken = pot;
          }).catch(() => {});
        }
      } catch {}
    }

    let referer = '';
    let origin = '';
    let userAgent = '';
    for (const h of details.requestHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === 'referer') referer = h.value || '';
      else if (name === 'origin') origin = h.value || '';
      else if (name === 'user-agent') userAgent = h.value || '';
    }
    requestHeaders.set(details.requestId, {
      referer,
      origin,
      userAgent,
      url: details.url,
      tabId: details.tabId,
      frameId: details.frameId,
      ts: Date.now()
    });
    pruneRequestHeaders();
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;

    let contentType = '';
    let contentLength = 0;
    let contentRange = '';

    for (const h of details.responseHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === 'content-type') contentType = h.value || '';
      else if (name === 'content-length') contentLength = Number(h.value) || 0;
      else if (name === 'content-range') contentRange = h.value || '';
    }

    const totalSize = parseContentRangeTotal(contentRange) || contentLength;
    const classified = classifyMediaRequest(details.url, contentType, totalSize);
    if (!classified) return;

    const reqMeta = requestHeaders.get(details.requestId) || {};
    requestHeaders.delete(details.requestId);

    if (classified.kind === 'hls' || classified.kind === 'dash') {
      fetchAndExpandManifest(details.tabId, details.frameId, details.url, classified.kind, reqMeta);
      return;
    }

    // Filter out tiny audio blips / tracking clips if full size is known and below threshold
    getSettings().then((settings) => {
      const minBytes = Math.max(0, Number(settings.minSizeKB) || 0) * 1024;
      if (totalSize > 0 && totalSize < minBytes) {
        return;
      }

      addMediaItem(details.tabId, {
        url: details.url,
        kind: classified.kind,
        ext: classified.ext,
        format: classified.format,
        mime: classified.mime,
        size: totalSize,
        quality: inferQualityFromUrl(details.url),
        frameId: details.frameId,
        referer: reqMeta.referer || '',
        origin: reqMeta.origin || '',
        userAgent: reqMeta.userAgent || ''
      });
    });
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders']
);

// ---------------------------------------------------------------------------
// Tab Lifecycle (cleanup on close or navigation)
// ---------------------------------------------------------------------------
chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  parsedManifests.delete(tabId);
  chrome.storage.session.remove(SESSION_KEY_PREFIX + tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const bucket = await getOrLoadBucket(tabId);

  if (changeInfo.title) {
    bucket.title = changeInfo.title;
  }

  if (changeInfo.url) {
    let shouldClear = false;
    try {
      const prev = bucket.url ? new URL(bucket.url) : null;
      const next = new URL(changeInfo.url);
      if (!prev) {
        bucket.url = changeInfo.url;
      } else if (
        prev.origin !== next.origin ||
        prev.pathname !== next.pathname ||
        (isYouTubeUrl(changeInfo.url) && prev.searchParams.get('v') !== next.searchParams.get('v'))
      ) {
        shouldClear = true;
      }
    } catch {
      shouldClear = true;
    }

    if (shouldClear) {
      await clearTabBucket(tabId, changeInfo.url, tab.title || '');
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'MEDIA_LIST_UPDATED',
          items: [],
          helperFormats: [],
          helperStatus: cachedHelperStatus,
          pageUrl: changeInfo.url,
          pageTitle: tab.title || ''
        });
      } catch {
        // ignore
      }
    } else {
      bucket.url = changeInfo.url;
    }
  }
});

// ---------------------------------------------------------------------------
// Native Companion Helper (Optional 1-click Windows PowerShell Host)
// ---------------------------------------------------------------------------
function sendNativeOnce(payload, timeoutMs = 15000, hostName = activeNativeHostName) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error('Native helper timed out'));
      }
    }, timeoutMs);

    try {
      chrome.runtime.sendNativeMessage(hostName, payload, (response) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Native helper not installed'));
        } else {
          resolve(response || {});
        }
      });
    } catch (err) {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

async function probeNativeHelper(force = false) {
  if (cachedHelperStatus.checked && !force) {
    return cachedHelperStatus;
  }
  let lastErr = 'Not installed';
  for (const hostName of NATIVE_HOST_NAMES) {
    try {
      const resp = await sendNativeOnce({ action: 'ping' }, 4000, hostName);
      if (resp && resp.ok) {
        activeNativeHostName = hostName;
        cachedHelperStatus = {
          checked: true,
          connected: true,
          version: resp.version || '1.5.0',
          fdmPath: resp.fdmPath || '',
          ffmpegPath: resp.ffmpegPath || '',
          jsRuntime: resp.jsRuntime || '',
          hasYtdlp: Boolean(resp.hasYtdlp),
          hasFfmpeg: Boolean(resp.hasFfmpeg),
          downloadDir: resp.downloadDir || '',
          error: ''
        };
        return cachedHelperStatus;
      }
    } catch (err) {
      lastErr = String(err?.message || 'Not installed');
    }
  }
  cachedHelperStatus = {
    checked: true,
    connected: false,
    version: '',
    fdmPath: '',
    ffmpegPath: '',
    jsRuntime: '',
    hasYtdlp: false,
    hasFfmpeg: false,
    downloadDir: '',
    error: lastErr
  };
  return cachedHelperStatus;
}

async function exportNetscapeCookiesForUrl(url) {
  try {
    if (!chrome.cookies || !url) return '';
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    // Export scoped domain cookies (e.g. youtube.com) into standard Netscape format
    // strictly for our local helper process (written to temp file and deleted immediately).
    const parts = host.split('.');
    const baseDomain = parts.length >= 2 ? parts.slice(-2).join('.') : host;
    const cookies = await chrome.cookies.getAll({ domain: baseDomain });
    if (!cookies || !cookies.length) return '';

    const lines = ['# Netscape HTTP Cookie File'];
    for (const c of cookies) {
      const domain = c.domain || host;
      const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const path = c.path || '/';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const exp = c.expirationDate ? Math.floor(c.expirationDate) : 0;
      const name = String(c.name || '').replace(/[\t\r\n]/g, '');
      const val = String(c.value || '').replace(/[\t\r\n]/g, '');
      if (!name) continue;
      lines.push(`${domain}\t${includeSub}\t${path}\t${secure}\t${exp}\t${name}\t${val}`);
    }
    return lines.join('\n') + '\n';
  } catch {
    return '';
  }
}

async function fetchHelperFormatsForTab(tabId, pageUrl) {
  const status = await probeNativeHelper(false);
  if (!status.connected || !status.hasYtdlp) {
    return { ok: false, reason: !status.connected ? 'helper_not_installed' : 'ytdlp_missing', formats: [] };
  }

  const bucket = await getOrLoadBucket(tabId);
  if (bucket.helperCheckedUrl === pageUrl && bucket.helperFormats.length > 0) {
    return { ok: true, formats: bucket.helperFormats };
  }

  try {
    const cookies = await exportNetscapeCookiesForUrl(pageUrl);
    const resp = await sendNativeOnce(
      {
        action: 'list_formats',
        url: pageUrl,
        cookies,
        gvsPoToken: bucket.ytGvsPoToken || '',
        playerPoToken: bucket.ytPlayerPoToken || '',
        visitorData: bucket.ytVisitorData || ''
      },
      40000
    );
    if (!resp.ok) {
      bucket.helperError = resp.error || 'Could not extract formats';
      return { ok: false, error: bucket.helperError, formats: [] };
    }
    const formats = (resp.formats || []).map((f, idx) => ({
      id: `helper_${f.formatId || idx}_${pageUrl}`,
      url: pageUrl,
      directUrl: f.directUrl || '',
      canSendToFdm: Boolean(f.canSendToFdm && f.directUrl),
      useHelperDownload: Boolean(f.useHelperDownload || !f.canSendToFdm),
      protocol: f.protocol || '',
      referer: f.referer || pageUrl,
      formatId: f.formatId || 'best',
      kind: f.isAudio ? 'audio' : 'video',
      source: 'helper',
      ext: f.ext || (f.isAudio ? 'mp3' : 'mp4'),
      format: f.isAudio ? `AUDIO ${(f.ext || 'MP3').toUpperCase()}` : (f.ext || 'MP4').toUpperCase(),
      quality: f.quality || heightToQualityLabel(f.height) || f.formatNote || 'Best',
      width: Number(f.width) || 0,
      height: Number(f.height) || 0,
      fps: Number(f.fps) || 0,
      size: Number(f.filesize) || 0,
      title: resp.title || bucket.title || 'video',
      duration: Number(resp.duration) || 0
    }));

    // On YouTube, remove any stale raw googlevideo progressive items from DOM/page-hook
    // so only the reliable multi-quality helper formats appear.
    if (isYouTubeUrl(pageUrl)) {
      for (const [k, v] of bucket.items.entries()) {
        if (v.source === 'youtube-progressive' || String(v.url || '').includes('googlevideo.com')) {
          bucket.items.delete(k);
        }
      }
    }

    bucket.helperFormats = formats;
    bucket.helperCheckedUrl = pageUrl;
    bucket.helperError = '';
    if (resp.title) bucket.title = resp.title;
    scheduleTabNotify(tabId);
    return { ok: true, formats, title: resp.title || bucket.title };
  } catch (err) {
    return { ok: false, error: String(err?.message || err), formats: [] };
  }
}

function startHelperDownloadAsync(tabId, jobId, payload) {
  let port;
  try {
    port = chrome.runtime.connectNative(activeNativeHostName);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }

  activeHelperPorts.set(jobId, port);
  let finished = false;

  const notifyProgress = (msg) => {
    if (tabId > 0) {
      chrome.tabs.sendMessage(tabId, {
        type: 'DOWNLOAD_PROGRESS',
        jobId,
        ...msg
      }).catch(() => {});
    }
  };

  port.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'progress') {
      notifyProgress({
        status: 'downloading',
        percent: msg.percent ?? 0,
        speed: msg.speed || '',
        eta: msg.eta || '',
        detail: msg.detail || ''
      });
    } else if (msg.type === 'done') {
      finished = true;
      activeHelperPorts.delete(jobId);
      notifyProgress({
        status: 'done',
        percent: 100,
        filePath: msg.filePath || '',
        detail: msg.detail || 'Saved to Downloads ✓'
      });
      try { port.disconnect(); } catch {}
    } else if (msg.type === 'error') {
      finished = true;
      activeHelperPorts.delete(jobId);
      notifyProgress({
        status: 'error',
        error: msg.error || 'Helper download failed',
        suggestUpdate: Boolean(msg.suggestUpdate)
      });
      try { port.disconnect(); } catch {}
    }
  });

  port.onDisconnect.addListener(() => {
    activeHelperPorts.delete(jobId);
    if (!finished) {
      const errMsg = chrome.runtime.lastError?.message || 'Helper disconnected unexpectedly';
      notifyProgress({ status: 'error', error: errMsg });
    }
  });

  notifyProgress({ status: 'downloading', percent: 1, detail: 'Starting download…' });
  port.postMessage(payload);
  return { ok: true, via: 'helper-stream', jobId };
}

// ---------------------------------------------------------------------------
// Core Download Dispatcher (Auto FDM / Browser / Helper / HLS)
// ---------------------------------------------------------------------------
chrome.downloads.onChanged.addListener((delta) => {
  const rec = activeBrowserDownloads.get(delta.id);
  if (!rec) return;

  if (delta.state?.current === 'complete') {
    activeBrowserDownloads.delete(delta.id);
    if (rec.tabId > 0) {
      chrome.tabs.sendMessage(rec.tabId, {
        type: 'DOWNLOAD_PROGRESS',
        jobId: rec.jobId,
        status: 'done',
        percent: 100,
        detail: 'Download complete'
      }).catch(() => {});
    }
  } else if (delta.state?.current === 'interrupted') {
    activeBrowserDownloads.delete(delta.id);
    const err = delta.error?.current || '';
    const elapsed = Date.now() - rec.startedAt;
    // Free Download Manager's extension intercepts chrome.downloads by cancelling Chrome's item
    // almost immediately (< 3s) with USER_CANCELED and taking over in FDM desktop!
    if (err === 'USER_CANCELED' && elapsed < 3500) {
      if (rec.tabId > 0) {
        chrome.tabs.sendMessage(rec.tabId, {
          type: 'DOWNLOAD_PROGRESS',
          jobId: rec.jobId,
          status: 'handed_to_fdm',
          percent: 100,
          detail: 'Handed off to Free Download Manager'
        }).catch(() => {});
      }
    }
  }
});

async function triggerDirectBrowserDownload(tabId, item, jobId, settings) {
  const filename = sanitizeFilename(item.title || 'video', item.ext || 'mp4', item.quality || '');

  return await withTempHeaderRule(item.url, item.referer, item.origin, async () => {
    return new Promise((resolve) => {
      chrome.downloads.download(
        {
          url: item.url,
          filename,
          conflictAction: 'uniquify',
          saveAs: Boolean(settings.saveAsPrompt)
        },
        (downloadId) => {
          if (chrome.runtime.lastError || !downloadId) {
            resolve({
              ok: false,
              error: chrome.runtime.lastError?.message || 'Download could not be started'
            });
            return;
          }
          activeBrowserDownloads.set(downloadId, {
            tabId,
            jobId,
            startedAt: Date.now(),
            url: item.url
          });
          resolve({
            ok: true,
            downloadId,
            filename,
            via: 'browser-fdm'
          });
        }
      );
    });
  });
}

async function portAndSendToFdm(tabId, pageUrl, options = {}) {
  const status = await probeNativeHelper(false);
  if (!status.connected) {
    return {
      ok: false,
      needsHelper: true,
      error: 'Run native-host\\install-helper.bat first so YouTube/video links can be ported to direct FDM links.'
    };
  }
  if (!status.hasYtdlp) {
    return {
      ok: false,
      error: 'yt-dlp is required to port YouTube links for FDM. Run: winget install yt-dlp.yt-dlp'
    };
  }

  const launchFdm = Boolean(options.launchFdm);
  const resp = await sendNativeOnce(
    {
      action: 'resolve_fdm',
      url: pageUrl,
      formatId: options.formatId || '',
      launchFdm
    },
    28000
  ).catch((e) => ({ ok: false, error: e.message }));

  if (!resp || !resp.ok) {
    return {
      ok: false,
      needsYtDlp: Boolean(resp?.needsYtDlp),
      error: resp?.error || 'Could not port this video link for FDM'
    };
  }

  if (launchFdm) {
    return {
      ok: true,
      via: 'helper-fdm',
      ported: true,
      directUrl: resp.directUrl,
      title: resp.title,
      quality: resp.quality,
      detail: `Ported (${resp.quality || 'MP4'}) & opened in FDM ✓`
    };
  }

  // Trigger browser download on the PORTED directUrl so FDM's Brave extension catches it with exact filename!
  const settings = await getSettings();
  const jobId = options.jobId || `job_${Date.now()}`;
  const dlRes = await triggerDirectBrowserDownload(
    tabId,
    {
      url: resp.directUrl,
      title: resp.title || options.title || 'video',
      ext: resp.ext || 'mp4',
      quality: resp.quality || '',
      referer: resp.referer || ''
    },
    jobId,
    settings
  );

  return {
    ...dlRes,
    ported: true,
    directUrl: resp.directUrl,
    quality: resp.quality || ''
  };
}

async function handleDownloadItem(tabId, item, options = {}) {
  const settings = await getSettings();
  const jobId = options.jobId || `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const forceAction = options.forceAction || ''; // '', 'fdm-direct', 'helper-ytdlp', 'browser-hls'
  const effectiveDirectUrl = item.directUrl || item.url;

  // 1. Direct send to FDM desktop app (always uses ported directUrl or ports via helper first!)
  if (forceAction === 'fdm-direct' || settings.downloadMode === 'helper-fdm') {
    const status = await probeNativeHelper(false);
    if (status.connected) {
      // If this helper item already has a ported directUrl, send THAT directly to FDM!
      if (item.canSendToFdm && item.directUrl) {
        const resp = await sendNativeOnce({
          action: 'open_fdm',
          url: item.directUrl,
          referer: item.referer || '',
          filename: sanitizeFilename(item.title || 'video', item.ext || 'mp4', item.quality || '')
        }, 10000).catch((e) => ({ ok: false, error: e.message }));
        if (resp && resp.ok) {
          return { ok: true, via: 'helper-fdm', ported: true, directUrl: item.directUrl, detail: 'Opened ported link in FDM ✓' };
        }
      }
      // If it's a YouTube/TikTok/etc. webpage URL, port it first via resolve_fdm!
      if (isHelperPreferredSite(item.url) && item.url === effectiveDirectUrl) {
        return await portAndSendToFdm(tabId, item.url, {
          launchFdm: true,
          formatId: item.formatId || '',
          title: item.title || '',
          jobId
        });
      }
      // Normal direct media URL -> send straight to FDM desktop app
      const resp = await sendNativeOnce({
        action: 'open_fdm',
        url: effectiveDirectUrl,
        referer: item.referer || '',
        filename: sanitizeFilename(item.title || 'video', item.ext || 'mp4', item.quality || '')
      }, 15000).catch((e) => ({ ok: false, error: e.message }));
      if (resp && resp.ok) {
        return { ok: true, via: 'helper-fdm', ported: Boolean(resp.ported), directUrl: resp.directUrl || effectiveDirectUrl, detail: 'Opened in Free Download Manager ✓' };
      }
      return { ok: false, error: resp?.error || 'Could not open in FDM' };
    }
    // Helper not installed: only allow browser download if it's already a direct media URL (never raw YouTube page!)
    if (!isHelperPreferredSite(effectiveDirectUrl) && item.kind !== 'hls' && item.kind !== 'dash' && item.source !== 'helper') {
      return await triggerDirectBrowserDownload(tabId, { ...item, url: effectiveDirectUrl }, jobId, settings);
    }
    return {
      ok: false,
      needsHelper: true,
      error: 'Double-click FDM-Video-Tab\\native-host\\install-helper.bat to auto-port YouTube/streaming links into FDM.'
    };
  }

  // 2. Helper-extracted formats (YouTube, TikTok, Instagram, etc.)
  if (item.source === 'helper') {
    const isYt = isYouTubeUrl(item.url) || String(item.directUrl || '').includes('googlevideo.com');
    // For non-YouTube sites that expose a clean single-file direct CDN URL, hand it to FDM / Brave.
    // For YouTube, ALWAYS download via yt-dlp (-N 8 + FDM's ffmpeg) because googlevideo.com returns 403 to Brave!
    if (!isYt && item.canSendToFdm && item.directUrl && !item.useHelperDownload && forceAction !== 'helper-ytdlp' && settings.downloadMode !== 'helper-ytdlp') {
      return await triggerDirectBrowserDownload(
        tabId,
        { ...item, url: item.directUrl },
        jobId,
        settings
      );
    }
    const status = await probeNativeHelper(false);
    if (status.connected && status.hasYtdlp) {
      const filename = sanitizeFilename(item.title || 'video', item.ext || 'mp4', item.quality || '');
      const cookies = await exportNetscapeCookiesForUrl(item.url);
      const bucket = tabId > 0 ? await getOrLoadBucket(tabId) : null;
      return startHelperDownloadAsync(tabId, jobId, {
        action: 'download_ytdlp',
        url: item.url,
        formatId: item.formatId || 'bv*+ba/b',
        height: Number(item.height) || 0,
        isAudio: Boolean(item.kind === 'audio' || item.isAudioOnly),
        referer: isYt ? '' : (item.referer || ''),
        cookies,
        gvsPoToken: bucket?.ytGvsPoToken || '',
        playerPoToken: bucket?.ytPlayerPoToken || '',
        visitorData: bucket?.ytVisitorData || '',
        filename
      });
    }
    return { ok: false, error: 'Companion Helper (yt-dlp) is not connected. Run native-host\\install-helper.bat.' };
  }

  // 2b. Explicit yt-dlp mode for any item
  if (forceAction === 'helper-ytdlp' || settings.downloadMode === 'helper-ytdlp') {
    const status = await probeNativeHelper(false);
    if (status.connected && status.hasYtdlp) {
      const filename = sanitizeFilename(item.title || 'video', item.ext || 'mp4', item.quality || '');
      const cookies = await exportNetscapeCookiesForUrl(item.url);
      const bucket = tabId > 0 ? await getOrLoadBucket(tabId) : null;
      return startHelperDownloadAsync(tabId, jobId, {
        action: 'download_ytdlp',
        url: item.url,
        formatId: item.formatId || 'bv*+ba/b',
        height: Number(item.height) || 0,
        isAudio: Boolean(item.kind === 'audio' || item.isAudioOnly),
        referer: item.referer || '',
        cookies,
        gvsPoToken: bucket?.ytGvsPoToken || '',
        playerPoToken: bucket?.ytPlayerPoToken || '',
        visitorData: bucket?.ytVisitorData || '',
        filename
      });
    }
    if (item.kind === 'video' || item.kind === 'audio') {
      return await triggerDirectBrowserDownload(tabId, { ...item, url: effectiveDirectUrl }, jobId, settings);
    }
  }

  // 3. HLS (.m3u8) streams
  if (item.kind === 'hls') {
    if (forceAction !== 'browser-hls' && settings.preferHelperForHls) {
      const status = await probeNativeHelper(false);
      if (status.connected && (status.hasYtdlp || status.hasFfmpeg)) {
        const filename = sanitizeFilename(item.title || 'video', item.isAudioOnly ? 'm4a' : 'mp4', item.quality || '');
        return startHelperDownloadAsync(tabId, jobId, {
          action: 'download_ytdlp',
          url: item.url,
          formatId: 'best',
          isAudio: Boolean(item.isAudioOnly),
          referer: item.referer || '',
          filename
        });
      }
    }
    // Use built-in in-browser multi-connection HLS engine!
    if (item.referer || item.origin) {
      await withTempHeaderRule(item.url, item.referer, item.origin, async () => {});
    }
    return {
      ok: true,
      via: 'browser-hls',
      jobId,
      filename: sanitizeFilename(item.title || 'video', item.ext || 'ts', item.quality || '')
    };
  }

  // 4. DASH (.mpd) non-direct manifest
  if (item.kind === 'dash') {
    const status = await probeNativeHelper(false);
    if (status.connected && status.hasYtdlp) {
      const filename = sanitizeFilename(item.title || 'video', 'mp4', item.quality || '');
      return startHelperDownloadAsync(tabId, jobId, {
        action: 'download_ytdlp',
        url: item.url,
        formatId: 'best',
        referer: item.referer || '',
        filename
      });
    }
    return {
      ok: false,
      needsHelper: true,
      error: 'Segmented DASH (.mpd) streams require the optional Windows Companion Helper (yt-dlp + ffmpeg) to merge video & audio.'
    };
  }

  // 5. Safety guard: never send YouTube/googlevideo URLs into Brave's direct downloader (403 -> .txt!)
  if (isYouTubeUrl(item.url) || String(item.url || '').includes('googlevideo.com')) {
    const status = await probeNativeHelper(false);
    if (status.connected && status.hasYtdlp) {
      const bucket = tabId > 0 ? await getOrLoadBucket(tabId) : null;
      const ytPageUrl = isYouTubeUrl(item.url) ? item.url : (bucket?.url || item.referer || item.url);
      const cookies = await exportNetscapeCookiesForUrl(ytPageUrl);
      return startHelperDownloadAsync(tabId, jobId, {
        action: 'download_ytdlp',
        url: ytPageUrl,
        formatId: item.formatId || 'bv*+ba/b',
        height: Number(item.height) || 0,
        isAudio: Boolean(item.kind === 'audio' || item.isAudioOnly),
        referer: '',
        cookies,
        gvsPoToken: bucket?.ytGvsPoToken || '',
        playerPoToken: bucket?.ytPlayerPoToken || '',
        visitorData: bucket?.ytVisitorData || '',
        filename: sanitizeFilename(item.title || 'video', item.ext || 'mp4', item.quality || '')
      });
    }
  }

  // 6. Direct Video / Audio -> chrome.downloads (FDM extension catches it automatically!)
  return await triggerDirectBrowserDownload(tabId, item, jobId, settings);
}

// ---------------------------------------------------------------------------
// CORS-Exempt Fetch Proxy for Content Script HLS Engine
// ---------------------------------------------------------------------------
async function fetchBinaryAsBase64(url, referer, origin) {
  return await withTempHeaderRule(url, referer, origin, async () => {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = await resp.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return { ok: true, base64: btoa(binary), byteLength: bytes.length };
  });
}

async function fetchTextProxy(url, referer, origin) {
  return await withTempHeaderRule(url, referer, origin, async () => {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return { ok: true, text: await resp.text() };
  });
}

// ---------------------------------------------------------------------------
// Context Menu ("Download video with FDM Video Tab")
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'fdm-vtab-download-media',
      title: 'Download this video (GlassGrab)',
      contexts: ['video', 'audio', 'link']
    });
    chrome.contextMenus.create({
      id: 'fdm-vtab-send-page-fdm',
      title: 'Send page to Free Download Manager (GlassGrab)',
      contexts: ['page', 'video']
    });
  });
  probeNativeHelper(true);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'fdm-vtab-download-media') {
    const url = info.srcUrl || info.linkUrl;
    if (url && /^https?:\/\//i.test(url)) {
      await handleDownloadItem(tab.id, {
        url,
        kind: 'video',
        ext: 'mp4',
        title: tab.title || 'video',
        referer: info.pageUrl || tab.url || ''
      });
    } else {
      const bucket = await getOrLoadBucket(tab.id);
      const best = getSortedItems(bucket)[0];
      if (best) {
        await handleDownloadItem(tab.id, best);
      }
    }
  } else if (info.menuItemId === 'fdm-vtab-send-page-fdm') {
    await handleDownloadItem(
      tab.id,
      { url: info.pageUrl || tab.url, kind: 'video', ext: 'mp4', title: tab.title || 'video' },
      { forceAction: 'fdm-direct' }
    );
  }
});

// ---------------------------------------------------------------------------
// Message Router (Content Script <-> Popup <-> Service Worker)
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = message.tabId || sender.tab?.id || -1;

  (async () => {
    switch (message.type) {
      case 'GET_TAB_STATE': {
        const settings = await getSettings();
        const helperStatus = await probeNativeHelper(Boolean(message.refreshHelper));
        const bucket = tabId > 0 ? await getOrLoadBucket(tabId) : createEmptyTabBucket();
        if (tabId > 0 && (!bucket.url || !bucket.title)) {
          try {
            const tab = await chrome.tabs.get(tabId);
            bucket.url = tab.url || bucket.url;
            bucket.title = tab.title || bucket.title;
          } catch {}
        }
        sendResponse({
          ok: true,
          settings,
          helperStatus,
          items: getSortedItems(bucket),
          helperFormats: bucket.helperFormats || [],
          pageUrl: bucket.url || sender.tab?.url || '',
          pageTitle: bucket.title || sender.tab?.title || '',
          isHelperSite: isHelperPreferredSite(bucket.url || sender.tab?.url || ''),
          isYouTube: isYouTubeUrl(bucket.url || sender.tab?.url || '')
        });
        break;
      }

      case 'REPORT_YT_TOKENS': {
        if (tabId > 0) {
          const bucket = await getOrLoadBucket(tabId);
          if (message.playerPoToken) bucket.ytPlayerPoToken = String(message.playerPoToken);
          if (message.visitorData) bucket.ytVisitorData = String(message.visitorData);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'REPORT_DOM_MEDIA': {
        if (tabId > 0 && Array.isArray(message.items)) {
          for (const raw of message.items) {
            if (!raw?.url || !/^https?:\/\//i.test(raw.url)) continue;
            const classified = classifyMediaRequest(raw.url, raw.mime || '', raw.size || 0);
            if (!classified) continue;
            if (classified.kind === 'hls' || classified.kind === 'dash') {
              fetchAndExpandManifest(tabId, sender.frameId || 0, raw.url, classified.kind, {
                referer: sender.tab?.url || raw.referer || '',
                origin: raw.origin || ''
              });
            } else {
              await addMediaItem(tabId, {
                url: raw.url,
                kind: classified.kind,
                ext: raw.ext || classified.ext,
                format: (raw.ext || classified.format || 'MP4').toUpperCase(),
                mime: raw.mime || classified.mime,
                width: Number(raw.width) || 0,
                height: Number(raw.height) || 0,
                size: Number(raw.size) || 0,
                duration: Number(raw.duration) || 0,
                quality: raw.quality || heightToQualityLabel(raw.height) || inferQualityFromUrl(raw.url),
                title: raw.title || sender.tab?.title || '',
                referer: sender.tab?.url || '',
                frameId: sender.frameId || 0,
                source: raw.source || 'dom'
              });
            }
          }
        }
        sendResponse({ ok: true });
        break;
      }

      case 'FETCH_HELPER_FORMATS': {
        const url = message.url || sender.tab?.url || '';
        const res = await fetchHelperFormatsForTab(tabId, url);
        sendResponse(res);
        break;
      }

      case 'PORT_AND_OPEN_FDM': {
        const targetUrl = message.url || sender.tab?.url || '';
        const res = await portAndSendToFdm(tabId, targetUrl, {
          launchFdm: Boolean(message.launchFdm),
          formatId: message.formatId || '',
          title: message.title || sender.tab?.title || ''
        });
        sendResponse(res);
        break;
      }

      case 'CANCEL_HELPER_JOB': {
        const port = activeHelperPorts.get(message.jobId);
        if (port) {
          activeHelperPorts.delete(message.jobId);
          try { port.disconnect(); } catch {}
        }
        sendResponse({ ok: true });
        break;
      }

      case 'REVEAL_FILE': {
        const res = await sendNativeOnce({
          action: 'reveal_file',
          filePath: message.filePath || ''
        }, 5000).catch((e) => ({ ok: false, error: e.message }));
        sendResponse(res);
        break;
      }

      case 'UPDATE_YTDLP': {
        const res = await sendNativeOnce({ action: 'update_ytdlp' }, 95000).catch((e) => ({
          ok: false,
          error: e.message
        }));
        sendResponse(res);
        break;
      }

      case 'DOWNLOAD_ITEM': {
        const res = await handleDownloadItem(tabId, message.item, message.options || {});
        sendResponse(res);
        break;
      }

      case 'DOWNLOAD_ALL': {
        const items = Array.isArray(message.items) ? message.items : [];
        const results = [];
        for (const item of items) {
          results.push(await handleDownloadItem(tabId, item, message.options || {}));
        }
        sendResponse({ ok: true, count: results.filter((r) => r.ok).length, results });
        break;
      }

      case 'FETCH_TEXT_PROXY': {
        try {
          const r = await fetchTextProxy(message.url, message.referer || '', message.origin || '');
          sendResponse(r);
        } catch (err) {
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
        break;
      }

      case 'FETCH_BINARY_PROXY': {
        try {
          const r = await fetchBinaryAsBase64(message.url, message.referer || '', message.origin || '');
          sendResponse(r);
        } catch (err) {
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
        break;
      }

      case 'UPDATE_SETTINGS': {
        const next = await saveSettings(message.patch || {});
        sendResponse({ ok: true, settings: next });
        break;
      }

      case 'TOGGLE_SITE_DISABLED': {
        const domain = String(message.domain || '').toLowerCase();
        const settings = await getSettings();
        const set = new Set(settings.disabledDomains || []);
        if (set.has(domain)) set.delete(domain);
        else if (domain) set.add(domain);
        const next = await saveSettings({ disabledDomains: Array.from(set) });
        sendResponse({ ok: true, settings: next, disabled: set.has(domain) });
        break;
      }

      case 'PROBE_HELPER': {
        const helperStatus = await probeNativeHelper(true);
        sendResponse({ ok: true, helperStatus });
        break;
      }

      case 'CLEAR_TAB_MEDIA': {
        if (tabId > 0) {
          const bucket = await getOrLoadBucket(tabId);
          await clearTabBucket(tabId, bucket.url, bucket.title);
        }
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err?.message || err) });
  });

  return true; // keep channel open for async sendResponse
});
