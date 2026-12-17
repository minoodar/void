import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = readFileSync(fileURLToPath(new URL('../void-music-viz.js', import.meta.url)), 'utf8');
const preview = readFileSync(fileURLToPath(new URL('./idle-wild-tulip-preview.html', import.meta.url)), 'utf8');

function extractShader(text, name) {
  const marker = `const ${name} = \``;
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `${name} declaration exists`);
  const bodyStart = start + marker.length;
  const end = text.indexOf('`;', bodyStart);
  assert.notEqual(end, -1, `${name} template is terminated`);
  return text.slice(bodyStart, end).replace(/\r\n/g, '\n');
}

function extractFunction(text, name) {
  const start = text.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `production ${name} helper exists`);
  const end = text.indexOf('\n  }', start);
  assert.notEqual(end, -1, `production ${name} helper closes`);
  return new Function(`${text.slice(start, end + 4)}; return ${name};`)();
}

test('Idle requires explicit stopped Music and Podcast states', () => {
  const allows = extractFunction(source, 'idleTulipAllows');
  assert.equal(allows('stopped', 'stopped'), true);
  assert.equal(allows('playing', 'stopped'), false);
  assert.equal(allows('stopped', 'playing'), false);
  assert.equal(allows('stopped', 'unknown'), false);
  assert.equal(allows('unknown', 'stopped'), false);
  assert.equal(allows('playing', 'playing'), false);
  assert.equal(allows('playing', 'unknown'), false);
  assert.equal(allows('unknown', 'playing'), false);
  assert.equal(allows('unknown', 'unknown'), false);
  assert.equal(allows('', ''), false);
  assert.equal(allows(null, 'stopped'), false);
});

test('Podcast adapter handles disabled, every loader state, guest, and player states', () => {
  const podcastStatus = extractFunction(source, 'idleTulipPodcastStatus');
  const stoppedPlayer = { getState: () => ({ active: false, playing: false, loading: false }) };
  const activeStopped = { getState: () => ({ active: true, playing: false, loading: false }) };
  const playingPlayer = { getState: () => ({ active: true, playing: true, loading: false }) };
  const loadingPlayer = { getState: () => ({ active: true, playing: false, loading: true }) };
  const invalidPlayer = { getState: () => ({ active: false, playing: true, loading: false }) };
  const throwsPlayer = { getState: () => { throw new Error('unavailable'); } };

  // ?podcast=0 keeps its existing disabled contract.
  assert.equal(podcastStatus(false, null, null), 'stopped');
  assert.equal(podcastStatus(false, 'music', playingPlayer), 'stopped');
  assert.equal(podcastStatus(false, 'guest', null), 'unknown');
  assert.equal(podcastStatus(false, 'guest', playingPlayer), 'unknown');

  // not-loaded is disabled only for a non-guest owner; a stale player cannot leak in.
  assert.equal(podcastStatus(true, null, null, 'not-loaded'), 'stopped');
  assert.equal(podcastStatus(true, 'music', null, 'not-loaded'), 'stopped');
  assert.equal(podcastStatus(true, null, playingPlayer, 'not-loaded'), 'stopped');
  assert.equal(podcastStatus(true, 'guest', null, 'not-loaded'), 'unknown');
  assert.equal(podcastStatus(true, 'guest', stoppedPlayer, 'not-loaded'), 'unknown');

  // loading, failed, missing, and invalid loader states are conservative blocks.
  for (const loader of ['loading', 'failed', undefined, null, '', 'bogus', 'READY']) {
    assert.equal(podcastStatus(true, null, null, loader), 'unknown', `loader=${String(loader)} missing player`);
    assert.equal(podcastStatus(true, null, stoppedPlayer, loader), 'unknown', `loader=${String(loader)} stopped player`);
    assert.equal(podcastStatus(true, null, playingPlayer, loader), 'unknown', `loader=${String(loader)} playing player`);
  }

  // guest blocks even when the loader is ready and the player reports stopped.
  assert.equal(podcastStatus(true, 'guest', stoppedPlayer, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, 'guest', playingPlayer, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, 'guest', null, 'ready'), 'unknown');

  // ready uses only a valid VoidPodcastPlayer.getState().
  assert.equal(podcastStatus(true, null, null, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, {}, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, { getState: () => null }, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, { getState: () => ({ active: true }) }, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, loadingPlayer, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, invalidPlayer, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, throwsPlayer, 'ready'), 'unknown');
  assert.equal(podcastStatus(true, null, stoppedPlayer, 'ready'), 'stopped');
  assert.equal(podcastStatus(true, null, activeStopped, 'ready'), 'stopped');
  assert.equal(podcastStatus(true, null, playingPlayer, 'ready'), 'playing');
});

test('Idle eligibility matrix across Music and Podcast states', () => {
  const allows = extractFunction(source, 'idleTulipAllows');
  const podcastStatus = extractFunction(source, 'idleTulipPodcastStatus');
  const players = {
    'not-loaded': null,
    loading: null,
    failed: null,
    ready: { getState: () => ({ active: true, playing: true, loading: false }) },
    'ready-stopped': { getState: () => ({ active: true, playing: false, loading: false }) }
  };
  assert.equal(allows('stopped', podcastStatus(true, null, players['not-loaded'], 'not-loaded')), true);
  assert.equal(allows('stopped', podcastStatus(true, null, players.loading, 'loading')), false);
  assert.equal(allows('stopped', podcastStatus(true, null, players.failed, 'failed')), false);
  assert.equal(allows('stopped', podcastStatus(true, null, players.ready, 'ready')), false);
  assert.equal(allows('stopped', podcastStatus(true, null, players['ready-stopped'], 'ready')), true);
  assert.equal(allows('playing', podcastStatus(true, null, players['not-loaded'], 'not-loaded')), false);
  assert.equal(allows('playing', podcastStatus(true, null, players['ready-stopped'], 'ready')), false);
  assert.equal(allows('unknown', podcastStatus(true, null, players['not-loaded'], 'not-loaded')), false);
  assert.equal(allows('stopped', podcastStatus(true, 'guest', players['ready-stopped'], 'ready')), false);
  assert.equal(allows('stopped', podcastStatus(true, 'guest', null, 'not-loaded')), false);
});

test('Tulip geometry fits the viewport and preserves the 390px mobile baseline', () => {
  const geometry = extractFunction(source, 'idleTulipGeometry');
  const mobile = geometry(390, 844);
  assert.equal(mobile.geomPx, 390);
  assert.equal(mobile.pointScale, 1);

  const desktop = geometry(1440, 900);
  assert.equal(desktop.geomPx, 792);
  assert.ok(Math.abs(desktop.pointScale - 792 / 390) < 1e-9);

  const wide = geometry(1920, 900);
  assert.equal(wide.geomPx, 792);

  const portrait = geometry(800, 1200);
  assert.equal(portrait.geomPx, 800);
  assert.ok(Math.abs(portrait.pointScale - 800 / 390) < 1e-9);

  const square = geometry(900, 900);
  assert.equal(square.geomPx, 792);

  const small = geometry(320, 640);
  assert.equal(small.geomPx, 320);
  assert.equal(small.pointScale, 1);

  const uhd = geometry(3840, 2160);
  assert.ok(Math.abs(uhd.geomPx - 1900.8) < 1e-6);
  assert.equal(uhd.pointScale, 3);

  assert.ok(desktop.geomPx < 1440, 'desktop geometry is no longer tied to full width');
  assert.ok(desktop.geomPx <= 900 * 0.88, 'desktop geometry fits available height');
});

test('Tulip shader scales geometry and point size while keeping the approved palette', () => {
  const vs = extractShader(source, 'VS_IDLE_TULIP');
  const fs = extractShader(source, 'FS_IDLE_TULIP');
  const previewFs = extractShader(preview, 'FS_IDLE_TULIP');
  const normalize = text => text.replace(/\s+/g, ' ').trim();

  assert.match(vs, /uniform float uGeomScale, uPointScale;/);
  assert.match(vs, /float scaleK = uGeomScale \/ max\(uRes\.x, 1\.0\);/);
  assert.equal((vs.match(/\* scaleK;/g) || []).length, 2, 'both orbit and petal positions use scaleK');
  assert.equal((vs.match(/\* uFade \* uPointScale/g) || []).length, 2, 'both layers scale point size');

  // Fragment shader (colors, alpha, softDot, hole exclusion) stays identical to the approved Preview.
  assert.equal(normalize(fs), normalize(previewFs));
  const colors = text => (text.match(/vec3\([^)]*\)/g) || []);
  assert.deepEqual(colors(fs), colors(previewFs));
});

test('Tulip time is frozen under reduced motion and unchanged otherwise', () => {
  const time = extractFunction(source, 'idleTulipTime');
  assert.equal(time(true, 12.345), 0);
  assert.equal(time(true, 0), 0);
  assert.equal(time(false, 12.345), 12.345);
  assert.equal(time(false, 0), 0);
});

test('Reduced motion keeps the tulip static in idle and never starts a loop on context recovery', () => {
  // Draw path: tulip uses frozen time and skips the 24fps throttle for still frames only when reduced.
  assert.match(source, /idleTulipFadeAt\(nowS \* 1000\);\s*if \(G\.idleTulip && tulipFade > 0\.001 && \(rm \|\| nowS \* 1000 - IDLE_TULIP_STATE\.lastDraw >= 1000 \/ IDLE_TULIP_CFG\.maxFps\)\)/);
  assert.match(source, /G\.idleTulip\.render\(V\.W, V\.H, centerX, centerY, holeRadiusPx, idleTulipTime\(rm, nowS\), tulipFade, Q\.tier\)/);
  // Ring dots also freeze time under reduced motion so no scene layer animates in the still frame.
  assert.match(source, /gl\.uniform1f\(u\.uTime, rm \? 0 : nowS % 6000\);\s*\n\s*gl\.uniform1f\(u\.uPulseR/);

  // Context-loss recovery: reduced idle repaints a still frame; normal/playing keeps the loop path.
  assert.match(source, /teardownGL\(\); V\.dead = false; V\.visualFailure = '';\s*refreshIdleTulipPlayback\(\);\s*if \(VM\.isOpen\(\) && \(V\.playing \|\| IDLE_TULIP_STATE\.eligible \|\| IDLE_TULIP_STATE\.fade > 0\.001\)\) \{\s*if \(V\.playing \|\| !reduced\(\)\) \{\s*if \(!V\.ok && initGL\(\)\) startLoop\(\); else if \(V\.ok\) startLoop\(\);\s*\} else \{\s*if \(!V\.ok\) initGL\(\);\s*paintSceneStill\(\);\s*\}\s*\}/);

  // Runtime preference changes: stop the loop and paint still under reduced; restart the loop when leaving reduced.
  const change = extractFunction(source, 'onReducedMotionChange').toString();
  assert.match(change, /refreshIdleTulipPlayback\(\)/);
  assert.match(change, /if \(reduced\(\)\) \{[\s\S]*?stopLoop\(false\)[\s\S]*?paintSceneStill\(\)/);
  const elseAt = change.indexOf('} else if (IDLE_TULIP_STATE.eligible)');
  assert.ok(elseAt > 0, 'normal branch restarts the loop for eligible idle');
  assert.equal(change.slice(change.indexOf('if (reduced()) {'), elseAt).includes('startLoop'), false, 'reduced branch never starts the loop');
  assert.match(change.slice(elseAt), /startLoop\(\)/);

  // The preference change listener is registered with addEventListener and legacy addListener fallback.
  assert.match(source, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)[\s\S]{0,260}addEventListener\('change', onReducedMotionChange\)[\s\S]{0,140}addListener\(onReducedMotionChange\)/);
});
