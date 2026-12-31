import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  classifyMediaRequest,
  normalizeMediaKey,
  parseContentRangeTotal,
  parseM3U8,
  parseMPD,
  sanitizeFilename,
  heightToQualityLabel,
  formatBytes
} from '../background/parsers.js';

const ROOT = path.resolve(import.meta.dirname, '..');

// 1. Validate manifest.json and referenced files
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
assert.equal(manifest.manifest_version, 3);
for (const iconPath of Object.values(manifest.icons)) {
  assert.ok(fs.existsSync(path.join(ROOT, iconPath)), `Missing icon: ${iconPath}`);
}
assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));
for (const cs of manifest.content_scripts) {
  for (const jsFile of cs.js) {
    assert.ok(fs.existsSync(path.join(ROOT, jsFile)), `Missing content script: ${jsFile}`);
  }
}
console.log('[PASS] manifest.json & asset paths verified');

// 2. Classification tests
assert.equal(classifyMediaRequest('https://cdn.example.com/movie_1080p.mp4', 'video/mp4').kind, 'video');
assert.equal(classifyMediaRequest('https://cdn.example.com/stream?id=9', 'video/webm').ext, 'webm');
assert.equal(classifyMediaRequest('https://cdn.example.com/master.m3u8?t=123', 'application/vnd.apple.mpegurl').kind, 'hls');
assert.equal(classifyMediaRequest('https://v.redd.it/abc/DASHPlaylist.mpd', 'application/dash+xml').kind, 'dash');
assert.equal(classifyMediaRequest('https://cdn.example.com/chunk-004.ts', 'video/mp2t'), null);
assert.equal(classifyMediaRequest('https://rr1---sn.googlevideo.com/videoplayback?expire=1&range=0-65535', 'video/mp4'), null);
assert.equal(classifyMediaRequest('https://example.com/thumb.png', 'image/png'), null);
console.log('[PASS] classifyMediaRequest tests');

// 3. Content-Range & key normalization
assert.equal(parseContentRangeTotal('bytes 0-65535/48234112'), 48234112);
assert.equal(parseContentRangeTotal('bytes 0-100/*'), 0);
assert.equal(
  normalizeMediaKey('https://cdn.example.com/v.mp4?t=999&sig=abc&_=12345'),
  'https://cdn.example.com/v.mp4?sig=abc&t=999'
);
console.log('[PASS] Content-Range & normalizeMediaKey tests');

// 4. M3U8 Master Playlist parsing
const masterM3u8 = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,AUDIO="aud"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5400000,RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="aud"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"
720p/index.m3u8
`;
const parsedMaster = parseM3U8(masterM3u8, 'https://stream.example.com/vid/master.m3u8');
assert.equal(parsedMaster.isMaster, true);
assert.equal(parsedMaster.variants.length, 3);
assert.equal(parsedMaster.variants[0].height, 1080);
assert.equal(parsedMaster.variants[0].quality, '1080p HD');
assert.equal(parsedMaster.variants[0].url, 'https://stream.example.com/vid/1080p/index.m3u8');
assert.equal(parsedMaster.variants[0].audioUrl, 'https://stream.example.com/vid/audio/en.m3u8');
assert.equal(parsedMaster.variants[1].height, 720);
console.log('[PASS] M3U8 master playlist parser tests');

// 5. M3U8 Media Playlist parsing (AES-128 + fMP4 init map)
const mediaM3u8 = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x0000000000000000000000000000000A
#EXTINF:6.0,
seg10.m4s
#EXTINF:6.0,
seg11.m4s
#EXT-X-ENDLIST
`;
const parsedMedia = parseM3U8(mediaM3u8, 'https://stream.example.com/vid/1080p/index.m3u8');
assert.equal(parsedMedia.isMaster, false);
assert.equal(parsedMedia.isFmp4, true);
assert.equal(parsedMedia.isLive, false);
assert.equal(parsedMedia.segments.length, 2);
assert.equal(parsedMedia.segments[0].sequence, 10);
assert.equal(parsedMedia.segments[0].key.uri, 'https://stream.example.com/vid/1080p/enc.key');
assert.equal(parsedMedia.segments[0].map.url, 'https://stream.example.com/vid/1080p/init.mp4');
console.log('[PASS] M3U8 media playlist parser tests');

// 6. DASH MPD parsing
const sampleMpd = `<?xml version="1.0"?>
<MPD>
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="1" width="1280" height="720" bandwidth="2500000"><BaseURL>DASH_720.mp4</BaseURL></Representation>
      <Representation id="2" width="1920" height="1080" bandwidth="5000000"><BaseURL>DASH_1080.mp4</BaseURL></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="3" bandwidth="128000"><BaseURL>DASH_AUDIO_128.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
const tracks = parseMPD(sampleMpd, 'https://v.redd.it/xyz/DASHPlaylist.mpd');
assert.equal(tracks.length, 3);
assert.equal(tracks[0].height, 1080);
assert.equal(tracks[0].directUrl, 'https://v.redd.it/xyz/DASH_1080.mp4');
assert.equal(tracks[2].kind, 'audio');
assert.equal(tracks[2].directUrl, 'https://v.redd.it/xyz/DASH_AUDIO_128.mp4');
console.log('[PASS] DASH MPD parser tests');

// 7. Filename sanitization & formatting
assert.equal(sanitizeFilename('How to: Install? <Fast> - YouTube', 'mp4', '1080p HD'), 'How to Install Fast [1080p HD].mp4');
assert.equal(sanitizeFilename('CON', 'mp4', ''), 'CON_video.mp4');
assert.equal(heightToQualityLabel(2160), '2160p 4K');
assert.equal(formatBytes(1536), '1.5 KB');
console.log('[PASS] Filename sanitization & formatting tests');

// 8. End-to-end Chrome Native Messaging Binary Framing test for native-host/host.cmd
async function testNativeHost() {
  const hostCmd = path.join(ROOT, 'native-host', 'host.cmd');
  const child = spawn('cmd.exe', ['/c', hostCmd], { stdio: ['pipe', 'pipe', 'pipe'] });

  const sendFramed = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([hdr, body]));
  };

  let acc = Buffer.alloc(0);
  const responses = [];
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Native host timed out. stderr=${stderr}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 4) {
        const msgLen = acc.readUInt32LE(0);
        if (acc.length < 4 + msgLen) break;
        const payload = acc.subarray(4, 4 + msgLen).toString('utf8');
        acc = acc.subarray(4 + msgLen);
        responses.push(JSON.parse(payload));
        if (responses.length === 3) {
          clearTimeout(timer);
          child.stdin.end();
          resolve();
        }
      }
    });

    child.on('close', (code) => {
      if (responses.length < 3) {
        clearTimeout(timer);
        reject(new Error(`Native host exited early (code ${code}) with ${responses.length} response(s): ${JSON.stringify(responses)} stderr=${stderr}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    sendFramed({ action: 'ping' });
    sendFramed({ action: 'open_fdm', url: 'javascript:alert(1)' });
    sendFramed({ action: 'resolve_fdm', url: 'file:///C:/Windows/win.ini' });
  });

  assert.equal(responses[0].ok, true, 'Expected ping ok=true');
  assert.equal(responses[0].version, '1.5.0');
  assert.equal(responses[0].hasFfmpeg, true, 'Expected ffmpeg to be detected (e.g. bundled with FDM)');
  assert.ok(responses[0].jsRuntime && responses[0].jsRuntime.length > 0, 'Expected Node or Deno JS runtime detected');
  assert.equal(responses[1].ok, false, 'Expected invalid URL rejection on open_fdm');
  assert.equal(responses[2].ok, false, 'Expected invalid URL rejection on resolve_fdm');
  console.log('[PASS] GlassGrab Native Messaging Host v1.5.0:', responses[0]);
}

await testNativeHost();
console.log('\nALL TESTS PASSED!');
