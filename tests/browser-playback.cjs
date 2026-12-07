const { chromium, firefox, webkit } = require('playwright');
const { createServer } = require('http');
const { readFileSync } = require('fs');
const root = require('path').join(__dirname, '../dist');
const server = createServer((req, res) => {
  if (req.url === '/') { res.setHeader('Content-Type','text/html'); res.end('<button>Enable audio</button>'); return; }
  res.setHeader('Content-Type','text/javascript');
  if (req.url === '/tts/index.js') { res.end('export const saveTtsProviderSettings=()=>{}; export const getPreviewString=()=>"Preview"; export const registerTtsProvider=()=>{};'); return; }
  if (req.url === '/script.js') { res.end('export const event_types={}; export const eventSource={};'); return; }
  if (req.url === '/extensions.js') { res.end('export const extension_settings={tts:{enabled:true,currentProvider:"PocketTTS WebSocket"}};'); return; }
  try {
   const path = req.url.replace('/extension/dist', '');
   let source = readFileSync(root + path, 'utf8');
   if (req.url === '/extension/dist/index.js') source += '\nexport {adp, processNewText, flushBuffer, playNextInQueue, pttsAudio};';
   res.end(source);
  }
  catch { res.statusCode = 404; res.end(); }
});
(async () => {
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 for (const [name, engine, options] of [
  ['chromium',chromium,process.env.CHROMIUM_EXECUTABLE ? {executablePath:process.env.CHROMIUM_EXECUTABLE} : {}],
  ['firefox',firefox,{}],['webkit',webkit,{}],
 ]) {
  let browser;
  try {
   browser=await engine.launch({headless:true,...options});
   const page=await browser.newPage();
   await page.goto(`http://127.0.0.1:${server.address().port}`);
   const retries = await page.evaluate(async () => {
    const {PocketTtsProvider} = await import('/extension/dist/pocket-tts.js');
    const provider = new PocketTtsProvider();
    provider.ready = true;
    provider._updateStatus = () => {};
    const sent = [];
    provider._worker = {postMessage: message => sent.push(message), terminate() {}};
    const originalSet = window.setTimeout, originalClear = window.clearTimeout;
    const timers = new Map();
    let next = 0, rejected = 0, doneRejected = 0;
    window.setTimeout = (callback, delay) => { const id = ++next; timers.set(id,{callback,delay}); return id; };
    window.clearTimeout = id => timers.delete(id);
    const pending = id => ({id,chunks:[],retryCount:0,retryScheduled:false,
     payload:{type:'text.append',text:'Hi.',request_id:id},
     promise:{_reject(){rejected++;}},done:{_reject(){doneRejected++;}}});
    const error = (id, extra) => provider._onWorkerMessage({data:{type:'json',msg:{
     status:'error',request_id:id,error:'Rejected',...extra}}});
    try {
     provider._wsPending = [pending('invalid')];
     error('invalid',{retryable:false,code:'unknown_voice'});
     if(timers.size || provider._wsPending.length || rejected!==1 || doneRejected!==1)
      throw Error('Permanent error was retried or left unsettled');
     const active = pending('active'), queued = pending('queued');
     provider._wsPending = [active,queued];
     provider._audioChunks = [new Uint8Array([1,2])];
     error('queued',{retryable:false});
     if(provider._audioChunks.length!==1 || provider._wsPending[0]!==active)
      throw Error('Queued rejection discarded active audio');
     const delayed = pending('limited');
     provider._wsPending.push(delayed);
     error('limited',{retryable:true,retry_after:60});
     const timer = [...timers.values()][0];
     if(timers.size!==1 || timer.delay!==60000 || sent.length)
      throw Error('Retry-After was ignored');
     provider._closeWorker();
     if(timers.size) throw Error('Reset left a retry timer');
     timer.callback(); // A timer already dispatched at reset must also be inert.
     if(provider._wsPending.length || sent.some(message=>message.type==='send'))
      throw Error('Reset resurrected a cancelled request');
     return {permanentErrorRetried:false,retryAfterMs:60000,cancelledRetryResurrected:false};
    } finally {
     window.setTimeout=originalSet; window.clearTimeout=originalClear;
     provider.dispose();
    }
   });
   console.log(name,'retry policy',JSON.stringify(retries));
   await page.evaluate(async()=>{
    window.pcm=await import('/pcm-playback.js');
    document.querySelector('button').onclick=()=>{
     window.context=new AudioContext();
     window.context.resume();
    };
   });
   await page.click('button');
   const result=await page.evaluate(async()=>{
    const {createPcmStream,appendPcm,pumpPcm,stopPcm}=window.pcm;
    const stream=createPcmStream(window.context,24000);
    stream.playing=true;
    const start=performance.now();
    // 24kHz input resamples to the device rate. MediaSource is unused.
    appendPcm(stream,new Uint8Array(3840));
    if(!stream.started) throw Error('Playback did not start');
    const firstSchedule=performance.now()-start;
    await new Promise(r=>setTimeout(r,160));
    appendPcm(stream,new Uint8Array(960));
    if(stream.buffer.underruns!==1 || !stream.rebuffering) throw Error('No adaptive recovery');
    stream.closed=true;
    await new Promise(resolve=>{stream.onEnded=resolve;pumpPcm(stream);});
    if(stream.nextTime<0.1) throw Error('Samples missing');
    const result={contextRate:window.context.sampleRate,firstScheduleMs:firstSchedule,underruns:stream.buffer.underruns,targetMs:stream.buffer.target*1000};
    stopPcm(stream);
    await window.context.close();
    return result;
   });
   console.log(name,JSON.stringify(result));
   await page.click('button');
   const playlist = await page.evaluate(async()=>{
    const queue = await import('/extension/dist/index.js');
    const {PocketTtsProvider} = await import('/extension/dist/pocket-tts.js');
    const provider = new PocketTtsProvider();
    provider.settings = {...provider.defaultSettings, streamingFormat:'live-webm'};
    const select=document.createElement('select');
    select.id='ptts_streaming_format';
    document.body.append(select);
    for(const saved of ['pcm','webm','mp3','live-webm','auto','off']) {
     provider.settings.streamingFormat=saved;
     await provider._refreshStreamingFormatOptions(false);
     if(select.options.length!==2 || provider.settings.streamingFormat!==(saved==='off'?'off':'auto')) throw Error('Streaming mode migration failed: '+saved);
    }
    select.remove();
    provider.settings.streamingFormat='live-webm';
    provider.ready = true;
    provider._pcmContext = window.context;
    window._pttsProvider = provider;
    provider.resetSession = () => {};
    const requests = [];
    provider._worker = {postMessage(message) { if(message.type==='send') requests.push(message.payload); }};
    const played = [];
    const start = provider._startPcmStream.bind(provider);
    provider._startPcmStream = stream => { played.push(stream); start(stream); };
    queue.adp.active = true;
    // Exercise the saved legacy mode through the actual text capture and provider.
    queue.processNewText('First complete sentence. Second complete sentence. Third complete sentence.', 7);
    queue.flushBuffer();
    if(requests.length!==3 || provider._wsPending.length!==3) throw Error(`Only ${provider._wsPending.length} sentences have playback destinations`);
    for(const request of requests) {
     provider._onWorkerMessage({data:{type:'json',msg:{status:'audio_start',request_id:[request.request_id],format:'pcm',sample_rate:24000}}});
     provider._onWorkerMessage({data:{type:'audio',data:new Uint8Array(4800).buffer}});
     provider._onWorkerMessage({data:{type:'json',msg:{status:'done',request_id:[request.request_id],audio_duration:0.1}}});
    }
    const deadline=performance.now()+4000;
    while(queue.adp.tracks.length && performance.now()<deadline) await new Promise(r=>setTimeout(r,20));
    if(played.length!==3 || queue.adp.tracks.length || queue.adp.isPlaying) throw Error(`Playlist stalled: played=${played.length}, remaining=${queue.adp.tracks.length}`);
    if(played.some(stream=>!stream.started || !stream.stopped)) throw Error('A sentence was skipped or not drained');
    for (let i = 1; i < played.length; i++) {
     const gap = played[i].anchorTime - played[i - 1].nextTime;
     if (Math.abs(gap) > 0.002) throw Error(`Ready PCM sentence handoff was ${Math.round(gap * 1000)} ms`);
    }
    await window.context.close();
    return {requests:requests.length,played:played.length,remaining:queue.adp.tracks.length};
   });
   console.log(name,'multi-sentence',JSON.stringify(playlist));
   const multiVoice = await page.evaluate(async()=>{
    const queue = await import('/extension/dist/index.js');
    const {PocketTtsProvider} = await import('/extension/dist/pocket-tts.js');
    const provider = new PocketTtsProvider();
    provider.settings = {...provider.defaultSettings, streamingFormat:'off'};
    provider.ready = true;
    window._pttsProvider = provider;
    const requests = [];
    provider._worker = {postMessage(message) { if(message.type==='send') requests.push(message.payload); }, terminate() {}};
    window.extension_settings = {tts:{enabled:true,currentProvider:'PocketTTS WebSocket',multi_voice_enabled:true,'PocketTTS WebSocket':{voiceMap:{
     'Mona ("Quotes")':'Mona','Mona (*Text inside asterisks*)':'alba','Mona (Other text)':'disabled'}}}};
    try {
     queue.adp.active = true;
     queue.adp.lastMsgId = null;
     queue.adp.isUserMsg = false;
     queue.adp.msgCharName = 'Mona';
     // Streaming ticks cut inside the action and inside the quote.
     const full = 'She waves. *Smiles softly. Leans in.* "Hello there. How are you?" Narration.';
     for (const end of [25, 60, full.length]) queue.processNewText(full.slice(0, end), 9);
     queue.flushBuffer();
     const sent = requests.map(r=>[r.voice, r.text]);
     const expected = [['alba','Smiles softly.'],['alba','Leans in.'],['Mona','Hello there.'],['Mona','How are you?']];
     if (JSON.stringify(sent) !== JSON.stringify(expected)) throw Error('Multi-voice segments wrong: '+JSON.stringify(sent));
     // Inspect queued payloads too, so the in-flight limit cannot hide wrong voices.
     const take = () => {
      const payloads = provider._wsPending.map(p => [p.payload.voice, p.payload.text]);
      provider._wsPending = [];
      provider._sendQueue = [];
      queue.adp.tracks.length = 0;
      return payloads;
     };
     take();
     const settings = window.extension_settings.tts;
     settings['PocketTTS WebSocket'].voiceMap['Mona (Other text)'] = 'nova';
     const quotes = [['"','"'],['“','”'],['«','»'],['「','」'],['『','』'],['＂','＂']];
     const cases = quotes.map(([open, close]) => [
      `Before. ${open}First sentence.\n\nSecond sentence.${close} *She nods.\nThen waves.* After.`,
      [['nova','Before.'],['Mona','First sentence.'],['Mona','Second sentence.'],
       ['alba','She nods.'],['alba','Then waves.'],['nova','After.']],
     ]);
     cases.push([
      'Before. "First sentence. Still speaking" then *nods* after.',
      [['nova','Before.'],['Mona','First sentence.'],['Mona','Still speaking'],
       ['nova','then'],['alba','nods'],['nova','after.']],
     ]);
     let runs = 0;
     for (const [text, expected] of cases) {
      for (const size of [1, 2, 7, text.length]) {
       queue.adp.lastMsgId = null;
       for (let end = size; end < text.length; end += size) queue.processNewText(text.slice(0, end), 20);
       queue.processNewText(text, 20);
       queue.flushBuffer();
       const actual = take();
       if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(`Chunk size ${size}: ${JSON.stringify(actual)} for ${text}`);
       runs++;
      }
     }
     // A sentence cut must keep the opening delimiter even with an empty buffer.
     queue.adp.lastMsgId = null;
     queue.processNewText('"First sentence. ', 21);
     if (JSON.stringify(take()) !== JSON.stringify([['Mona','First sentence.']])) throw Error('Open quote did not stream');
     queue.processNewText('"First sentence. Second sentence." Other.', 21);
     queue.flushBuffer();
     if (JSON.stringify(take()) !== JSON.stringify([['Mona','Second sentence.'],['nova','Other.']])) throw Error('Sentence cut lost open quote');
     // An unfinished quote/action belongs only to its own message.
     let msgId = 40;
     for (const open of ['"', '*']) {
      queue.processNewText(open + 'Unfinished. ', msgId++);
      queue.processNewText('Next message.', msgId++);
      queue.flushBuffer();
      const expected = [[open === '"' ? 'Mona' : 'alba','Unfinished.'],['nova','Next message.']];
      if (JSON.stringify(take()) !== JSON.stringify(expected)) throw Error('Delimiter leaked into next message');
     }
     queue.adp.lastMsgId = null;
     queue.processNewText('"Old unfinished quote', 29);
     queue.processNewText('*New action* other.', 29);
     queue.flushBuffer();
     if (JSON.stringify(take()) !== JSON.stringify([['alba','New action'],['nova','other.']])) throw Error('Regeneration retained old quote state');
     settings.multi_voice_enabled = false;
     queue.adp.lastMsgId = null;
     queue.processNewText('"Dialogue" *action* other.', 30);
     queue.flushBuffer();
     if (JSON.stringify(take()) !== JSON.stringify([['nova','"Dialogue" *action* other.']])) throw Error('Disabled multi-voice changed the text');
     return {segments:sent.length, streamingCases:runs};
    } finally {
     delete window.extension_settings;
     provider._closeWorker();
     queue.adp.tracks.length = 0;
     queue.adp.active = false;
    }
   });
   console.log(name,'multi-voice',JSON.stringify(multiVoice));
   const quotedOnly = await page.evaluate(async()=>{
    const queue = await import('/extension/dist/index.js');
    const {PocketTtsProvider} = await import('/extension/dist/pocket-tts.js');
    const provider = new PocketTtsProvider();
    provider.settings = {...provider.defaultSettings, streamingFormat:'off'};
    provider.ready = true;
    window._pttsProvider = provider;
    provider._worker = {postMessage() {}, terminate() {}};
    // Requested phrases, sent or still waiting behind the in-flight limit.
    const take = () => {
     const texts = provider._wsPending.map(p => p.payload.text);
     provider._wsPending = [];
     provider._sendQueue = [];
     return texts;
    };
    window.extension_settings = {tts:{enabled:true,currentProvider:'PocketTTS WebSocket',narrate_quoted_only:true,'PocketTTS WebSocket':{voiceMap:{}}}};
    const narrate = (text, msgId) => {
     queue.adp.lastMsgId = null;
     for (const end of [20, text.length]) queue.processNewText(text.slice(0, end), msgId);
     const beforeEnd = provider._wsPending.length;
     queue.flushBuffer();
     return beforeEnd;
    };
    try {
     queue.adp.active = true;
     queue.adp.msgCharName = 'Mona';
     narrate('She waves. *Smiles.* "Hello there.\nHow are you?" She leaves.', 10);
     const quoted = take();
     if (JSON.stringify(quoted) !== JSON.stringify(['Hello there.','How are you?'])) throw Error('Quoted-only sent: '+JSON.stringify(quoted));
     const beforeEnd = narrate('No dialogue here. *She sighs.* Just narration.', 11);
     const unquoted = take();
     if (beforeEnd !== 0) throw Error('Unquoted text was sent before the message ended');
     if (JSON.stringify(unquoted) !== JSON.stringify(['No dialogue here.','She sighs.','Just narration.'])) throw Error('Unquoted message not narrated in full: '+JSON.stringify(unquoted));
     return {quoted:quoted.length, unquotedFallback:unquoted.length};
    } finally {
     delete window.extension_settings;
     provider._closeWorker();
     queue.adp.tracks.length = 0;
     queue.adp.active = false;
    }
   });
   console.log(name,'quoted-only',JSON.stringify(quotedOnly));
   const pacing = await page.evaluate(async()=>{
    const {PocketTtsProvider} = await import('/extension/dist/pocket-tts.js');
    const provider = new PocketTtsProvider();
    provider.settings = {...provider.defaultSettings, streamingFormat:'off'};
    provider.ready = true;
    const sent = [];
    provider._worker = {postMessage(message) { if(message.type==='send') sent.push(message.payload); }, terminate() {}};
    try {
     // A whole long message arrives at once, as with swipe or manual narrate.
     for (let i = 0; i < 40; i++) void provider.generateTts(`Sentence ${i}.`, 'alba').next();
     provider.sendTextDone();
     const max = PocketTtsProvider.MAX_IN_FLIGHT;
     if (sent.length !== max) throw Error(`Burst sent ${sent.length} phrases, expected ${max}`);
     if ('top_p' in sent[0]) throw Error('Ignored top_p is still sent');
     const order = [];
     while (sent.length) {
      const payload = sent.shift();
      order.push(payload.type === 'text.done' ? 'done' : payload.request_id);
      if (payload.type === 'text.done') continue;
      provider._onWorkerMessage({data:{type:'audio',data:new Uint8Array(2).buffer}});
      provider._onWorkerMessage({data:{type:'json',msg:{status:'done',request_id:[payload.request_id]}}});
      if (provider._wsPending.filter(p=>p.sent).length > max) throw Error('In-flight limit exceeded');
     }
     const expected = [...Array.from({length:40},(_,i)=>'r'+i), 'done'];
     if (JSON.stringify(order) !== JSON.stringify(expected)) throw Error('Paced send order wrong: '+order.join(','));
     return {phrases:40, maxInFlight:max, textDoneLast:true};
    } finally { provider.dispose(); }
   });
   console.log(name,'pacing',JSON.stringify(pacing));
   await page.click('button');
   const controls=await page.evaluate(async()=>{
    const queue=await import('/extension/dist/index.js');
    const {PocketTtsProvider}=await import('/extension/dist/pocket-tts.js');
    const {initTtsBar}=await import('/extension/dist/tts-bar.js');
    const pcm=await import('/pcm-playback.js');
    const provider=new PocketTtsProvider();
    window._pttsProvider=provider;
    window._pttsAudio=queue.pttsAudio;
    const settings={tts:{enabled:true,currentProvider:'PocketTTS WebSocket'}};
    const cleanup=initTtsBar(settings);
    const wav=new ArrayBuffer(44+96000), header=new DataView(wav);
    const ascii=(offset,text)=>[...text].forEach((char,i)=>header.setUint8(offset+i,char.charCodeAt(0)));
    ascii(0,'RIFF');header.setUint32(4,wav.byteLength-8,true);ascii(8,'WAVE');ascii(12,'fmt ');
    header.setUint32(16,16,true);header.setUint16(20,1,true);header.setUint16(22,1,true);
    header.setUint32(24,24000,true);header.setUint32(28,48000,true);header.setUint16(32,2,true);header.setUint16(34,16,true);
    ascii(36,'data');header.setUint32(40,96000,true);
    const streams=[1,2,3].map(()=>{
     const stream=pcm.createPcmStream(window.context);
     pcm.appendPcm(stream,new Uint8Array(24000*2*2));
     stream.closed=true;
     return stream;
    });
    queue.adp.tracks=streams.map((stream,i)=>({trackId:100+i,msgId:99,text:'Sentence '+i,pending:false,audioStream:stream}));
    queue.adp.playingIdx=-1;
    queue.playNextInQueue();
    await new Promise(r=>setTimeout(r,120));
    const isScheduledAtHandoff = () => streams[1].sources.size > 0 && streams[1].anchorTime === streams[0].nextTime;
    if(!isScheduledAtHandoff()) throw Error('Ready next sentence was not scheduled');
    document.getElementById('ptts-play').click();
    if(streams[0].playing || streams[1].playing || streams[1].sources.size) throw Error('Pause left PCM scheduled');
    const player=window._pttsGetPlayback();
    const pausedAt=player.currentTime;
    await new Promise(r=>setTimeout(r,180));
    if(Math.abs(player.currentTime-pausedAt)>0.01 || !queue.adp.isPlaying) throw Error('Paused clock advanced or playlist skipped');
    document.getElementById('ptts-play').click();
    if(!streams[0].playing || !isScheduledAtHandoff()) throw Error('Resume did not restore the PCM handoff');
    const volume=document.getElementById('ptts-volume');
    volume.value='25';volume.dispatchEvent(new Event('input'));
    if(streams[0].output.gain.value!==0.25 || streams[1].output.gain.value!==0.25) throw Error('Volume did not reach PCM output');
    document.getElementById('ptts-vol-btn').click();
    if(streams[0].output.gain.value!==0) throw Error('Mute failed');
    document.getElementById('ptts-vol-btn').click();
    if(streams[0].output.gain.value!==0.25) throw Error('Unmute failed');
    document.getElementById('ptts-speed').click();
    if(streams[0].playbackRate!==1.1 || [...streams[0].sources].some(source=>Math.abs(source.playbackRate.value-1.1)>0.000001)) throw Error('Speed did not reach scheduled PCM');
    if(streams[1].playbackRate!==1.1 || !isScheduledAtHandoff()) throw Error('Rate change did not reschedule the next sentence');
    const seek=document.getElementById('ptts-seeker');
    seek.value='1.2';seek.dispatchEvent(new Event('input'));seek.dispatchEvent(new Event('change'));
    if(Math.abs(player.currentTime-1.2)>0.05) throw Error('Seek failed');
    if(!isScheduledAtHandoff()) throw Error('Seek did not reschedule the next sentence');
    await new Promise(r=>setTimeout(r,220));
    if(!document.getElementById('ptts-play').querySelector('i').classList.contains('fa-pause') || Number(seek.max)!==2) throw Error('Playback display is stale');
    const plannedHandoff = streams[0].nextTime;
    document.getElementById('ptts-skip').click();
    if(!streams[0].stopped || !streams[1].playing || Math.abs(streams[1].playbackRate-1.1)>0.000001 || streams[1].output.gain.value!==0.25) throw Error('Skip or next-track settings failed: '+JSON.stringify(streams.map(stream=>({stopped:stream.stopped,playing:stream.playing,rate:stream.playbackRate,volume:stream.output.gain.value}))));
    if(streams[1].anchorTime >= plannedHandoff) throw Error('Skip left the next sentence scheduled at the old boundary');
    const stAudio=new Audio(URL.createObjectURL(new Blob([wav],{type:'audio/wav'})));
    stAudio.id='tts_audio';document.body.append(stAudio);
    // Switch providers while a Pocket sentence is still active. Late Pocket
    // media events must not take control back from the selected provider.
    settings.tts.currentProvider='Other TTS';
    await stAudio.play();
    queue.pttsAudio.dispatchEvent(new Event('play'));
    document.getElementById('ptts-play').click();
    if(!stAudio.paused || !streams[1].playing) throw Error('Provider selection did not route pause to tts_audio');
    volume.value='65';volume.dispatchEvent(new Event('input'));
    await new Promise(r=>setTimeout(r,60));
    if(streams[1].output.gain.value!==0.25 || localStorage.getItem('ptts-bar-volume')!=='0.65') throw Error('Other provider volume changed Pocket audio');
    document.getElementById('ptts-speed').click();
    if(Math.abs(stAudio.playbackRate-1.2)>0.000001 || Math.abs(streams[1].playbackRate-1.1)>0.000001 || settings.tts.playback_rate!==1.2) throw Error('Other provider speed routing failed');
    seek.value='0.5';seek.dispatchEvent(new Event('input'));seek.dispatchEvent(new Event('change'));
    await new Promise(r=>setTimeout(r,60));
    if(Math.abs(stAudio.currentTime-0.5)>0.05) throw Error('Other provider seek failed');
    document.getElementById('ptts-play').click();
    await new Promise(r=>setTimeout(r,60));
    if(stAudio.paused) throw Error('Other provider resume failed');
    if(Math.abs(stAudio.volume-0.65)>0.0001) throw Error('Other provider volume failed after resume: '+stAudio.volume);
    const ended=new Promise((resolve,reject)=>{
     const timeout=setTimeout(()=>reject(Error('Other provider skip did not end media')),2000);
     stAudio.addEventListener('ended',()=>{clearTimeout(timeout);resolve();},{once:true});
    });
    document.getElementById('ptts-skip').click();
    await ended;
    if(streams[1].stopped) throw Error('Other provider skip touched Pocket queue');
    let nativeStops=0;
    const nativeStop=document.createElement('button');nativeStop.id='ttsExtensionMenuItem';
    nativeStop.innerHTML='<i id="tts_media_control" class="fa-stop-circle"></i>';
    nativeStop.onclick=()=>{nativeStops++;};document.body.append(nativeStop);
    document.getElementById('ptts-stop').click();
    if(nativeStops!==1) throw Error('Stop did not invoke SillyTavern queue reset');
    nativeStop.remove();
    if(!stAudio.paused || stAudio.getAttribute('src') || streams[1].stopped) throw Error('Other provider stop routing failed');
    stAudio.remove();
    settings.tts.currentProvider='PocketTTS WebSocket';
    document.getElementById('ptts-stop').click();
    if(streams.some(stream=>!stream.stopped) || queue.adp.tracks.length || queue.adp.isPlaying) throw Error('Stop did not clear message');
    // Exercise the same controls on an actual buffered WAV media element.
    queue.adp.tracks=[{trackId:200,msgId:100,text:'Buffered sentence',pending:false,url:URL.createObjectURL(new Blob([wav],{type:'audio/wav'}))}];
    queue.playNextInQueue();
    const deadline=performance.now()+4000;
    while((queue.pttsAudio.paused || !Number.isFinite(queue.pttsAudio.duration)) && performance.now()<deadline) await new Promise(r=>setTimeout(r,20));
    if(queue.pttsAudio.paused || !queue.adp.isPlaying) throw Error('Buffered playback did not start');
    document.getElementById('ptts-play').click();
    if(!queue.pttsAudio.paused) throw Error('Buffered pause failed');
    document.getElementById('ptts-play').click();
    await new Promise(r=>setTimeout(r,100));
    if(queue.pttsAudio.paused) throw Error('Buffered resume failed');
    volume.value='45';volume.dispatchEvent(new Event('input'));
    document.getElementById('ptts-speed').click();
    document.getElementById('ptts-play').click();
    seek.value='0.5';seek.dispatchEvent(new Event('input'));seek.dispatchEvent(new Event('change'));
    await new Promise(r=>setTimeout(r,60));
    if(Math.abs(queue.pttsAudio.volume-0.45)>0.0001 || Math.abs(queue.pttsAudio.playbackRate-1.3)>0.000001 || Math.abs(queue.pttsAudio.currentTime-0.5)>0.05) throw Error('Buffered volume/speed/seek failed: '+JSON.stringify({volume:queue.pttsAudio.volume,rate:queue.pttsAudio.playbackRate,time:queue.pttsAudio.currentTime}));
    document.getElementById('ptts-stop').click();
    if(queue.adp.tracks.length || !queue.pttsAudio.paused) throw Error('Buffered stop failed');
    queue.adp.tracks=[{trackId:201,msgId:101,text:'Waiting for synthesis',pending:true}];
    document.getElementById('ptts-stop').click();
    if(queue.adp.tracks.length) throw Error('Stop did not clear pending message');
    document.getElementById('ptts-playlist').click();
    if(document.getElementById('ptts-playlist-panel').style.display!=='block') throw Error('Playlist toggle failed');
    const enabled=document.createElement('input');enabled.type='checkbox';enabled.id='tts_enabled';enabled.checked=true;document.body.append(enabled);
    queue.adp.tracks=[{trackId:202,msgId:102,text:'Pending when disabled',pending:true}];
    document.getElementById('ptts-toggle').click();
    if(enabled.checked || queue.adp.tracks.length) throw Error('Disable did not stop queue');
    enabled.remove();

    cleanup();
    localStorage.clear();
    queue.pttsAudio.volume=1;queue.pttsAudio.playbackRate=1;
    await window.context.close();
    return {pause:true,resume:true,volume:true,mute:true,speed:true,seek:true,skip:true,stop:true,buffered:true,pendingStop:true,playlist:true,toggle:true,providerSwitch:true};
   });
   console.log(name,'controls',JSON.stringify(controls));

   if(process.env.TTS_TEST_ENDPOINT) {
    await page.click('button');
    const live = await page.evaluate(async endpoint=>{
     const queue = await import('/extension/dist/index.js');
     const {PocketTtsProvider} = await import('/extension/dist/pocket-tts.js');
     const provider = new PocketTtsProvider();
     provider.settings = {...provider.defaultSettings,provider_endpoint:endpoint,voice:'alba',streamingFormat:'live-webm'};
     provider.ready=true;
     provider._pcmContext=window.context;
     window._pttsProvider=provider;
     let played=0;
     const start=provider._startPcmStream.bind(provider);
     provider._startPcmStream=stream=>{played++;start(stream);};
     provider._initWorker();
     queue.adp.active=true;
     queue.adp.lastMsgId=null;
     queue.processNewText('The first sentence is here. The second sentence is here. The third sentence is here.',8);
     queue.flushBuffer();
     provider.sendTextDone();
     const deadline=performance.now()+45000;
     while(queue.adp.tracks.length && performance.now()<deadline) await new Promise(r=>setTimeout(r,50));
     const errors=queue.adp.tracks.filter(t=>t.error).map(t=>t.error);
     provider._closeWorker();
     await window.context.close();
     if(played!==3 || queue.adp.tracks.length) throw Error(`Real server stalled: played=${played},remaining=${queue.adp.tracks.length},errors=${errors}`);
     return {played,remaining:queue.adp.tracks.length};
    },process.env.TTS_TEST_ENDPOINT);
    console.log(name,'real-server',JSON.stringify(live));
   }

  } catch(error) { console.error(name,error.message);process.exitCode=1; }
  finally {await browser?.close();}
 }
 server.close();
})().catch(error=>{console.error(error);server.close();process.exitCode=1;});
