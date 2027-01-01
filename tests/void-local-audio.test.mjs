import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'void-music.js'), 'utf8').replace(/\r\n/g, '\n');
function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.notEqual(a, -1, `source section exists: ${start}`);
  assert.notEqual(b, -1, `source section ends: ${end}`);
  return source.slice(a, b);
}
const selectionCode = [
  section('  function isAudioName(', '\n\n  // '),
  section('  async function addEntries(', '  async function pickFiles()'),
  section('  async function pickFiles()', '  async function addPickedFiles('),
  section('  async function addPickedFiles(', '  async function pickFolder()'),
  section('  function toggle() {', '  function seekTo(')
].join('\n');
const navigationCode = [
  section('  function seqNext()', '  /* ---- artwork for remote streams ---- */'),
  section('  function next()', '  function toggle() {')
].join('\n');
const audioErrorCode = section('  function trackFailed(', '  function next() {');

function makeHarness() {
  const S = { tracks: [], bag: [], copyMode: false, audio: null, curId: null, shuffle: false, web: null };
  const messages = [], starts = [], input = { value: '', clicks: 0, click() { this.clicks++; } };
  let id = 0;
  const context = {
    S, EXT: /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|weba)$/i,
    AUDIO_MIME_BY_EXT: { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav', weba: 'audio/webm' },
    document: { createElement() { return { canPlayType: () => 'probably' }; } },
    window: {}, els: { file: input },
    uid() { return `track-${++id}`; }, nameToTitle(name) { return name.replace(/\.[^.]+$/, ''); },
    trackById(trackId) { return S.tracks.find(track => track.id === trackId) || null; },
    randInt(n) { return Math.max(0, n - 1); },
    playId(trackId) { starts.push(trackId); }, drawNext() { return S.tracks[0] && S.tracks[0].id; },
    playbackLog() {}, renderQueue() {}, syncEmpty() {}, toast(message) { messages.push(message); },
    L(key) { return ({ voidMusicNoPlayableFiles: 'No supported audio files.', voidMusicSkippedFiles: '{n} skipped.' })[key] || key; },
    addFolderHandle() {}, pauseGuestElement() {}, setSessionOwner() {}, syncVolume() {}, publishSession() {},
    claimPlayback: async () => true, releasePlayback() {},
    ensureAudio() { return S.audio; },
    Array, Map, Date, URL, Promise
  };
  const api = vm.runInNewContext(`(function () { ${selectionCode}\nreturn { isPlayableAudioFile, addEntries, addPickedFiles, pickFiles, toggle }; })()`, context);
  return { S, messages, starts, input, api };
}

function playable(name, size = 12, lastModified = 1, type = 'audio/mpeg') {
  return { name, size, lastModified, type };
}

test('simulated iPhone Safari uses the standard multiple-file picker with browser codec checks', async () => {
  const h = makeHarness();
  h.api.toggle();
  assert.equal(h.input.clicks, 1);
  const safari = { canPlayType: mime => ['audio/mpeg', 'audio/mp4', 'audio/wav'].includes(mime) ? 'maybe' : '' };
  const files = [playable('phone.mp3'), playable('phone.m4a', 13, 2, 'application/octet-stream')];
  assert.equal(h.api.isPlayableAudioFile(files[0], safari), true);
  assert.equal(h.api.isPlayableAudioFile(files[1], safari), true);
  await h.api.addPickedFiles(files, { playFirst: true });
  assert.deepEqual(Array.from(h.S.tracks, track => track.name), ['phone.mp3', 'phone.m4a']);
  assert.equal(/multiple/.test(source.match(/els\.file = el\('input'[^\n]+/)[0]), true);
});

test('simulated Android Chrome accepts multiple selected files through the standard picker', async () => {
  const h = makeHarness();
  const chrome = { canPlayType: mime => mime.startsWith('audio/') ? 'probably' : '' };
  const files = [playable('android-aac.aac', 8, 1, ''), playable('android.wav', 9, 2, 'application/octet-stream')];
  assert.equal(h.api.isPlayableAudioFile(files[0], chrome), true);
  assert.equal(h.api.isPlayableAudioFile(files[1], chrome), true);
  await h.api.addPickedFiles(files, { playFirst: true });
  assert.deepEqual(Array.from(h.S.tracks, track => track.name), ['android-aac.aac', 'android.wav']);
});

test('desktop keeps the existing File System Access picker when available', async () => {
  let requested;
  const handles = [
    { name: 'desktop.mp3', async getFile() { return playable('desktop.mp3'); } },
    { name: 'notes.txt', async getFile() { return { name: 'notes.txt', size: 1, lastModified: 1, type: 'text/plain' }; } }
  ];
  const contextWindow = { showOpenFilePicker: async options => { requested = options; return handles; } };
  // The source integration retains this native path for desktop browsers with File System Access.
  const pickerCode = [section('  function isAudioName(', '\n\n  // '), section('  async function pickFiles()', '  async function addPickedFiles(')].join('\n');
  const acceptedEntries = [], messages = [];
  const desktop = vm.runInNewContext(`(function () { ${pickerCode}\nreturn pickFiles; })()`, {
    window: contextWindow, els: { file: { value: '', click() { throw new Error('unexpected fallback'); } } },
    addEntries: async entries => { acceptedEntries.push(...entries); return entries.length; },
    playbackLog() {}, PICKER_TYPES: [], Array,
    EXT: /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|weba)$/i,
    AUDIO_MIME_BY_EXT: { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav', weba: 'audio/webm' },
    document: { createElement() { return { canPlayType: () => 'probably' }; } },
    L: key => key === 'voidMusicSkippedFiles' ? '{n} skipped.' : key,
    toast: message => messages.push(message)
  });
  await desktop();
  assert.equal(requested.multiple, true);
  assert.deepEqual(acceptedEntries.map(entry => entry.handle.name), ['desktop.mp3']);
  assert.deepEqual(messages, ['1 skipped.']);
});

test('empty Play does not mutate the queue before the picker returns', () => {
  const h = makeHarness();
  h.api.toggle();
  assert.equal(h.S.tracks.length, 0);
  assert.equal(h.starts.length, 0);
});

test('one selected audio file enters the shared queue and starts', async () => {
  const h = makeHarness();
  const file = playable('song.mp3');
  const result = await h.api.addPickedFiles([file], { playFirst: true });
  assert.equal(result.added, 1);
  assert.equal(h.S.tracks[0].file, file);
  assert.deepEqual(h.starts, ['track-1']);
});

test('multiple selected files preserve picker order and start the first accepted track', async () => {
  const h = makeHarness();
  const files = [playable('first.mp3'), playable('second.m4a', 15, 2, 'audio/mp4'), playable('third.wav', 16, 3, 'audio/wav')];
  const result = await h.api.addPickedFiles(files, { playFirst: true });
  assert.equal(result.added, 3);
  assert.deepEqual(Array.from(h.S.tracks, track => track.name), ['first.mp3', 'second.m4a', 'third.wav']);
  assert.deepEqual(h.starts, ['track-1']);
});

test('cancelled picker leaves queue and playback unchanged', async () => {
  const h = makeHarness();
  const result = await h.api.addPickedFiles([], { playFirst: true });
  assert.equal(result.cancelled, true);
  assert.equal(h.S.tracks.length, 0);
  assert.equal(h.starts.length, 0);
  assert.equal(h.messages.length, 0);
});

test('unsupported MIME and extension are rejected with a readable message', async () => {
  const h = makeHarness();
  const unsupported = { canPlayType: () => '' };
  assert.equal(h.api.isPlayableAudioFile(playable('unknown.bin', 1, 1, 'application/octet-stream'), unsupported), false);
  const result = await h.api.addPickedFiles([playable('unknown.bin', 1, 1, 'application/octet-stream')], { playFirst: true });
  assert.equal(result.added, 0);
  assert.deepEqual(Array.from(h.messages), ['No supported audio files.']);
});

test('reselecting a duplicate file reuses its existing queue entry', async () => {
  const h = makeHarness();
  const file = playable('same.mp3');
  await h.api.addPickedFiles([file], { playFirst: true });
  const result = await h.api.addPickedFiles([playable('same.mp3')], { playFirst: true });
  assert.equal(result.added, 0);
  assert.equal(h.S.tracks.length, 1);
  assert.deepEqual(h.starts, ['track-1', 'track-1']);
});

test('queue navigation, shuffle, repeat, and the one native audio element remain wired', () => {
  const S = { tracks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], bag: [], history: ['a'], curId: 'a', shuffle: false, web: null, audio: { currentTime: 0 } };
  const played = [];
  const api = vm.runInNewContext(`(function () { ${navigationCode}\nreturn { next, prev, setShuffle, drawNext }; })()`, {
    S, shuffled: values => values.slice().reverse(), randInt: n => Math.max(0, n - 1),
    localStorage: { setItem() {} }, relabel() {}, toast() {}, L: key => key,
    trackById: id => S.tracks.find(track => track.id === id) || null,
    playId: id => played.push(id), releasePlayback() {}
  });
  api.next();
  assert.deepEqual(played, ['b']);
  api.prev();
  assert.deepEqual(played, ['b', 'a']);
  api.setShuffle(true, false);
  assert.deepEqual(Array.from(S.bag), ['c', 'b']);
  assert.equal(api.drawNext(), 'b');
  assert.match(source, /function setShuffle\(on, announce\)[\s\S]*?S\.bag = shuffled\(/);
  assert.match(source, /S\.repeat = \(S\.repeat \+ 1\) % 4/);
  assert.match(source, /const a = new Audio\(\)/);
  assert.match(source, /a\.addEventListener\('ended',[\s\S]*?S\.repeat > 0/);
});

test('pause and resume use the existing audio element and report rejected play calls', async () => {
  const h = makeHarness();
  const audio = { paused: true, playCalls: 0, pauseCalls: 0, play() { this.playCalls++; this.paused = false; return Promise.resolve(); }, pause() { this.pauseCalls++; this.paused = true; } };
  h.S.audio = audio;
  h.S.curId = 'existing';
  h.api.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(audio.playCalls, 1);
  h.api.toggle();
  assert.equal(audio.pauseCalls, 1);
  assert.match(source, /if \(a\.paused\) \{[\s\S]*?claimPlayback\(\)\.then/);
  assert.match(source, /\} else a\.pause\(\)/);
  assert.match(source, /audio-play-rejected[\s\S]*?voidMusicPlaybackBlocked/);
});

test('only the active file and cover object URLs are revoked on source changes and dismissal', () => {
  assert.match(source, /if \(S\.url\) \{ try \{ URL\.revokeObjectURL\(S\.url\)/);
  assert.match(source, /if \(S\.coverUrl\) \{ try \{ URL\.revokeObjectURL\(S\.coverUrl\)/);
  assert.match(source, /function dismissMini\(\)[\s\S]*?URL\.revokeObjectURL\(S\.url\)/);
});

function makeAudioErrorHarness(code, currentSrc) {
  const timers = [], revoked = [];
  const url = 'blob:void-local-audio';
  const file = playable('retryable.mp3');
  const audio = {
    src: url, currentSrc: currentSrc === undefined ? url : currentSrc,
    readyState: 0, paused: true, error: code == null ? null : { code, message: 'simulated media error' },
    pauseCalls: 0, loadCalls: 0,
    pause() { this.pauseCalls++; },
    removeAttribute(name) { if (name === 'src') { this.src = ''; this.currentSrc = ''; } },
    load() { this.loadCalls++; }
  };
  const track = { id: 'local-track', name: file.name, file };
  const S = { audio, url, curId: track.id, tracks: [track, { id: 'next-track' }], failures: 0, failStreak: 0 };
  let releaseCalls = 0, nextCalls = 0;
  const api = vm.runInNewContext(`(function () { ${audioErrorCode}\nreturn onAudioError; })()`, {
    S, URL: { revokeObjectURL(value) { revoked.push(value); } },
    FAIL_KEY: {}, FAIL_GRANTABLE: {}, FAIL_STREAK_MAX: 12,
    trackById(id) { return S.tracks.find(item => item.id === id) || null; },
    playbackLog() {}, releasePlayback() { releaseCalls++; }, emitRemote() {},
    toast() {}, renderQueue() {}, next() { nextCalls++; },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    L(key) { return key; }
  });
  return { S, audio, track, file, url, revoked, timers, api, get releaseCalls() { return releaseCalls; }, get nextCalls() { return nextCalls; } };
}

test('fatal local load and decode errors clear the invalid source and revoke its active URL once', () => {
  for (const code of [2, 3, 4]) {
    const h = makeAudioErrorHarness(code);
    h.api();
    assert.equal(h.S.url, null, `error code ${code} clears the active URL reference`);
    assert.deepEqual(Array.from(h.revoked), [h.url], `error code ${code} revokes only the active URL`);
    assert.equal(h.audio.src, '');
    assert.equal(h.audio.currentSrc, '');
    assert.equal(h.audio.pauseCalls, 1);
    assert.equal(h.audio.loadCalls, 1);
    assert.equal(h.track.file, h.file, 'the original File remains available for retry');
    assert.equal(h.S.failures, 1);
    assert.equal(h.timers.length, 1, 'the existing queue advance remains scheduled');
    h.api();
    assert.deepEqual(Array.from(h.revoked), [h.url], 'a repeated error cannot revoke twice');
  }
});

test('aborted or stale-source errors keep the current URL available for retry or active playback', () => {
  const aborted = makeAudioErrorHarness(1);
  aborted.api();
  assert.equal(aborted.S.url, aborted.url);
  assert.equal(aborted.audio.src, aborted.url);
  assert.deepEqual(Array.from(aborted.revoked), []);
  assert.equal(aborted.S.failures, 0, 'an aborted load is not marked as a bad track');
  assert.equal(aborted.timers.length, 0);

  const stale = makeAudioErrorHarness(3, 'blob:some-other-track');
  stale.api();
  assert.equal(stale.S.url, stale.url);
  assert.equal(stale.audio.src, stale.url);
  assert.deepEqual(Array.from(stale.revoked), []);
  assert.equal(stale.S.failures, 0, 'an event for a different source cannot fail the current track');
});

test('NotAllowedError stays on the play-promise retry path and does not enter media cleanup', () => {
  const h = makeAudioErrorHarness(null);
  h.api();
  assert.equal(h.S.url, h.url);
  assert.equal(h.audio.src, h.url);
  assert.deepEqual(Array.from(h.revoked), []);
  assert.equal(h.S.failures, 0);
  assert.match(source, /audio-play-rejected[\s\S]*?e\.name === 'NotAllowedError'[\s\S]*?voidMusicPlaybackBlocked/);
});

test('fatal media cleanup does not stop the existing next-track queue handoff', () => {
  const h = makeAudioErrorHarness(3);
  h.api();
  assert.equal(h.nextCalls, 0);
  h.timers[0]();
  assert.equal(h.nextCalls, 1);
  assert.equal(h.S.url, null);
  assert.deepEqual(Array.from(h.revoked), [h.url]);
});
