// Lightweight MAIN-world observer that extracts clean page video metadata
// (YouTube player titles/direct formats via initial state & /youtubei/v1/player,
// JSON-LD VideoObject, og:video) without interfering with page behavior.
(function () {
  'use strict';

  try {
    const postHints = (payload) => {
      try {
        window.postMessage(
          {
            __fdmVideoTab: true,
            type: 'PAGE_MEDIA_HINTS',
            ...payload
          },
          '*'
        );
      } catch {
        // ignore cross-origin/sandbox postMessage errors
      }
    };

    function parseYouTubePlayerResponse(pr) {
      if (!pr || !pr.videoDetails) return;
      const title = pr.videoDetails.title || document.title || '';
      const duration = Number(pr.videoDetails.lengthSeconds) || 0;
      const items = [];

      const streaming = pr.streamingData;
      if (streaming && Array.isArray(streaming.formats)) {
        for (const f of streaming.formats) {
          if (f.url && /^https?:\/\//i.test(f.url)) {
            const mime = String(f.mimeType || 'video/mp4').split(';')[0];
            const ext = mime.includes('webm') ? 'webm' : 'mp4';
            items.push({
              url: f.url,
              mime,
              ext,
              width: Number(f.width) || 0,
              height: Number(f.height) || 0,
              size: Number(f.contentLength) || 0,
              quality: f.qualityLabel || '',
              duration,
              title,
              source: 'youtube-progressive'
            });
          }
        }
      }

      postHints({
        title,
        duration,
        videoId: pr.videoDetails.videoId || '',
        visitorData: (window.ytcfg && typeof window.ytcfg.get === 'function' ? window.ytcfg.get('VISITOR_DATA') : '') || '',
        items
      });
    }

    function extractYouTubeHints() {
      try {
        const host = location.hostname || '';
        if (!/(^|\.)youtube\.com$/i.test(host)) return;

        let pr = window.ytInitialPlayerResponse;
        const player = document.getElementById('movie_player');
        if (player && typeof player.getPlayerResponse === 'function') {
          try {
            const live = player.getPlayerResponse();
            if (live && live.videoDetails) pr = live;
          } catch {
            // fallback to ytInitialPlayerResponse
          }
        }
        parseYouTubePlayerResponse(pr);
      } catch {
        // ignore
      }
    }

    // Passively tap YouTube /youtubei/v1/player fetch responses for fresh SPA navigation data
    const host = location.hostname || '';
    if (/(^|\.)youtube\.com$/i.test(host) && typeof window.fetch === 'function') {
      const origFetch = window.fetch;
      window.fetch = function (...args) {
        const promise = origFetch.apply(this, args);
        try {
          const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
          if (reqUrl.includes('/youtubei/v1/player')) {
            // Capture live player PO-Token from request body if YouTube generated one
            try {
              const reqBody = args[1]?.body;
              if (typeof reqBody === 'string' && reqBody.includes('poToken')) {
                const parsedReq = JSON.parse(reqBody);
                const playerPot = parsedReq?.serviceIntegrityDimensions?.poToken || '';
                const vData = parsedReq?.context?.client?.visitorData || '';
                if (playerPot) {
                  postHints({ playerPoToken: playerPot, visitorData: vData });
                }
              }
            } catch {}
            promise
              .then((resp) => {
                if (!resp || !resp.ok) return;
                resp
                  .clone()
                  .json()
                  .then((data) => parseYouTubePlayerResponse(data))
                  .catch(() => {});
              })
              .catch(() => {});
          }
        } catch {
          // never affect original fetch
        }
        return promise;
      };
    }

    function extractStructuredVideoHints() {
      try {
        const items = [];
        const ogTags = document.querySelectorAll(
          'meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]'
        );
        for (const tag of ogTags) {
          const url = tag.getAttribute('content');
          if (url && /^https?:\/\//i.test(url) && /\.(mp4|webm|m3u8|mov|m4v)(\?|$)/i.test(url)) {
            items.push({ url, title: document.title || '', source: 'og-meta' });
          }
        }

        const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (const s of ldScripts) {
          try {
            const parsed = JSON.parse(s.textContent || '');
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const obj of list) {
              if (!obj || typeof obj !== 'object') continue;
              const contentUrl = obj.contentUrl;
              if (
                typeof contentUrl === 'string' &&
                /^https?:\/\//i.test(contentUrl) &&
                /\.(mp4|webm|m3u8|mov|m4v)(\?|$)/i.test(contentUrl)
              ) {
                items.push({
                  url: contentUrl,
                  title: obj.name || document.title || '',
                  source: 'json-ld'
                });
              }
            }
          } catch {
            // ignore malformed JSON-LD
          }
        }

        if (items.length > 0) {
          postHints({ title: document.title || '', items });
        }
      } catch {
        // ignore
      }
    }

    function scanAll() {
      extractYouTubeHints();
      extractStructuredVideoHints();
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => setTimeout(scanAll, 300), { once: true });
    } else {
      setTimeout(scanAll, 300);
    }

    window.addEventListener('yt-navigate-finish', () => setTimeout(extractYouTubeHints, 500));
    window.addEventListener('yt-page-data-updated', () => setTimeout(extractYouTubeHints, 500));

    window.addEventListener('message', (ev) => {
      if (ev.source === window && ev.data && ev.data.__fdmVideoTabReq === 'RESCAN_PAGE') {
        scanAll();
      }
    });
  } catch {
    // never break host page
  }
})();
