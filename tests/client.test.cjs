const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = path.join(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function app(t, exports = '', before) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), {
    url: 'https://synchron-studio.github.io/synchronstudio/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole
  });
  const w = dom.window;
  // Angefangenes (Szenenliste laden) erst auslaufen lassen: im geschlossenen Fenster gibt es kein document mehr
  t.after(async () => { await new Promise(r => setImmediate(r)); w.close(); assert.deepEqual(errors, [], 'no uncaught client startup errors'); });
  w.requestAnimationFrame = () => 0;
  w.cancelAnimationFrame = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get: (target, key) => target[key] ?? (() => {})
  });
  w.HTMLMediaElement.prototype.load = function () {};
  w.HTMLMediaElement.prototype.pause = function () {};
  w.HTMLMediaElement.prototype.play = async function () {};
  w.URL.createObjectURL = () => 'blob:test-video';
  w.URL.revokeObjectURL = () => {};
  w.Blob = Blob;
  w.TextEncoder = TextEncoder;
  w.fetch = async url => {
    if (String(url).includes('scenes-index')) return { ok: true, json: async () => [] };
    throw new Error('Unexpected test fetch: ' + url);
  };
  class Peer { on() {} destroy() {} }
  w.Peer = Peer;
  w.MediaRecorder = class {
    static isTypeSupported(type) { return type === 'audio/mp4'; }
    constructor(stream) { if (!stream) throw Error('Missing stream'); this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.onstop?.(); }
  };
  w.AudioContext = class {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    decodeAudioData() { return Promise.resolve({ duration: 1 }); }
  };
  if (before) before(w);
  w.eval(fs.readFileSync(path.join(root, 'i18n.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(root, 'reliability.js'), 'utf8') + '\n' +
    fs.readFileSync(path.join(root, 'client.js'), 'utf8') + '\n' + exports);
  return w;
}

test('whole client starts with Safari recording format support', t => {
  const w = app(t, 'window.testMime = pickMime(); window.testVersion = APP_VERSION; window.latestPatch = PATCH_NOTES[0].v;');
  assert.equal(w.testMime, 'audio/mp4');
  assert.ok(w.document.getElementById('patchnotes-btn').textContent.includes(w.testVersion));
  assert.equal(w.latestPatch, w.testVersion);
  assert.ok(w.document.querySelector('script[src^="client.js?"]').src.endsWith('v=' + w.testVersion));
  assert.ok(w.document.querySelector('script[src^="reliability.js?"]').src.endsWith('v=' + w.testVersion));
});

test('scene updates refresh dialogue timings and reuse them within the release', async t => {
  const w = app(t, `usingSceneIndex = true; sceneList = [];
    window.ensureLines = ensureSceneLines; window.release = APP_VERSION;`);
  const requests = [];
  const updatedLines = [{t:130.365,end:137.482,chars:[0],text:'Updated scene'}];
  w.fetch = async url => {
    requests.push(url);
    return new Response(JSON.stringify({id:'aottraitor',lines:updatedLines}));
  };
  const first = {id:'aottraitor'}, second = {id:'aottraitor'};
  await w.ensureLines(first);
  await w.ensureLines(second);
  assert.deepEqual(requests, ['scenedata/aottraitor.json?v=' + w.release]);
  assert.equal(JSON.stringify(first.lines), JSON.stringify(updatedLines));
  assert.equal(second.lines, first.lines);
});

test('a broken peer does not prevent broadcasting to other players', t => {
  const w = app(t, `window.run = () => {
    let received = 0;
    conns.set('broken', {open: true, send() {throw Error('closed during send');}});
    conns.set('healthy', {open: true, send() {received++;}});
    broadcast({t: 'state'}); return received;
  };`);
  assert.equal(w.run(), 1);
});

test('ended mobile microphone tracks trigger reacquisition', async t => {
  const w = app(t, `window.run = async () => {
    let calls = 0;
    micStream = {getAudioTracks: () => [{readyState:'ended'}]};
    buildMic = async () => { calls++; return true; };
    await ensureMic();
    micStream = {getAudioTracks: () => [{readyState:'live'}]};
    await ensureMic(); return calls;
  };`);
  assert.equal(await w.run(), 1);
});

test('continuous progress broadcasts at regular intervals', async t => {
  const w = app(t, `window.count = 0;
    renderPlayers = renderBoothPlayers = checkStartable = checkAllDone = () => {};
    broadcast = () => window.count++;
    window.tick = () => broadcastState({throttle:true});`);
  for (let i = 0; i < 9; i++) { w.tick(); await delay(60); }
  assert.ok(w.count >= 1, 'frequent events must not postpone the first broadcast forever');
});

test('scene switch aborts the old download without starting fallback', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    window.signals = [];
    fetchVideoAsBlob = (url, progress, signal) => new Promise((resolve, reject) => {
      window.signals.push(signal);
      signal.addEventListener('abort', () => reject(new DOMException('Cancelled','AbortError')));
    });
    window.start = beginSceneVideoLoad;
    window.clear = clearSceneVideoState;`);
  w.start('https://example.com/old.mp4');
  w.start('https://example.com/new.mp4');
  assert.equal(w.signals[0].aborted, true);
  assert.equal(w.signals[1].aborted, false);
  w.clear();
  await delay(0);
  assert.equal(w.signals[1].aborted, true);
  assert.equal(w.signals.length, 2);
});

test('mobile playback waits for an explicit tap after NotAllowedError', async t => {
  const w = app(t, 'window.playMediaForTest = playMedia;');
  const video = w.document.getElementById('booth-video');
  let attempts = 0;
  video.play = () => ++attempts === 1
    ? Promise.reject(new w.DOMException('Autoplay blocked', 'NotAllowedError')) : Promise.resolve();
  let completed = false;
  const waiting = w.playMediaForTest(video).then(() => { completed = true; });
  await delay(0);
  assert.equal(completed, false);
  const button = w.document.querySelector('.media-tap-overlay button');
  assert.ok(button);
  button.click();
  await waiting;
  assert.equal(attempts, 2);
  assert.equal(w.document.querySelector('.media-tap-overlay'), null);
});

test('local transfer yields under backpressure and snapshots its source', async t => {
  const w = app(t, `window.sent = [];
    scene = {title:'first'}; localVideoBuf = new Uint8Array(50000).fill(7).buffer;
    window.conn = {open:true, bufferSize:1, dataChannel:{bufferedAmount:0}, send:msg => window.sent.push(msg)};
    window.startTransfer = () => sendLocalVideo(window.conn);
    window.switchScene = () => {scene = {title:'second'}; localVideoBuf = new ArrayBuffer(90000);};`);
  w.startTransfer();
  await delay(10);
  assert.equal(w.sent.length, 1, 'only metadata while queue is full');
  w.switchScene();
  w.conn.bufferSize = 0;
  await delay(65);
  assert.equal(w.sent.length, 1, 'old transfer must not send the new file');
});

test('stale and invalid video packets cannot corrupt the active transfer', t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = renderRoles = checkStartable = () => {};
    window.startRx = startVideoReceive; window.chunk = receiveVideoChunk;
    window.rxState = () => ({offset:rxOff, active:!!rxBuf});`);
  w.startRx({ size: 10, scene: {title: 'test'}, transferId: 'new' });
  w.chunk(new ArrayBuffer(5), 'old', 0);
  assert.equal(w.rxState().offset, 0);
  w.chunk(new ArrayBuffer(5), 'new', 0);
  assert.equal(w.rxState().offset, 5);
  w.chunk(new ArrayBuffer(6), 'new', 5);
  assert.equal(w.rxState().active, false);
});

test('simultaneous original previews share a single download', async t => {
  const w = app(t, `window.calls = 0;
    StudioReliability.downloadBlob = async () => { window.calls++; return new Blob(['audio']); };
    window.original = getLineOrigBuffer;`);
  const [a, b] = await Promise.all([w.original({orig:'test.mp3'}), w.original({orig:'test.mp3'})]);
  assert.equal(w.calls, 1);
  assert.equal(a, b);
});

test('a downloaded blob is not ready until the browser can decode the video', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    StudioReliability.waitMedia = () => Promise.reject(Error('unsupported codec'));
    window.begin = beginSceneVideoLoad; window.ready = () => myVideoReady;`);
  w.begin('blob:unsupported');
  await delay(0);
  assert.equal(w.ready(), false);
  assert.ok(w.document.querySelector('#lobby-status button'), 'retry is visible');
});

test('premiere video failures do not send a ready acknowledgement', async t => {
  const w = app(t, `scene = {roles:[], lines:[], videoUrl:'test.mp4'};
    window.progress = [];
    reportPremLoad = (pct, ready) => window.progress.push({pct,ready});
    StudioReliability.waitMedia = () => Promise.reject(Error('unsupported codec'));
    window.load = () => loadMix([]);`);
  assert.equal(await w.load(), false);
  assert.ok(w.progress.length > 0);
  assert.ok(w.progress.every(p => !p.ready));
  assert.ok(w.document.querySelector('#play-status button'));
});

test('realtime recorder never starts if video playback fails', async t => {
  const w = app(t, `scene = {roles:[{id:1,name:'Tester'}],videoUrl:'test.mp4'};
    myId = 'guest'; players = [{id:'guest',role:1}];
    ensureMic = async () => true;
    recStream = () => ({});
    countdown = async () => {};
    StudioReliability.waitMedia = async () => {};
    playMedia = async () => {throw Error('unsupported playback');};
    window.started = 0;
    MediaRecorder.prototype.start = function() { window.started++; this.state='recording'; };
    window.record = startRealtime;`);
  await w.record();
  assert.equal(w.started, 0);
  assert.ok(w.document.querySelector('#rec-status button'));
  assert.equal(w.document.getElementById('onair').classList.contains('live'), false);
});

test('local video finishes intact after the peer queue drains', async t => {
  const w = app(t, `window.sent = [];
    scene = {title:'first'}; localVideoBuf = new Uint8Array(50000).fill(7).buffer;
    window.conn = {open:true, bufferSize:1, dataChannel:{bufferedAmount:0}, send:msg => window.sent.push(msg)};
    window.startTransfer = () => sendLocalVideo(window.conn);`);
  w.startTransfer();
  await delay(10);
  w.conn.bufferSize = 0;
  for (let i = 0; i < 100 && w.sent.length < 5; i++) await delay(10);
  const chunks = w.sent.filter(msg => msg.t === 'videoChunk');
  assert.equal(chunks.length, 4);
  assert.equal(chunks.reduce((n,msg)=>n+msg.buf.byteLength,0),50000);
  assert.ok(chunks.every(msg => new Uint8Array(msg.buf).every(b=>b===7)));
  assert.deepEqual(Array.from(chunks,msg=>msg.offset),[0,15360,30720,46080]);
});

test('reusing the cached scene video does not revoke its blob URL', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    fetchedVideoBlobUrl = videoBlobUrl = 'blob:cached';
    StudioReliability.waitMedia = async () => {};
    window.revoked = [];
    URL.revokeObjectURL = url => window.revoked.push(url);
    window.reuse = () => beginSceneVideoLoad('blob:cached');
    window.ready = () => myVideoReady;`);
  w.reuse();
  await delay(0);
  assert.equal(w.revoked.length, 0);
  assert.equal(w.ready(), true);
});

test('voice recording uses explicit speech bitrates for Opus and AAC', t => {
  const w = app(t, `recStream = () => ({});
    window.settings = [];
    window.preferred = 'audio/webm;codecs=opus';
    window.MediaRecorder = class {
      static isTypeSupported(m) {return m === window.preferred;}
      constructor(stream,options) {window.settings.push(options);}
    };
    window.record = voiceRecorder;`);
  w.record();
  w.preferred = 'audio/mp4';
  w.record();
  assert.equal(w.settings[0].audioBitsPerSecond, 64000);
  assert.equal(w.settings[1].audioBitsPerSecond, 96000);
});

test('direct video fallback discards an unusable downloaded blob', async t => {
  const w = app(t, `renderPlayers = renderBoothPlayers = checkStartable = () => {};
    scene = {videoUrl:'https://example.com/video.mp4'};
    fetchVideoAsBlob = async () => 'blob:bad-download';
    let attempts = 0;
    StudioReliability.waitMedia = async () => { if (++attempts === 1) throw Error('bad blob'); };
    window.begin = () => beginSceneVideoLoad(scene.videoUrl);
    window.source = sceneVideoSrc;
    window.ready = () => myVideoReady;`);
  w.begin();
  await delay(0);
  assert.equal(w.ready(), true);
  assert.equal(w.source(), 'https://example.com/video.mp4');
});

test('shared original chorus gain is preserved in normal and duel mixes', async t => {
  const w = app(t, `scene = {videoUrl:'test.mp4',roles:[],lines: Array.from({length:5}, (_,i) => ({t:0,end:2,chars:[i+1],orig:'chorus.mp3',origGain:0.2}))};
    getLineOrigBuffer = async () => ({duration:2});
    StudioReliability.waitMedia = async () => {};
    window.load = () => loadMix([]);
    window.duel = () => decodeDuelData([]);
    window.items = () => mixItems;
    window.originalGain = originalLineGain;`);
  await w.load();
  const normal = w.items();
  const duel = await w.duel();
  for (const mix of [normal, duel]) {
    assert.equal(mix.length, 5);
    assert.ok(mix.every(item => item.isOrig && item.boost === 0.2));
    assert.equal(mix.reduce((sum,item)=>sum+item.boost,0),1);
  }
  assert.equal(w.originalGain({}),1);
  assert.equal(w.originalGain({origGain:Infinity}),1);
});

test('scene downloads are shared, invalid data is retryable, and newer selections win', async t => {
  const w = app(t, `usingSceneIndex=true; sceneList=[];
    window.loadLines=ensureSceneLines; window.choose=s=>prepareSceneSelection(s,'lobby-status',()=>true);`);
  let requests=0, complete;
  w.fetch=()=>{requests++;return new Promise(r=>complete=r);};
  const a={id:'old'}, b={id:'old'};
  const first=w.loadLines(a), duplicate=w.loadLines(b);
  assert.equal(requests,1);
  complete(new Response(JSON.stringify({id:'wrong',lines:[]})));
  assert.equal(await first,null);assert.equal(await duplicate,null);
  const pending=new Map();
  w.fetch=url=>new Promise(resolve=>pending.set(url.split('/')[1].split('.')[0],resolve));
  const old=w.choose({id:'old'}), latest=w.choose({id:'new'});
  const reply=id=>new Response(JSON.stringify({id,lines:[{t:0,end:1,chars:[1],text:id}]}));
  pending.get('new')(reply('new'));assert.equal(await latest,true);
  pending.get('old')(reply('old'));assert.equal(await old,false);
});

test('delegated host can load uncached scene and duel without undefined connection', async t => {
  const w=app(t, `isHost=true; usingSceneIndex=true; logicalHostKey='guest';
    players=[{id:'guest',key:'guest',name:'Guest'}];
    sceneList=[{id:'fresh',videoUrl:'test.mp4',roles:[{id:1,name:'Role'}]}];
    resetForNewRound=()=>{};showScene=()=>{};resetRoles=()=>{};
    broadcast=()=>{};broadcastState=()=>{};broadcastSettings=()=>{};queueOrStartBooth=()=>{};
    window.command=cmd=>handleHostCmd({cmd,sceneId:'fresh',roleId:1,aId:'guest',bId:'other'},players[0]);
    window.selected=()=>scene;`);
  w.fetch=async()=>new Response(JSON.stringify({id:'fresh',lines:[{t:0,end:1,chars:[1]}]}));
  await w.command('loadScene');assert.equal(w.selected().id,'fresh');
  await w.command('duelStart');assert.equal(w.selected().lines.length,1);
});

test('leaving clears decoded audio and aborts pending scene requests', t => {
  const w=app(t, `origCache.set('old',{});voiceTrackCache.set('old',{});
    window.oldSignal=sceneAudioController.signal;window.leave=leaveRoom;
    window.cacheSize=()=>origCache.size+voiceTrackCache.size;`);
  w.leave();assert.equal(w.oldSignal.aborted,true);assert.equal(w.cacheSize(),0);
});

test('failed recorded line receives its original replacement in the mix', async t => {
  const w=app(t, `scene={videoUrl:'test.mp4',roles:[{id:1,name:'Test'}],lines:[{t:0,end:2,chars:[1],orig:'original.mp3'}]};
    getCtx().decodeAudioData=async()=>{throw Error('broken recording');};
    getLineOrigBuffer=async()=>({duration:2});StudioReliability.waitMedia=async()=>{};
    window.load=()=>loadMix([{role:1,items:[{idx:0,startAt:0,buf:new ArrayBuffer(8)}]}]);
    window.items=()=>mixItems;`);
  await w.load();assert.equal(w.items().length,1);assert.equal(w.items()[0].isOrig,true);
});

test('full voice tracks fall back from CDN and share concurrent downloads', async t => {
  const w=app(t, `scene={voiceTrack:'scenes/voice.mp3'};window.voice=getVoiceTrack;`);
  const urls=[];
  w.fetch=async url=>{urls.push(url);return urls.length===1?new Response('',{status:503}):new Response(new Uint8Array([1,2,3]));};
  const [a,b]=await Promise.all([w.voice(),w.voice()]);
  assert.ok(a);assert.equal(a,b);assert.equal(urls.length,2);
  assert.ok(urls[1].startsWith('https://raw.githubusercontent.com/'));
});

test('duel originals use bounded concurrency and discard stale scene work', async t => {
  const w=app(t, `scene={roles:[],lines:Array.from({length:9},(_,i)=>({t:i,end:i+1,chars:[1],orig:'voice'+i}))};
    window.active=0;window.peak=0;
    getLineOrigBuffer=async()=>{window.active++;window.peak=Math.max(window.peak,window.active);
      await new Promise(r=>setTimeout(r,5));window.active--;return {duration:1};};
    window.decode=()=>decodeDuelData([]);window.cancel=clearSceneCaches;`);
  const items=await w.decode();assert.equal(items.length,9);assert.equal(w.peak,3);
  const stale=w.decode();w.cancel();assert.equal((await stale).length,0);
});

test('host handoff during loading prevents a stale scene command', async t => {
  const w=app(t, `isHost=true;usingSceneIndex=true;logicalHostKey='guest';scene=null;
    players=[{id:'guest',key:'guest'}];sceneList=[{id:'fresh',roles:[]}];
    window.command=()=>handleHostCmd({cmd:'loadScene',sceneId:'fresh'},players[0]);
    window.revoke=()=>{logicalHostKey='someone-else';};window.selected=()=>scene;`);
  let finish;w.fetch=()=>new Promise(r=>finish=r);
  const pending=w.command();w.revoke();
  finish(new Response(JSON.stringify({id:'fresh',lines:[{t:0,end:1,chars:[1]}]})));
  await pending;assert.equal(w.selected(),null);
});

test('a slow duel guest retains an early start command and starts only once', async t => {
  const w=app(t, `isHost=false;scene={videoUrl:'test.mp4',lines:[],roles:[]};
    window.started=0;playMix=()=>{window.started++;};waitCanPlay=async()=>{};
    decodeDuelData=()=>new Promise(r=>window.finishDecode=r);
    window.load=()=>loadDuelSequence([],[],{aId:'a',bId:'b'});
    window.go=()=>handleMsg({t:'duelPlayGo'},hostConn);
    window.cancel=clearSceneCaches;`);
  const pending=w.load();w.go();w.finishDecode([]);await delay(0);
  w.finishDecode([]);await pending;
  assert.equal(w.started,1);w.go();assert.equal(w.started,1);
  w.cancel();await delay(0);assert.equal(w.started,1);
});

test('scene self-check loads lazy dialogue references and reports missing original audio', async t => {
  const w=app(t, `usingSceneIndex=true;sceneList=[{id:'lazy',title:'Lazy',roles:[],videoUrl:'scenes/video.mp4'}];`);
  const requests=[];
  w.fetch=async(url,opts)=>{
    requests.push(url);
    if(opts.method==='HEAD')return new Response('',{status:url.includes('missing.mp3')?404:200});
    return new Response(JSON.stringify({id:'lazy',lines:[{t:0,end:1,chars:[1],orig:'scenes/missing.mp3'}]}));
  };
  await w.document.getElementById('btn-check-scenes').onclick();
  assert.ok(requests.some(url=>url.includes('scenes/missing.mp3')));
  assert.ok(w.document.getElementById('check-result').textContent.includes('missing.mp3'));
  assert.equal(w.document.getElementById('btn-check-scenes').disabled,false);
});

test('asset checks time out and accept a working raw fallback', async t => {
  const w=app(t, 'window.check=checkFileExists;');
  w.fetch=(url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted'))));
  assert.equal(await w.check('https://example.com/stalled',10),false);
  const urls=[];
  w.fetch=async url=>{urls.push(url);return new Response('',{status:urls.length===1?503:200});};
  assert.equal(await w.check('https://cdn.jsdelivr.net/gh/synchron-studio/synchronstudio@main/scenes/test.mp4'),true);
  assert.ok(urls[1].startsWith('https://raw.githubusercontent.com/'));
});

test('scene cancellation stops active recorders without submitting takes', t => {
  const w=app(t, `window.stopped=0;window.submitted=0;
    const fake=()=>({state:'recording',onstop:()=>window.submitted++,stop(){window.stopped++;this.onstop?.();this.state='inactive';}});
    lineRec=fake();rtRecorder=fake();window.cancel=clearSceneCaches;`);
  w.cancel();assert.equal(w.stopped,2);assert.equal(w.submitted,0);
});

test('leaving during realtime countdown cannot start recording afterwards', async t => {
  const w=app(t, `scene={videoUrl:'test.mp4',roles:[{id:1,name:'Test'}]};myId='me';players=[{id:'me',role:1}];
    ensureMic=async()=>true;waitCanPlay=async()=>{};
    countdown=()=>new Promise(r=>window.finishCountdown=r);
    window.started=0;voiceRecorder=()=>({start(){window.started++;},state:'inactive'});
    window.start=startRealtime;window.cancel=clearSceneCaches;`);
  const pending=w.start();await delay(0);w.cancel();w.finishCountdown();await pending;
  assert.equal(w.started,0);
});

test('scene favorites persist, history deduplicates and group filter excludes offline players', t => {
  const w=app(t, `sceneList=[{id:'one',title:'One',lines:[],roles:[{id:1,name:'A'}],videoBytes:1000000},{id:'two',title:'Two',lines:[],roles:[{id:1,name:'A'},{id:2,name:'B'}],videoBytes:2000000}];
    players=[{id:'me',name:'Me'},{id:'friend',name:'Friend'},{id:'gone',name:'Gone',offline:true}];
    $('scene-select').innerHTML='<option value="0">One</option><option value="1">Two</option>';
    window.render=renderSceneGrid;
    window.filter=k=>{sceneLibraryFilter=k;renderSceneGrid();};
    window.play=id=>{scene=sceneList.find(s=>s.id===id);rememberPlayedScene();};`);
  w.render();w.document.querySelector('.scene-favorite[data-scene="1"]').click();
  assert.deepEqual(JSON.parse(w.localStorage.getItem('ss_scene_favorites')),['two']);
  w.filter('favorites');assert.equal(w.document.querySelectorAll('.scene-tile').length,1);
  assert.equal(w.document.querySelector('.scene-tile').dataset.i,'1');
  w.filter('group');assert.equal(w.document.querySelectorAll('.scene-tile').length,1);
  w.play('one');w.play('two');w.play('one');
  assert.deepEqual(JSON.parse(w.localStorage.getItem('ss_scene_recent')),['one','two']);
  w.filter('recent');assert.equal(w.document.querySelector('.scene-tile').dataset.i,'0');
  assert.equal(w.document.getElementById('scene-preview-video').hasAttribute('src'),false);
});

test('library labels and player readiness switch between German and English', t => {
  const w=app(t, `scene={videoUrl:'test.mp4',roles:[]};
    window.readiness=playerReadiness;window.badge=sceneChangeLabel;window.filters=renderLibraryFilters;`);
  w.setLang('de');w.filters();
  assert.ok(w.document.getElementById('scene-library-filter').textContent.includes('Favoriten'));
  assert.match(w.readiness({id:'other',loadPct:68,micState:'blocked'}),/Video lädt, 68%.*blockiert/);
  w.setLang('en');w.filters();
  assert.ok(w.document.getElementById('scene-library-filter').textContent.includes('Recently played'));
  assert.match(w.readiness({id:'other',loadPct:68,micState:'blocked'}),/Video loading, 68%.*blocked/);
  assert.equal(w.badge({catalogChangedAt:new Date().toISOString(),catalogChange:'updated'}),'Updated');
  assert.equal(w.badge({catalogChangedAt:'2000-01-01',catalogChange:'new'}),'');
});

test('microphone status updates apply only to the sending player', t => {
  const w=app(t, `isHost=true;players=[{id:'a'},{id:'b'}];broadcastState=()=>{};
    window.update=s=>handleMsg({t:'micState',state:s,playerId:'b'},{peer:'a'});
    window.roster=()=>players;`);
  w.update('blocked');assert.equal(w.roster()[0].micState,'blocked');assert.equal(w.roster()[1].micState,undefined);
  w.update('invalid');assert.equal(w.roster()[0].micState,'blocked');
});

test('guest profile data is sanitized before it reaches other players', t => {
  const w = app(t, `isHost=true;myId='host';players=[{id:'host',name:'Host'}];
    window.hello = msg => handleMsg(Object.assign({t:'hello'}, msg), {peer:'evil', open:true, send(){}});
    window.roster = () => players;`);
  w.hello({ name: '<img src=x onerror=alert(1)>' + 'x'.repeat(60), key: 'k1',
    avatar: { type: 'emoji', value: '<img src=x onerror=alert(1)>' }, accessory: '__proto__' });
  const guest = w.roster().find(p => p.id === 'evil');
  assert.ok(guest.name.length <= 24);
  assert.equal(guest.avatar, null);
  assert.equal(guest.accessory, null);
  assert.equal(w.document.querySelector('#player-list img'), null, 'no injected markup');
  assert.ok(w.document.getElementById('player-list').textContent.includes('<img'), 'name shown as plain text');
});

test('ratings only count 1-5 stars for other players', t => {
  const w = app(t, `isHost=true;myId='host';
    players=[{id:'host',name:'Host'},{id:'a',name:'A'},{id:'b',name:'B'}];
    window.rate = (voter, scores, buddy) => collectRating(voter, scores, buddy);
    window.saved = id => allRatings.get(id);`);
  w.rate('a', { a: 5, b: 9999, host: 4, ghost: 5, bogus: 2.5 }, 'a');
  assert.deepEqual(JSON.parse(JSON.stringify(w.saved('a'))), { scores: { host: 4 }, buddy: null });
});

test('duel votes ignore invalid choices and non-voters', t => {
  const w = app(t, `isHost=true;myId='host';broadcast=()=>{};showDuelVoteLive=()=>{};finishDuelVote=()=>{};
    players=[{id:'host'},{id:'a'},{id:'b'}]; duelInfo={roleId:1,aId:'a',bId:'b'};
    window.vote = (id, c) => collectDuelVote(id, c); window.votes = () => Object.assign({}, duelVotes);`);
  w.vote('host', 'x'); w.vote('a', 'a'); w.vote('host', 'b');
  assert.deepEqual(JSON.parse(JSON.stringify(w.votes())), { host: 'b' });
});

test('player list is not rebuilt when nothing changed', t => {
  const w = app(t, `players=[{id:'p1',name:'One'}]; window.render = renderPlayers;`);
  w.render();
  const list = w.document.getElementById('player-list');
  const first = list.firstElementChild;
  w.render();
  assert.equal(list.firstElementChild, first, 'same DOM node kept');
});

test('effect oscillators stop together with their audio source', t => {
  const w = app(t, `window.stopped = 0;
    const node = () => ({ connect(){}, disconnect(){}, gain:{value:0}, frequency:{value:0}, Q:{value:0}, pan:{value:0},
      delayTime:{value:0}, threshold:{value:0}, knee:{value:0}, ratio:{value:0}, attack:{value:0}, release:{value:0} });
    window.fakeCtx = { createGain: node, createStereoPanner: node, createBiquadFilter: node, createDelay: node,
      createDynamicsCompressor: node, createWaveShaper: node,
      createOscillator: () => Object.assign(node(), { start(){}, stop(){ window.stopped++; } }) };
    window.link = (src, effect) => connectChain(src, fakeCtx, { effect }, {});`);
  const src = new w.EventTarget();
  src.connect = () => {};
  w.link(src, 'underwater');
  assert.equal(w.stopped, 0);
  src.dispatchEvent(new w.Event('ended'));
  assert.equal(w.stopped, 1);
});

test('leaving mid-premiere clears cinema mode and round leftovers', t => {
  const w = app(t, `window.enter = () => { enterCinemaMode(); premiereLocked = true; pendingRate = true; duelInfo = {aId:'a'}; };
    window.leave = () => leaveRoom();
    window.state = () => ({ locked: premiereLocked, rate: pendingRate, duel: duelInfo });`);
  w.enter();
  assert.ok(w.document.body.classList.contains('cinema'));
  w.leave();
  assert.equal(w.document.body.classList.contains('cinema'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(w.state())), { locked: false, rate: false, duel: null });
});

test('room buttons wait for the deferred connection library', async t => {
  const w = app(t, `window.runs = 0; window.wait = () => withPeerLib(() => window.runs++);`);
  const lib = w.Peer;
  delete w.Peer;
  w.wait();
  await delay(20);
  assert.equal(w.runs, 0);
  assert.match(w.document.getElementById('start-status').textContent, /connection module|Verbindungsmodul/);
  w.Peer = lib;
  await delay(300);
  assert.equal(w.runs, 1);
});

test('rapid duplicate clicks play a single click sound', t => {
  const w = app(t, `window.samples = 0; window.Audio = function () { window.samples++; return { play: () => Promise.resolve(), addEventListener(){} }; };
    window.click = () => SFX.click();`);
  w.click(); w.click();
  assert.equal(w.samples, 1);
});

test('local packs accept .ini clip metadata and <name>_avatar images from the scene editor', async t => {
  const w = app(t, `window.build = buildSceneFromPack;`);
  w.TextDecoder = TextDecoder;
  const enc = s => new TextEncoder().encode(s);
  const files = new Map([
    ['dub_video.mp4', new Uint8Array([1, 2, 3])],
    ['_pack_info.ini', enc('[data]\ntitle="Editor Pack"\n')],
    ['01_hero.ini', enc('[data]\n\ncaption="Say \\"hi\\""\nimage="default.png"\ndub_timestamps=[1.500]\ndub_characters=["Hero"]\n')],
    ['01_hero.wav', new Uint8Array([9, 9])],
    ['01_villain.txt', enc('caption="Nope"\ndub_timestamps=[3.0]\ndub_characters=["Villain"]\n')],
    ['hero_avatar.png', new Uint8Array([7])],
  ]);
  const built = await w.build(files, 'editor.zip');
  assert.equal(built.scene.lines.length, 2);
  assert.equal(built.scene.lines[0].text, 'Say "hi"');
  assert.equal(built.scene.lines[0].who, 'Hero');
  assert.ok(built.scene.lines[0].orig, 'clip audio attached');
  assert.ok(built.scene.avatars[1], 'avatar from hero_avatar.png');
  assert.equal(built.scene.title.startsWith('📦 Editor Pack'), true);
});

test('local packs with several dub_videos prefer the MP4 over the OGV', async t => {
  const w = app(t, `window.build = buildSceneFromPack;`);
  w.TextDecoder = TextDecoder;
  const types = [];
  const orig = w.URL.createObjectURL;
  w.URL.createObjectURL = (b) => { types.push(b.type); return orig ? orig.call(w.URL, b) : 'blob:x' + types.length; };
  const enc = s => new TextEncoder().encode(s);
  const files = new Map([
    ['dub_video.mp4', new Uint8Array([2])],
    ['dub_video.ogv', new Uint8Array([1])],
    ['01_hero.ini', enc('[data]\ncaption="Hi"\ndub_timestamps=[1.0]\ndub_characters=["Hero"]\n')],
  ]);
  await w.build(files, 'both.zip');
  assert.equal(types[0], 'video/mp4');
});

test('local packs: repeated lines, several speakers, multi-line captions and other languages', async t => {
  const w = app(t, `window.build = buildSceneFromPack;`);
  w.TextDecoder = TextDecoder;
  const enc = s => new TextEncoder().encode(s);
  const files = new Map([
    ['dub_video.ogv', enc('v')],
    ['b.txt', enc('\ufeff[data]\r\ncaption="[Eren] “First\r\nsecond *laughs*”"\r\ndub_timestamps=[4.0, 9.5]\r\ndub_characters=["Eren","ARMIN"]\r\n')],
    ['b.ini', enc('caption="twin of b.txt"\ndub_timestamps=[4.0]\ndub_characters=["Eren"]\n')],
    ['a.ini', new Uint8Array(Buffer.from('caption="Größe"\ndub_timestamps=[1.0]\ndub_characters=["CC"]\n', 'latin1'))],
    ['notes.txt', enc('caption="no timestamp"\n')],
  ]);
  const { scene, media } = await w.build(files, 'x.zip');
  assert.deepEqual([...scene.lines].map(l => l.t), [1, 4, 9.5]);
  assert.deepEqual([...scene.lines].map(l => l.text), ['Größe', 'First second (laughs)', 'First second (laughs)']);
  assert.deepEqual([...scene.roles].map(r => r.name), ['CC', 'Eren', 'Armin']);
  assert.equal(scene.lines[1].chars.length, 2);
  assert.equal(scene.lines[2].end, 12.5, 'no 20-second recording windows');
  assert.equal(media.backing, null);
});

test('local packs: a scene ZIP exported by our own editor is playable', async t => {
  const w = app(t, `window.build = buildSceneFromPack;`);
  w.TextDecoder = TextDecoder;
  let n = 0;
  w.URL.createObjectURL = () => 'blob:local/' + (++n);
  const enc = s => new TextEncoder().encode(s);
  const json = { id: 'mine', title: 'Mine (1 Rolle)', videoUrl: 'scenes/mine.mp4', avatars: { 0: 'scenes/mine/hero.png' },
    roles: [{ id: 0, name: 'Hero', pan: 0, effect: 'constructor', gain: 1 }],
    lines: [{ t: 0.5, end: 2, chars: [0], who: 'Hero', text: 'Hi', de: 'Hallo', orig: 'scenes/mine/lines/01.mp3' }, { t: 3, end: 4, chars: [7], text: 'nobody' }, { t: 5, end: 6, chars: [0], text: 'x', orig: 'https://evil.example/x.mp3' }] };
  const files = new Map([['scene.json', enc(JSON.stringify(json))], ['scenes/mine.mp4', enc('v')], ['scenes/mine/hero.png', enc('p')], ['scenes/mine/lines/01.mp3', enc('a')]]);
  const { scene, media } = await w.build(files, 'mine.zip');
  assert.ok(scene.localPack && media.keepAudio);
  assert.equal(scene.lines.length, 2, 'line without a role is dropped');
  assert.ok([scene.videoUrl, scene.avatars[0], scene.lines[0].orig].every(u => u.startsWith('blob:local/')));
  assert.equal(scene.lines[1].orig, null, 'only files from the ZIP are used');
  assert.equal(scene.roles[0].effect, 'none');
});

test('local packs: loading a pack late does not re-roll roles, and foreign blob addresses are never used', t => {
  const w = app(t, `isHost = true; myId = 'h'; logicalHostKey = 'kh'; packMode = true; showScene = () => {}; window.sent = [];
    players = [{ id: 'h', key: 'kh', name: 'H' }, { id: 'g', key: 'kg', name: 'G' }];
    conns.set('g', { open: true, send: m => window.sent.push(m) });
    const mk = () => ({ id: 'localpack', localPack: true, packFp: 'f1', title: 'P', videoUrl: 'blob:mine', roles: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], lines: [{ t: 1, end: 2, chars: [1] }] });
    window.hostLoad = () => { myPack = { fp: 'f1', title: 'P', scene: mk(), urls: [] }; announceMyPack(); };
    window.pick = () => { players[0].role = 2; players[0].ready = true; players[1].role = 1; players[1].ready = true; };
    window.guest = fp => collectPackInfo('g', { fp }); window.roles = () => players.map(p => [p.role, p.ready].join()); window.gate = () => packGate().ok;
    window.local = s => localPackScene(s);`);
  w.hostLoad(); w.pick();
  assert.equal(w.gate(), false);
  w.guest('f1');
  assert.deepEqual([...w.roles()], ['2,true', '1,true']);
  assert.equal(w.gate(), true);
  assert.equal(w.sent.filter(m => m.t === 'packScene').length, 2);
  assert.equal(w.local({ localPack: true, packFp: 'f1', videoUrl: 'blob:host' }).videoUrl, 'blob:mine');
  assert.equal(w.local({ localPack: true, packFp: 'other' }), null);
  w.guest('f2');
  assert.equal(w.gate(), false, 'different pack blocks the start');
});

test('scene of the day is stable per day, rotates daily and never repeats back to back', t => {
  const w = app(t, `sceneList = Array.from({ length: 40 }, (_, i) => ({ id: 's' + String(i).padStart(2, '0'), lineCount: 3, roles: [{ id: 0 }] }))
    .concat([{ id: 'testplace', lineCount: 3, roles: [] }, { id: 'nolines', lineCount: 0, roles: [] }]);
    window.daily = (d) => sceneOfTheDay(d).id;`);
  const day = (n) => { const d = new Date(2026, 0, 1); d.setDate(d.getDate() + n); return d; };
  assert.equal(w.daily(day(0)), w.daily(day(0)));
  const picks = Array.from({ length: 90 }, (_, i) => w.daily(day(i)));
  for (let i = 1; i < picks.length; i++) assert.notEqual(picks[i], picks[i - 1], 'no repeat on day ' + i);
  assert.ok(new Set(picks).size > 25, 'rotates through many scenes');
  assert.ok(!picks.includes('testplace') && !picks.includes('nolines'));
});

test('team battle: both teams dub the same roles and nobody rates their own team', t => {
  const w = app(t, `isHost = true; myId = 'h'; match.mode = 'team';
    players = [{ id: 'h', name: 'H', team: 'a' }, { id: 'b1', name: 'B1', team: 'b' }, { id: 'a2', name: 'A2', team: 'a' }, { id: 'b2', name: 'B2', team: 'b' }, { id: 'b3', name: 'B3', team: 'b' }];
    window.assign = (sc) => { assignTeamRoles(sc); return players.map(p => ({ id: p.id, team: p.team, roles: rolesOfPlayer(p) })); };
    window.vote = (id, stars) => collectTeamVote(id, stars);
    window.votes = () => JSON.parse(JSON.stringify(teamVotes));
    window.setInfo = () => { teamInfo = { sceneId: 'x', a: ['h', 'a2'], b: ['b1', 'b2', 'b3'], names: {} }; };
    window.broadcast = () => {}; window.result = null;
    window.showTeamResult = (r) => { window.result = r; };`);
  const sc = { roles: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] };
  const out = w.assign(sc);
  const rolesOf = (team) => out.filter(p => p.team === team).flatMap(p => p.roles).sort();
  assert.deepEqual(rolesOf('a'), rolesOf('b'), 'same roles on both sides');
  assert.equal(rolesOf('a').length, 4, 'smaller team (2 players) speaks at most 2 roles each');
  assert.ok(out.filter(p => p.team === 'a').every(p => p.roles.length <= 2));
  w.setInfo();
  w.vote('b1', { a: 4, b: 5 });           // own team (b) must be ignored
  assert.equal(w.votes().b1.b, null);
  assert.equal(w.votes().b1.a, 4);
});

test('tic-tac-toe ignores moves after X has won and moves outside the board', t => {
  const w = app(t, `isHost = true; myId = 'x'; window.broadcast = () => {};
    window.play = (a, pid) => tttHandle(a, pid); window.state = () => JSON.parse(JSON.stringify(ttt));`);
  w.play({ k: 'join' }, 'x'); w.play({ k: 'join' }, 'o');
  for (const [i, p] of [[0, 'x'], [3, 'o'], [1, 'x'], [4, 'o'], [2, 'x']]) w.play({ k: 'move', i }, p);
  assert.equal(w.state().winner, 0);
  w.play({ k: 'move', i: 5 }, 'o');
  w.play({ k: 'move', i: 99 }, 'o');
  assert.equal(w.state().board.length, 9);
  assert.equal(w.state().board[5], null);
});

test('achievements count takes, persist, and a duel win is not an arena win', t => {
  const w = app(t, `myId = 'me'; window.showToast = () => {};
    window.take = () => achOnTake(); window.data = () => JSON.parse(localStorage.getItem(ACH_KEY));
    window.duel = () => { duelInfo = { aId: 'me', bId: 'x' }; achOnDuelResult({ winner: 'a' }); mgWins.me = 1; renderWins(); }; window.arenaWin = () => { isHost = true; addWin("me"); };`);
  for (let i = 0; i < 50; i++) w.take();
  const d = w.data();
  assert.equal(d.stats.takes, 50);
  assert.ok(d.unlocked.first_take && d.unlocked.lines_50);
  w.duel();
  assert.ok(w.data().unlocked.duel_win);
  assert.equal(w.data().unlocked.arena, undefined);
  w.arenaWin(); assert.ok(w.data().unlocked.arena);
});

test('premiere volume messages can be serialized by PeerJS (plain objects)', t => {
  const w = app(t, `isHost = true; window.sent = [];
    conns.set('g', { open: true, send: m => window.sent.push(m) });
    premPlayerGains = Object.create(null); premPlayerGains['1'] = 0.5;
    broadcastPremPlayerGains();`);
  const msg = w.sent.find(m => m.t === 'premPlayerVol');
  assert.ok(msg);
  assert.notEqual(Object.getPrototypeOf(msg.gains), null, 'binarypack needs a normal object');
});

test('an empty browser recording falls back to the direct microphone capture', async t => {
  const w=app(t, `
    voiceRecorder=()=>({state:'inactive',start(){this.state='recording';},stop(){this.state='inactive';this.ondataavailable({data:{size:0}});this.onstop();}});
    getCtx=()=>({sampleRate:1000,decodeAudioData:async()=>{throw new Error('unreadable');}});
    pcmTap={active(){}};
    window.rec=takeRecorder();window.feed=n=>{for(const f of pcmListeners)f(new Float32Array(n).fill(0.5));};window.open=()=>pcmListeners.size;
    window.head=b=>String.fromCharCode(...new Uint8Array(b,0,4));`);
  // jsdom-Blob kennt arrayBuffer() je nach Version nicht
  w.Blob.prototype.arrayBuffer ||= function () { return new Promise(res => { const r=new w.FileReader(); r.onload=()=>res(r.result); r.readAsArrayBuffer(this); }); };
  const done=new Promise(res=>{w.rec.onstop=res;});
  w.rec.start();assert.equal(w.rec.state,'recording');
  w.feed(400);await delay(300);w.rec.stop();
  const take=await done;
  assert.ok(take,'take was lost');
  assert.equal(w.head(take),'RIFF');
  assert.equal(w.open(),0);
});

test('playing the same scene again keeps everybody\'s loaded video, a new scene resets it', t => {
  const w = app(t, `isHost = true; myId = 'h'; myKey = 'h'; logicalHostKey = 'h'; myVideoReady = true; myLoadPct = 100;
    scene = { id: 's', title: 'S', videoUrl: 'x.mp4', roles: [{ id: 1, name: 'A', effect: 'none' }, { id: 2, name: 'B', effect: 'none' }], lines: [] };
    players = [{ id: 'h', key: 'h', name: 'H', role: 1, videoReady: true, loadPct: 100 }, { id: 'g', key: 'g', name: 'G', role: 2, videoReady: true, loadPct: 100 }];
    window.again = () => resetForNewRound();
    window.readyAll = () => { players.forEach(p => { p.ready = true; }); checkStartable(); };
    window.flags = () => players.map(p => p.videoReady);
    window.newScene = () => clearSceneVideoState();`);
  w.again();
  assert.deepEqual([...w.flags()], [true, true]);
  w.readyAll();
  assert.equal(w.document.getElementById('btn-start').disabled, false, 'host can start the second round');
  w.newScene();
  assert.deepEqual([...w.flags()], [false, false]);
});

// ── Verbindungen: Nachbau von PeerJS, so genau wie nötig ──
// Wichtig ist die Reihenfolge des echten destroy(): erst „disconnected“, dann erst zerstört und „close“.
function fakePeers(w) {
  const all = [];
  class Emitter {
    constructor() { this.handlers = {}; }
    on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
    emit(type, ...args) { for (const fn of [...(this.handlers[type] || [])]) fn(...args); }
  }
  class Conn extends Emitter {
    constructor(peer) { super(); this.peer = peer; this.open = false; this.sent = []; }
    send(msg) { this.sent.push(msg); }
    accept() { this.open = true; this.emit('open'); }
    close() { if (!this.open) return; this.open = false; this.emit('close'); }
  }
  w.Peer = class extends Emitter {
    constructor(id) {
      super();
      this.id = typeof id === 'string' ? id : 'gast-' + all.length;
      this.destroyed = this.disconnected = false; this.reconnects = 0; this.conns = [];
      all.push(this);
    }
    connect(peer) { const c = new Conn(peer); this.conns.push(c); return c; }
    register() { this.disconnected = false; this.emit('open', this.id); }
    reconnect() { if (this.destroyed) throw new Error('destroyed'); this.disconnected = false; this.reconnects++; }
    disconnect() { if (this.disconnected) return; this.disconnected = true; this.emit('disconnected', this.id); }
    destroy() {
      if (this.destroyed) return;
      this.disconnect();
      this.conns.forEach(c => c.close());
      this.destroyed = true;
      this.emit('close');
    }
  };
  return { all, Conn, last: () => all[all.length - 1] };
}
const CONNECTION_STATE = `window.st = () => ({ isHost, raumCode, peer, hostConn, hostCreateTimer, connectRetryTimer, wvVersuch, players,
    banner: $("wv-banner").style.display !== "none", screen: aktuellePhase(), status: $("start-status").textContent, mode: match.mode, chaos: !!match.chaos });
  window.receive = handleMsg; window.leave = leaveRoom;`;
const typeName = w => { w.document.getElementById('in-name').value = 'Testi'; };

test('an old join attempt cannot close a room that was created afterwards', async t => {
  const w = app(t, CONNECTION_STATE), peers = fakePeers(w);
  typeName(w);
  w.document.getElementById('in-code').value = '12345';
  w.document.getElementById('btn-join').click();
  peers.last().emit('error', { type: 'network' });          // plant den nächsten Beitritts-Versuch
  assert.notEqual(w.st().connectRetryTimer, null);
  w.document.getElementById('btn-create').click();
  const room = peers.last();
  room.register();
  const code = w.st().raumCode;
  await delay(1000);
  assert.equal(w.st().isHost, true);
  assert.equal(w.st().raumCode, code);
  assert.equal(w.st().peer, room);
  assert.equal(room.destroyed, false);
  assert.equal(w.st().screen, 'scr-lobby');
});

test('joining cancels a room that is still being created', t => {
  const w = app(t, CONNECTION_STATE), peers = fakePeers(w);
  typeName(w);
  w.document.getElementById('btn-create').click();
  assert.notEqual(w.st().hostCreateTimer, null);
  w.document.getElementById('in-code').value = '12345';
  w.document.getElementById('btn-join').click();
  assert.equal(w.st().hostCreateTimer, null, 'the 11 s create timer would replace the guest connection');
  assert.equal(w.st().isHost, false);
  assert.equal(peers.all[0].destroyed, true);
  w.leave();
  assert.equal(w.st().peer, null);
});

test('closing a connection never re-registers it with the matchmaking server', async t => {
  const w = app(t, CONNECTION_STATE), peers = fakePeers(w);
  typeName(w);
  w.document.getElementById('btn-create').click();
  const first = peers.last();
  first.register();
  w.document.getElementById('btn-create').click();
  await delay(350);
  assert.equal(first.destroyed, true);
  assert.equal(first.reconnects, 0, 'a reconnect during destroy() leaves a ghost line that blocks the room code');
  // Echte Unterbrechung: neu anmelden, Hinweis zeigen und danach wieder ausblenden
  const room = peers.last();
  room.register();
  room.disconnect();
  assert.equal(w.st().banner, true);
  await delay(350);
  assert.equal(room.reconnects, 1);
  assert.equal(w.st().banner, true, 'still waiting for the server');
  room.register();
  assert.equal(w.st().banner, false);
});

test('a full or closed room sends the guest back without endless reconnecting', async t => {
  for (const [msg, text] of [[{ t: 'full', cap: 8 }, /voll|full/], [{ t: 'kicked', closed: true }, /geschlossen|closed/]]) {
    const w = app(t, CONNECTION_STATE), peers = fakePeers(w);
    typeName(w);
    w.document.getElementById('in-code').value = '12345';
    w.document.getElementById('btn-join').click();
    peers.last().register();
    const conn = peers.last().conns[0];
    conn.accept();
    assert.equal(w.st().screen, 'scr-lobby');
    conn.emit('data', msg);
    conn.close();
    await delay(700);
    assert.equal(w.st().screen, 'scr-start');
    assert.match(w.st().status, text);
    assert.equal(w.st().banner, false);
    assert.equal(peers.all.length, 1, 'no further attempts');
    assert.equal(peers.all[0].destroyed, true);
  }
});

test('one lost connection counts as one reconnect attempt', async t => {
  const w = app(t, CONNECTION_STATE), peers = fakePeers(w);
  typeName(w);
  w.document.getElementById('in-code').value = '12345';
  w.document.getElementById('btn-join').click();
  peers.last().register();
  const conn = peers.last().conns[0];
  conn.accept();
  conn.open = false;
  conn.emit('error', { type: 'connection-closed' });
  conn.emit('close');
  assert.equal(w.st().wvVersuch, 1);
  await delay(650);
  assert.equal(peers.all.length, 2);
  assert.equal(w.st().wvVersuch, 1, 'dropping the old line is not another disconnect');
});

test('somebody who joins later learns the mode, chaos and the running mini games', t => {
  const w = app(t, CONNECTION_STATE + `isHost = true; myId = "host"; logicalHostKey = myKey;
    players = [{id:"host",key:myKey,name:"Host",role:null}]; match.mode = "team"; match.chaos = true; match.chaosSeed = 77; ttt.p = ["host"];`);
  const { Conn } = fakePeers(w);
  const conn = new Conn('neu'); conn.open = true;
  w.receive({ t: 'hello', name: 'Neu', key: 'k-neu' }, conn);
  const settings = conn.sent.find(m => m.t === 'settings');
  assert.equal(settings.mode, 'team');
  assert.equal(settings.chaos, true);
  assert.equal(settings.chaosSeed, 77);
  assert.deepEqual([...conn.sent.find(m => m.t === 'tttState').ttt.p], ['host']);

  const g = app(t, CONNECTION_STATE + 'isHost = false; myId = "neu";');
  g.receive(settings);
  assert.equal(g.st().mode, 'team');
  assert.equal(g.st().chaos, true);
});

test('waiting-room games free their seats and keep counting after a rematch', t => {
  const w = app(t, `isHost = true; myId = "a"; logicalHostKey = myKey;
    players = [{id:"a",key:myKey,name:"A",role:null},{id:"b",key:"kb",name:"B",role:null},{id:"c",key:"kc",name:"C",role:null}];
    window.rpsDo = rpsHandle; window.diceDo = diceHandle; window.tttDo = tttHandle; window.gone = id => endgueltigWeg(players.find(p => p.id === id));
    window.games = () => ({ ttt, rps, dice }); window.leave = leaveRoom;`);
  w.rpsDo({ k: 'join' }, 'a'); w.rpsDo({ k: 'join' }, 'b');
  w.rpsDo({ k: 'pick', choice: 'rock' }, 'a'); w.rpsDo({ k: 'pick', choice: 'scissors' }, 'b');
  assert.equal(w.games().rps.wins.a, 1);
  w.rpsDo({ k: 'reset' }, 'b');
  w.rpsDo({ k: 'pick', choice: 'rock' }, 'a'); w.rpsDo({ k: 'pick', choice: 'scissors' }, 'b');
  assert.equal(w.games().rps.wins.a, 1, 'the score after a rematch must not become NaN');

  w.diceDo({ k: 'join' }, 'a'); w.diceDo({ k: 'join' }, 'b');
  w.diceDo({ k: 'reset' }, 'c');
  assert.equal(w.games().dice.p.length, 0, 'an unfinished game can be cleared for others');

  w.diceDo({ k: 'join' }, 'b'); w.tttDo({ k: 'join' }, 'b'); w.tttDo({ k: 'join' }, 'c');
  w.gone('b');
  assert.deepEqual([...w.games().dice.p], []);
  assert.deepEqual([...w.games().ttt.p], ['c']);
  assert.deepEqual([...w.games().rps.p], ['a']);
  w.leave();
  assert.deepEqual([w.games().ttt.p.length, w.games().rps.p.length, w.games().dice.p.length], [0, 0, 0]);
});

// Raum mit fertigen Spielern, ohne echtes Netz: „sent“ sammelt alles, was der Host an alle schickt
const ROOM = `window.room = (n, o = {}) => {
    isHost = o.isHost !== false; myId = o.me || 'p0'; myKey = 'k-' + myId; raumCode = 'ABCD';
    logicalHostKey = 'k-p0'; warSchonDrin = true;
    players = Array.from({ length: n }, (_, i) => ({ id: 'p' + i, key: 'k-p' + i, name: 'Name' + i, avatar: {}, role: i < (o.roles ?? n) ? i + 1 : null, extraRoles: [], ready: true, done: 0, total: 0 }));
    scene = { id: 'testszene', title: 'Test', videoUrl: 'scenes/x.mp4', roles: players.map((p, i) => ({ id: i + 1, name: 'R' + (i + 1) })), lines: [{ t: 0, end: 1, chars: [1], text: 'Hallo' }] };
    match.mode = o.mode || 'free';
    window.sent = []; window.toHost = [];
    broadcast = m => window.sent.push(m);
    sendHost = m => { window.toHost.push(m); return true; };
  };
  window.screen_ = () => document.querySelector('.screen.active').id;
  window.go = id => show(id);
  window.say = (m, from) => handleMsg(m, from ? { peer: from, open: true, send: x => (window.toGuest ||= []).push(x) } : null);`;

test('a short disconnect during the premiere resumes instead of reloading everything', t => {
  // Host: nur wer die Vorführung nicht mehr hat, bekommt sie nochmal
  const h = app(t, ROOM + `window.setup = () => { room(2); loadMix = () => Promise.resolve(); publishMix([{ role: 1, items: [] }]); };
    window.showId_ = () => showId;`);
  h.setup();
  const id = h.showId_();
  assert.ok(id); assert.equal(h.sent.find(m => m.t === 'mix').showId, id);
  h.go('scr-playback');
  h.say({ t: 'hello', key: 'k-p1', name: 'Name1', showId: id }, 'neu1');
  const back = h.toGuest.find(m => m.t === 'rejoined');
  assert.equal(back.sameShow, true); assert.equal(back.mix, null);
  h.toGuest.length = 0;
  h.say({ t: 'hello', key: 'k-p1', name: 'Name1', showId: null }, 'neu2');
  const full = h.toGuest.find(m => m.t === 'rejoined');
  assert.equal(full.sameShow, false); assert.ok(Array.isArray(full.mix));

  // Gast: bleibt, wo er ist, lädt nichts neu und schickt seine verlorene Stimme nochmal
  const g = app(t, ROOM + `window.setup = () => { room(2, { isHost: false, me: 'p1' }); showId = 'S1'; window.loads = 0; loadMix = () => { window.loads++; return Promise.resolve(); }; };
    window.vote = () => sendRating({ p0: 4 }, null);`);
  g.setup(); g.go('scr-playback'); g.vote(); g.toHost.length = 0;
  g.say({ t: 'rejoined', phase: 'scr-playback', sameShow: true, showId: 'S1', scene: { id: 'testszene' }, role: 2, players: [] });
  assert.equal(g.loads, 0); assert.equal(g.screen_(), 'scr-playback');
  assert.equal(JSON.stringify(g.toHost), JSON.stringify([{ t: 'rate', scores: { p0: 4 }, buddy: null }]));
});

test('coming back during a duel or team battle leads to the show or the vote, not to the lobby', async t => {
  const g = app(t, ROOM + `window.setup = mode => { room(3, { isHost: false, me: 'p2', mode, roles: 0 }); window.seq = []; loadDuelSequence = (a, b, info) => { pendingDuelGo = false; window.seq.push(info); return Promise.resolve(); }; };
    window.pend = () => pendingDuelGo;`);
  const duelInfo = { roleId: 1, aId: 'p0', bId: 'p1', names: { p0: 'Name0', p1: 'Name1' } };
  const versus = { t: 'duelReady', dataA: [{ role: 1, items: [] }], dataB: [{ role: 1, items: [] }], duelInfo };
  const msg = { t: 'rejoined', forceRestore: true, role: null, match: { mode: 'duell', rounds: 3, round: 1 }, duelInfo, versus, showId: 'V1', sameShow: false };
  g.setup('duell');
  g.say({ ...msg, phase: 'scr-playback', versusStarted: true });
  assert.equal(g.seq.length, 1); assert.equal(g.pend(), true);
  g.say({ ...msg, phase: 'scr-duel-vote', versusStarted: true });
  assert.equal(g.screen_(), 'scr-duel-vote');
  assert.match(g.document.getElementById('btn-vote-a').textContent, /Name0/);
  assert.equal(g.document.getElementById('btn-vote-a').disabled, false);
  // Ergebnis stand schon fest
  g.say({ ...msg, phase: 'scr-duel-vote', outcome: { t: 'duelResult', id: 'O1', result: { tally: { a: 1, b: 0 }, winner: 'a', aName: 'Name0', bName: 'Name1' } } });
  assert.match(g.document.getElementById('duel-result').textContent, /Name0/);

  g.setup('team');
  const teamInfo = { kind: 'team', a: ['p0'], b: ['p1', 'p2'], names: { p0: 'Name0', p1: 'Name1', p2: 'Name2' } };
  g.say({ ...msg, match: { mode: 'team', rounds: 3, round: 1 }, duelInfo: null, versus: { t: 'teamReady', dataA: [], dataB: [], info: teamInfo }, phase: 'scr-duel-vote' });
  assert.equal(g.screen_(), 'scr-duel-vote');
  assert.equal(g.document.getElementById('team-vote').style.display, '');
  assert.equal(g.document.getElementById('team-vote-rows').children.length, 2);
});

test('stars and early votes survive: reconnecting players and guests who finish before the host', t => {
  const w = app(t, ROOM + `window.setup = () => room(3); window.rate = showRateCard; window.collect = collectRating;
    window.votes = () => JSON.stringify([...allRatings.entries()].map(([k, v]) => [k, v.scores, v.buddy]));
    window.rename = idUmschreiben; window.done = () => ratingDone; window.outcome = () => roundOutcome;`);
  w.setup(); w.go('scr-playback');
  w.collect('p1', { p0: 5, p2: 3 }, 'p2');          // Gast war schneller fertig als der Host
  w.rate();                                          // erst jetzt geht beim Host die Karte auf
  assert.equal(w.votes(), JSON.stringify([['p1', { p0: 5, p2: 3 }, 'p2']]));
  w.say({ t: 'hello', key: 'k-p2', name: 'Name2' }, 'p2-neu');   // bewerteter Spieler kommt mit neuer Adresse zurück
  assert.equal(w.votes(), JSON.stringify([['p1', { p0: 5, 'p2-neu': 3 }, 'p2-neu']]));
  w.collect('p1', { p0: 5, 'p2-neu': 3 }, 'p2-neu');              // dieselbe Stimme nochmal → Buddy bleibt
  assert.match(w.votes(), /"p2-neu"\]\]$/);
  w.collect('p2-neu', { p0: 4, p1: 4 }, null); w.collect('p0', { p1: 5, 'p2-neu': 5 }, null);
  assert.equal(w.done(), true);
  const mine = w.outcome().results.find(r => r.id === 'p2-neu');
  assert.equal(mine.votes, 2); assert.equal(mine.buddies, 1);
});

test('duel vote: offline spectators do not block it and the win is counted once', t => {
  const w = app(t, ROOM + `window.setup = () => { room(4, { mode: 'duell', roles: 2 }); duelInfo = newDuelInfo(1, 'p1', 'p2'); showDuelVote(); };
    window.vote = collectDuelVote; window.wins = () => mgWins.p1 | 0; window.leave = i => endgueltigWeg(players.find(p => p.id === i)); window.off = i => { players.find(p => p.id === i).offline = true; broadcastState(); };
    window.check = maybeFinishDuelVote;`);
  w.setup();
  w.off('p3');
  w.vote('p0', 'a');
  assert.equal(w.sent.filter(m => m.t === 'duelResult').length, 1);
  assert.equal(w.wins(), 1);
  w.leave('p3'); w.check();
  assert.equal(w.sent.filter(m => m.t === 'duelResult').length, 1, 'no second evaluation');
  assert.equal(w.wins(), 1);
});

test('duel: when the only spectator drops out, both duelists may vote; a leaving duelist ends the duel', t => {
  const w = app(t, ROOM + `window.setup = () => { room(3, { mode: 'duell', roles: 2 }); duelInfo = newDuelInfo(1, 'p0', 'p1'); };
    window.vote = showDuelVote; window.off = (i, v) => { players.find(p => p.id === i).offline = v; broadcastState(); };
    window.leave = i => endgueltigWeg(players.find(p => p.id === i)); window.info = () => duelInfo;`);
  w.setup(); w.vote();
  const a = w.document.getElementById('btn-vote-a');
  assert.equal(a.disabled, true);
  w.off('p2', true); assert.equal(a.disabled, false);
  w.off('p2', false); assert.equal(a.disabled, true);
  w.setup(); w.go('scr-wait');
  w.leave('p1');
  assert.equal(w.info(), null); assert.equal(w.screen_(), 'scr-lobby');
});

test('the premiere buttons return in the first normal round after a duel', t => {
  const w = app(t, 'window.ui = setVersusUi; window.prem = renderPremState;');
  const ids = ['btn-replay', 'btn-download', 'btn-download-audio', 'btn-again', 'btn-back', 'btn-outtakes', 'btn-outtakes-dl'];
  const hidden = () => ids.filter(id => w.document.getElementById(id).style.display === 'none');
  w.ui(true); assert.deepEqual(hidden(), ids);
  w.prem(); assert.equal(w.document.getElementById('prem-status').textContent, '', 'no premiere loading text during a duel');
  w.ui(false); assert.deepEqual(hidden(), []);
});

test('a second battle royale in the same room starts with everybody again', t => {
  const w = app(t, ROOM + `window.setup = () => { room(3, { mode: 'elimination' }); players[1].eliminated = players[2].eliminated = true; document.getElementById('btn-go-round').style.display = ''; };
    window.back = backToLobby; window.st = () => ({ out: players.filter(p => p.eliminated).length, roles: players.filter(p => p.role != null).length, scene });`);
  w.setup(); w.back();
  assert.deepEqual({ ...w.st() }, { out: 0, roles: 0, scene: null });
  assert.equal(w.document.getElementById('btn-go-round').style.display, 'none');
  assert.equal(w.document.getElementById('btn-start').style.display, '');
});

test('a match continues when only one speaker is left for the rating', t => {
  for (const mode of ['rounds', 'elimination']) {
    const w = app(t, ROOM + `window.setup = m => { room(3, { mode: m, roles: 2 }); players[1].offline = true; }; window.rate = showRateCard; window.out = () => players.filter(p => p.eliminated).length;`);
    w.setup(mode); w.go('scr-playback'); w.rate();
    assert.equal(w.document.getElementById('rate-card').style.display, '');
    assert.equal(w.document.getElementById('btn-next-round').style.display, '', mode + ' can go on');
    assert.equal(w.out(), 0, 'nobody is thrown out without a rating');
  }
});

test('podium: the right champion wins with equal names, and the show stops when returning to the lobby', async t => {
  const w = app(t, ROOM + `window.setup = () => room(2, { mode: 'elimination' }); window.final = showFinal; window.back = backToLobby;
    window.pending = () => finalTimers.length; window.sounds = []; for (const k of ['riser', 'winner', 'applause', 'beep']) SFX[k] = () => { window.sounds.push(k); return null; };`);
  w.setup();
  w.final([{ id: 'p0', name: 'Max', sum: 9 }, { id: 'p1', name: 'Max', sum: 4 }], 1, 'Max', 'p1');
  assert.equal(w.document.getElementById('podium-1').dataset.score, '4');
  assert.ok(w.pending() > 0);
  w.back();
  assert.equal(w.pending(), 0);
  assert.equal(w.screen_(), 'scr-lobby');
  assert.deepEqual([...w.sounds], ['riser']);
});

test('drawing board: only the changed stroke travels, joining replaces the board, broken strokes are ignored', t => {
  const h = app(t, ROOM + `window.setup = () => room(2); window.draw = drawHandle; window.board = () => drawBoard.strokes.map(s => s.id + ':' + s.points.length).join();`);
  h.setup();
  const pts = n => Array.from({ length: n }, (_, i) => [i / 100, .5]);
  h.draw({ k: 'stroke', stroke: { id: 'a', color: '#fff', size: 4, points: pts(3) } }, 'p1');
  h.draw({ k: 'stroke', stroke: { id: 'b', color: '#fff', size: 4, points: pts(2) } }, 'p1');
  h.draw({ k: 'stroke', stroke: { id: 'a', color: '#fff', size: 4, points: pts(5) } }, 'p1');
  assert.equal(h.board(), 'a:5,b:2');
  const last = h.sent.at(-1);
  assert.deepEqual([...last.drawBoard.strokes].map(s => s.id), ['a'], 'not the whole board');
  const n = h.sent.length;
  h.draw({ k: 'stroke', stroke: { id: 'a', points: pts(2) } }, 'p1');       // ältere Fassung
  h.draw({ k: 'stroke', stroke: { id: 'c' } }, 'p1'); h.draw({ k: 'stroke' }, 'p1'); h.draw({ k: 'quatsch' }, 'p1');
  assert.equal(h.sent.length, n); assert.equal(h.board(), 'a:5,b:2');

  const g = app(t, ROOM + `window.setup = () => { room(2, { isHost: false, me: 'p1' }); }; window.board = () => drawBoard.strokes.map(s => s.id + ':' + s.points.length).join();`);
  g.setup();
  g.say({ t: 'drawState', drawBoard: { strokes: [{ id: 'alt', color: '#fff', size: 4, points: pts(2) }] } });
  g.say({ t: 'drawState', drawBoard: { strokes: [{ id: 'neu', color: '#fff', size: 4, points: pts(2) }] } });
  assert.equal(g.board(), 'alt:2,neu:2');
  g.say({ t: 'drawState', full: true, drawBoard: { strokes: [{ id: 'neu', color: '#fff', size: 4, points: pts(4) }] } });
  assert.equal(g.board(), 'neu:4', 'strokes deleted while offline are gone');
  g.say({ t: 'drawState', _clear: true, drawBoard: { strokes: [] } });
  assert.equal(g.board(), '');
});

test('phones: the client starts, keeps the screen on as long as it is in a room and lets go again', async t => {
  const agent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const w = app(t, `raumCode = '12345'; window.go = id => show(id); window.phone = IS_PHONE;`, x => {
    Object.defineProperty(x.navigator, 'userAgent', { value: agent, configurable: true });
    x.locks = { open: 0, asked: 0 };
    x.navigator.wakeLock = { request: async () => {
      x.locks.asked++; await delay(20); x.locks.open++;
      return { addEventListener() {}, release: async () => { x.locks.open--; } };
    } };
  });
  assert.equal(w.phone, true);
  w.go('scr-booth'); w.go('scr-start');            // los gelassen, bevor das Handy bestätigt hat
  await delay(80); assert.equal(w.locks.open, 0);
  w.go('scr-lobby'); w.go('scr-booth'); w.go('scr-wait');
  await delay(80); assert.equal(w.locks.open, 1, 'one lock, also in the lobby: a sleeping host phone would close the room');
  w.go('scr-start'); await delay(40); assert.equal(w.locks.open, 0);
});

test('premiere start: repeated start messages start once, a pause during the countdown applies when the film runs', async t => {
  const w = app(t, ROOM + `window.setup = () => {
      room(2, { isHost: false, me: 'p1' }); show('scr-playback'); mixItems = [{ role: 1 }]; myPremLocalReady = true; document.getElementById('play-video').src = 'x.mp4';
      window.plays = 0; window.pausedAt = [];
      countdown = () => new Promise(r => window.endCountdown = r);
      playMix = async () => { window.plays++; premFilmLaeuft = true; };
      premPauseAll = (send, at) => { premPaused = true; window.pausedAt.push(at); };
    };`);
  w.setup();
  w.say({ t: 'premGo', run: 'R1', skipCountdown: false });
  w.say({ t: 'premPause', tVideo: 0.5 });
  w.say({ t: 'premGo', run: 'R1', skipCountdown: true });     // der Host schickt den Start mehrmals
  assert.equal(w.plays, 0, 'still counting down');
  w.endCountdown(); await delay(5);
  assert.equal(w.plays, 1); assert.deepEqual([...w.pausedAt], [0.5]);
  w.say({ t: 'premGo', run: 'R1', skipCountdown: true }); await delay(5);
  assert.equal(w.plays, 1, 'a late repeat must not restart the paused film');
});

test('going back to the lobby stops the premiere countdown and lifts the finale curtain', async t => {
  const w = app(t, ROOM + `window.setup = () => room(2); window.count = () => countdown({ wipe: false }).then(() => { window.done = true; }); window.back = backToLobby;`);
  w.setup(); w.go('scr-playback'); w.count();
  assert.ok(w.document.getElementById('countdown').classList.contains('show'));
  const black = w.document.getElementById('podium-blackout'); if (black) black.className = 'podium-blackout in';
  w.back(); await delay(5);
  assert.equal(w.document.getElementById('countdown').classList.contains('show'), false);
  assert.equal(w.done, true, 'whoever waits for the countdown is released');
  if (black) assert.equal(black.className, 'podium-blackout');
});

test('cancelling a slow recording start and starting again records once', async t => {
  const w = app(t, `scene = { roles: [{ id: 1, name: 'A' }], videoUrl: 'x.mp4', lines: [{ t: 0, end: 1, chars: [1], text: 'Hi' }] };
    myId = 'p1'; players = [{ id: 'p1', role: 1, extraRoles: [] }]; myLines = [{ ...scene.lines[0], idx: 0 }]; curLine = 0;
    window.mics = []; ensureMic = () => new Promise(r => window.mics.push(r));
    window.recs = 0; takeRecorder = () => { const r = { state: 'inactive', onstop: null, start() { window.recs++; r.state = 'recording'; }, stop() { r.state = 'inactive'; r.onstop && r.onstop(null); } }; return r; };
    const v = document.getElementById('booth-video'); let pos = 0; Object.defineProperty(v, 'currentTime', { get: () => pos, set: x => { pos = x; } });
    StudioReliability.seekMedia = async () => {}; playMedia = async () => { pos = 0.5; }; startDualViz = () => {}; renderLine = () => {};
    window.isRec = () => recording; show('scr-booth'); document.getElementById('rec-timer').checked = false;`);
  const rec = w.document.getElementById('btn-line-rec'), cancel = w.document.getElementById('btn-line-abort');
  rec.click(); cancel.click(); rec.click();
  assert.equal(w.mics.length, 2);
  w.mics[0](true); w.mics[1](true);
  for (let i = 0; i < 100 && !w.isRec(); i++) await delay(20);
  await delay(60);
  assert.equal(w.recs, 1); assert.equal(w.isRec(), true);
  rec.click();                                                   // Stopp
  assert.equal(w.isRec(), false);
});

test('a track that arrives after "start anyway" still joins the mix until the film runs', async t => {
  const w = app(t, ROOM + `window.setup = () => { room(3); loadMix = () => {}; }; window.collect = collectTracks; window.force = forceMix;
    window.lock = () => { premiereLocked = true; };`);
  w.setup();
  const mixes = () => [...w.sent].filter(m => m.t === 'mix').map(m => [...m.data].map(x => x.role).sort().join());
  w.collect(1, [{ startAt: 0, buf: null }], null, 'p0'); w.force();
  assert.deepEqual(mixes(), ['1']);
  w.collect(2, [{ startAt: 0, buf: null }], null, 'p1'); w.collect(3, [{ startAt: 0, buf: null }], null, 'p2');
  await delay(460);
  assert.deepEqual(mixes(), ['1', '1,2,3'], 'both tracks in one new mix');
  w.lock(); w.collect(2, [{ startAt: 1, buf: null }], null, 'p1'); await delay(460);
  assert.equal(mixes().length, 2);
});

test('own video: chosen only with "use video", and not sent again after a short disconnect', async t => {
  const w = app(t, ROOM + `window.setup = () => { room(2); window.old = scene; window.transfers = 0; sendLocalVideo = () => { window.transfers++; }; };
    window.st = () => ({ same: scene === window.old, buf: !!localVideoBuf, id: localVideoId, title: scene && scene.title });`);
  w.setup();
  const input = w.document.getElementById('file-video');
  const file = { name: 'Mein Film.mp4', size: 4, arrayBuffer: async () => new ArrayBuffer(4) };
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new w.Event('change')); await delay(5);
  assert.equal(w.st().same, true); assert.equal(w.st().buf, false, 'a joining guest still gets the current scene');
  w.document.getElementById('btn-use-local').click();
  assert.equal(w.st().title, 'Mein Film'); assert.ok(w.st().id);
  w.transfers = 0;
  w.say({ t: 'hello', key: 'k-p1', name: 'Name1', videoId: w.st().id }, 'neu1');
  assert.equal(w.transfers, 0);
  assert.equal(w.toGuest.find(m => m.t === 'rejoined').keepReceivedVideo, true);
  w.toGuest.length = 0;
  w.say({ t: 'hello', key: 'k-p1', name: 'Name1', videoId: null }, 'neu2');
  assert.equal(w.transfers, 1);
});

test('realtime recording with several roles reports every role', async t => {
  const w = app(t, `scene = {roles:[{id:1,name:'A'},{id:2,name:'B'}],videoUrl:'test.mp4'};
    myId = 'guest'; players = [{id:'guest',role:1,extraRoles:[2]}];
    ensureMic = async () => true; countdown = async () => {}; StudioReliability.waitMedia = async () => {}; playMedia = async () => {}; waitCanPlay = async () => {};
    takeRecorder = () => { const r = { state: 'inactive', start() { r.state = 'recording'; }, stop() { r.state = 'inactive'; r.onstop('TON'); } }; return r; };
    window.given = []; abgeben = m => window.given.push([m.role, m.items.length]); window.record = startRealtime;`);
  await w.record();
  w.document.getElementById('rec-video').onended();
  assert.equal(JSON.stringify(w.given), '[[1,1],[2,0]]');
});

test('host given away: the new host sees the emergency start button, dice skip absent and eliminated players', t => {
  const h = app(t, ROOM + `window.setup = o => { room(4, o); }; window.give = () => { logicalHostKey = 'k-p1'; }; window.collect = collectTracks; window.dice = diceRoles; window.sync = syncForceMixBtn;
    window.mark = () => { players[1].offline = true; players[2].eliminated = true; }; window.withRole = () => players.filter(p => p.role != null).map(p => p.id).sort().join(); loadMix = () => {};
    broadcastState = () => window.sent.push({ t: 'state', stuck: roundStuck });`);
  h.setup({}); h.give(); h.collect(1, [], null, 'p0'); h.sync();
  assert.equal(h.sent.at(-1).stuck, true);
  h.setup({ mode: 'elimination' }); h.mark(); h.dice();
  assert.equal(h.withRole(), 'p0,p3');
  const g = app(t, ROOM + `window.setup = () => { room(2, { isHost: false, me: 'p1' }); logicalHostKey = 'k-p1'; };`);
  g.setup(); g.go('scr-wait');
  const btn = g.document.getElementById('btn-force-mix');
  const state = stuck => ({ t: 'state', players: [{ id: 'p0', key: 'k-p0', name: 'A', role: 1 }, { id: 'p1', key: 'k-p1', name: 'B', role: 2 }], logicalHostKey: 'k-p1', stuck });
  g.say(state(true)); assert.equal(btn.style.display, '');
  g.say(state(false)); assert.equal(btn.style.display, 'none');
});

test('duel setup: players who join or leave update the choice, and an impossible start is explained', t => {
  const w = app(t, ROOM + `window.setup = () => { room(3, { mode: 'duell' }); duelStagedScene = scene; document.getElementById('duel-pickers').style.display = 'flex'; };
    window.sync = syncDuelPickers; window.leave = i => { players.find(p => p.id === i).offline = true; }; window.join = () => { players.push({ id: 'neu', key: 'k-neu', name: 'Neu', extraRoles: [] }); };
    window.info = () => duelInfo; document.getElementById('duel-role-select').innerHTML = '<option value="1">R1</option>';`);
  w.setup(); w.sync();
  const a = w.document.getElementById('duel-player-a'), b = w.document.getElementById('duel-player-b');
  const ids = sel => [...sel.options].map(o => o.value).join();
  assert.equal(ids(a), 'p0,p1,p2'); assert.notEqual(a.value, b.value);
  a.value = 'p2'; b.value = 'p0';
  w.join(); w.sync(); assert.equal(ids(a), 'p0,p1,p2,neu'); assert.equal(a.value, 'p2'); assert.equal(b.value, 'p0');
  w.leave('p0');                                            // weg, bevor die Liste neu gezeichnet ist
  w.document.getElementById('btn-duel-start').click();
  assert.equal(w.info(), null);
  assert.match(w.document.getElementById('duel-setup-status').textContent, /not connected|nicht verbunden/);
  w.sync(); assert.equal(ids(b), 'p1,p2,neu'); assert.notEqual(a.value, b.value);
});

test('microphone: quick setting changes end with the last wish, leaving the room never keeps the microphone open', async t => {
  const w = app(t, `window.streams = []; window.wishes = [];
    getMicStream = async id => { window.wishes.push([micSettings.ns, id]); const s = { stopped: false, tracks: null }; const track = { readyState: 'live', addEventListener() {}, getSettings: () => ({}), stop() { s.stopped = true; } };
      s.getTracks = s.getAudioTracks = () => [track]; window.streams.push(s); await new Promise(r => setTimeout(r, 15)); return s; };
    recDest = {}; micHP = { frequency: {}, connect() {} }; micGain = { gain: {} }; startGateLoop = () => {};
    AudioContext.prototype.createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
    window.change = v => { micSettings.ns = v; return buildMic(); }; window.build = buildMic; window.release = releaseMic; window.open_ = () => window.streams.filter(s => !s.stopped).length; window.cur = () => micStream;`);
  await Promise.all([w.change(true), w.change(false), w.change(true), w.change(false)]);
  assert.equal(w.open_(), 1, 'exactly one open microphone');
  assert.equal(w.wishes.at(-1)[0], false);
  const p = w.build(); w.release(); await p; await delay(30);
  assert.equal(w.open_(), 0); assert.equal(w.cur(), null);
});

test('accessory names follow the language, a broken stored picture is dropped, and only the start page allows pull-to-refresh', t => {
  const w = app(t, `window.pic = () => myAvatar; window.pick = renderAccessoryPicker; window.lang = setLang; window.go = id => show(id);`, x => {
    x.localStorage.setItem('ss_avatar', JSON.stringify({ type: 'char', value: 'gibt/es/nicht.png' }));
  });
  assert.equal(w.pic(), null); assert.equal(w.localStorage.getItem('ss_avatar'), null);
  const title = () => w.document.querySelector('.accbtn[data-acc="crown"]').title;
  w.lang('en'); w.pick(); assert.equal(title(), 'Crown');
  w.lang('de'); w.pick(); assert.equal(title(), 'Krone');
  const html = w.document.documentElement.classList;
  w.go('scr-lobby'); assert.equal(html.contains('im-raum'), true);
  w.go('scr-start'); assert.equal(html.contains('im-raum'), false);
});

test('a scene list that fails to load is tried again by itself', async t => {
  const w = app(t, `window.load = loadSceneList; window.count = () => sceneList.length;
    window.realTimeout = window.setTimeout; window.setTimeout = (f, ms) => window.realTimeout(f, Math.min(ms, 20));`, x => { x.calls = 0; });
  w.fetch = async () => { w.calls++; if (w.calls <= 4) throw new TypeError('offline'); return { ok: true, json: async () => [{ id: 'a', title: 'A', roles: [{ id: 1, name: 'X' }], lineCount: 1 }] }; };
  await w.load(true).catch(() => {});
  assert.equal(w.count(), 0);
  for (let i = 0; i < 40 && !w.count(); i++) await delay(20);
  assert.equal(w.count(), 1);
});

test('numbers and roles sent by other players never reach the page as HTML', t => {
  const w = app(t, ROOM + `window.setup = o => room(3, o); window.list = () => { renderPlayers(); return document.getElementById('player-list').innerHTML; };
    window.p1 = () => players[1]; window.cb = cbShowResult; window.duel = showDuelResult; window.mg = mgShowResult;`);
  w.setup();
  const evil = '<img src=x onerror=alert(1)>';
  w.say({ t: 'progress', done: evil, total: 1 }, 'p1');
  assert.equal(w.p1().done, 0); assert.equal(w.p1().total, 1);
  w.say({ t: 'progress', done: 3, total: 7 }, 'p1'); assert.match(w.list(), /3\/7 Lines/);
  w.p1().done = evil; w.p1().total = evil;                         // so käme es von einem manipulierten Host
  assert.doesNotMatch(w.list(), /<img src=.?x/);
  w.cb([['p1', evil]]); w.mg('rx', [['p1', evil]]); w.duel({ winner: 'a', aName: 'A', bName: 'B', tally: { a: evil, b: evil } });
  for (const id of ['cb-result', 'rx-result', 'duel-result']) assert.equal(w.document.querySelector('#' + id + ' img'), null, id);

  w.say({ t: 'pickRole', role: 2, drop: true }, 'p1'); assert.equal(w.p1().role, null);
  w.say({ t: 'pickRole', role: evil }, 'p1'); assert.equal(w.p1().role, null, 'unknown roles are refused');
  w.say({ t: 'pickRole', role: 2 }, 'p1'); assert.equal(w.p1().role, 2);
  w.setup({ mode: 'elimination' });
  w.say({ t: 'pickRole', role: 2, drop: true }, 'p1'); assert.equal(w.p1().role, 2, 'roles are fixed during a match');
});

test('switching the language keeps live texts and never disturbs a running recording', async t => {
  const w = app(t, ROOM + `window.setup = () => room(2); window.lang = setLang; window.lines = 0; renderLine = () => { window.lines++; }; window.rec = v => { recording = v; };`);
  await delay(5);                                      // Standardtexte sind gesetzt
  w.setup();
  const text = id => w.document.getElementById(id).textContent;
  const el = w.document.getElementById('rec-role');
  w.lang('en'); assert.equal(el.textContent, 'Your role');
  w.lang('de'); const de = el.textContent; assert.notEqual(de, 'Your role');
  el.textContent = '🎭 Du bist: Gojo';
  w.document.getElementById('btn-next-round').textContent = '🏁 Finale zeigen!';
  w.lang('en');
  assert.equal(text('rec-role'), '🎭 Du bist: Gojo'); assert.equal(text('btn-next-round'), '🏁 Finale zeigen!');
  el.textContent = 'Your role'; w.lang('de'); assert.equal(el.textContent, de, 'default texts follow again');
  w.go('scr-booth'); w.lines = 0;
  w.rec(true); w.lang('en'); assert.equal(w.lines, 0);
  w.rec(false); w.lang('de'); assert.equal(w.lines, 1);
});

test('two windows of the same browser: the host seat stays safe, and only one window keeps a guest seat', t => {
  const h = app(t, ROOM + `window.setup = () => room(2); window.ids = () => players.map(p => p.id).join(); window.addConn = c => conns.set(c.peer, c);`);
  h.setup();
  h.say({ t: 'hello', key: 'k-p0', name: 'Ich nochmal' }, 'zweites');      // Schlüssel des Hosts
  assert.equal(h.ids(), 'p0,p1'); assert.deepEqual([...h.toGuest].map(m => m.t), ['newKey']);
  const old = []; h.addConn({ peer: 'p1', open: true, send: m => old.push(m), close() {} });
  h.say({ t: 'hello', key: 'k-p1', name: 'Name1' }, 'neuesFenster');
  assert.equal(h.ids(), 'p0,neuesFenster');
  assert.deepEqual(old.filter(m => m.t === 'kicked').map(m => m.elsewhere), [true]);

  const g = app(t, ROOM + `window.setup = () => { room(2, { isHost: false, me: 'p1' }); window.before = myKey; }; window.key = () => myKey;`);
  g.setup(); g.go('scr-lobby');
  g.say({ t: 'newKey' });
  assert.notEqual(g.key(), g.before); assert.equal(g.sessionStorage.getItem('ss_key'), g.key());
  assert.equal(g.toHost.at(-1).t, 'hello'); assert.equal(g.toHost.at(-1).key, g.key());
  g.say({ t: 'kicked', elsewhere: true });
  assert.equal(g.screen_(), 'scr-start');
  assert.match(g.document.getElementById('start-status').textContent, /another window|anderen Fenster/);
});

test('achievements: realtime rounds count, and a second tab does not wipe the progress', async t => {
  const w = app(t, `scene = {title:'Eigenes Video',roles:[{id:1,name:'A'}],videoUrl:'test.mp4'};
    myId = 'guest'; players = [{id:'guest',role:1,extraRoles:[]}];
    ensureMic = async () => true; countdown = async () => {}; StudioReliability.waitMedia = async () => {}; playMedia = async () => {}; waitCanPlay = async () => {}; abgeben = () => {};
    takeRecorder = () => { const r = { state: 'inactive', start() { r.state = 'recording'; }, stop() { r.state = 'inactive'; r.onstop('TON'); } }; return r; };
    window.record = startRealtime; window.stats = () => achData.stats; window.KEY = ACH_KEY; window.take = achOnTake;`);
  await w.record(); w.document.getElementById('rec-video').onended();
  assert.equal(w.stats().rounds, 1); assert.equal(w.stats().takes, 1);
  const other = JSON.parse(w.localStorage.getItem(w.KEY)); other.stats.takes = 60; other.stats.rounds = 9;
  w.localStorage.setItem(w.KEY, JSON.stringify(other));       // der andere Tab speichert
  w.dispatchEvent(new w.StorageEvent('storage', { key: w.KEY, newValue: JSON.stringify(other) }));
  w.take();
  assert.equal(w.stats().takes, 61); assert.equal(w.stats().rounds, 9);
});

test('two players with the same name stay apart: room name, outtakes and seat', t => {
  const w = app(t, ROOM + `window.setup = () => { room(1); players[0].name = 'Max (Host)'; finalTracksData = []; }; window.names = () => players.map(p => p.name).join('|');
    window.drop = id => { players.find(p => p.id === id).offline = true; };
    window.give = (id, uids) => ingestOuttakesFromPlayer(id, 'Max', uids.map(uid => ({ lineIdx: 0, text: 'x', t: 0, end: 1, name: 'Max', uid, buf: new ArrayBuffer(9000) })));
    window.pool = () => outtakes.map(o => o.name + ':' + o.uid).join('|'); scheduleOuttakesPrecache = () => {};`);
  w.setup();
  w.say({ t: 'hello', key: 'k-a', name: 'Max' }, 'a');
  w.say({ t: 'hello', key: 'k-b', name: 'max' }, 'b');
  assert.match(w.names(), /^Max( \(Host\))?\|Max 2\|max 3$/);
  w.drop('a');
  w.say({ t: 'hello', key: 'k-a', name: 'Max' }, 'a-neu');                 // kommt wieder: gleicher Name wie vorher
  assert.match(w.names(), /\|Max 2\|max 3$/);
  w.give('a-neu', ['a1', 'a2']); w.give('b', ['b1']);
  assert.equal(w.pool(), 'Max 2:a1|Max 2:a2|max 3:b1');
  w.give('a-neu', ['a1', 'a2', 'a3']);
  assert.equal(w.pool(), 'max 3:b1|Max 2:a1|Max 2:a2|Max 2:a3');
});

test('a tie has several winners, and keys belong to the window in front', t => {
  const w = app(t, ROOM + `window.setup = () => { room(3); SFX.done = () => {}; }; window.result = r => showRateResult(r, null); window.fin = l => achOnFinal(l, null, null);
    window.stats = () => achData.stats; window.presses = 0;`);
  w.setup();
  w.result([{ id: 'p1', name: 'A', avg: 4.5, avgStars: 4.5, votes: 2 }, { id: 'p0', name: 'B', avg: 4.5, avgStars: 4.5, votes: 2 }, { id: 'p2', name: 'C', avg: 3, avgStars: 3, votes: 1 }]);
  const rows = [...w.document.querySelectorAll('#rate-result .ratename')].map(e => e.textContent.trim().split(' ')[0]);
  assert.deepEqual(rows, ['🏆', '🏆', '🥉']);
  assert.match(w.document.getElementById('rate-result').textContent, /1 (vote|Stimme)\b/);
  assert.equal(w.stats().bestVoice, 1);
  w.fin([{ id: 'p1', sum: 9 }, { id: 'p0', sum: 9 }]); assert.equal(w.stats().matchWins, 1);

  w.go('scr-booth');
  const rec = w.document.getElementById('btn-line-rec'); rec.disabled = false; rec.onclick = () => { w.presses++; };
  const space = () => w.document.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
  w.document.getElementById('patchnotes-btn').click(); space(); assert.equal(w.presses, 0);
  w.document.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(w.document.getElementById('patchnotes-overlay').style.display, 'none');
  w.document.querySelectorAll('.ss-modal').forEach(o => { o.style.display = 'none'; });   // Tutorial beim ersten Start
  space(); assert.equal(w.presses, 1);
});

// ── Premiere: Prüfungen zu den Funden dieses Berichts ─────────
const PREM = ROOM + `
  window.prem = (o = {}) => {
    room(2, o); getCtx(); audioCtx.suspend = () => { audioCtx.state = 'suspended'; return Promise.resolve(); };
    prepareFxTrims = async () => {}; processTake = async (c, b) => b; getLineOrigBuffer = async () => ({ duration: 1 }); waitCanPlayProgress = async () => {};
    window.starts = 0; window.films = 0; const ps = premStart; premStart = x => { window.starts++; return ps(x); }; playMix = async () => { window.films++; };
    countdown = async () => {};
  };
  window.data = () => [{ role: 1, items: [{ idx: 0, startAt: 0, buf: new ArrayBuffer(8) }] }];
  window.el = id => document.getElementById(id);`;

test('premiere: the start button disappears once the film was started', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem(); show('scr-playback'); players.forEach(p => { p.prem = true; }); mixItems = [{ role: 1 }]; myPremLocalReady = true;
    renderPremState(); window.before = el('btn-prem-start').style.display; el('btn-prem-start').click(); await 0; window.first = window.starts; renderPremState(); };
    window.again_ = () => { el('btn-prem-start').click(); handleHostCmd({ cmd: 'premGo' }, players[1]); };`);
  await w.go_(); assert.equal(w.before, ''); assert.equal(w.first, 1);
  assert.equal(w.document.getElementById('btn-prem-start').style.display, 'none', 'start button is gone');
  w.again_(); await delay(5); assert.equal(w.starts, 1, 'a second start command must not restart the film');
});

test('premiere: a new mix makes everybody "not loaded" again', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem(); show('scr-playback'); loadMix = async () => {}; players.forEach(p => { p.prem = true; }); publishMix(data()); };
    window.flags = () => players.map(p => !!p.prem);`);
  w.go_(); assert.deepEqual([...w.flags()], [false, false]);
  w.say({ t: 'premProg', pct: 100, ready: true }, 'p1'); assert.equal(w.flags()[1], true);
  w.say({ t: 'premProg', pct: 2, ready: false }, 'p1'); assert.equal(w.flags()[1], false, 'loading again');
});

test('premiere: a guest that is still loading waits instead of playing a half-loaded film', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem({ isHost: false, me: 'p1' }); show('scr-playback'); mixItems = [{ role: 1 }]; myPremLocalReady = false; el('play-video').src = 'x.mp4'; };
    window.pend = () => pendingPremGo;`);
  w.go_(); w.say({ t: 'premGo', skipCountdown: true }); await delay(5);
  assert.equal(w.starts, 0); assert.equal(w.pend(), true);
});

test('premiere: coming back while the rating is open does not play the film again', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem({ isHost: false, me: 'p1' }); window.cards = 0; showRateCard = () => { window.cards++; };
    handleMsg({ t: 'rejoined', phase: 'scr-playback', role: 2, forceRestore: true, scene, players, logicalHostKey, mix: data(), premiereLocked: true, ratingOpen: true, playerGains: {}, autoBal: false, lineMatch: {} }, null);
    handleMsg({ t: 'state', players: players.map(p => ({ ...p })), logicalHostKey, premiereLocked: true, premPaused: false }, null); };`);   // schickt der Raum-Besitzer direkt hinterher
  await w.go_(); await delay(60);
  assert.equal(w.cards, 1); assert.equal(w.films, 0, 'no film behind the rating');
});

test('premiere: coming back into the running film starts it once', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem({ isHost: false, me: 'p1' }); let paused = true; Object.defineProperty(el('play-video'), 'paused', { get: () => paused }); playMix = async () => { window.films++; paused = false; };
    handleMsg({ t: 'rejoined', phase: 'scr-playback', role: 2, forceRestore: true, scene, players, logicalHostKey, mix: data(), premiereLocked: true, ratingOpen: false, playerGains: {}, autoBal: false, lineMatch: {} }, null);
    handleMsg({ t: 'state', players: players.map(p => ({ ...p })), logicalHostKey, premiereLocked: true, premPaused: false }, null); };`);
  await w.go_(); await delay(60);
  assert.equal(w.films, 1);
});

test('premiere: original voices switched off by the host stay off (redo, reload, new round)', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem(); premOrigOn = false; premOrigMuted = new Set([3]); await loadMix(data()); };
    window.orig = () => ({ on: premOrigOn, muted: [...premOrigMuted] }); window.flags_ = rejoinPlaybackFlags;
    window.guest = async m => { prem({ isHost: false, me: 'p1' }); premOrigOn = true; premOrigMuted = new Set(); await loadMix(data(), m); };
    window.lobby = () => backToLobby(true);`);
  await w.go_(); assert.equal(w.orig().on, false, 'redo keeps the setting');
  const flags = JSON.parse(JSON.stringify(w.flags_()));
  w.lobby(); assert.equal(w.orig().on, true, 'next round starts fresh'); assert.equal(w.orig().muted.length, 0);
  await w.guest(flags); assert.equal(w.orig().on, false, 'a guest who reloads hears the same'); assert.deepEqual([...w.orig().muted], [3]);
});

test('premiere: auto-balance off puts the volume sliders back and never touches the overall volume of others', async t => {
  const w = app(t, PREM + `const buf = { duration: 1, sampleRate: 8000, numberOfChannels: 1, length: 8000, getChannelData: () => new Float32Array(8000).fill(0.1) };
    window.go_ = async on => { if (on) { prem(); mixItems = [{ role: 1, lineIdx: 0, startAt: 0, buffer: buf }]; Object.assign(premVol, { master: 0.4, voice: 1.4, video: 1 }); } await setPremAutoBalance(on); };
    window.vol = () => ({ ...premVol }); window.recv = m => applyPremAutoBalMsg(m); window.setVol = v => Object.assign(premVol, v);`);
  await w.go_(true); assert.notEqual(w.vol().voice, 1.4); const on = w.sent.filter(m => m.t === 'premAutoBal').pop();
  await w.go_(false); assert.deepEqual({ ...w.vol() }, { master: 0.4, voice: 1.4, video: 1 }); const off = w.sent.filter(m => m.t === 'premAutoBal').pop();
  w.setVol({ master: 0.7, voice: 0.9, video: 0.5 });
  w.recv(on); assert.equal(w.vol().master, 0.7, 'own overall volume stays'); w.recv(off); assert.deepEqual({ ...w.vol() }, { master: 0.7, voice: 0.9, video: 0.5 });
});

test('premiere: a pause during a replay does not mute the next round', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem(); show('scr-playback'); premiereLocked = true; premPauseAll(true); };
    window.lobby = () => backToLobby(true); window.fin = () => show('scr-final'); window.state_ = () => ({ paused: premPaused, ctx: audioCtx.state });`);
  w.go_(); assert.deepEqual({ ...w.state_() }, { paused: true, ctx: 'suspended' });
  w.lobby(); await delay(5); assert.deepEqual({ ...w.state_() }, { paused: false, ctx: 'running' });
  w.go_(); w.fin(); await delay(5); assert.deepEqual({ ...w.state_() }, { paused: false, ctx: 'running' }, 'finale has sound');
});

test('premiere: volume buttons of the players work with the keyboard', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem(); show('scr-playback'); mixItems = [{ role: 1, buffer: {} }]; bindPremPlayerVolClicks(); renderPremPlayerVolPanel(); };
    window.gain = () => premPlayerGains['1'];`);
  w.go_(); const plus = w.document.querySelector('.ppv-btn[data-delta="+"]'); assert.ok(plus);
  plus.click(); assert.equal(w.gain(), 1.1);
});

test('premiere: subtitles count down, switch the language and do not survive a scene without lines', async t => {
  const w = app(t, PREM + `window.go_ = lines => { prem(); scene.lines = lines; let t = 0; const v = el('play-video'); Object.defineProperty(v, 'currentTime', { get: () => t, set: x => { t = x; }, configurable: true }); attachPrompter(v, el('play-prompter'), null); };
    window.tick = x => { el('play-video').currentTime = x; if (el('play-video').ontimeupdate) el('play-video').ontimeupdate(); return el('play-prompter').textContent; };`);
  w.go_([{ t: 10, end: 12, chars: [1], who: 'A', text: 'Hallo' }]);
  const a = w.tick(0), b = w.tick(7); assert.ok(a.includes('10s'), a); assert.ok(b.includes('3s'), b);
  w.go_([]); assert.equal(w.tick(11), '', 'old subtitles are gone');
});

test('premiere: a take that cannot be decoded is still mentioned when loading is done', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem(); audioCtx.decodeAudioData = async () => { throw new Error('broken'); }; await loadMix(data()); };`);
  await w.go_(); assert.match(w.document.getElementById('play-status').textContent, /couldn’t load|konnten nicht/);
});

test('premiere: an aborted background cut hides its progress bar', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem(); el('dl-progress').style.display = ''; invalidatePremCache(); };`);
  w.go_(); assert.equal(w.document.getElementById('dl-progress').style.display, 'none');
});

test('iPhone: volume sliders, sounds and the rhythm game work although media elements ignore "volume"', async t => {
  const w = app(t, ROOM + `window.setup = () => { room(1); musicVol = 0.35; updateLobbyMusic(); };
    window.music = () => lobbyGain.gain.value; window.booth = v => setVolume(document.getElementById('booth-video'), v);
    window.sfx = () => SFX.applause(0.5); window.fade = a => SFX.fadeStop(a, 40); window.game = bgStart; window.slide = v => { musicVol = v; applyMusicVol(); }; bgDraw = () => {};`, w => {
    Object.defineProperty(w.HTMLMediaElement.prototype, 'volume', { get: () => 1, set() {}, configurable: true });   // so verhält sich iOS
    w.gains = []; w.sources = []; w.loads = [];
    const node = () => ({ connect() {}, disconnect() {} });
    Object.assign(w.AudioContext.prototype, {
      state: 'running', createGain() { const g = { ...node(), gain: { value: 1 } }; w.gains.push(g); return g; },
      createMediaElementSource: node, createAnalyser: () => ({ ...node(), frequencyBinCount: 32, getByteFrequencyData() {} }),
      createBufferSource() { const s = { ...node(), started: 0, stopped: 0, start() { s.started++; }, stop() { s.stopped++; } }; w.sources.push(s); return s; },
    });
    const fetch = w.fetch;
    w.fetch = async url => String(url).startsWith('sfx/') ? { ok: true, arrayBuffer: async () => new ArrayBuffer(8) } : String(url).startsWith('beatchart') ? { ok: true, json: async () => ({ notes: [], duration: 60 }) } : fetch(url);
    w.HTMLMediaElement.prototype.load = function () { w.loads.push(this.id || this.src.split('/').pop()); };
  });
  w.setup(); assert.equal(w.music(), 0.35);
  w.slide(0.1); assert.equal(w.music(), 0.1);
  w.booth(0.55); const g = w.gains.at(-1); assert.equal(g.gain.value, 0.55);
  w.booth(0.2); assert.equal(g.gain.value, 0.2, 'one control per player');
  const a = w.sfx(); await delay(10);
  assert.equal(w.sources.at(-1).started, 1); assert.equal(w.gains.at(-1).gain.value, 0.5);
  w.fade(a); for (let i = 0; i < 100 && !w.sources.at(-1).stopped; i++) await delay(20);
  assert.equal(w.sources.at(-1).stopped, 1);
  w.document.body.click(); assert.ok(w.loads.includes('play-video'), 'first tap unlocks the players');
  w.loads.length = 0; const p = w.game(); assert.deepEqual([...w.loads], ['beatgame.mp3'], 'song is unlocked inside the click'); await p;
});

test('profile pictures: search forgives umlauts and short names, initials survive emojis, a removed accessory stays off', async t => {
  const w = app(t, ROOM + `window.setup = () => room(2); window.open_ = () => { renderAvatarPicker(); show('scr-avatar'); }; window.ini = n => avatarHTML({ name: n }).replace(/<[^>]*>/g, '');
    window.acc = () => players[1].accessory; window.put = a => { players[1].accessory = a; }; window.clean = cleanName; window.own = ownName;`);
  w.setup(); w.open_();
  const input = w.document.getElementById('avatar-search');
  const hits = async q => { input.value = q; input.oninput(); await delay(140); return w.document.querySelectorAll('#avatar-list .avatarbtn').length; };
  for (const q of ['cafe', 'thaddaeus', 'thaddäus', 'jjk', 'spider', 'freunde', 'friends']) assert.ok(await hits(q) > 0, q);
  assert.equal(await hits('gibtsnicht'), 0);
  assert.equal(w.ini('😎Max'), '😎'); assert.equal(w.ini('ömer'), 'Ö'); assert.equal(w.ini(''), '?');
  assert.equal(w.clean('x'.repeat(23) + '😎'), 'x'.repeat(23));
  w.document.getElementById('in-name').value = 'Kenny'; assert.equal(w.own(), 'Kenny');
  w.put('crown'); w.say({ t: 'hello', key: 'k-p1', name: 'Name1', accessory: null }, 'neu');
  assert.equal(w.acc(), null);
});

test('premiere: a new mix does not cut off the countdown of somebody who is redoing a line', async t => {
  const w = app(t, PREM + `window.go_ = async redo => { const c = countdown; prem(); countdown = c; redoMode = redo; show(redo === null ? 'scr-playback' : 'scr-booth'); window.done = false; countdown({ wipe: false }).then(() => { window.done = true; }); await loadMix(data()); };`);
  await w.go_(0); await delay(5); assert.equal(w.done, false, 'countdown in the booth keeps running');
  await w.go_(null); await delay(5); assert.equal(w.done, true, 'a start of the old mix is stopped');
});

test('premiere: the host role takes the player volumes and auto-balance along', async t => {
  const w = app(t, PREM + `window.go_ = me => { prem({ isHost: me === 'p0', me }); logicalHostKey = 'k-p1'; show('scr-playback'); mixItems = [{ role: 1, buffer: {} }]; renderPremPlayerVolPanel(); updatePremAutoBalBtn(); };
    window.ui = () => ({ panel: el('prem-player-vol').style.display, auto: el('btn-prem-autobal').style.display }); window.gain = () => premPlayerGains['1'];`);
  w.go_('p0'); assert.deepEqual({ ...w.ui() }, { panel: 'none', auto: 'none' }, 'the former host is a player now');
  w.go_('p1'); assert.deepEqual({ ...w.ui() }, { panel: '', auto: '' });
  w.document.querySelector('.ppv-btn[data-delta="+"]').click();
  const cmd = w.toHost.find(m => m.cmd === 'premPlayerVol'); assert.equal(cmd.gain, 1.1);
  w.go_('p0'); w.say(cmd, 'p1'); assert.equal(w.gain(), 1.1); assert.equal(w.sent.filter(m => m.t === 'premPlayerVol').pop().gains['1'], 1.1);
});

// ── Warte-Arena ───────────────────────────────────────────────
const ARENA = ROOM + `
  window.arena = (n = 3) => { room(n); show('scr-wait'); let now = 1e6; performance.now = () => now; window.tick = ms => { now += ms; };
    window.timers = []; setTimeout = (fn, ms) => { timers.push({ fn, at: now + (ms || 0) }); return timers.length; }; clearTimeout = id => { if (timers[id - 1]) timers[id - 1].fn = null; };
    window.run = ms => { const end = now + ms; for (;;) { const t = timers.filter(x => x.fn && x.at <= end).sort((a, b) => a.at - b.at)[0]; if (!t) break; now = Math.max(now, t.at); const f = t.fn; t.fn = null; f(); } now = end; };
    window.rnd = Math.random; Math.random = () => 0; };
  window.wins = () => Object.fromEntries(players.map(p => [p.name, mgWins[p.id] || 0])); window.text = id => document.getElementById(id).textContent;
  window.vis = id => document.getElementById(id).style.display !== 'none'; window.start = g => document.getElementById('btn-' + g + '-start').click();`;

test('arena: values count only while the round is open, ties and lonely players win nothing', async t => {
  const w = app(t, ARENA); await delay(20); w.arena(3); w.start('cb');
  for (const p of ['p1', 'p2']) w.say({ t: 'mg', k: 'in', game: 'cb' }, p);
  w.tick(10000);
  w.say({ t: 'cb', a: { k: 'score', n: 80 } }, 'p1'); w.say({ t: 'cb', a: { k: 'score', n: 70 } }, 'p2'); w.run(1600);
  assert.match(w.text('cb-result'), /🏆 Name1.*80/); assert.deepEqual({ ...w.wins() }, { Name0: 0, Name1: 1, Name2: 0 });
  w.say({ t: 'cb', a: { k: 'score', n: 99 } }, 'p2'); w.run(5000);
  assert.match(w.text('cb-result'), /🏆 Name1/, 'a late report does not start its own ranking'); assert.equal(w.wins().Name2, 0);
  w.start('cb'); w.tick(10000); for (const p of ['p1', 'p2']) w.say({ t: 'cb', a: { k: 'score', n: 50 } }, p); w.run(3000);
  assert.equal(w.wins().Name1, 1, 'a tie is no win'); assert.equal((w.text('cb-result').match(/🏆/g) || []).length, 2);
  w.start('cb'); w.start('cb'); assert.equal(w.sent.filter(m => m.t === 'cbGo').length, 3, 'a double click starts one round');
});

test('arena: typing accepts slow typers, curly apostrophes and missing umlauts; the result frees everybody', async t => {
  const w = app(t, ARENA + `window.plain = tpPlain;`); await delay(20); w.arena(3); w.start('tp');
  for (const p of ['p1', 'p2']) w.say({ t: 'mg', k: 'in', game: 'tp' }, p);
  assert.equal(w.vis('tp-area'), true);
  w.tick(14200); w.say({ t: 'mg', k: 'tpScore', ms: 14200 }, 'p1'); w.tick(1000); w.say({ t: 'mg', k: 'tpScore', ms: 15200 }, 'p2');
  assert.equal(w.text('tp-result'), '', 'the host is still typing');
  w.run(15100); assert.match(w.text('tp-result'), /🏆 Name1.*14\.20s.*🥈 Name2.*15\.20s/); assert.equal(w.wins().Name1, 1);
  w.run(1); assert.equal(w.vis('tp-area'), false); assert.equal(w.vis('btn-tp-start'), true);
  assert.equal(w.plain('Headphones on  let’s go '), w.plain("headphones on let's go"));
  for (const x of ['läuft heiß', 'laeuft heiss', 'lauft heiss']) assert.equal(w.plain(x), w.plain('läuft heiß'), x);
});

test('arena: an early click waits for the others, results come at once when everybody is done', async t => {
  const w = app(t, ARENA); await delay(20); w.arena(3); w.start('rx');
  for (const p of ['p1', 'p2']) w.say({ t: 'mg', k: 'in', game: 'rx' }, p);
  w.document.getElementById('rx-pad').click(); assert.doesNotMatch(w.text('rx-pad'), /TOO EARLY|ZU FRÜH/, 'the second click of a double click does not count');
  w.tick(600); w.say({ t: 'mg', k: 'rxScore', ms: 9999 }, 'p1'); w.run(1000); assert.equal(w.text('rx-result'), '');
  w.run(300); w.document.getElementById('rx-pad').click(); w.say({ t: 'mg', k: 'rxScore', ms: 250 }, 'p2'); w.run(600);
  assert.match(w.text('rx-result'), /Name2.*250 ms/); assert.match(w.text('rx-result'), /• Name1/); w.run(700); assert.equal(w.vis('btn-rx-start'), true);
});

test('arena: whoever is recording is left alone, a new round frees all seats, leaving stops everything', async t => {
  const w = app(t, ARENA + `window.seat = () => { ttt.p = ['p1', 'p2']; rps = newRPS(['p1', 'p2']); dice = newDice(['p1', 'p2']); }; window.seats = () => [ttt.p, rps.p, dice.p].map(x => x.length); window.nr = () => backToLobby(true); window.bye_ = resetArena; window.act = () => cbActive;`); await delay(20);
  w.arena(3); w.go('scr-booth'); w.start('cb'); assert.equal(w.act(), false); w.start('rx'); assert.equal(w.vis('rx-pad'), false); w.start('tp'); assert.equal(w.vis('tp-area'), false);
  w.seat(); w.nr(); assert.deepEqual([...w.seats()], [0, 0, 0]);
  w.go('scr-wait'); w.run(70000); w.start('cb'); assert.equal(w.act(), true); w.bye_(); assert.equal(w.act(), false); assert.equal(w.vis('btn-cb-start'), true);
  w.run(20000); assert.equal(w.text('cb-result'), '');
});

test('arena: two overlapping thumbs count, a held key does not', async t => {
  const w = app(t, ARENA + `window.clicks = () => cbClicks;`); await delay(20); w.arena(2); w.start('cb');
  const b = w.document.getElementById('cb-btn'), ev = (type, o = {}) => { const e = new w.MouseEvent(type, { bubbles: true, cancelable: true, ...o }); b.dispatchEvent(e); return e; };
  ev('pointerdown'); ev('pointerdown'); ev('click', { detail: 1 }); assert.equal(w.clicks(), 2);
  ev('click', { detail: 0 }); assert.equal(w.clicks(), 3, 'keyboard');
  const e = new w.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }); b.dispatchEvent(e); assert.equal(e.defaultPrevented, true);
});

test('keys keep working after using a slider, on other keyboard layouts and after switching windows', async t => {
  const w = app(t, ROOM + `window.setup = () => { room(1); show('scr-lobby'); BG.running = true; window.hits = []; bgHitAttempt = l => window.hits.push(l); bgRelease = () => {}; };
    window.rec = () => { BG.running = false; show('scr-booth'); const b = document.getElementById('btn-line-rec'); b.disabled = false; window.recs = 0; b.onclick = () => window.recs++; };
    window.music_ = () => { musicOn = true; window.plays = 0; lobbyAudio.play = async () => { window.plays++; }; BG.running = true; show('scr-lobby'); return window.plays; };`);
  w.setup(); const key = (type, o, el = w.document.body) => el.dispatchEvent(new w.KeyboardEvent(type, { bubbles: true, cancelable: true, ...o }));
  const slider = w.document.getElementById('bg-vol'); slider.focus();
  key('keydown', { key: 'f', code: 'KeyF' }, slider); assert.deepEqual([...w.hits], [0]);
  w.dispatchEvent(new w.Event('blur')); key('keydown', { key: 'f', code: 'KeyF' }); assert.deepEqual([...w.hits], [0, 0], 'released by switching windows');
  key('keyup', { key: 'о', code: 'KeyJ' }); key('keydown', { key: 'о', code: 'KeyJ' }); assert.deepEqual([...w.hits], [0, 0, 1], 'cyrillic layout');
  w.rec(); key('keydown', { key: ' ', code: 'Space' }, w.document.getElementById('booth-gate')); assert.equal(w.recs, 1);
  assert.equal(w.music_(), 0, 'lobby music stays off during the rhythm game');
});

// ── Outtakes ──────────────────────────────────────────────────
const CLIPS = ROOM + `window.clip = (i, name = 'Name' + i, uid = 'u' + i) => ({ lineIdx: i, text: 'x', t: i, end: i + 1, name, uid, buf: new ArrayBuffer(5000) });
  window.names = () => outtakes.map(o => o.name).join(); scheduleOuttakesPrecache = () => {};`;

test('outtakes: the pool travels clip by clip, lets other messages pass and stops when the show is over', async t => {
  const h = app(t, CLIPS + `window.setup = () => { room(2); finalTracksData = []; showId = 'S1';
      window.conn = { open: true, bufferSize: 0, dataChannel: { bufferedAmount: 0 }, got: [], send(m) { this.got.push(m); this.dataChannel.bufferedAmount = window.full ? 1e6 : 0; } };
      conns.set('p1', conn); outtakes = [clip(0), clip(1), clip(2)]; outtakesPoolToAll(); };
    window.end_ = () => { finalTracksData = null; clearShow(); }; window.again_ = () => { finalTracksData = []; conn.got.length = 0; sendOuttakesPoolTo(conn, 3); const same = conn.got.length; sendOuttakesPoolTo(conn, 1); return [same, conn.got.length]; };
    window.empty_ = () => { outtakes = []; outtakesPoolToAll(); };`);
  h.full = true; h.setup();
  assert.equal(h.conn.got.length, 1, 'waits while the line is busy');
  h.conn.dataChannel.bufferedAmount = 0; await delay(80); assert.equal(h.conn.got.length, 2);
  h.end_(); h.conn.dataChannel.bufferedAmount = 0; await delay(80); assert.equal(h.conn.got.length, 2, 'nothing of the old round follows');
  h.full = false; assert.deepEqual([...h.again_()], [0, 3], 'after a reconnect only when clips are missing');
  h.empty_(); assert.equal(h.sent.find(m => m.t === 'outtakesPool').items.length, 0);

  const g = app(t, CLIPS + `window.setup = () => room(2, { isHost: false, me: 'p1' });`);
  g.setup(); const part = (id, i, n) => g.say({ t: 'outtakesPool', id, i, n, items: [g.clip(i, id + i, id + i)] });
  part('a', 0, 3); part('a', 1, 3); assert.equal(g.names(), '', 'half a pool is not shown');
  part('b', 0, 2); part('a', 2, 3); assert.equal(g.names(), ''); part('b', 1, 2); assert.equal(g.names(), 'b0,b1');
  g.say({ t: 'outtakesPool', items: [] }); assert.equal(g.names(), '');
});

test('outtakes: a correction replaces only the own clips, a failed new take leaves the kept one alone', async t => {
  const w = app(t, CLIPS + `window.setup = () => { room(3); finalTracksData = []; showId = 'S1'; outtakes = [clip(0), clip(1), clip(2)]; };
    window.fix = () => ingestOuttakesFromPlayer('p1', 'Name2', [clip(5, 'Name2', 'neu')]);
    window.early = () => { finalTracksData = null; outtakes = [clip(0)]; ingestOuttakesFromPlayer('p1', 'Name1', [clip(1)]); return [names(), collectedOuttakes.get('p1').length]; };
    window.take = async (old, neu) => { outtakes = []; takes = { 0: new ArrayBuffer(old) }; await onLineRecorded(new ArrayBuffer(neu), { idx: 0, t: 0, end: 1, chars: [1], text: 'Hallo' }, { aborted: false }); return [outtakes.length, takes[0].byteLength]; };`);
  w.setup(); w.fix(); assert.equal(w.names(), 'Name0,Name2,Name1', 'the sender’s own name counts, not the one in the message');
  assert.deepEqual([...w.early()], ['Name0', 1], 'during the round the pool of the host stays his own');
  assert.deepEqual([...await w.take(5000, 10)], [0, 5000]); assert.deepEqual([...await w.take(5000, 6000)], [1, 6000]);
});

test('outtakes: the reel stops for the finale, the lobby, a new round and a replay', async t => {
  const w = app(t, CLIPS + `window.go2 = async (where, quiet) => { room(3); show('scr-playback'); outtakesPlaying = true; outtakesQuietJob = !!quiet; outtakeAbort = false; window.skipped = 0;
      outtakesSkipNow = () => window.skipped++; document.getElementById('outtakes-overlay').classList.add('show');
      if (where === 'lobby') backToLobby(true); if (where === 'new') resetForNewRound(); if (where === 'final') showFinal([{ name: 'Name0', points: 3, id: 'p0' }], 1);
      if (where === 'replay') { playMixInternal({}, ++premSyncGen).catch(() => {}); await 0; }
      const r = [outtakeAbort, document.getElementById('outtakes-overlay').classList.contains('show'), window.skipped]; outtakesPlaying = false; premSyncGen++; stopFinalShow(); return r; };`);
  for (const where of ['lobby', 'new', 'final', 'replay']) assert.deepEqual([...await w.go2(where)], [true, false, 1], where);
});

// ── Premiere: Laden, Wiederkommen, Pause ─────────
test('premiere: one device that cannot load does not keep the others from starting for good', async t => {
  const w = app(t, PREM + `window.go_ = async me => { prem({ isHost: me === 'p0', me }); show('scr-playback'); if (me !== 'p0') waitCanPlayProgress = async () => { throw new Error('no video'); }; await loadMix(data()); };
    window.after = ms => { const now = Date.now; Date.now = () => now() + ms; renderPremState(); Date.now = now; return el('btn-prem-start').disabled; };
    window.retry = () => !!el('play-status').querySelector('button'); window.pend = () => pendingPremGo; window.replays = () => window.films;`);
  await w.go_('p0'); assert.equal(w.after(0), true, 'waits for the guest'); assert.equal(w.after(30000), true); assert.equal(w.after(46000), false, 'the host may start without waiting');
  const g = app(t, PREM + `window.go_ = async () => { prem({ isHost: false, me: 'p1' }); show('scr-playback'); waitCanPlayProgress = async () => { throw new Error('no video'); }; await loadMix(data()); };
    window.retry = () => !!el('play-status').querySelector('button'); window.pend = () => pendingPremGo;`);
  await g.go_(); assert.equal(g.retry(), true);
  g.say({ t: 'premGo', skipCountdown: false, run: 'a' }); assert.equal(g.retry(), true, 'the retry button stays'); assert.equal(g.pend(), true);
  g.say({ t: 'premReplay' }); assert.equal(g.films, 0, 'no film without voices');
});

test('coming back after a longer absence: takes of the previous scene do not end up in the new round, and the new lines get recorded', async t => {
  const g = app(t, ROOM + `window.go_ = phase => { room(2, { isHost: false, me: 'p1' }); scene = Object.assign(JSON.parse(JSON.stringify(scene)), { id: 'A', title: 'A' }); show(phase); myLines = [{ t: 1, end: 2, idx: 0, chars: [1] }];
      window.booths = 0; queueOrStartBooth = () => { window.booths++; };
      if (phase === 'scr-wait') abgeben({ t: 'tracks', role: 2, items: [{ idx: 0, startAt: 1, buf: new ArrayBuffer(8) }] }); nachreichen(); };
    window.back = id => handleMsg({ t: 'rejoined', phase: 'scr-booth', role: 1, forceRestore: true, takesDone: false, scene: Object.assign(JSON.parse(JSON.stringify(scene)), { id, title: id }), players, logicalHostKey }, null);`);
  g.go_('scr-wait'); const again = g.toHost.filter(m => m.t === 'tracks' && m.resend); assert.equal(again.length, 1);
  g.back('A'); assert.equal(g.booths, 0, 'same scene: the takes are already in');
  g.back('B'); assert.equal(g.booths, 1, 'new scene: into the booth');
  const l = app(t, ROOM + `window.go_ = id => { room(2, { isHost: false, me: 'p1' }); scene = Object.assign(JSON.parse(JSON.stringify(scene)), { id: 'A', title: 'A' }); show('scr-booth'); myLines = [{ t: 1, end: 2, idx: 0, chars: [1] }]; myVideoReady = true; seedLocalPlayer(1); aufnahmeRollen = myRoles().join(); window.booths = 0; queueOrStartBooth = () => { window.booths++; };
      handleMsg({ t: 'rejoined', phase: 'scr-booth', role: 1, forceRestore: true, scene: Object.assign(JSON.parse(JSON.stringify(scene)), { id, title: id }), players, logicalHostKey }, null); return window.booths; };`);
  assert.equal(l.go_('A'), 0, 'same scene: keep going'); assert.equal(l.go_('B'), 1, 'new scene: new lines');
  const h = app(t, ROOM + `window.go_ = id => { room(2); scene = Object.assign(JSON.parse(JSON.stringify(scene)), { id, title: id }); show('scr-booth'); collected.clear(); finalTracksData = null; maybeFinishTracks = () => {}; }; window.has = () => collected.has(2);`);
  const m = JSON.parse(JSON.stringify(again[0])); m.items[0].buf = new ArrayBuffer(8);
  h.go_('B'); h.say(m, 'p1'); assert.equal(h.has(), false, 'takes of scene A are not used in scene B');
  h.go_('A'); h.say(m, 'p1'); assert.equal(h.has(), true, 'after a short drop they still arrive');
});

test('premiere: the percentage of the video save is visible together with its bar', t => {
  const w = app(t, `window.seen = on => { const b = document.getElementById('dl-progress'); b.style.display = on ? '' : 'none'; return getComputedStyle(document.getElementById('dl-progress-label')).display !== 'none'; };`);
  assert.equal(w.seen(true), true); assert.equal(w.seen(false), false);
});

test('premiere: open microphone settings close when the film starts', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem({ isHost: false, me: 'p1' }); show('scr-playback'); await loadMix(data()); el('btn-mic-settings').click(); window.before = document.querySelector('.screen.active').id;
    handleMsg({ t: 'premGo', run: 'r1', skipCountdown: false }, null); };`);
  await w.go_(); await delay(20);
  assert.equal(w.before, 'scr-mic'); assert.equal(w.screen_(), 'scr-playback'); assert.equal(w.films, 1);
});

test('premiere: pause and resume of the host do not start a film again that is already over here', async t => {
  const w = app(t, ROOM + `window.el = id => document.getElementById(id);
    window.film = () => { const v = el('play-video'); let ct = 0, paused = true; Object.defineProperty(v, 'currentTime', { get: () => ct, set: x => { ct = x; } }); Object.defineProperty(v, 'paused', { get: () => paused }); v.play = async () => { paused = false; }; v.pause = () => { paused = true; }; window.v_ = v;
      room(2, { isHost: false, me: 'p1' }); show('scr-playback'); premiereLocked = true; mixItems = [{ role: 1 }]; myPremLocalReady = true; playMixInternal = async () => { await v.play(); }; };
    window.start_ = () => playMix(false); window.over = () => { premFilmLaeuft = false; window.v_.pause(); window.v_.currentTime = 70; };`);
  w.film(); await w.start_();
  w.say({ t: 'premPause', tVideo: 5 }); assert.equal(w.v_.paused, true, 'a running film stops'); assert.equal(w.v_.currentTime, 5);
  w.say({ t: 'premResume', tVideo: 5 }); await delay(10); assert.equal(w.v_.paused, false, 'and goes on');
  w.over(); w.say({ t: 'premPause', tVideo: 66 }); w.say({ t: 'premResume', tVideo: 66 }); await delay(10);
  assert.equal(w.v_.paused, true, 'no film behind the rating card'); assert.equal(w.v_.currentTime, 70);
});

test('premiere: after a short drop the volumes and original voices are the same as for everybody else', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem({ isHost: false, me: 'p1' }); show('scr-playback'); showId = 'S1'; mixItems = [{ role: 1 }]; myPremLocalReady = true; premiereLocked = true;
    handleMsg({ t: 'rejoined', phase: 'scr-playback', role: 2, forceRestore: true, sameShow: true, showId: 'S1', scene: { ...scene }, players, logicalHostKey, premiereLocked: true, ratingOpen: false, playerGains: { 1: 1.6 }, autoBal: true, lineMatch: {}, vol: { voice: 1, video: 0.7 }, origOn: false, origMuted: [3], premPaused: false }, null); };
    window.st = () => ({ gain: playerGainFor(1), origOn: premOrigOn, muted: [...premOrigMuted], video: premVol.video, auto: premAutoBalance });`);
  w.go_(); assert.deepEqual(JSON.parse(JSON.stringify(w.st())), { gain: 1.6, origOn: false, muted: [3], video: 0.7, auto: true });
});

test('premiere: the retry button survives pause and resume of the host', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem({ isHost: false, me: 'p1' }); let broken = true; waitCanPlayProgress = async () => { if (broken) throw new Error('x'); }; window.heal = () => { broken = false; };
    handleMsg({ t: 'rejoined', phase: 'scr-playback', role: 2, forceRestore: true, scene: { ...scene }, players, logicalHostKey, mix: data(), premiereLocked: true, ratingOpen: false, playerGains: {}, autoBal: false, lineMatch: {}, premPaused: true }, null); };
    window.retry = () => el('play-status').querySelector('button'); window.wish = () => premPauseWish;`);
  await w.go_(); await delay(20); assert.ok(w.retry(), 'loading failed');
  w.say({ t: 'premResume', tVideo: 12 }); assert.ok(w.retry(), 'still there after resume');
  w.say({ t: 'premPause', tVideo: 14 }); assert.ok(w.retry(), 'still there after pause'); w.say({ t: 'premResume', tVideo: 14 });
  w.heal(); w.retry().click(); await delay(20); assert.equal(w.films, 1, 'the film starts'); assert.equal(w.wish(), null, 'and is not paused by the old state');
});

test('premiere: cancel on the continue panel really ends the film on this device', async t => {
  const w = app(t, PREM + `window.go_ = () => { prem({ isHost: false, me: 'p1' }); show('scr-playback'); const gen = premSyncGen; window.alive_ = () => gen === premSyncGen; offerPremContinue(el('play-video'), window.alive_); };`);
  w.go_(); await delay(5); const b = w.document.querySelectorAll('.media-tap-overlay button'); assert.equal(b.length, 2); b[1].click(); await delay(5);
  assert.equal(w.alive_(), false, 'otherwise the panel comes back at once'); assert.ok(w.document.querySelector('#play-status button'), 'retry is offered');
});

test('premiere: retry after coming back during a pause does not bring the old pause back', async t => {
  const w = app(t, PREM + `window.go_ = async () => { prem({ isHost: false, me: 'p1' }); let broken = true; waitCanPlayProgress = async () => { if (broken) throw new Error('x'); }; window.heal = () => { broken = false; };
    handleMsg({ t: 'rejoined', phase: 'scr-playback', role: 2, forceRestore: true, scene: { ...scene }, players, logicalHostKey, mix: data(), premiereLocked: true, ratingOpen: false, playerGains: {}, autoBal: false, lineMatch: {}, premPaused: true }, null);
    handleMsg({ t: 'state', players: players.map(p => ({ ...p })), logicalHostKey, premiereLocked: true, premPaused: true }, null); };
    window.retry = () => document.querySelector('#play-status button'); window.wish = () => premPauseWish; const pa = premPauseAll; premPauseAll = (...a) => { window.pausen = (window.pausen || 0) + 1; return pa(...a); };`);
  await w.go_(); await delay(20); assert.ok(w.retry(), 'loading failed');
  w.say({ t: 'premResume', tVideo: 12 }); assert.ok(w.retry());
  w.heal(); w.retry().click(); await delay(20); assert.equal(w.films, 1, 'the film starts'); assert.equal(w.pausen, undefined, 'and is not stopped by the pause that is over');
});

test('premiere: when the acting host drops out of a paused film, the room owner can resume; the old host loses the buttons', async t => {
  const FILM = `window.film_ = async o => { const pm = playMix; prem(o); playMix = pm; logicalHostKey = 'k-p1'; window.playing = false; const v = el('play-video'); Object.defineProperty(v, 'paused', { get: () => !window.playing }); Object.defineProperty(v, 'ended', { value: false }); v.play = async () => { window.playing = true; }; v.pause = () => { window.playing = false; };
      publishMix(data()); await new Promise(r => setTimeout(r, 20)); premiereLocked = true; playMixInternal = async () => { window.playing = true; }; await playMix(false); updatePremPauseBtn(); };
    window.btn = () => el('btn-prem-pause').style.display !== 'none'; window.vol = () => el('prem-player-vol').style.display !== 'none' && el('prem-player-vol-list').childElementCount;`;
  const h = app(t, PREM + FILM + `window.halt = () => handleHostCmd({ t: 'hostCmd', cmd: 'premPause' }, 'p1'); window.zurueck = () => reclaimLogicalHost(); window.paused_ = () => premPaused;`);
  await h.film_(); assert.equal(h.btn(), false, 'somebody else is the host'); await h.halt(); assert.equal(h.paused_(), true);
  h.zurueck(); assert.equal(h.btn(), true, 'the owner gets the button'); assert.ok(h.vol(), 'and the volumes');
  h.el('btn-prem-pause').click(); await delay(5); assert.equal(h.paused_(), false, 'the film goes on');
  const g = app(t, PREM + FILM + `window.back = () => handleMsg({ t: 'rejoined', phase: 'scr-playback', role: 2, sameShow: true, showId, scene: { ...scene }, players: players.map(p => ({ ...p })), logicalHostKey: 'k-p0' }, null);`);
  await g.film_({ isHost: false, me: 'p1' }); assert.equal(g.btn(), true); g.back(); assert.equal(g.btn(), false, 'no dead pause button'); assert.ok(!g.vol(), 'no dead volume buttons');
});

test('premiere: a background save shows no pause button and is not stopped by the host pausing', async t => {
  const FILM = `window.film_ = async (o, opts) => { room(2, o); getCtx(); show('scr-playback'); premiereLocked = true; mixItems = [{ role: 1 }]; myPremLocalReady = true; Object.defineProperty(document.getElementById('play-video'), 'ended', { value: false });
      playMixInternal = async o => { premLeise = !!(o && o.quiet); updatePremPauseBtn(); }; await playMix(opts); }; window.btn = () => document.getElementById('btn-prem-pause').style.display !== 'none'; window.paused_ = () => premPaused;`;
  const h = app(t, ROOM + FILM); await h.film_({}, false); assert.equal(h.btn(), true, 'film: the host can pause');
  await h.film_({}, { save: true, quiet: true }); assert.equal(h.btn(), false, 'nobody is watching');
  const g = app(t, ROOM + FILM); await g.film_({ isHost: false, me: 'p1' }, { save: true, quiet: true });
  g.say({ t: 'premPause', tVideo: 3 }); assert.equal(g.paused_(), false, 'the save goes on');
});

test('premiere: the player who taps "Play again" as acting host does not get their own replay back', t => {
  const h = app(t, ROOM + `window.go_ = () => { room(3); logicalHostKey = 'k-p1'; getCtx(); show('scr-playback'); premiereLocked = true; mixItems = [{ role: 1 }]; myPremLocalReady = true; window.films = 0; playMix = async () => { window.films++; };
      window.got = []; for (const id of ['p1', 'p2']) conns.set(id, { open: true, peer: id, send: m => window.got.push(id + ':' + m.t) }); handleMsg({ t: 'hostCmd', cmd: 'premReplay' }, conns.get('p1')); };`);
  h.go_(); assert.equal(h.films, 1, 'the owner plays it'); assert.deepEqual([...h.got].filter(x => x.endsWith('premReplay')), ['p2:premReplay']);
});

// ── Verbindungsabbrüche: nichts von dem, was jemand aufgenommen oder abgestimmt hat, geht verloren ──
test('a line that breaks without a goodbye (tab closed, battery empty) counts as gone, for the host and for the guest', async t => {
  const h = app(t, ROOM + `window.go_ = () => { room(2); show('scr-lobby'); isHost = true; peer = { destroyed: false }; const pc = new EventTarget(); pc.connectionState = 'connected'; const f = {}; window.conn_ = { peer: 'p1', open: true, peerConnection: pc, send() {}, on: (e, cb) => (f[e] ||= []).push(cb), close() { this.open = false; (f.close || []).forEach(cb => cb()); } };
      setupHostConn(window.conn_); f.open.forEach(cb => cb()); window.state = s => { pc.connectionState = s; pc.dispatchEvent(new Event('connectionstatechange')); }; window.off = () => !!players.find(p => p.id === 'p1').offline; };`);
  h.go_(); h.state('disconnected'); assert.equal(h.off(), false, 'a hiccup is not a goodbye'); h.state('failed'); assert.equal(h.off(), true);
});

test('host offline for a while: when the guests come back one by one, nobody\'s takes are lost', t => {
  const w = app(t, ROOM + `window.go_ = mode => { room(4, { mode }); players[0].role = null; show('scr-wait'); window.mixes = []; publishMix = d => window.mixes.push(d.map(x => x.role).sort().join()); rundenNr = 5; collected.clear();
      players.slice(1).forEach(p => { p.offline = true; p.kurzWeg = false; p.offlineSeit = Date.now() - 45000; }); };
    window.back = i => { handleMsg({ t: 'hello', key: 'k-p' + i, name: 'Name' + i }, { peer: 'n' + i, open: true, send() {} }); handleMsg({ t: 'tracks', role: i + 1, rid: 5, resend: true, items: [{ idx: 0, startAt: 0, buf: new ArrayBuffer(8) }] }, { peer: 'n' + i }); };
    window.late = () => players.forEach(p => { if (p.offline) p.offlineSeit = Date.now() - 31000; }); window.check = maybeFinishTracks;
    window.voters = () => nochErwartet().length;`);
  w.go_('free'); assert.equal(w.voters(), 4, 'all gone at once = the host\'s own internet: nobody is counted out');
  w.back(1); assert.equal(w.mixes.length, 0, 'the film must not start with the first voice only'); assert.equal(w.voters(), 4, 'votes wait for the others, too');
  w.back(2); w.back(3); assert.deepEqual([...w.mixes], ['2,3,4']);
  w.go_('free'); w.back(1); w.back(2); w.late(); w.check(); assert.deepEqual([...w.mixes], ['2,3'], 'somebody who stays away costs 30 seconds, not the evening');
});

test('host offline while everybody votes: stars sent again under an old address still count', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(4); show('scr-playback'); window.done = 0; finishRating = () => { window.done++; }; allRatings.clear(); ratingDone = false; players.slice(1).forEach(p => { p.offline = true; }); };
    window.back = i => handleMsg({ t: 'hello', key: 'k-p' + i, name: 'Name' + i }, { peer: 'n' + i, open: true, send() {} });
    window.vote = (id, s, b) => collectRating(id, s, b); window.votes = () => JSON.stringify([...allRatings.entries()].map(([k, v]) => [k, Object.keys(v.scores).sort().join(), v.buddy]));`);
  w.go_(); w.vote('p0', { p1: 5, p2: 5, p3: 1 }, null);
  w.back(1); w.vote('n1', { p0: 1, p2: 1, p3: 1 }, 'p2'); w.back(2); w.vote('n2', { p0: 1, p1: 1, p3: 1 }, 'p1'); w.back(3); w.vote('n3', { p0: 1, p1: 1, p2: 1 }, 'p1');
  assert.equal(w.votes(), JSON.stringify([['p0', 'n1,n2,n3', null], ['n1', 'n2,n3,p0', 'n2'], ['n2', 'n1,n3,p0', 'n1'], ['n3', 'n1,n2,p0', 'n1']]), 'everybody has three votes, otherwise the wrong person wins');
  assert.equal(w.done, 1);
});

test('a short drop does not cost anybody the vote, a long one does not block it', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(3); players[2].role = null; show('scr-playback'); window.done = 0; finishRating = () => { window.done++; }; allRatings.clear(); ratingDone = false; };
    window.vote = (id, s) => collectRating(id, s, null); window.away = (id, kurz) => { const p = players.find(x => x.id === id); p.offline = true; p.kurzWeg = kurz; maybeFinishRating(); };`);
  w.go_(); w.vote('p0', { p1: 4 }); w.vote('p1', { p0: 5 }); w.away('p2', true); assert.equal(w.done, 0, 'just dropped: wait a moment');
  w.away('p2', false); assert.equal(w.done, 1, 'away for longer: go on without this vote');
});

test('team battle: coming back into a newer battle, teams stay fixed and late takes still count', t => {
  const g = app(t, ROOM + `window.go_ = () => { room(2, { isHost: false, me: 'p1', mode: 'team' }); show('scr-playback'); rundenNr = 1; teamInfo = null; queueOrStartBooth = () => {};
      const info = { kind: 'team', a: ['p0'], b: ['p1'], names: {} }; handleMsg({ t: 'teamInfo', teamInfo: info, laufend: true }, null);
      handleMsg({ t: 'rejoined', phase: 'scr-booth', rid: 2, role: 2, forceRestore: true, teamInfo: info, match: { mode: 'team', rounds: 3, round: 1 }, scene: JSON.parse(JSON.stringify(scene)), players, logicalHostKey }, null); return !!teamInfo; };`);
  assert.equal(g.go_(), true, 'otherwise the takes go out as a normal round and everybody is thrown out of the recording');
  const h = app(t, ROOM + `window.go_ = () => { room(3, { mode: 'team' }); players.forEach((p, i) => { p.team = i ? 'b' : 'a'; }); teamInfo = { kind: 'team', a: ['p0'], b: ['p1', 'p2'], names: {} }; teamMixBuilt = false; window.shows = []; loadDuelSequence = () => Promise.resolve();
      publishVersus = (t, a, b) => { versusShow = { t, dataA: a, dataB: b, started: false }; window.shows.push(a.length + ':' + b.length); }; };
    window.sub = id => collectTeamSubmit(id, [{ role: 1, items: [] }]); window.team = (id, t) => { setPlayerTeam(id, t); return players.find(p => p.id === id).team; }; window.mix = shuffleTeams; window.teams = () => players.map(p => p.team).join('');
    window.gone = () => { const p = players[2]; p.offline = true; p.offlineSeit = Date.now() - 40000; maybeFinishTeam(); }; window.start_ = () => { versusShow.started = true; };`);
  h.go_(); assert.equal(h.team('p1', 'a'), 'b', 'nobody changes sides while the battle is running'); for (let i = 0; i < 8; i++) h.mix(); assert.equal(h.teams(), 'abb');
  h.sub('p0'); h.sub('p1'); assert.equal(h.shows.length, 0); h.gone(); assert.deepEqual([...h.shows], ['1:1']);
  h.sub('p2'); assert.deepEqual([...h.shows], ['1:1', '1:2'], 'back before the start: the takes are added');
  h.start_(); h.sub('p2'); assert.equal(h.shows.length, 2);
});

test('duel and team show: a start signal that arrives while this device still prepares the versions is not forgotten', t => {
  const w = app(t, ROOM + `window.go_ = ready => { room(3, { isHost: false, me: 'p2', mode: 'duell' }); show('scr-playback'); showId = 'V1'; rundenNr = 0; pendingDuelGo = false; window.runs = 0; window.__duelRunSequence = ready ? () => { window.runs++; } : null;
      handleMsg({ t: 'rejoined', phase: 'scr-playback', sameShow: true, showId: 'V1', role: null, versusStarted: true, scene: JSON.parse(JSON.stringify(scene)), players, logicalHostKey }, null); return pendingDuelGo; };`);
  assert.equal(w.go_(false), true, 'plays as soon as both versions are ready'); assert.equal(w.runs, 0);
  assert.equal(w.go_(true), false); assert.equal(w.runs, 1);
});

test('takes of an earlier round or for somebody else\'s role are refused', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(3); show('scr-wait'); collected.clear(); maybeFinishTracks = () => {}; starteRunde('go'); window.rid = rundenNr; };
    window.next = () => { starteRunde('go'); return rundenNr; }; window.has = () => [...collected.keys()].join();
    window.send_ = (from, role, rid) => handleMsg({ t: 'tracks', role, rid, items: [{ idx: 0, startAt: 0, buf: new ArrayBuffer(8) }] }, { peer: from });`);
  w.go_(); const old = w.rid; assert.equal(w.sent.find(m => m.t === 'go').rid, old);
  w.send_('p1', 3, old); assert.equal(w.has(), '', 'p1 speaks role 2, not 3');
  w.send_('p1', 2, old); assert.equal(w.has(), '2');
  const now = w.next(); assert.ok(now > old, 'every start has its own number, also within the same millisecond'); assert.equal(w.has(), '');
  w.send_('p1', 2, old); assert.equal(w.has(), '', 'late take of the round before'); w.send_('p1', 2, now); assert.equal(w.has(), '2');
});

test('a dead line is noticed after a few seconds, a busy one is left alone', async t => {
  const w = app(t, ROOM + `window.go_ = (o = {}) => { room(2, { isHost: false, me: 'p1' }); absichtlichWeg = false; wvTimer = null; window.lost = 0; verbindungWeg = () => { window.lost++; };
      window.pings = 0; const c = hostConn = { open: true, close() {}, bufferSize: 0, dataChannel: { bufferedAmount: o.stau || 0 }, send(m) { if (m.t === 'ping') window.pings++; } }; sendHost = m => { c.send(m); return true; };
      pongConn = o.old ? null : c; letztesZeichen = 0; const real = setTimeout; let wait = null; setTimeout = (f, ms) => ms === 4000 ? (wait = f, 1) : real(f, ms); leitungPruefen(); setTimeout = real;
      window.later = less => { const f = wait; wait = null; if (less != null) c.dataChannel.bufferedAmount = less; setTimeout = (g, ms) => ms === 4000 ? (wait = g, 1) : real(g, ms); f && f(); setTimeout = real; return { lost: window.lost, waiting: !!wait }; }; };
    window.answer = () => { letztesZeichen = Date.now() + 1; };`);
  w.go_(); assert.equal(w.pings, 1); assert.equal(w.later().lost, 1, 'no answer: reconnect');
  w.go_(); w.answer(); assert.equal(w.later().lost, 0, 'answered');
  w.go_({ stau: 90000 }); assert.deepEqual({ ...w.later(50000) }, { lost: 0, waiting: true }, 'own takes are still going out'); assert.equal(w.later(50000).lost, 1, 'nothing moves any more');
  w.go_({ old: true }); assert.equal(w.later().lost, 0, 'a host that does not know "ping" is not punished');
});

test('winner of the waiting-room games keeps the name after reconnecting', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(2); rps.p = ['p0', 'p1']; rps.lastResult = { winner: 'p1' }; dice.p = ['p0', 'p1']; dice.winner = 'p1'; idUmschreiben('p1', 'neu'); return [rps.lastResult.winner, dice.winner]; };`);
  assert.deepEqual([...w.go_()], ['neu', 'neu']);
});

// ── Lobby ──
test('room code: a pasted invitation or a code with spaces fits, Enter joins', t => {
  const w = app(t, `window.paste = text => { const e = new Event('paste', { bubbles: true, cancelable: true }); e.clipboardData = { getData: () => text }; const f = document.getElementById('in-code'); f.value = ''; f.dispatchEvent(e); return f.value; };
    window.enter = () => { let n = 0; const b = document.getElementById('btn-join'); b.addEventListener('click', e => { n++; e.stopImmediatePropagation(); }, true); document.getElementById('in-code').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return n; };`);
  assert.equal(w.paste(' 48213'), '48213'); assert.equal(w.paste('Code: 48213\n'), '48213');
  assert.equal(w.paste('https://synchron-studio.github.io/synchronstudio/?raum=12345'), '12345');
  assert.equal(w.paste('1234567'), '', 'a longer number is no code'); assert.equal(w.enter(), 1);
});

test('the text after the download only asks for what this mode allows', t => {
  const w = app(t, ROOM + `window.txt = (mode, role) => { room(2, { mode }); players[0].role = role; return videoDaText(); }; window.lang = l => { window.__i18nSet ? window.__i18nSet(l) : setLang(l); };`);
  const de = /Rolle wählen|pick a role/;
  assert.match(w.txt('free', null), de); for (const m of ['rounds', 'elimination', 'duell', 'team']) assert.doesNotMatch(w.txt(m, 1), de, m);
  assert.match(w.txt('rounds', 1), /Bin bereit|I’m ready/); assert.match(w.txt('rounds', null), /🍿/);
});

test('a change of the mode starts the match from zero', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(2, { mode: 'rounds' }); match.round = 3; match.totals = { p0: { sum: 9 } }; match.buddyGivers = { p0: 'p1' }; myBuddyUsed = true; nextRoundArmed = true; resetMatchProgress();
    return JSON.stringify([match.round, match.totals, match.buddyGivers, myBuddyUsed, nextRoundArmed, matchLeute.size]); };`);
  assert.equal(w.go_(), '[1,{},{},false,false,0]');
});

// ── Finale ──
test('podium: equal points share a place, in battle royale the survivor stands alone at the top', async t => {
  const w = app(t, ROOM + `window.go_ = (list, champ) => { room(3); showFinal(list, 3, champ && champ.name, champ && champ.id); return ['podium-1', 'podium-2', 'podium-3'].map(id => document.getElementById(id)).map(el => (el.style.display === 'none' ? '-' : (el.dataset.place || '1') + el.querySelector('.p-name').textContent)).join('|'); };
    window.stop_ = () => stopFinalShow();`);
  const L = (...s) => s.map((sum, i) => ({ id: 'p' + i, name: 'Name' + i, avatar: {}, sum, rounds: 3 }));
  assert.equal(w.go_(L(12, 12, 5)), '1Name0|1Name1|3Name2'); w.stop_();
  assert.equal(w.go_(L(12, 9, 9)), '1Name0|2Name1|2Name2'); w.stop_();
  assert.equal(w.go_(L(12, 9, 5)), '1Name0|2Name1|3Name2'); w.stop_();
  assert.equal(w.go_(L(12, 9, 12), { id: 'p2', name: 'Name2' }).split('|')[0], '1Name2'); assert.doesNotMatch(w.go_(L(12, 9, 12), { id: 'p2', name: 'Name2' }), /\|1/); w.stop_();
});

test('open microphone settings hide nothing: results, votes and host buttons are there afterwards', t => {
  const g = app(t, ROOM + `window.go_ = () => { room(3, { isHost: false, me: 'p2', mode: 'duell' }); logicalHostKey = 'k-p2'; duelInfo = { roleId: 1, aId: 'p0', bId: 'p1', names: { p0: 'Name0', p1: 'Name1' } }; showDuelVote(); micReturnScreen = 'scr-duel-vote'; show('scr-mic'); };
    window.back = () => show(micReturnScreen);`);
  g.go_(); g.say({ t: 'duelResult', id: 'O1', result: { tally: { a: 2, b: 0 }, winner: 'a', aName: 'Name0', bName: 'Name1' } }); g.back();
  assert.match(g.document.getElementById('duel-result').textContent, /Name0/); assert.equal(g.document.getElementById('btn-duel-back').style.display, '', 'the way back to the lobby');
  const h = app(t, ROOM + `window.go_ = () => { room(3); show('scr-lobby'); syncHostUi(); micReturnScreen = 'scr-lobby'; show('scr-mic'); syncHostUi(); show(micReturnScreen); return ['host-settings', 'host-scene', 'host-start'].map(id => document.getElementById(id).style.display).join('|'); };
    window.vote_ = () => { room(3, { mode: 'duell' }); duelInfo = { roleId: 1, aId: 'p0', bId: 'p1', names: {} }; roundOutcome = null; showDuelVote(); micReturnScreen = 'scr-duel-vote'; show('scr-mic'); Object.assign(duelVotes, { p0: 'a', p1: 'a' }); endgueltigWeg(players[2]); return roundOutcome && roundOutcome.t; };`);
  assert.equal(h.go_(), '||', 'host controls stay'); assert.equal(h.vote_(), 'duelResult', 'the only spectator left: the vote is still evaluated');
});

// ── Notausgänge und Kleinigkeiten, an denen ein Raum hängen blieb ──
test('duel and team vote: when nobody votes the host can go on after 30 seconds, also somebody who became host in the meantime', t => {
  const w = app(t, ROOM + `window.go_ = (mode, me, host) => { room(3, { mode, me, isHost: me === 'p0' }); logicalHostKey = 'k-' + host; roundOutcome = null; showId = 'V' + mode + me; const real = setTimeout; let f = null; setTimeout = (cb, ms) => ms === 30000 ? (f = cb, 1) : real(cb, ms);
      if (mode === 'duell') { duelInfo = { roleId: 1, aId: 'p0', bId: 'p1', names: { p0: 'Name0', p1: 'Name1' } }; showDuelVote(); }
      else { teamInfo = { kind: 'team', a: ['p0'], b: ['p1', 'p2'], names: {} }; teamResultShown = false; Object.keys(teamVotes).forEach(k => delete teamVotes[k]); showTeamVote(); }
      setTimeout = real; window.later = () => f(); };
    window.btn = () => document.getElementById('btn-team-vote-force').style.display; window.press = () => { document.getElementById('btn-team-vote-force').click(); return roundOutcome && roundOutcome.result.winner; };
    window.newHost = id => { logicalHostKey = 'k-' + id; syncHostUi(); }; window.live = tally => showDuelVoteLive(tally);`);
  for (const mode of ['duell', 'team']) {
    w.go_(mode, 'p0', 'p0'); assert.equal(w.btn(), 'none', mode + ': not at once'); w.later(); assert.equal(w.btn(), '', mode + ': a way out');
    assert.equal(w.press(), 'tie', mode); assert.equal(w.btn(), 'none', mode + ': gone with the result');
    w.go_(mode, 'p0', 'p2'); w.later(); assert.equal(w.btn(), 'none', mode + ': only for the host'); w.newHost('p0'); assert.equal(w.btn(), '', mode + ': the next host has it, too');
  }
  w.go_('duell', 'p1', 'p1'); w.live({ a: 0, b: 0 }); assert.equal(w.btn(), 'none'); w.later(); w.live({ a: 0, b: 0 }); assert.equal(w.btn(), '', 'a guest with the host role');
});

test('premiere: the line above the film asks for stars exactly as long as there are some to give', async t => {
  const w = app(t, PREM + `window.go_ = n => { prem(); show('scr-playback'); el('rate-card').style.display = 'none'; players.forEach((p, i) => { p.prem = true; if (i >= n) p.role = null; }); mixItems = [{ role: 1 }]; myPremLocalReady = true; premiereLocked = true; ratingDone = false; allRatings.clear(); roundOutcome = null; showRateCard(); };
    window.txt = () => el('prem-status').textContent; window.star = () => { el('rate-rows').querySelector('.starbtn').click(); el('btn-rate-submit').click(); }; window.stars = () => el('rate-rows').querySelectorAll('.starbtn').length;`);
  w.go_(2); await delay(420); assert.ok(w.stars() > 0); assert.match(w.txt(), /⭐/);
  w.star(); assert.match(w.txt(), /✅/); assert.doesNotMatch(w.txt(), /warte auf den Host|wait for the host|starten!|start!/);
  w.go_(1); await delay(420); assert.match(w.txt(), /✅ Premiere (durch|finished)/, 'nobody to rate: nothing to ask for, and nobody waits for a start');
});

test('premiere: a room owner who is just saving passes "Pause for everyone" on without throwing the film of the others back', t => {
  const w = app(t, PREM + `window.go_ = () => { prem(); logicalHostKey = 'k-p1'; show('scr-playback'); mixItems = [{ role: 1 }]; premLeise = true; premPaused = premPauseAndere = false; window.sent.length = 0; };
    window.press = () => { handleHostCmd({ cmd: 'premPause' }, players[1]); return JSON.stringify([window.sent.at(-1), premPaused]); };`);
  w.go_(); assert.equal(w.press(), '[{"t":"premPause"},false]'); assert.equal(w.press(), '[{"t":"premResume"},false]');
});

test('settings of a passed-on host are checked before the room takes them', t => {
  const w = app(t, ROOM + `window.go_ = m => { room(2); logicalHostKey = 'k-p1'; show('scr-lobby'); handleHostCmd({ cmd: 'settings', ...m }, players[1]); return JSON.stringify([match.mode, match.rounds, match.autoRoulette]); };`);
  assert.equal(w.go_({ mode: 'rounds', rounds: 4 }), '["rounds",4,false]');
  assert.equal(w.go_({ mode: '<img src=x>', rounds: 1e9 }), '["free",50,false]'); assert.equal(w.go_({ mode: 'free', rounds: -3, autoRoulette: 1 }), '["free",1,true]');
});

test('the host closes the room: whoever is watching the premiere may stay and save, everybody else goes back to the start', t => {
  const w = app(t, PREM + `window.go_ = (scr, items) => { prem({ isHost: false, me: 'p1' }); show(scr); mixItems = items; roomClosedByHost(); return screen_(); };`);
  assert.equal(w.go_('scr-playback', [{ role: 1 }]), 'scr-playback'); assert.equal(w.go_('scr-lobby', []), 'scr-start');
});

test('coming back while the host redoes a line leads to the waiting room, not into a new recording', t => {
  const w = app(t, ROOM + `window.go_ = (mode, back) => { room(2); show('scr-booth'); redoMode = mode; redoReturnScreen = back; pendingGoLines = pendingGoRealtime = false; return rundenPhase(); };`);
  assert.equal(w.go_(0, 'scr-wait'), 'scr-wait'); assert.equal(w.go_(null, null), 'scr-booth');
});

test('duel: a start that cannot work is reported to the passed-on host instead of waiting for ever', async t => {
  const g = app(t, ROOM + `window.go_ = () => { room(3, { isHost: false, me: 'p1', mode: 'duell' }); logicalHostKey = 'k-p1'; show('scr-lobby'); status('duel-setup-status', '…'); handleMsg({ t: 'duelFail' }, null); return document.getElementById('duel-setup-status').textContent; };`);
  const text = g.go_(); assert.ok(text.length > 3 && text !== '…', text);
  const h = app(t, ROOM + `window.go_ = async () => { room(3, { mode: 'duell' }); logicalHostKey = 'k-p1'; sceneList = [{ id: 'a', title: 'A', roles: [{ id: 1 }], lines: [] }]; prepareSceneSelection = async () => true; startDuel = () => false; const got = []; conns.set('p1', { open: true, send: m => got.push(m.t) });
      await handleHostCmd({ cmd: 'duelStart', sceneId: 'a', roleId: 1, aId: 'p0', bId: 'p2' }, players[1]); return got.join(); };`);
  assert.equal(await h.go_(), 'duelFail');
});

test('the host cards are there again in the lobby when the host buttons were refreshed on another screen', t => {
  const w = app(t, ROOM + `window.karten = () => ['host-settings', 'host-start', 'duel-setup', 'team-setup', 'host-scene'].map(id => id + (document.getElementById(id).style.display === 'none' ? '-' : '+')).join(' ');
    window.go_ = (mode, scr) => { room(3, { mode }); show('scr-lobby'); syncHostUi(); const vorher = karten(); show(scr); syncHostUi(); backToLobby(); return [vorher, karten()]; };`);
  for (const [mode, scr] of [['free', 'scr-playback'], ['duell', 'scr-duel-vote'], ['team', 'scr-duel-vote']]) {
    const [vorher, nachher] = w.go_(mode, scr); assert.match(vorher, /host-settings\+/); assert.equal(nachher, vorher, mode);
  }
});

test('who only watches this round finds no line of the last round to record again', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(2); show('scr-wait'); const vorher = knoepfe(); players[0].role = null; show('scr-lobby'); show('scr-wait'); return [vorher, knoepfe()].join(); };
    window.knoepfe = () => document.querySelectorAll('#redo-panel-wait .redo-btn').length;`);
  assert.equal(w.go_(), '1,0');
});

test('kicked while the phone was locked: it does not come back by itself, joining by hand still works', t => {
  const w = app(t, ROOM + `window.go_ = () => { room(3); show('scr-lobby'); players[2].offline = true; doKickPlayer('p2'); };
    window.hallo = (peer, wiederkehr) => { const got = []; handleMsg({ t: 'hello', key: 'k-p2', name: 'Name2', wiederkehr }, { peer, open: true, send: m => got.push(m.t), close() {} }); return [players.map(p => p.id.slice(0, 3)).join(), got.includes('kicked')].join('|'); };`);
  w.go_(); assert.equal(w.hallo('neu1', true), 'p0,p1|true'); assert.equal(w.hallo('neu2', true), 'p0,p1|true', 'the second try of the phone');
  assert.equal(w.hallo('neu3', false), 'p0,p1,neu|false');
});

test('back button: asks before leaving a room, but not after a code that did not work', t => {
  const w = app(t, ROOM + `window.go_ = drin => { room(2, { isHost: false, me: 'p1' }); warSchonDrin = drin; document.getElementById('leave-confirm-overlay').style.display = 'none'; window.dispatchEvent(new PopStateEvent('popstate')); return document.getElementById('leave-confirm-overlay').style.display; };`);
  assert.equal(w.go_(false), 'none'); assert.notEqual(w.go_(true), 'none');
});

test('a short drop while the microphone settings are open does not close them', t => {
  const w = app(t, ROOM + `window.go_ = scr => { room(2, { isHost: false, me: 'p1' }); show('scr-lobby'); if (scr === 'scr-mic') { micReturnScreen = 'scr-lobby'; show(scr); } else show(scr); applyPhaseRestore({ t: 'rejoined', phase: 'scr-lobby' }); return screen_(); };`);
  assert.equal(w.go_('scr-mic'), 'scr-mic'); assert.equal(w.go_('scr-wait'), 'scr-lobby');
});

test('own video still on its way when the recording is over: the premiere waits for the file and then starts by itself', t => {
  const w = app(t, ROOM + `const geladen = []; loadMix = (daten, m) => { geladen.push(daten.length); return Promise.resolve(); };
    window.go_ = () => { room(2, { isHost: false, me: 'p1' }); show('scr-lobby'); delete scene.videoUrl; rxSize = 4; rxOff = 0; rxTransferId = 'T'; rxVideoId = 'V'; rxBuf = new Uint8Array(4);
      handleMsg({ t: 'mix', data: [{ role: 1, items: [] }], showId: 'S1' }, null); const vorher = geladen.length;
      receiveVideoChunk(new Uint8Array([1, 2, 3, 4]).buffer, 'T', 0); return [vorher, geladen.length].join(); };`);
  assert.equal(w.go_(), '0,1');
});

test('premiere: a guest as acting host pauses while the room owner is only saving or has ended the film: nobody jumps to another spot', async t => {
  const SET = `window.go_ = o => { room(3); logicalHostKey = 'k-p1'; getCtx(); show('scr-playback'); premiereLocked = true; mixItems = [{ role: 1 }]; myPremLocalReady = true;
      const v = document.getElementById('play-video'), z = window.z = { t: o.t, paused: !!o.stopped, plays: 0 };
      for (const [k, d] of Object.entries({ ended: { get: () => false }, duration: { get: () => 12 }, paused: { get: () => z.paused }, currentTime: { get: () => z.t, set: x => { z.t = x; } } })) Object.defineProperty(v, k, d);
      v.play = async () => { z.paused = false; z.plays++; }; v.pause = () => { z.paused = true; };
      premFilmLaeuft = !o.stopped; premLeise = !!o.saving; premStartLaeuft = -1; if (o.saving) { premCacheGen++; premSaveGen = premCacheGen; premCachePending = new Promise(r => { premCacheResolve = r; }); } };
    window.tap = () => { handleMsg({ t: 'hostCmd', cmd: 'premPause' }, { peer: 'p1', open: true, send() {} }); return JSON.stringify(window.sent.splice(0).filter(m => /^prem(Pause|Resume)/.test(m.t)).map(m => [m.t, m.tVideo ?? null])); };`;
  for (const [o, spot, plays] of [[{ t: 5 }, 5, 1], [{ t: 2, saving: true }, null, 0], [{ t: 2.6, stopped: true }, null, 0]]) {
    const h = app(t, ROOM + SET); h.go_(o);
    assert.equal(h.tap(), JSON.stringify([['premPause', spot]])); await delay(10); assert.equal(h.tap(), JSON.stringify([['premResume', spot]])); await delay(10);
    assert.equal(h.z.plays, plays, 'the film only goes on where one was running');
  }
});

test('premiere: the host pauses the replay and then saves: "Resume for everyone" stays, and the pause does not reach the next round', async t => {
  const h = app(t, ROOM + `window.el = id => document.getElementById(id); window.go_ = () => { room(3); getCtx(); show('scr-playback'); premiereLocked = true; mixItems = [{ role: 1 }]; myPremLocalReady = true;
      const v = el('play-video'), z = window.z = { t: 5, paused: false, ended: false };
      for (const [k, d] of Object.entries({ ended: { get: () => z.ended }, duration: { get: () => 12 }, paused: { get: () => z.paused }, currentTime: { get: () => z.t, set: x => { z.t = x; } } })) Object.defineProperty(v, k, d);
      v.play = async () => { z.paused = false; }; v.pause = () => { z.paused = true; }; premFilmLaeuft = true; premLeise = false; premStartLaeuft = -1; updatePremPauseBtn(); };
    window.btn = () => el('btn-prem-pause').style.display !== 'none'; window.save_ = () => { downloadPremiere(); }; window.end_ = () => { window.z.ended = true; el('play-video').dispatchEvent(new Event('ended')); };
    window.said = () => { flushStateBroadcast(); const m = window.sent.splice(0); return [m.filter(x => /^prem(Pause|Resume)/.test(x.t)).map(x => x.t).join(), m.filter(x => x.t === 'state').pop().premPaused].join('|'); }; window.next_ = () => { backToLobby(); };`);
  await delay(30); h.go_(); h.el('btn-prem-pause').click(); assert.equal(h.said(), 'premPause|true'); h.save_(); await delay(700);
  assert.equal(h.btn(), true, 'the others wait: the button stays while saving'); h.end_(); await delay(50); assert.equal(h.btn(), true, 'and afterwards');
  h.el('btn-prem-pause').click(); assert.equal(h.said(), 'premResume|false'); assert.equal(h.btn(), false, 'nothing left to resume');
  const g = app(t, ROOM + `window.go_ = () => { room(3); getCtx(); show('scr-playback'); premPauseAndere = true; backToLobby(); return premPauseAndere; };`); await delay(30); assert.equal(g.go_(), false, 'gone in the next round');
});

test('mode line before a scene is loaded: "Blind" follows the tick of the host, "still in" follows whoever is out', t => {
  const w = app(t, ROOM + `window.host_ = () => { room(3); scene = null; show('scr-lobby'); const b = document.getElementById('blind-mode'); b.checked = true; b.onchange(); return [document.getElementById('settings-view').textContent, matchPayload().blind].join('|'); };
    window.guest_ = () => { room(4, { isHost: false, me: 'p1' }); scene = null; show('scr-lobby'); applyMatchPayload({ mode: 'elimination', rounds: 5, round: 2, blind: true }); const vorher = document.getElementById('settings-view').textContent;
      handleMsg({ t: 'state', now: Date.now(), players: players.map((p, i) => ({ ...p, eliminated: i === 3 })), logicalHostKey }, null); return [vorher, document.getElementById('settings-view').textContent].join('|'); };`);
  assert.match(w.host_(), /Blind: (on|an).*\|true$/); const [a, b] = w.guest_().split('|');
  assert.match(a, / 4 /); assert.match(b, / 3 /); assert.match(b, /Blind: (on|an)/);
});

test('the host closes the room in the middle of the film: no stars and no vote whose result never comes', t => {
  const w = app(t, PREM + `window.go_ = (vote, mode) => { prem({ isHost: false, me: 'p1' }); match.mode = mode; roundOutcome = null; scene = { ...scene, roles: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] }; show('scr-playback'); mixItems = [{ role: 1 }]; premiereLocked = true; el('rate-card').style.display = 'none';
      duelInfo = { aId: 'p0', bId: 'p1' }; roomClosedByHost(); vote(); return [screen_(), isRatingCardOpen()].join('|'); };
    window.rate = () => showRateCard(); window.duel = () => showDuelVote(); window.team = () => showTeamVote(); window.off_ = () => { absichtlichWeg = false; };
    window.open_ = () => { prem({ isHost: false, me: 'p1' }); match.mode = 'free'; roundOutcome = null; show('scr-playback'); mixItems = [{ role: 1 }]; el('rate-card').style.display = ''; roomClosedByHost(); return isRatingCardOpen(); };`);
  assert.equal(w.go_(w.rate, 'free'), 'scr-playback|false', 'the film stays, without a star card'); w.off_();
  assert.equal(w.go_(w.duel, 'duell'), 'scr-start|false'); w.off_(); assert.equal(w.go_(w.team, 'team'), 'scr-start|false'); w.off_();
  assert.equal(w.open_(), false, 'an open star card disappears, too');
});

test('after a duel or team battle nobody is told to press "ready": the host hands out the roles', t => {
  const w = app(t, ROOM + `window.go_ = mode => { room(3, { isHost: false, me: 'p1' }); match.mode = mode; show('scr-playback'); resetForNewRound(); return document.getElementById('lobby-status').textContent; };`);
  for (const m of ['duell', 'team']) assert.match(w.go_(m), /^🏠/); assert.match(w.go_('free'), /ready|bereit/);
});

test('"Watch outtakes" ends a running replay, but neither the own silent save nor the first film', async t => {
  const start = (leise, kino) => { const w = app(t, PREM + `window.go_ = (leise, kino) => { prem(); getCtx(); show('scr-playback'); const v = el('play-video'), z = window.z = { paused: false };
      Object.defineProperty(v, 'paused', { configurable: true, get: () => z.paused }); v.pause = () => { z.paused = true; }; Object.defineProperty(v, 'ended', { configurable: true, get: () => false });
      waitCanPlay = async () => {}; premLeise = leise; document.body.classList.toggle('cinema', kino);
      outtakes = [{ lineIdx: 0, text: 'x', t: 0, end: 1, buf: new ArrayBuffer(8), name: 'A', uid: 'u1' }]; playOuttakesReel(); };
    window.reel = () => el('outtakes-overlay').classList.contains('show'); window.lichtAn = () => document.body.classList.remove('cinema');`); w.go_(leise, kino); return w; };
  const a = start(false, false); assert.equal(a.z.paused, true, 'one film at a time'); assert.equal(a.reel(), true);
  const b = start(true, false); assert.equal(b.z.paused, false, 'the silent save goes on'); assert.equal(b.reel(), true);
  const c = start(false, true); await delay(250); assert.equal(c.reel(), false, 'nothing lies over the first film'); assert.equal(c.z.paused, false);
  c.lichtAn(); await delay(150); assert.equal(c.reel(), true, 'it follows as soon as the film is over');
});
test('outtakes end a paused replay too; its scheduled voices do not talk over them', async t => {
  const start = speichern => { const w = app(t, PREM + `window.go_ = speichern => { prem(); getCtx(); show('scr-playback'); const v = el('play-video');
      Object.defineProperty(v, 'paused', { configurable: true, get: () => true }); Object.defineProperty(v, 'ended', { configurable: true, get: () => false });
      window.gestoppt = 0; playNodes = [{ stop() { gestoppt++; } }]; premPaused = premFilmLaeuft = premiereLocked = true; premPauseAndere = false; waitCanPlay = async () => {};
      outtakes = [{ lineIdx: 0, text: 'x', t: 0, end: 1, buf: new ArrayBuffer(8), name: 'A', uid: 'u1' }];
      playOuttakesReel(speichern ? { quiet: true, save: true } : undefined); };
    window.stand = () => ({ gestoppt, premPaused, premFilmLaeuft, nodes: playNodes.length });
    window.weiter = () => { window.gespielt = 0; playMedia = async () => { gespielt++; }; onPremResumeMsg(3); return gespielt; };`); w.go_(speichern); return w; };
  const a = start(false); await delay(60);
  assert.deepEqual({ ...a.stand() }, { gestoppt: 1, premPaused: false, premFilmLaeuft: false, nodes: 0 }, 'watching ends the replay');
  assert.equal(a.weiter(), 0, '"Resume for everyone" does not start the film under the outtakes');
  const b = start(true); await delay(60);
  assert.deepEqual({ ...b.stand() }, { gestoppt: 1, premPaused: true, premFilmLaeuft: true, nodes: 0 }, 'saving leaves the film paused, but silent');
});
test('the result of a duel or team battle is scrolled into view: the host sees the button, the others the result', t => {
  const w = app(t, ROOM + `window.ziel = host => { let z = null; Element.prototype.scrollIntoView = function () { z = this.id; };
      room(4, { isHost: host, me: host ? 'p0' : 'p1', mode: 'duell' }); duelInfo = { roleId: 1, aId: 'p1', bId: 'p2' }; showDuelVote();
      showDuelResult({ winner: 'a', tally: { a: 2, b: 1 }, aName: 'A', bName: 'B' }); const duell = z; z = null;
      teamInfo = { a: ['p0', 'p1'], b: ['p2', 'p3'], names: {}, kind: 'team' }; showTeamVote();
      showTeamResult({ avgA: 4, avgB: 3, winner: 'a', a: teamInfo.a, b: teamInfo.b, namesA: 'A', namesB: 'B' }); return [duell, z, $('btn-duel-back').style.display === 'none']; };`);
  assert.deepEqual([...w.ziel(true)], ['btn-duel-back', 'btn-duel-back', false]);
  assert.deepEqual([...w.ziel(false)], ['duel-result', 'duel-result', true]);
});
