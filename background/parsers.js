// Pure media classification, manifest parsing (HLS M3U8 & DASH MPD),
// quality inference, and Windows-safe filename utilities.

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mkv', 'mov', 'flv', 'ogv', '3gp', 'avi', 'wmv'
]);

const AUDIO_EXTENSIONS = new Set([
  'mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wav'
]);

const HLS_EXTENSIONS = new Set(['m3u8', 'm3u']);
const DASH_EXTENSIONS = new Set(['mpd']);

const SEGMENT_EXTENSIONS = new Set([
  'ts', 'm4s', 'cmfv', 'cmfa', 'cmft', 'fmp4', 'vtt', 'srt', 'ass', 'key'
]);

const IGNORED_EXTENSIONS = new Set([
  'js', 'mjs', 'css', 'html', 'htm', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'svg', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'map', 'wasm', 'txt', 'xml'
]);

const HELPER_SITES = [
  /(^|\.)youtube\.com$/i,
  /(^|\.)youtu\.be$/i,
  /(^|\.)tiktok\.com$/i,
  /(^|\.)instagram\.com$/i,
  /(^|\.)twitch\.tv$/i,
  /(^|\.)vimeo\.com$/i,
  /(^|\.)dailymotion\.com$/i,
  /(^|\.)reddit\.com$/i,
  /(^|\.)twitter\.com$/i,
  /(^|\.)x\.com$/i,
  /(^|\.)facebook\.com$/i,
  /(^|\.)fb\.watch$/i,
  /(^|\.)bilibili\.com$/i,
  /(^|\.)rumble\.com$/i,
  /(^|\.)odysee\.com$/i,
  /(^|\.)kick\.com$/i
];

export function isYouTubeUrl(url) {
  try {
    const u = new URL(url);
    return /(^|\.)youtube\.com$/i.test(u.hostname) || /(^|\.)youtu\.be$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export function isHelperPreferredSite(url) {
  try {
    const u = new URL(url);
    return HELPER_SITES.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

export function getUrlExtension(url) {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
  } catch {
    return '';
  }
}

export function parseContentRangeTotal(headerValue) {
  if (!headerValue) return 0;
  // Example: "bytes 0-65535/48234112"
  const match = String(headerValue).match(/\/\s*(\d+)\s*$/);
  if (!match) return 0;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

export function isNoisySegmentUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    const qs = u.search.toLowerCase();

    // YouTube / GoogleVideo range chunks are throttled split DASH chunks, not standalone videos
    if (host.endsWith('googlevideo.com') && path.includes('/videoplayback')) {
      return true;
    }

    // Explicit chunked segment files
    const ext = getUrlExtension(url);
    if (SEGMENT_EXTENSIONS.has(ext)) return true;

    // Typical HLS / DASH segment naming patterns (init.mp4, seg-12.m4s, chunk_001.mp4, etc.)
    if (
      /(^|\/)(seg|segment|chunk|frag|fragment|part|init)[-_.]?\d*\.(mp4|m4v|m4a|webm)$/i.test(path) ||
      /[?&](sq|segment|chunk|frag|range)=/i.test(qs)
    ) {
      // Allow normal range query only if not obviously a numbered media chunk
      if (/[?&](sq|segment|chunk|frag)=\d+/i.test(qs) || /(^|\/)(seg|segment|chunk|frag|init)[-_.]?\d*\./i.test(path)) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

export function classifyMediaRequest(url, contentType = '', contentLength = 0) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (isNoisySegmentUrl(url)) return null;

  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = getUrlExtension(url);

  // Skip clearly non-media responses when content-type confirms it
  if (
    ct &&
    (ct.startsWith('text/html') ||
      ct.startsWith('text/css') ||
      ct.startsWith('image/') ||
      ct.startsWith('font/') ||
      ct.includes('javascript') ||
      ct === 'application/json')
  ) {
    return null;
  }

  // HLS Playlist
  if (
    HLS_EXTENSIONS.has(ext) ||
    ct === 'application/vnd.apple.mpegurl' ||
    ct === 'application/x-mpegurl' ||
    ct === 'audio/mpegurl' ||
    ct === 'audio/x-mpegurl'
  ) {
    return { kind: 'hls', ext: 'mp4', format: 'HLS', mime: ct || 'application/vnd.apple.mpegurl' };
  }

  // DASH Manifest
  if (DASH_EXTENSIONS.has(ext) || ct === 'application/dash+xml') {
    return { kind: 'dash', ext: 'mp4', format: 'DASH', mime: ct || 'application/dash+xml' };
  }

  // Ignore single MPEG-TS stream chunks
  if (ct === 'video/mp2t' || ct === 'video/vnd.dlna.mpeg-tts') {
    return null;
  }

  // Direct Video
  if (ct.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) {
    let resolvedExt = VIDEO_EXTENSIONS.has(ext) ? ext : '';
    if (!resolvedExt) {
      if (ct.includes('webm')) resolvedExt = 'webm';
      else if (ct.includes('ogg')) resolvedExt = 'ogv';
      else if (ct.includes('quicktime')) resolvedExt = 'mov';
      else if (ct.includes('x-matroska')) resolvedExt = 'mkv';
      else if (ct.includes('x-flv')) resolvedExt = 'flv';
      else if (ct.includes('3gpp')) resolvedExt = '3gp';
      else resolvedExt = 'mp4';
    }
    return {
      kind: 'video',
      ext: resolvedExt,
      format: resolvedExt.toUpperCase(),
      mime: ct || `video/${resolvedExt}`
    };
  }

  // Direct Audio
  if (ct.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) {
    let resolvedExt = AUDIO_EXTENSIONS.has(ext) ? ext : '';
    if (!resolvedExt) {
      if (ct.includes('mpeg')) resolvedExt = 'mp3';
      else if (ct.includes('mp4') || ct.includes('aac')) resolvedExt = 'm4a';
      else if (ct.includes('ogg')) resolvedExt = 'ogg';
      else if (ct.includes('webm')) resolvedExt = 'webm';
      else if (ct.includes('flac')) resolvedExt = 'flac';
      else if (ct.includes('wav')) resolvedExt = 'wav';
      else resolvedExt = 'm4a';
    }
    return {
      kind: 'audio',
      ext: resolvedExt,
      format: resolvedExt.toUpperCase(),
      mime: ct || `audio/${resolvedExt}`
    };
  }

  // Octet-stream fallback only if explicit video/audio extension and non-ignored
  if (ct === 'application/octet-stream' && !IGNORED_EXTENSIONS.has(ext)) {
    if (VIDEO_EXTENSIONS.has(ext)) {
      return { kind: 'video', ext, format: ext.toUpperCase(), mime: 'video/mp4' };
    }
    if (AUDIO_EXTENSIONS.has(ext)) {
      return { kind: 'audio', ext, format: ext.toUpperCase(), mime: 'audio/mpeg' };
    }
  }

  // Heuristic for extensionless CDN URLs with large binary video payloads? Avoid false positives.
  void contentLength;
  return null;
}

export function normalizeMediaKey(url) {
  try {
    const u = new URL(url);
    // Keep signed tokens (e.g. t, ts, exp, sig) intact; only strip pure cache-busters & hash
    const drop = new Set(['_', 'cb', 'cachebust', 'rand', 'rnd']);
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (!drop.has(k.toLowerCase())) {
        kept.push(`${k}=${v}`);
      }
    }
    kept.sort();
    return `${u.origin}${u.pathname}${kept.length ? '?' + kept.join('&') : ''}`;
  } catch {
    return url;
  }
}

export function heightToQualityLabel(height) {
  const h = Number(height) || 0;
  if (h >= 2100) return '2160p 4K';
  if (h >= 1400) return '1440p QHD';
  if (h >= 1000) return '1080p HD';
  if (h >= 700) return '720p HD';
  if (h >= 520) return '540p';
  if (h >= 460) return '480p';
  if (h >= 340) return '360p';
  if (h >= 220) return '240p';
  if (h >= 120) return '144p';
  return h > 0 ? `${h}p` : '';
}

export function inferQualityFromUrl(url) {
  if (!url) return '';
  const match = String(url).match(/(?:^|[^0-9])(2160|1440|1080|720|540|480|360|240|144)p?(?:[^0-9]|$)/i);
  if (match) {
    return heightToQualityLabel(Number(match[1]));
  }
  if (/(^|[\/_\-.])4k([\/_\-.]|$)/i.test(url)) return '2160p 4K';
  if (/(^|[\/_\-.])fullhd|fhd([\/_\-.]|$)/i.test(url)) return '1080p HD';
  return '';
}

export function parseAttributeList(attrStr) {
  const result = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = regex.exec(attrStr)) !== null) {
    result[m[1]] = m[3] !== undefined ? m[3] : m[4];
  }
  return result;
}

export function resolveUrl(target, base) {
  try {
    return new URL(target, base).href;
  } catch {
    return target;
  }
}

export function parseM3U8(text, baseUrl) {
  const rawLines = String(text || '').split(/\r?\n/);
  const lines = rawLines.map((l) => l.trim()).filter(Boolean);

  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    return { isMaster: false, variants: [], audioTracks: [], segments: [], duration: 0, isLive: false };
  }

  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const audioTracks = [];
    const variants = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
        if (attrs.TYPE === 'AUDIO' && attrs.URI) {
          audioTracks.push({
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || attrs.LANGUAGE || 'Audio',
            language: attrs.LANGUAGE || '',
            isDefault: attrs.DEFAULT === 'YES',
            url: resolveUrl(attrs.URI, baseUrl)
          });
        }
      } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
        // Find next non-comment URI line
        let uriLine = '';
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j].startsWith('#')) {
            uriLine = lines[j];
            i = j;
            break;
          }
        }
        if (!uriLine) continue;

        let width = 0;
        let height = 0;
        if (attrs.RESOLUTION && attrs.RESOLUTION.includes('x')) {
          const parts = attrs.RESOLUTION.split('x');
          width = Number(parts[0]) || 0;
          height = Number(parts[1]) || 0;
        }
        const bandwidth = Number(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH) || 0;
        const fps = Number(attrs['FRAME-RATE']) || 0;
        const url = resolveUrl(uriLine, baseUrl);
        const audioGroup = attrs.AUDIO || '';

        variants.push({
          url,
          width,
          height,
          bandwidth,
          fps,
          codecs: attrs.CODECS || '',
          audioGroup,
          quality: heightToQualityLabel(height) || inferQualityFromUrl(url) || (bandwidth ? formatBitrate(bandwidth) : 'Stream')
        });
      }
    }

    // Attach matching default audio track URL if separate audio renditions exist
    for (const v of variants) {
      if (v.audioGroup) {
        const matching = audioTracks.filter((a) => a.groupId === v.audioGroup);
        const chosen = matching.find((a) => a.isDefault) || matching[0];
        if (chosen) {
          v.audioUrl = chosen.url;
        }
      }
    }

    // Sort highest resolution / bandwidth first
    variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

    return { isMaster: true, variants, audioTracks, segments: [], duration: 0, isLive: false };
  }

  // Media playlist
  const segments = [];
  let duration = 0;
  let currentKey = null;
  let currentMap = null;
  let mediaSequence = 0;
  let segIndex = 0;
  let pendingDuration = 0;
  let hasEndList = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      hasEndList = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      if (attrs.METHOD === 'NONE') {
        currentKey = null;
      } else {
        currentKey = {
          method: attrs.METHOD || 'NONE',
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
          iv: attrs.IV || ''
        };
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        currentMap = {
          url: resolveUrl(attrs.URI, baseUrl),
          byteRange: attrs.BYTERANGE || ''
        };
      }
    } else if (line.startsWith('#EXTINF:')) {
      const val = line.slice('#EXTINF:'.length).split(',')[0];
      pendingDuration = parseFloat(val) || 0;
    } else if (!line.startsWith('#')) {
      const seq = mediaSequence + segIndex;
      segments.push({
        index: segIndex,
        sequence: seq,
        url: resolveUrl(line, baseUrl),
        duration: pendingDuration,
        key: currentKey ? { ...currentKey } : null,
        map: currentMap ? { ...currentMap } : null
      });
      duration += pendingDuration;
      pendingDuration = 0;
      segIndex++;
    }
  }

  return {
    isMaster: false,
    variants: [],
    audioTracks: [],
    segments,
    duration,
    isLive: !hasEndList && segments.length > 0,
    isFmp4: Boolean(currentMap)
  };
}

function parseXmlAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : m[3];
  }
  return attrs;
}

export function parseMPD(xmlText, baseUrl) {
  const text = String(xmlText || '');
  const tracks = [];

  // Optional top-level <BaseURL>
  let rootBase = baseUrl;
  const topBaseMatch = text.match(/<MPD[\s\S]*?>[\s\S]*?<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
  if (topBaseMatch && topBaseMatch.index < (text.indexOf('<AdaptationSet') === -1 ? Infinity : text.indexOf('<AdaptationSet'))) {
    rootBase = resolveUrl(topBaseMatch[1].trim(), baseUrl);
  }

  const adaptRegex = /<AdaptationSet([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let adaptMatch;
  while ((adaptMatch = adaptRegex.exec(text)) !== null) {
    const adaptAttrs = parseXmlAttrs(adaptMatch[1]);
    const adaptBody = adaptMatch[2];
    const adaptMime = (adaptAttrs.mimeType || '').toLowerCase();
    const adaptContentType = (adaptAttrs.contentType || '').toLowerCase();

    const repRegex = /<Representation([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let repMatch;
    while ((repMatch = repRegex.exec(adaptBody)) !== null) {
      const repAttrs = parseXmlAttrs(repMatch[1]);
      const repBody = repMatch[2] || '';
      const mime = (repAttrs.mimeType || adaptMime || '').toLowerCase();
      const isAudio = mime.startsWith('audio/') || adaptContentType === 'audio';
      const isVideo = mime.startsWith('video/') || adaptContentType === 'video' || (!isAudio && Number(repAttrs.height) > 0);
      if (!isAudio && !isVideo) continue;

      const width = Number(repAttrs.width || adaptAttrs.width) || 0;
      const height = Number(repAttrs.height || adaptAttrs.height) || 0;
      const bandwidth = Number(repAttrs.bandwidth) || 0;
      const codecs = repAttrs.codecs || adaptAttrs.codecs || '';

      const baseMatch = repBody.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
      const hasSegmentTemplate = /<SegmentTemplate/i.test(adaptBody) || /<SegmentTemplate/i.test(repBody);
      const directUrl = baseMatch && !hasSegmentTemplate
        ? resolveUrl(baseMatch[1].trim(), rootBase)
        : '';

      const ext = mime.includes('webm')
        ? 'webm'
        : isAudio
          ? 'm4a'
          : 'mp4';

      tracks.push({
        kind: isAudio ? 'audio' : 'video',
        directUrl,
        mpdUrl: baseUrl,
        width,
        height,
        bandwidth,
        codecs,
        ext,
        format: isAudio ? `AUDIO ${ext.toUpperCase()}` : ext.toUpperCase(),
        quality: isAudio
          ? (bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Audio')
          : (heightToQualityLabel(height) || (bandwidth ? formatBitrate(bandwidth) : 'DASH'))
      });
    }
  }

  tracks.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'video' ? -1 : 1;
    return (b.height - a.height) || (b.bandwidth - a.bandwidth);
  });

  return tracks;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = n;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function formatBitrate(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(n / 1000)} kbps`;
}

export function formatDuration(seconds) {
  const total = Math.floor(Number(seconds) || 0);
  if (total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

const RESERVED_WIN_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

export function sanitizeFilename(rawTitle, ext = 'mp4', quality = '') {
  let base = String(rawTitle || 'video')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();

  if (!base) base = 'video';
  if (RESERVED_WIN_NAMES.has(base.toUpperCase())) {
    base = `${base}_video`;
  }

  // Strip site suffix like " - YouTube" cleanly
  base = base.replace(/\s+-\s+YouTube$/i, '').trim() || 'video';

  if (base.length > 110) {
    base = base.slice(0, 110).replace(/[. ]+$/g, '').trim();
  }

  const cleanQuality = String(quality || '')
    .replace(/[<>:"/\\|?*]/g, '')
    .trim();

  const cleanExt = String(ext || 'mp4')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') || 'mp4';

  const suffix = cleanQuality && !base.toLowerCase().includes(cleanQuality.toLowerCase())
    ? ` [${cleanQuality}]`
    : '';

  return `${base}${suffix}.${cleanExt}`;
}
