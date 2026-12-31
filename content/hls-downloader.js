// Built-in multi-connection in-browser HLS (.m3u8) downloader.
// Supports master/media playlists, fMP4 init maps, AES-128 Web Crypto decryption,
// concurrent chunk downloads, automatic CORS-free background proxy fallback, and cancellation.
(function () {
  'use strict';

  function resolveUrl(target, base) {
    try {
      return new URL(target, base).href;
    } catch {
      return target;
    }
  }

  function parseAttrs(attrStr) {
    const out = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      out[m[1]] = m[3] !== undefined ? m[3] : m[4];
    }
    return out;
  }

  function parsePlaylist(text, baseUrl) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));
    if (isMaster) {
      const variants = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
          const attrs = parseAttrs(lines[i].slice('#EXT-X-STREAM-INF:'.length));
          let uri = '';
          for (let j = i + 1; j < lines.length; j++) {
            if (!lines[j].startsWith('#')) {
              uri = lines[j];
              i = j;
              break;
            }
          }
          if (!uri) continue;
          const bw = Number(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH) || 0;
          const height = attrs.RESOLUTION ? Number(attrs.RESOLUTION.split('x')[1]) || 0 : 0;
          variants.push({ url: resolveUrl(uri, baseUrl), bandwidth: bw, height });
        }
      }
      variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
      return { isMaster: true, variants };
    }

    const segments = [];
    let mediaSequence = 0;
    let segIdx = 0;
    let currentKey = null;
    let currentMap = null;
    let hasEndList = false;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
      } else if (line.startsWith('#EXT-X-ENDLIST')) {
        hasEndList = true;
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttrs(line.slice('#EXT-X-KEY:'.length));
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
        const attrs = parseAttrs(line.slice('#EXT-X-MAP:'.length));
        if (attrs.URI) {
          currentMap = resolveUrl(attrs.URI, baseUrl);
        }
      } else if (!line.startsWith('#')) {
        segments.push({
          index: segIdx,
          sequence: mediaSequence + segIdx,
          url: resolveUrl(line, baseUrl),
          key: currentKey ? { ...currentKey } : null,
          mapUrl: currentMap
        });
        segIdx++;
      }
    }

    return {
      isMaster: false,
      segments,
      isFmp4: Boolean(currentMap),
      isLive: !hasEndList && segments.length > 0
    };
  }

  function base64ToUint8Array(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  async function fetchTextSmart(url, referer, origin, signal) {
    try {
      const resp = await fetch(url, { credentials: 'include', signal });
      if (resp.ok) return await resp.text();
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    // CORS-exempt fallback via background service worker
    const res = await chrome.runtime.sendMessage({
      type: 'FETCH_TEXT_PROXY',
      url,
      referer: referer || '',
      origin: origin || ''
    });
    if (!res || !res.ok) {
      throw new Error(res?.error || 'Failed to fetch HLS playlist');
    }
    return res.text;
  }

  async function fetchBinarySmart(url, referer, origin, signal, preferProxy) {
    if (!preferProxy) {
      try {
        const resp = await fetch(url, { credentials: 'include', signal });
        if (resp.ok) {
          const buf = await resp.arrayBuffer();
          return { data: new Uint8Array(buf), usedProxy: false };
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const res = await chrome.runtime.sendMessage({
      type: 'FETCH_BINARY_PROXY',
      url,
      referer: referer || '',
      origin: origin || ''
    });
    if (!res || !res.ok) {
      throw new Error(res?.error || 'Failed to fetch media segment');
    }
    return { data: base64ToUint8Array(res.base64), usedProxy: true };
  }

  function buildAesIv(ivHex, sequence) {
    const iv = new Uint8Array(16);
    if (ivHex) {
      const clean = ivHex.replace(/^0x/i, '').padStart(32, '0');
      for (let i = 0; i < 16; i++) {
        iv[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
      }
      return iv;
    }
    // RFC 8216: 128-bit big-endian media sequence number
    let seq = BigInt(sequence || 0);
    for (let i = 15; i >= 0; i--) {
      iv[i] = Number(seq & 0xffn);
      seq >>= 8n;
    }
    return iv;
  }

  function triggerBlobSave(blob, filename) {
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(objectUrl);
    }, 60000);
  }

  async function downloadHlsStream({ url, filename, referer, origin, concurrency = 6, onProgress, signal }) {
    const report = (patch) => {
      if (typeof onProgress === 'function') onProgress(patch);
    };

    report({ status: 'downloading', percent: 1, detail: 'Fetching playlist…' });

    let targetUrl = url;
    let text = await fetchTextSmart(targetUrl, referer, origin, signal);
    let parsed = parsePlaylist(text, targetUrl);

    if (parsed.isMaster) {
      if (!parsed.variants.length) {
        throw new Error('HLS master playlist has no playable variants');
      }
      targetUrl = parsed.variants[0].url;
      text = await fetchTextSmart(targetUrl, referer, origin, signal);
      parsed = parsePlaylist(text, targetUrl);
    }

    const segments = parsed.segments || [];
    if (!segments.length) {
      throw new Error('No video segments found in HLS playlist');
    }

    // Check encryption support early
    const encryptedSeg = segments.find((s) => s.key && s.key.method && s.key.method !== 'NONE');
    if (encryptedSeg && encryptedSeg.key.method !== 'AES-128') {
      throw new Error(`Stream uses ${encryptedSeg.key.method} DRM encryption which cannot be decrypted in-browser.`);
    }

    let preferProxy = false;
    const keyCache = new Map(); // uri -> CryptoKey
    const mapCache = new Map(); // mapUrl -> Uint8Array

    async function getCryptoKey(keyUri) {
      if (keyCache.has(keyUri)) return keyCache.get(keyUri);
      const { data, usedProxy } = await fetchBinarySmart(keyUri, referer, origin, signal, preferProxy);
      if (usedProxy) preferProxy = true;
      const cryptoKey = await crypto.subtle.importKey('raw', data, { name: 'AES-CBC' }, false, ['decrypt']);
      keyCache.set(keyUri, cryptoKey);
      return cryptoKey;
    }

    async function getInitMap(mapUrl) {
      if (mapCache.has(mapUrl)) return mapCache.get(mapUrl);
      const { data, usedProxy } = await fetchBinarySmart(mapUrl, referer, origin, signal, preferProxy);
      if (usedProxy) preferProxy = true;
      mapCache.set(mapUrl, data);
      return data;
    }

    const chunks = new Array(segments.length);
    let nextIdx = 0;
    let completed = 0;
    let totalBytes = 0;
    const startedAt = Date.now();

    async function downloadOne(seg) {
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        try {
          const { data, usedProxy } = await fetchBinarySmart(seg.url, referer, origin, signal, preferProxy);
          if (usedProxy) preferProxy = true;

          let finalData = data;
          if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
            const key = await getCryptoKey(seg.key.uri);
            const iv = buildAesIv(seg.key.iv, seg.sequence);
            const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data);
            finalData = new Uint8Array(decrypted);
          }

          chunks[seg.index] = finalData;
          totalBytes += finalData.byteLength;
          completed++;

          const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
          const speedBps = totalBytes / elapsedSec;
          const percent = Math.min(99, Math.round((completed / segments.length) * 100));

          report({
            status: 'downloading',
            percent,
            completed,
            total: segments.length,
            totalBytes,
            speedBps,
            detail: `${completed}/${segments.length} chunks`
          });
          return;
        } catch (err) {
          lastErr = err;
          if (signal?.aborted) throw err;
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        }
      }
      throw lastErr || new Error(`Segment #${seg.index + 1} failed`);
    }

    const workers = [];
    const workerCount = Math.min(concurrency, segments.length);
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (nextIdx < segments.length) {
            if (signal?.aborted) return;
            const current = segments[nextIdx++];
            await downloadOne(current);
          }
        })()
      );
    }

    await Promise.all(workers);
    if (signal?.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    report({ status: 'downloading', percent: 99, detail: 'Assembling video…' });

    const blobParts = [];
    let lastMapUrl = '';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.mapUrl && seg.mapUrl !== lastMapUrl) {
        const initBytes = await getInitMap(seg.mapUrl);
        blobParts.push(initBytes);
        lastMapUrl = seg.mapUrl;
      }
      if (chunks[i]) {
        blobParts.push(chunks[i]);
      }
    }

    const isFmp4 = parsed.isFmp4;
    const outExt = isFmp4 ? 'mp4' : 'ts';
    const finalName = filename
      ? filename.replace(/\.[a-z0-9]+$/i, `.${outExt}`)
      : `video.${outExt}`;

    const mime = isFmp4 ? 'video/mp4' : 'video/mp2t';
    const blob = new Blob(blobParts, { type: mime });
    triggerBlobSave(blob, finalName);

    report({
      status: 'done',
      percent: 100,
      totalBytes,
      detail: `Saved ${finalName}`
    });

    return { ok: true, filename: finalName, totalBytes };
  }

  window.__FDMVideoTabHLS = {
    downloadHlsStream
  };
})();
