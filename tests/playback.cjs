// Run with node --test tests/playback.cjs after installing jsdom 26.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {JSDOM} = require('jsdom');
const script = require('node:fs').readFileSync(require.resolve('../youtubetv-auto-mute.user.js'),'utf8');
function player(t, options={}, initial={}, restore=false, storage={}, held=false) {
  const dom = new JSDOM('<div class="html5-video-player"><video></video><div class="caption-window"></div></div>',
    {url:'https://tv.youtube.com/watch/test', runScripts:'outside-only',pretendToBeVisual:true});
  const w = dom.window, d = w.document;
  t.after(()=>w.close());
  let time=100000, frame=0;
  const frames=new Map(), saved=Object.assign(storage,{yttp_settings_v5:options});
  w.GM_getValue=(k,v)=>saved[k]??v;
  w.GM_setValue=(k,v)=>saved[k]=v;
  w.setInterval=w.setTimeout=()=>1;
  w.Date.now=w.performance.now=()=>time;
  w.requestAnimationFrame=f=>{frames.set(++frame,f);return frame};
  w.cancelAnimationFrame=id=>frames.delete(id);
  const video=d.querySelector('video'), cc=d.querySelector('.caption-window');
  Object.defineProperties(w.HTMLMediaElement.prototype,{paused:{get:()=>false},readyState:{get:()=>4}});
  Object.assign(video,{volume:.4,...initial});
  w.alert=()=>{};
  if (held) w.sessionStorage.setItem("yttv_manual_hold","1");
  if (restore) w.sessionStorage.setItem("yttp_mute_persist_v5",JSON.stringify({url:w.location.href,t:time}));
  w.eval(script.replace(/\}\)\(\);\s*$/, 'window.api={State,NS,timing591,hybridStep,guardedDecision,newDetector,tick,noteAudioIntent,updateReview,shadowSample,shadowFlag,syncShadow,pairServer,totals,library,get predictions(){return previous}};})();'));
  const {State:s,NS:ui,tick}=w.api;
  function step(line,dt=150) {
    if(line!==undefined) cc.textContent=line;
    time+=dt;
    const pending=[...frames.values()];frames.clear();
    pending.forEach(f=>f(time));
    tick();
  }
  return {w,d,s,ui,video,cc,step,saved};
}
test('preserves quiet playback, native mute and pause',t=>{
  const p=player(t,{}, {volume:.05});
  p.step('hello',3100);
  assert.equal(p.video.volume,.05);
  p.video.muted=true;
  p.w.dispatchEvent(new p.w.KeyboardEvent('keydown',{ctrlKey:true,key:'m'}));
  p.step('hello',3100);
  assert.equal(p.s.enabled,false);
  assert.equal(p.video.muted,true);
});
test('start muted holds through program until speaker clicked',t=>{
  const p=player(t,{startMuted:true});
  assert.equal(p.video.muted,true);
  p.step('and we are back');
  assert.equal(p.video.muted,true);
  assert.equal(p.s.autoMuted,false);
  p.ui.muteBtn.click();p.step();p.step(undefined,1000);
  assert.equal(p.video.muted,false);
  assert.equal(p.video.volume,.4);
});
test('settings save and compact tuning controls',t=>{
  const p=player(t);
  assert.equal(p.ui.btnContainer.style.display,'none');
  p.ui.settingsBtn.click();
  p.d.querySelector('#startMuted').click();
  p.d.querySelector('#yttp-save').click();
  assert.equal(p.saved.yttp_settings_v5.startMuted,true);
  assert.equal(p.video.muted,false);
  p.d.querySelector('#startTuning').click();
  assert.equal(p.ui.btnContainer.style.display,'flex');
  p.ui.tuningBtn.click();
  assert.equal(p.ui.reviewBtn.textContent,"Tuning · 30:00");
  p.ui.reviewBtn.click();
  assert.equal(p.ui.btnContainer.style.display,'none');
  assert.ok(p.d.querySelector('#yttp-tuning-dl'));
});
test('one caption gets one vote',t=>{
  const p=player(t);
  for(let i=0;i<10;i++)p.step('>> hello');
  p.step('>> hello there');
  assert.equal(p.s.programQuorumCount,1);
});
test('one empty sample and bottom sample cannot each count twice',t=>{
  const p=player(t);
  for(let i=0;i<110;i++)p.step('hello');
  p.step('world');p.cc.style.bottom='10px';p.step('world');
  assert.equal(p.s.bottomConsec,1);
  p.step('');assert.equal(p.s.noCcConsec,1);
  p.step('hello');p.step('hello');
  assert.equal(p.s.lastCaptionLossEndMs,0);
  assert.equal(p.video.muted,false);
});
test('absent, lost and frozen captions do not perpetually mute',t=>{
  const p=player(t);
  for(let i=0;i<200;i++){p.step('');assert.equal(p.video.muted,false)}
  p.step('hello');
  for(let i=0;i<45;i++)p.step('');
  assert.equal(p.video.muted,true);
  for(let i=0;i<400;i++)p.step('');
  assert.equal(p.video.muted,false);
  for(let i=0;i<400;i++)p.step('back after this');
  assert.equal(p.video.muted,true);
  p.step(undefined,150);
  assert.equal(p.w.api.predictions[6],false);
  assert.equal(p.video.muted,true);
  for(let i=0;i<15;i++)p.step(undefined,1000);
  assert.equal(p.video.muted,false);
});
test('break beats teaser and active player ad beats program',t=>{
  const p=player(t);
  p.step('COMING UP AFTER THE BREAK');
  assert.equal(p.video.muted,true);
  p.step('and we are back');
  assert.equal(p.video.muted,false);
  p.video.parentNode.classList.add('ad-showing');
  p.step('federal reserve');
  assert.equal(p.video.muted,true);
});
test('low volume mode restores exact value',t=>{
  const p=player(t,{useTrueMute:false},{volume:.2});
  p.step('back after this');assert.equal(p.video.volume,.01);
  p.step('and we are back');assert.equal(p.video.volume,.2);
});
test('user volume change cancels ramp',t=>{
  const p=player(t);
  p.step('back after this');p.step('and we are back');p.step();
  p.video.volume=.13;p.step(undefined,4000);
  assert.equal(p.video.volume,.13);
});
test('player swap releases the old player and respects the new one',t=>{
  const p=player(t);
  p.step('back after this');
  const next=p.d.createElement('video');
  next.volume=.07;p.video.replaceWith(next);p.step();
  assert.equal(next.muted,true);assert.equal(p.video.muted,false);
  p.step('and we are back');p.step(undefined,1000);
  assert.equal(next.volume,.07);
});
test('same-stream reload restores automatic lock, channel switch releases it',t=>{
  const p=player(t,{}, {},true);
  assert.equal(p.video.muted,true);
  p.w.history.pushState({},'', '/watch/other');
  p.step('hello');
  assert.equal(p.video.muted,false);
});
test('manual mute continues across channel changes',t=>{
  const p=player(t,{startMuted:true});
  p.w.history.pushState({},'', '/watch/other');
  assert.equal(p.video.muted,true);
  p.step('and we are back');
  assert.equal(p.video.muted,true);
});
test('native unmute takes priority over ad lock',t=>{
  const p=player(t);
  p.step('back after this');
  p.w.api.noteAudioIntent({isTrusted:true,type:"keydown",key:"m",composedPath:()=>[]});
  p.video.muted=false;p.step();
  assert.equal(p.video.muted,false);
});
test('a prior explicit correction boosts a recurring caption only when enabled',t=>{
  const p=player(t,{learnCorrections:true});
  const line='a tiny green bird sat quietly in a tree';
  p.step(line);
  assert.equal(p.video.muted,false);
  p.ui.flagBtn.click();
  p.step('and we are back');
  p.step(line);
  assert.ok(p.s.lastSignals.some(x=>x.source==='correction'));
  assert.equal(p.video.muted,true);
});
for (const ms of [50,150,500]) test('break and return with '+ms+' ms polls',t=>{
  const p=player(t,{intervalMs:ms});
  p.step('back after this',ms);
  assert.equal(p.video.muted,true);
  for(let i=0;i<3000;i+=ms)p.step(undefined,ms);
  p.step('welcome back to squawk',ms);
  assert.equal(p.video.muted,false);
  p.step(undefined,1000);
  assert.equal(p.video.volume,.4);
});

const recurring='a tiny green bird quietly rested near the wooden garden fence';
test('shadow thresholds diverge without changing production audio',t=>{
  const p=player(t);
  const sample=p.w.api.shadowSample;
  sample('hello',[],62,true,true,false,{shouldMute:false},false,false);
  assert.deepEqual([...p.w.api.predictions.slice(0,5)],[false,true,false,false,false]);
  assert.equal(p.video.muted,false);
  assert.equal(p.s.adLockUntil,0);
  sample('other',[],66,true,true,false,{shouldMute:true},false,false);
  assert.deepEqual([...p.w.api.predictions.slice(0,5)],[true,true,false,true,true]);
});
test('fingerprints survive punctuation and changed caption boundaries in adaptive mode only',t=>{
  const p=player(t);
  p.step(recurring);
  p.w.api.shadowFlag(recurring,false);
  assert.ok(p.w.api.library.size>1);
  p.w.history.pushState({},'', '/watch/next');
  p.step('green bird quietly rested near the wooden garden fence!');
  assert.equal(p.w.api.totals.matches,1);
  assert.equal(p.w.api.predictions[3],true);
  assert.equal(p.video.muted,false);
  assert.equal(p.s.autoMuted,false);
  p.w.api.shadowFlag(recurring,true);
  p.step('another sentence');
  p.step(recurring);
  assert.equal(p.w.api.totals.matches,1);
});
test('player labels learn locally and expire after 30 days',t=>{
  const p=player(t);
  p.video.parentNode.classList.add('ad-showing');
  p.step(recurring);
  assert.ok(p.w.api.library.size>1);
  assert.equal(p.w.api.totals.matches,0);
  p.video.parentNode.classList.remove('ad-showing');
  p.step('hello',31*86400000);
  p.step(recurring);
  assert.equal(p.w.api.totals.matches,0);
});
test('shadow off disables sampling and learning',t=>{
  const p=player(t,{shadowMode:false});
  p.step(recurring);
  p.ui.flagBtn.click();
  assert.equal(p.w.api.library.size,0);
  assert.equal(p.w.api.totals.watched,0);
});
test('unaltered audio decisions over 1200 synthetic ticks',t=>{
  const a=player(t), b=player(t,{shadowMode:false});
  const lines=['coming up','back after this',recurring,'', 'and we are back','>> MARKET TODAY','federal reserve'];
  for(let i=0;i<1200;i++){
    const line=lines[Math.floor(i/13)%lines.length];
    a.step(line); b.step(line);
    assert.equal(a.video.muted,b.video.muted);
    assert.equal(a.video.volume,b.video.volume);
    assert.equal(a.s.phase,b.s.phase);
  }
});
test('encryption, retry, receipt, no text and no upload before pairing',async t=>{
  const p=player(t,{startMuted:true}), w=p.w, packets=[];
  const key=require('node:crypto').randomBytes(32);
  Object.defineProperty(w.crypto,'subtle',{value:require('node:crypto').webcrypto.subtle});
  w.TextEncoder=TextEncoder;
  w.prompt=()=>key.toString('hex');
  w.GM_xmlhttpRequest=req=>{
    const data=Buffer.from(req.data,'hex');
    const dec=require('node:crypto').createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
    dec.setAAD(Buffer.from('yttv-1'));
    dec.setAuthTag(data.subarray(-16));
    const batch=JSON.parse(Buffer.concat([dec.update(data.subarray(12,-16)),dec.final()]));
    packets.push(batch);
    req.onload({status:200,responseText:packets.length===1?'wrong':batch.id});
  };
  await w.api.syncShadow(true);
  assert.equal(packets.length,0);
  w.api.pairServer();
  for(let i=0;i<100 && !packets.length;i++) await new Promise(r=>setTimeout(r,5));
  p.step(recurring);p.step("back after this");p.step("and we are back");
  await w.api.syncShadow();
  assert.equal(packets.length,4);
  assert.equal(packets[3].trace.rows.length,3);
  assert.equal(packets[0].id,packets[1].id);
  assert.ok(packets[2].metrics.watched>0);
  assert.equal(p.video.muted,true);
  assert.equal(packets[2].metrics.productionMuted,150);
  const m=packets[2].metrics;
  assert.equal(m.manualHold,1);assert.equal(m.playerMuted,1);
  assert.equal(m.manualMs,m.watched);
  p.ui.softFlagBtn.click();p.ui.flagBtn.click();
  p.ui.muteBtn.click();p.step();
  await w.api.syncShadow(true);
  const next=packets[4].metrics;
  assert.deepEqual(packets.filter(p=>p.snapshot).map(p=>p.snapshot.kind),["flag","correction"]);
  assert.ok(packets[5].snapshot.hold);
  assert.equal(packets[5].snapshot.override,"manual");
  assert.deepEqual(packets[5].snapshot.frame,[packets[3].trace.sid,0,2]);
  assert.equal(packets[3].trace.rows[0][1]&256,256);
  assert.equal(p.saved.yttv_replay_outbox_1.length,0);
  assert.ok(!JSON.stringify(packets).includes("and we are back"));
  assert.equal(m.activeTuning,0);assert.equal(next.activeTuning,1);assert.equal(next.activeMs,150);
  assert.equal(next.manualHold,0);assert.equal(next.flags,2);
  assert.equal(next.manualFlags,2);assert.equal(next.softFlags,1);assert.equal(next.corrections,1);
  assert.ok(!JSON.stringify(packets).includes('bird'));
  assert.equal(p.saved.yttv_outbox_1.length,0);
});
test('a later commercial matches, the initial airing cannot train on itself',t=>{
  const p=player(t);
  p.video.parentNode.classList.add('ad-showing');
  p.step(recurring);
  p.step(recurring+' today');
  assert.equal(p.w.api.totals.matches,0);
  p.video.parentNode.classList.remove('ad-showing');
  p.step('and we are back',121000);
  p.step(recurring);
  assert.equal(p.w.api.totals.matches,1);
  assert.equal(p.w.api.predictions[3],true);
  assert.equal(p.video.muted,false);
});

test('explicit manual hold survives repeated player unmutes, sleep, swaps and returns',t=>{
  const p=player(t);
  p.ui.muteBtn.click();
  assert.equal(p.video.muted,true);
  assert.equal(p.w.sessionStorage.getItem('yttv_manual_hold'),'1');
  for (const text of ['back after this','and we are back','hello']) {
    p.video.muted=false;
    p.video.dispatchEvent(new p.w.Event('volumechange'));
    assert.equal(p.video.muted,true);
    p.step(text,3600000);
    assert.equal(p.s.manualMuteActive,true);
    assert.equal(p.video.muted,true);
  }
  const next=p.d.createElement('video');
  p.video.replaceWith(next);
  p.step('and we are back');
  assert.equal(next.muted,true);
  next.muted=false;
  p.step();
  assert.equal(next.muted,true);
  p.ui.muteBtn.click();p.step();
  assert.equal(next.muted,false);
  assert.equal(p.w.sessionStorage.getItem('yttv_manual_hold'),null);
});
test('reload preserves speaker hold, shadow and tuning still track actual decisions',t=>{
  const p=player(t,{}, {},false,{},true);
  assert.equal(p.video.muted,true);
  p.ui.settingsBtn.click();p.d.querySelector("#startTuning").click();
  p.step('hello');
  p.step('back after this');
  p.step('and we are back',1000);
  assert.equal(p.video.muted,true);
  assert.equal(p.w.api.totals.productionMuted,1000);
  assert.ok(p.w.api.totals.watched>1000);
  assert.equal(p.s.tuningSnapshots.filter(x=>x.autoMuted).length,1);
  assert.ok(p.s.tuningSnapshots.every(x=>x.manualHold && x.muted && x.autoReason));
  p.ui.tuningBtn.click();
  assert.match(p.d.documentElement.textContent,/Predicted ad: 33%/);
});
test('v5.1.0 identity and existing pairing survive an in-place update and settings save',t=>{
  assert.match(script,/^\/\/ @name +YTTV Auto-Mute \(v5\.1\.0\)$/m);
  assert.match(script,/^\/\/ @namespace +http:\/\/tampermonkey\.net\/$/m);
  const key='a'.repeat(64), data={yttv_pair_1:key};
  const p=player(t,{}, {},false,data);
  p.ui.settingsBtn.click();
  assert.match(p.d.querySelector('#shadowStats').textContent,/Paired locally/);
  p.d.querySelector('#yttp-save').click();
  assert.equal(data.yttv_pair_1,key);
  assert.ok(!JSON.stringify(data.yttp_settings_v5).includes(key));
});
test('speaker hold interrupts a fade without losing original volume',t=>{
  const p=player(t);
  p.step('back after this');p.step('and we are back');p.step();
  p.ui.muteBtn.click();p.step(undefined,1000);
  assert.equal(p.video.muted,true);
  p.ui.muteBtn.click();p.step();p.step(undefined,1000);
  assert.equal(p.video.volume,.4);
});

test('everyday buttons correct in both directions without starting a session',t=>{
  const p=player(t,{showTuningUI:true});
  p.step('federal reserve');
  const {flagBtn,softFlagBtn,tuningRow}=p.ui;
  assert.equal(flagBtn.parentNode,softFlagBtn.parentNode);
  assert.equal(tuningRow.style.display,'none');
  assert.equal(flagBtn.textContent,'Mute ad');
  flagBtn.click();
  p.step(undefined,1000);
  assert.equal(p.video.muted,true);
  assert.equal(flagBtn.textContent,'Unmute show');
  flagBtn.click();
  p.step(undefined,1000);
  assert.equal(p.video.muted,false);
  assert.equal(p.video.volume,.4);
  assert.equal(flagBtn.textContent,'Mute ad');
  assert.equal(p.w.api.totals.corrections,2);
  assert.equal(p.s.tuningActive,false);
});
test('flag only logs show and ad errors without changing playback or the lock',t=>{
  const p=player(t,{showTuningUI:true});
  p.step('hello');
  p.ui.softFlagBtn.click();
  assert.equal(p.video.muted,false);
  assert.equal(p.s.autoMuted,false);
  p.step('back after this');
  const lock=p.s.adLockUntil;
  p.ui.softFlagBtn.click();
  assert.equal(p.video.muted,true);
  assert.equal(p.s.autoMuted,true);
  assert.equal(p.s.adLockUntil,lock);
  assert.equal(p.w.api.totals.softFlags,2);
  assert.equal(p.w.api.totals.corrections,0);
  assert.equal(p.s.tuningActive,false);
});
test('marking a show never releases the manual speaker lock',t=>{
  const p=player(t,{showTuningUI:true,startMuted:true});
  p.step('back after this');
  assert.equal(p.ui.flagBtn.textContent,'Mark show');
  p.ui.flagBtn.click();
  assert.equal(p.ui.flagBtn.textContent,'Mark ad');
  assert.equal(p.s.manualMuteActive,true);
  assert.equal(p.video.muted,true);
  assert.equal(p.w.api.totals.manualFlags,1);
});
test('timed session tools appear only while recording',t=>{
  const p=player(t,{showTuningUI:true});
  p.ui.settingsBtn.click();
  p.d.querySelector('#startTuning').click();
  assert.equal(p.ui.tuningRow.style.display,'flex');
  const end=p.s.tuningEndMs;
  p.ui.addMinBtn.click();
  assert.equal(p.s.tuningEndMs,end+60000);
  p.ui.tuningBtn.click();
  assert.equal(p.s.tuningActive,false);
  assert.equal(p.ui.tuningRow.style.display,'none');
  assert.equal(p.ui.btnContainer.style.display,'flex');
});
test('feedback renews 30 minutes, passive predictions never renew or count as labels',t=>{
  const p=player(t,{showTuningUI:true});
  const {reviewBtn,softFlagBtn,flagBtn}=p.ui;
  assert.equal(reviewBtn.textContent,'Passive');
  p.step('hello');
  softFlagBtn.click();
  assert.equal(reviewBtn.textContent,'Tuning · 30:00');
  p.step('hello',1799000);p.w.api.updateReview();
  assert.equal(reviewBtn.textContent,'Tuning · 0:01');
  flagBtn.click();
  assert.equal(reviewBtn.textContent,'Tuning · 30:00');
  p.step('hello',1799500);
  const before=p.w.api.totals.activeMs;
  p.step('back after this',1000);p.w.api.updateReview();
  assert.equal(reviewBtn.textContent,'Passive');
  assert.equal(p.w.api.totals.activeMs-before,500);
  p.step('hello',1000);
  assert.equal(p.w.api.totals.activeMs-before,500);
  assert.equal(p.w.api.totals.flags,2);
});
test('tuning indicator starts and ends observation without recording, flags or audio changes',t=>{
  const p=player(t,{showTuningUI:true});
  p.ui.reviewBtn.click();
  p.step('hello',1000);
  p.ui.reviewBtn.click();
  p.step('hello',1000);
  assert.equal(p.w.api.totals.activeMs,1000);
  assert.equal(p.w.api.totals.watched,2000);
  assert.equal(p.w.api.totals.flags,0);
  assert.equal(p.s.tuningActive,false);
  assert.equal(p.video.muted,false);
});

test('two flags retain the original decisions, thresholds and label for each click',t=>{
  const p=player(t,{confidenceThreshold:60});
  p.step('back after this');
  p.ui.flagBtn.click();
  assert.equal(p.video.muted,false);
  p.step('and we are back');
  p.ui.softFlagBtn.click();
  const [first,second]=p.saved.yttp_feedback_log.map(e=>e.snapshot);
  assert.equal(first.kind,'correction');
  assert.equal(first.expected,'show');
  assert.equal(first.player,1);
  assert.equal(first.modes.production.mute,true);
  assert.equal(first.modes.production.reason,'CONFIDENCE_HIGH');
  assert.equal(first.modes.production.lock,45);
  assert.equal(first.modes.aggressive.threshold,55);
  assert.equal(first.modes.conservative.threshold,65);
  assert.ok(first.signals.some(([key])=>key==='breakCue'));
  assert.equal(second.expected,'ad');
  assert.equal(second.modes.production.reason,'returnFromBreak');
  assert.equal(second.override,'unmute');
  assert.equal(second.kind,'flag');
  assert.equal(second.reviewing,true);
  p.ui.settingsBtn.click();
  p.d.querySelector('#flagTitle').click();
  const panel=p.d.querySelector('#flagSnapshots').textContent;
  assert.match(panel,/labeled show/);
  assert.match(panel,/labeled ad/);
  assert.match(panel,/Conservative/);
});
test('adaptive fingerprint explains a disagreement without leaking text',t=>{
  const p=player(t);
  p.step(recurring);p.ui.softFlagBtn.click();
  p.step('hello');p.step(recurring);p.ui.softFlagBtn.click();
  const snap=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(snap.modes.adaptive.bonus,20);
  assert.equal(snap.modes.adaptive.mute,true);
  assert.equal(snap.modes.production.mute,false);
  assert.ok(!JSON.stringify(snap).includes('bird'));
});
test('stale prediction is explicitly unscored',t=>{
  const p=player(t);
  p.step('back after this');
  Object.defineProperty(p.video,'paused',{value:true});
  p.step(undefined,5000);
  p.ui.softFlagBtn.click();
  const snap=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(snap.age,-1);
  assert.equal(Object.keys(snap.modes).length,0);
  assert.equal(p.w.api.totals.flags,0);
});

test('repeated unrequested player unmutes during an ad lock are repaired',t=>{
  const p=player(t,{confidenceThreshold:60});
  p.step('back after this');
  for(let i=0;i<5;i++) {
    p.video.muted=false;
    p.video.dispatchEvent(new p.w.Event('volumechange'));
    assert.equal(p.video.muted,true);
    assert.equal(p.s.manualOverrideUntil,0);
    p.step(undefined,1500);
  }
  p.step('and we are back');
  assert.equal(p.video.muted,false);
});
test('unmute control click still overrides the ad lock temporarily',t=>{
  const p=player(t);
  p.step('back after this');
  const btn=p.d.createElement('button');
  btn.setAttribute('aria-label','Unmute (m)');
  p.w.api.noteAudioIntent({isTrusted:true,type:'pointerdown',composedPath:()=>[btn]});
  p.video.muted=false;
  p.step();
  assert.equal(p.video.muted,false);
  p.step(undefined,8100);
  assert.equal(p.video.muted,true);
});
test('unrelated clicks and expired gestures do not release commercial mute',t=>{
  const p=player(t);
  p.step('back after this');
  p.w.api.noteAudioIntent({isTrusted:true,type:'keydown',key:'m',composedPath:()=>[]});
  p.step(undefined,1100);
  p.w.api.noteAudioIntent({isTrusted:true,type:'pointerdown',composedPath:()=>[p.video]});
  p.video.muted=false;p.step();
  assert.equal(p.video.muted,true);
});

test('production bridges a gap while v5.2 would release and match a show flag',t=>{
  const p=player(t,{confidenceThreshold:60,volumeRampMs:0});
  p.step('back after this');
  assert.equal(p.w.api.predictions[4],true);
  p.step('>> federal reserve');
  assert.equal(p.video.muted,true);
  assert.equal(p.w.api.predictions[4],true);
  p.ui.softFlagBtn.click();
  const snap=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(snap.expected,'show');
  assert.equal(snap.modes.production.lock,15);
  assert.equal(snap.modes.legacy520.mute,false);
  assert.equal(p.w.api.totals.legacy520Correct,1);
  const row=p.saved.yttp_feedback_log.at(-1).snapshot.modes.breakHold;
  assert.equal(row.reason,'HOLD_WAIT');
  assert.equal(row.threshold,60);
  assert.equal(p.w.api.totals.breakHoldCorrect,0);
  for(let i=0;i<3;i++)p.step('>> federal reserve',1000);
  p.step('back after this',1000);
  const m=p.w.api.totals;
  assert.equal(m.bridged,1);
  assert.equal(m.breakHoldDiff,0);
  assert.equal(m.hold15Bridged,1);
  assert.equal(m.legacy520Diff,4000);
  assert.equal(m.productionMuted,m.legacy520Muted+4000);
  assert.equal(m.legacy520Changes-m.productionChanges,2);
  assert.equal(m.delayed,0);
});
test('Break Hold releases on clear return, distinct program lines or timeout',t=>{
  const p=player(t);
  p.step('back after this');p.step('and we are back');
  assert.equal(p.w.api.predictions[4],false);
  p.step('back after this');p.step('>> federal reserve');
  p.step('>> federal reserve meeting',1000);
  assert.equal(p.w.api.predictions[4],true);
  p.step('treasury yield',1000);
  assert.equal(p.w.api.predictions[4],false);
  assert.equal(p.w.api.totals.delayMs,2000);
  p.step('back after this');p.step('>> federal reserve');
  for(let i=0;i<5;i++)p.step(undefined,1000);
  assert.equal(p.w.api.predictions[4],true);
  p.step(undefined,1000);
  assert.equal(p.w.api.predictions[4],false);
  assert.equal(p.w.api.totals.delayMs,8000);
  assert.equal(p.w.api.totals.delayed,2);
});
test('Break Hold cannot cross channel changes or gaps in playback',t=>{
  const p=player(t);
  p.step('back after this');p.step('>> federal reserve');
  p.step('hello',10000);
  assert.equal(p.w.api.predictions[4],false);
  p.step('back after this');p.step('>> federal reserve');
  p.w.history.pushState({},'', '/watch/next');p.step('hello');
  assert.equal(p.w.api.predictions[4],false);
  assert.equal(p.w.api.totals.bridged,0);
});

test('confirmed ad survives loss for 90s plus one bounded grace period',t=>{
  const p=player(t,{confidenceThreshold:60});
  p.step('hello');
  p.ui.flagBtn.click();
  for(let i=1;i<=120;i++){
    p.step('',1000);
    if(i===46) assert.equal(p.w.api.predictions[5],false);
    if(i===91){
      p.ui.softFlagBtn.click();
      const rows=p.saved.yttp_feedback_log.at(-1).snapshot.modes;
      assert.equal(rows.production.reason,'CC_EXTENSION');
      assert.equal(rows.legacy516.reason,'CC_UNAVAILABLE');
      assert.equal(rows.production.threshold,60);
    }
    assert.equal(p.w.api.predictions[6],i<105);
    assert.equal(p.video.muted,i<120);
  }
});

test('isolated and appended cues cannot break a lock, independent lines can',t=>{
  const p=player(t,{confidenceThreshold:60});
  p.step('back after this');
  p.step('federal reserve');
  assert.equal(p.w.api.predictions[5],false);
  assert.equal(p.video.muted,true);
  p.step('federal reserve meeting',1000);
  assert.equal(p.video.muted,true);
  p.step('treasury yield',1000);
  assert.equal(p.w.api.predictions[6],false);
  assert.equal(p.video.muted,true);
  p.step('>> next guest');
  assert.equal(p.video.muted,false);
  p.ui.flagBtn.click();
  p.step('and we are back');
  assert.equal(p.video.muted,false);
});

test('hold windows run independently and only production touches audio',t=>{
  const p=player(t);
  p.step('back after this');
  p.step('>> federal reserve');
  for(let i=1;i<=30;i++){
    p.step(undefined,1000);
    assert.equal(p.video.muted,i<15);
    assert.equal(p.w.api.predictions[4],i<6);
    assert.equal(p.w.api.predictions[6],false);
    assert.equal(p.w.api.predictions[7],i<30);
  }
  assert.equal(p.w.api.totals.hold15DelayMs,15000);
  assert.equal(p.w.api.totals.hold30DelayMs,30000);
  p.step('back after this');
  p.step('>> federal reserve');
  for(let i=0;i<16;i++)p.step(undefined,1000);
  p.step('back after this');
  assert.equal(p.w.api.totals.hold15Bridged,0);
  assert.equal(p.w.api.totals.hold30Bridged,1);
});

test('production hold works without telemetry and a show correction cancels it',t=>{
  for(const shadowMode of [true,false]){
    const p=player(t,{shadowMode,volumeRampMs:0});
    p.step('back after this');
    p.step('>> federal reserve');
    for(let i=0;i<7;i++)p.step(undefined,1000);
    assert.equal(p.video.muted,true);
    assert.equal(p.s.autoMuted,true);
    p.ui.flagBtn.click();
    assert.equal(p.video.muted,false);
    for(let i=0;i<10;i++)p.step(undefined,1000);
    assert.equal(p.video.muted,false);
    if(!shadowMode)assert.equal(p.w.api.totals.watched,0);
  }
});
test('explicit return bypasses an in-progress production hold',t=>{
  const p=player(t);
  p.step('back after this');p.step('>> federal reserve');
  assert.equal(p.video.muted,true);
  p.step('and we are back',1000);
  assert.equal(p.video.muted,false);
  assert.equal(p.w.api.totals.hold15DelayMs,1000);
});

test('channel detection splits queued playback and flags across watches, including offline retry',async t=>{
  const p=player(t,{}, {},false,{yttv_pair_1:'a'.repeat(64)}), w=p.w;
  Object.defineProperty(w.crypto,'subtle',{value:require('node:crypto').webcrypto.subtle});
  w.TextEncoder=TextEncoder;
  w.GM_xmlhttpRequest=req=>req.onerror();
  const container=p.video.parentElement;
  container.dataset.networkName='CNBC HD';
  p.step('private caption',1100);p.step(undefined,1000);
  p.ui.softFlagBtn.click();
  w.history.pushState({},'', '/watch/game');
  p.step('ESPN',150);
  p.ui.settingsBtn.click();
  const stats=p.d.querySelector('#shadowStats');
  p.d.querySelector('#shadowTitle').click();
  assert.match(stats.textContent,/Channel · Unknown/);
  container.dataset.networkName='Fox Sports 1';
  p.step('private football text',1100);p.step(undefined,1000);
  p.ui.softFlagBtn.click();
  await w.api.syncShadow();
  const queue=p.saved.yttv_outbox_1;
  assert.deepEqual(Array.from(queue.filter(x=>x.snapshot),x=>x.channel),['CNBC','FS1']);
  for(const name of ['CNBC','FS1']){
    const rows=queue.filter(x=>x.metrics && x.channel===name);
    assert.equal(rows.length,1);
    assert.equal(rows[0].metrics.flags,1);
    assert.equal(rows[0].metrics.watched,1000);
  }
  assert.ok(!JSON.stringify(queue).includes('private'));
  container.dataset.networkName='NBC';
  await w.api.syncShadow(true);
  assert.equal(p.saved.yttv_outbox_1[0].channel,'CNBC');
});

test('Bloomberg labels report Bloomberg TV without matching captions or unrelated titles',t=>{
  const p=player(t);
  const container=p.video.parentElement;
  const channel=()=>p.w.api.shadowFlag('',false,true).channel;
  p.d.title='Interview with Michael Bloomberg - YouTube TV';
  p.step('Bloomberg',1100);
  assert.equal(channel(),'Unknown');
  for(const label of ['Bloomberg','Bloomberg TV','Bloomberg TV+ 4K','BLOOMBERG HD']){
    container.dataset.networkName=label;
    p.step('ordinary program',1100);
    assert.equal(channel(),'Bloomberg TV',label);
  }
  delete container.dataset.networkName;
  p.d.title='Market coverage - Bloomberg - YouTube TV';
  assert.equal(channel(),'Bloomberg TV');
  p.d.title='YouTube TV';
  container.insertAdjacentHTML('beforeend','<img class="network-logo" alt="Bloomberg logo">');
  assert.equal(channel(),'Bloomberg TV');
  container.dataset.networkName='CNBC';
  assert.equal(channel(),'Unknown');
});

test('channel reporting ignores captions and unrelated logos, handles conflicts and clears overrides',t=>{
  const p=player(t);
  p.step('CNBC');
  p.ui.settingsBtn.click();
  const picker=p.d.querySelector('#reportChannel');
  const read=()=>{
    p.d.querySelector('#shadowTitle').click();
    return p.d.querySelector('#shadowStats').textContent.split('\n')[0];
  };
  p.d.body.insertAdjacentHTML('beforeend','<img alt="CNBC" class="network-logo">');
  assert.match(read(),/Unknown/);
  Object.defineProperty(p.w.navigator,'mediaSession',{value:{metadata:{artist:'CBS (KCNC)',title:'Private game'}}});
  assert.match(read(),/CBS/);
  p.d.title='Private title - ESPN - YouTube TV';
  assert.match(read(),/Unknown/);
  picker.value='NBC';picker.dispatchEvent(new p.w.Event('change'));
  assert.match(read(),/NBC.*manual/);
  p.w.history.pushState({},'', '/watch/second');
  p.step('hello');
  assert.match(read(),/Unknown.*auto/);
  p.video.parentElement.insertAdjacentHTML('beforeend','<img class="network-logo" alt="CNBC logo">');
  assert.match(read(),/CNBC/);
});

test('Confirmed Break stays muted through ad dialogue after correction without changing the player',t=>{
  const p=player(t,{volumeRampMs:0});
  p.step('ordinary speech');
  p.ui.flagBtn.click();
  const first=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(first.modes.confirmedBreak.mute,false);
  assert.equal(p.w.api.totals.confirmedBreakCorrect,0);
  for(let i=0;i<12;i++)p.step('>> speaking now '+i,1000);
  assert.equal(p.video.muted,false);
  assert.equal(p.w.api.predictions[0],false);
  assert.equal(p.w.api.predictions[8],true);
  p.ui.flagBtn.click();
  const second=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(second.modes.confirmedBreak.reason,'CONFIRMED_BREAK');
  assert.equal(second.modes.confirmedBreak.votes,0);
  assert.equal(second.modes.confirmedBreak.lock,78);
  assert.equal(p.w.api.totals.confirmedBreakCorrect,1);
  p.step('and we are back');
  assert.equal(p.w.api.predictions[8],false);
  assert.equal(p.video.muted,false);
});

test('Confirmed Break needs distinct timely play-by-play after a soft flag',t=>{
  const p=player(t);
  p.step('hello');
  p.ui.softFlagBtn.click();
  p.step('first and ten');
  p.step('first and ten at the yard line',1000);
  assert.equal(p.w.api.predictions[8],true);
  assert.equal(p.video.muted,false);
  for(let i=0;i<8;i++)p.step(undefined,1000);
  p.step('at the line of scrimmage');
  assert.equal(p.w.api.predictions[8],true);
  p.step('third and 7');
  assert.equal(p.w.api.predictions[8],false);
  assert.equal(p.w.api.totals.confirmedBreakMuted,p.w.api.totals.productionMuted+p.w.api.totals.confirmedBreakDiff);
});

test('Confirmed Break expires at 90 seconds, clears on show feedback, gaps and route changes',t=>{
  const p=player(t);
  p.step('hello');
  p.ui.softFlagBtn.click();
  for(let i=1;i<=90;i++){
    p.step('>> dialogue '+i,1000);
    assert.equal(p.w.api.predictions[8],i<90);
  }
  p.ui.flagBtn.click();
  p.step('>> hello');
  p.ui.flagBtn.click();
  p.step('ordinary speech');
  assert.equal(p.w.api.predictions[8],false);
  p.ui.softFlagBtn.click();
  p.step('ordinary speech',4000);
  assert.equal(p.w.api.predictions[8],false);
  p.ui.softFlagBtn.click();
  p.step('ordinary speech');
  assert.equal(p.w.api.predictions[8],true);
  p.w.history.pushState({},'', '/watch/another');
  p.step('ordinary speech');
  assert.equal(p.w.api.predictions[8],false);
});

function sportsReplay(t, settings={}) {
  const p=player(t,settings);
  p.video.parentElement.dataset.networkName='ABC';
  const step=(line,ms=1000)=>{
    p.video.currentTime+=ms/1000;
    p.step(line,ms);
  };
  function prepare() {
    step('game');
    let line='the ball';
    step(line);
    for(let i=0;i<12;i++) step(line+=' down');
    for(let i=0;i<10;i++) step('block '+i);
  }
  return {...p,advance:step,prepare};
}
test('Adaptive Sports independently predicts the break and releases on first rolling return',t=>{
  const p=sportsReplay(t);
  p.prepare();
  assert.equal(p.w.api.predictions[9],false);
  p.advance('other line');
  const snap=p.w.api.shadowFlag('',false,true);
  assert.equal(snap.channel,'ABC');
  assert.equal(snap.modes.adaptiveSports.reason,'SPORTS_BREAK');
  assert.equal(snap.modes.adaptiveSports.lock,240);
  assert.equal(snap.modes.adaptiveSports.score,12);
  assert.equal(snap.modes.production.mute,false);
  assert.equal(p.video.muted,false);
  assert.equal(p.w.api.totals.adaptiveSportsCorrect,1);
  p.advance('short passage');
  p.advance('short passage continued');
  assert.equal(p.w.api.shadowFlag('',true,true).modes.adaptiveSports.reason,'SPORTS_RETURN');
  assert.equal(p.w.api.totals.adaptiveSportsMuted,2000);
  assert.equal(p.w.api.totals.adaptiveSportsActiveMuted,2000);
  assert.equal(p.w.api.totals.adaptiveSportsDiff,2000);
  assert.equal(p.w.api.totals.adaptiveSportsCorrect,2);
  assert.equal(p.video.muted,false);
  p.ui.settingsBtn.click();
  p.d.querySelector('#shadowTitle').click();
  assert.match(p.d.querySelector('#shadowStats').textContent,/Adaptive Sports/);
});
test('Adaptive Sports ignores caption loss alone and extra polls, resets on seek, gap and channel change',t=>{
  for (const event of ['missing','seek','gap','channel','stall','player']) {
    const p=sportsReplay(t);
    p.prepare();
    if(event==='missing'){
      for(let i=0;i<30;i++) p.advance('');
      assert.equal(p.w.api.predictions[9],false);
      continue;
    }
    p.advance('other line');
    assert.equal(p.w.api.predictions[9],true);
    for(let i=0;i<4;i++)p.step('other line continued',100);
    assert.equal(p.w.api.predictions[9],true);
    if(event==='seek')p.video.currentTime+=20;
    if(event==='channel')p.video.parentElement.dataset.networkName='ESPN';
    if(event==='player')p.video.replaceWith(p.video.cloneNode());
    if(event==='stall')p.step('unrelated',1000);
    else p.advance('unrelated',event==='gap'?3000:1000);
    assert.equal(p.w.api.predictions[9],false,event);
  }
});
test('Adaptive Sports bounds the hold, preserves manual mute and stays off when shadows are disabled',t=>{
  const p=sportsReplay(t,{startMuted:true});
  p.prepare();
  p.advance('other line');
  for(let i=1;i<=240;i++){
    p.advance('new '+i);
    assert.equal(p.w.api.predictions[9],i<240);
  }
  assert.equal(p.w.api.shadowFlag('',true).modes.adaptiveSports.reason,'SPORTS_LIMIT');
  assert.equal(p.video.muted,true);
  assert.equal(p.s.manualMuteActive,true);
  const off=sportsReplay(t,{shadowMode:false});
  off.prepare();off.advance('other line');
  assert.equal(off.w.api.totals.watched,0);
  assert.equal(off.w.api.shadowFlag('',false),null);
});

function commentaryReplay(t, options={}) {
  const p=sportsReplay(t,{confidenceThreshold:65,...options});
  p.advance('HERE ARE THE TWO TEAMS AT THE LINE OF SCRIMMAGE AFTER THAT LAST PLAY');
  p.advance('ONE RUN TO THE LEFT AND ANOTHER TO THE RIGHT PUT THE TEAM AT MIDFIELD');
  let line='THE LINE OF SCRIMMAGE IS CLOSE TO THE FIELD GOAL LINE';
  for(let i=0;i<24;i++)p.advance(line+=' NOW');
  p.ui.reviewBtn.click();
  p.gap=ms=>{for(let i=0;i<ms;i+=100)p.advance('',100);};
  return p;
}
test('Commentary Guard skips short caption-loss locks without changing production or its hold counters',t=>{
  for (const duration of [6000,8900]) {
    const p=commentaryReplay(t);
    p.gap(duration);
    assert.equal(p.video.muted,true);
    const snap=p.w.api.shadowFlag('',true,true);
    assert.equal(Object.keys(snap.modes).length,14);
    assert.equal(snap.modes.production.mute,true);
    assert.equal(snap.modes.commentaryGuard.mute,false);
    assert.equal(snap.modes.commentaryGuard.reason,'COMMENTARY_GAP');
    assert.equal(snap.modes.commentaryGuard.lock,0);
    assert.equal(p.w.api.totals.commentaryGuardCorrect,1);
    assert.equal(p.w.api.totals.productionCorrect,0);
    p.cc.style.bottom='10px';
    for(let i=0;i<8;i++)p.advance('THE FIELD IS OPEN AND THE BALL WAS PASSED TO THE LEFT SIDE',100);
    const recovered=p.w.api.shadowFlag('',true,true);
    assert.equal(recovered.modes.production.score,68);
    assert.equal(recovered.modes.commentaryGuard.reason,'COMMENTARY_RETURN');
    assert.equal(recovered.modes.commentaryGuard.mute,false);
    assert.equal(p.w.api.totals.commentaryGuardActiveDiff,p.w.api.totals.productionMuted);
    p.cc.style.bottom='';
    p.advance('and we are back',100);
    assert.equal(p.w.api.predictions[0],false);
    assert.equal(p.w.api.predictions[10],false);
    assert.equal(p.w.api.totals.shortMutes,Number(duration===6000));
    assert.equal(p.w.api.totals.shortAvoided,Number(duration===6000));
    assert.equal(p.w.api.totals.hold15Delayed,0);
    assert.equal(p.w.api.totals.hold15Bridged,0);
  }
});
test('Commentary Guard respects real ad signals, expiry, manual hold and feedback',t=>{
  for(const action of ['marker','break','timeout','correct','manual','channel','seek']){
    const p=commentaryReplay(t,{startMuted:action==='manual'});
    p.gap(6500);
    assert.equal(p.w.api.predictions[10],false);
    if(action==='manual'){
      p.advance('and we are back');
      assert.equal(p.video.muted,true);
      assert.equal(p.s.manualMuteActive,true);
      continue;
    }
    if(action==='correct'){
      p.ui.flagBtn.click();
      assert.equal(p.video.muted,false);
      // Case changes can restart a detector mute. A viewer override still owns audio.
      p.advance('ordinary play');
      assert.equal(p.w.api.predictions[10],p.w.api.predictions[0]);
      assert.equal(p.video.muted,false);
      p.advance('and we are back');
      assert.equal(p.w.api.predictions[10],false);
      assert.equal(p.w.api.totals.shortMutes,0);
      continue;
    }
    if(action==='timeout'){
      p.gap(3400);
      assert.equal(p.w.api.predictions[10],false);
      p.gap(100);
    }
    if(action==='marker'){
      p.video.parentElement.classList.add('ad-showing');
      p.advance('',100);
    }
    if(action==='break')p.advance('back after this',100);
    if(action==='channel'){p.video.parentElement.dataset.networkName='ESPN';p.advance('');}
    if(action==='seek'){p.video.currentTime+=22;p.advance('');}
    assert.equal(p.w.api.predictions[10],true,action);
    assert.equal(p.video.muted,true);
  }
});
test('Commentary Guard follows production outside commentary and counts complete predictions only',t=>{
  const p=sportsReplay(t);
  for(let i=0;i<20;i++)p.advance('ordinary words');
  for(let i=0;i<6;i++)p.advance('');
  assert.equal(p.w.api.predictions[0],true);
  assert.equal(p.w.api.predictions[10],true);
  p.advance('and we are back');
  assert.equal(p.w.api.totals.shortMutes,1);
  assert.equal(p.w.api.totals.shortAvoided,0);
  p.advance('back after this');
  p.advance('and we are back',3000);
  assert.equal(p.w.api.totals.shortMutes,1);
});

test('Missed cutout stays visible during tuning and both controls reset after 60 seconds',t=>{
  const p=sportsReplay(t,{showTuningUI:true});
  p.ui.settingsBtn.click();
  const {cutoutBtn,reviewBtn,cutoutMenu}=p.ui;
  assert.equal(cutoutBtn.previousElementSibling,reviewBtn);
  assert.equal(cutoutBtn.hidden,true);
  assert.equal(cutoutMenu.style.display,'none');
  reviewBtn.click();
  function check(ready) {
    assert.equal(p.ui.btnContainer.style.display,'flex');
    assert.equal(cutoutBtn.hidden,false);
    assert.equal(cutoutMenu.style.display,'flex');
    for (const btn of [cutoutBtn,cutoutMenu]) {
      assert.equal(btn.disabled,!ready);
      assert.equal(btn.style.backgroundColor,ready?'rgb(255, 152, 47)':'rgb(75, 77, 80)');
      assert.equal(btn.style.cursor,ready?'pointer':'not-allowed');
      assert.equal(btn.textContent,ready?'Missed cutout · 1.0s':'Missed cutout');
    }
  }
  check(false);
  cutoutBtn.click();
  cutoutMenu.click();
  assert.equal(p.ui.panelEl.style.display,'flex');
  assert.equal(p.w.api.totals.flags,0);
  p.advance('hello');p.advance('back after this');
  check(false);
  p.advance('and we are back');
  check(true);
  const ended=p.w.Date.now();
  p.w.Date.now=()=>ended+60000;
  p.w.api.updateReview();
  check(true);
  p.w.Date.now=()=>ended+60001;
  p.w.api.updateReview();
  check(false);
  assert.doesNotMatch(cutoutBtn.title,/ago/);
  cutoutBtn.click();
  assert.equal(p.w.api.totals.flags,0);
  assert.equal(p.saved.yttp_feedback_log,undefined);
  reviewBtn.click();
  assert.equal(cutoutBtn.hidden,true);
  assert.equal(cutoutMenu.style.display,'none');
});

test('recording keeps a disabled cutout button even with shadow mode off and the review timer stopped',t=>{
  const p=player(t,{shadowMode:false});
  p.ui.settingsBtn.click();
  p.d.querySelector('#startTuning').click();
  p.ui.reviewBtn.click();
  assert.equal(p.ui.reviewBtn.textContent,'Passive');
  assert.equal(p.ui.btnContainer.style.display,'flex');
  assert.equal(p.ui.cutoutBtn.hidden,false);
  assert.equal(p.ui.cutoutBtn.disabled,true);
  assert.match(p.ui.cutoutBtn.title,/Enable shadow mode/);
  p.ui.cutoutBtn.click();
  assert.equal(p.w.api.totals.flags,0);
  p.ui.tuningBtn.click();
  assert.equal(p.ui.btnContainer.style.display,'none');
});

test('a sports reset cannot erase a script mute or an available cutout',t=>{
  for(const change of ['speed','stall during','stall after','speed after']){
    const p=sportsReplay(t);
    p.ui.reviewBtn.click();
    p.advance('show');
    if(change==='speed')p.video.playbackRate=1.02;
    p.advance('back after this');
    assert.equal(p.video.muted,true);
    if(change==='stall during')p.step('commercial',1000);
    else p.advance('commercial');
    p.advance('and we are back');
    if(change==='stall after')p.step('ordinary show',1000);
    if(change==='speed after'){p.video.playbackRate=1.1;p.advance('ordinary show');}
    assert.equal(p.video.muted,false,change);
    assert.equal(p.ui.cutoutBtn.disabled,false,change);
    assert.equal(p.w.api.totals.cutoutOffers,1);
    assert.equal(p.w.api.totals.flags,0);
    p.ui.cutoutBtn.click();
    const snapshot=p.saved.yttp_feedback_log[0].snapshot;
    assert.equal(snapshot.durationMs,2000);
    assert.equal(snapshot.mutedMs.production,2000);
    assert.equal(snapshot.modes.production.mute,true);
    assert.equal(p.ui.cutoutBtn.disabled,true);
  }
});

test('first-sample and post-override mutes record only the audio interval the script controlled',t=>{
  for(const first of [true,false]){
    const p=sportsReplay(t);
    p.ui.reviewBtn.click();
    if(!first){
      p.advance('hello');
      p.s.manualOverrideUntil=p.w.Date.now()+1500;
    }
    p.advance('back after this');
    assert.equal(p.w.api.predictions[0],true);
    assert.equal(p.video.muted,first);
    p.advance('commercial');
    assert.equal(p.video.muted,true);
    p.advance('and we are back');
    assert.equal(p.video.muted,false);
    assert.equal(p.ui.cutoutBtn.disabled,false);
    p.ui.cutoutBtn.click();
    const snap=p.saved.yttp_feedback_log[0].snapshot;
    assert.equal(snap.durationMs,first?2000:1000);
    assert.equal(snap.mutedMs.production,snap.durationMs);
    assert.equal(snap.age,1000);
    assert.equal(p.w.api.totals.cutoutOffers,1);
    assert.equal(p.w.api.totals.shortMutes,Number(!first));
  }
});

test('eligibility uploads once per mute and is independent of feedback',async t=>{
  const p=player(t,{}, {},false,{yttv_pair_1:'e'.repeat(64)}), w=p.w;
  Object.defineProperty(w.crypto,'subtle',{value:require('node:crypto').webcrypto.subtle});
  w.TextEncoder=TextEncoder;
  w.GM_xmlhttpRequest=req=>req.onerror();
  p.video.parentElement.dataset.networkName='TNT';
  p.ui.reviewBtn.click();
  p.step('hello');p.step('back after this');p.step('and we are back');
  await w.api.syncShadow();
  p.step('ordinary commentary');
  await w.api.syncShadow();
  p.ui.cutoutBtn.click();
  await w.api.syncShadow();
  const queue=p.saved.yttv_outbox_1;
  // The channel became identifiable during the first second, before the
  // scheduled refresh. Pre-mute playback stays separate from the TNT flag.
  const states=Array.from(queue.filter(x=>x.metrics),({channel,metrics:m})=>[channel,m.cutoutOffers,m.cutoutReady,m.flags]);
  assert.equal(queue.find(x=>x.snapshot)?.channel,'TNT');
  assert.deepEqual(states,[['Unknown',0,0,0],['TNT',1,1,0],['TNT',0,1,0],['TNT',0,0,1]]);
  assert.equal(queue.filter(x=>x.snapshot?.kind==='cutout').length,1);
  assert.equal(p.video.muted,false);
});

test('Missed cutout scores the last muted frame after commentary returns without changing playback or learning',t=>{
  const p=commentaryReplay(t,{learnCorrections:true});
  const {cutoutBtn}=p.ui;
  assert.equal(cutoutBtn.hidden,false);
  assert.equal(cutoutBtn.disabled,true);
  p.gap(7200);
  assert.equal(p.video.muted,true);
  assert.equal(cutoutBtn.hidden,false);
  assert.equal(cutoutBtn.disabled,true);
  p.advance('and we are back',100);
  assert.equal(cutoutBtn.hidden,false);
  assert.equal(cutoutBtn.disabled,false);
  assert.match(cutoutBtn.textContent,/Missed cutout · 1.5s/);
  const ended=p.w.Date.now();
  for(let i=0;i<12;i++) p.advance('private current commentary text with enough words to fingerprint '+i);
  const before=[p.video.muted,p.video.volume,p.s.adLockUntil,p.s.manualOverrideUntil,p.s.correctionMuteUntil,
    ...p.w.api.predictions,...p.w.api.library.keys()];
  cutoutBtn.click();
  assert.equal(cutoutBtn.hidden,false);
  assert.equal(cutoutBtn.disabled,true);
  assert.equal(cutoutBtn.textContent,'Missed cutout');
  assert.equal(cutoutBtn.style.backgroundColor,'rgb(75, 77, 80)');
  const entry=p.saved.yttp_feedback_log[0], snap=entry.snapshot;
  assert.equal(entry.action,'FALSE_POSITIVE');
  assert.equal(entry.softFlag,true);
  assert.equal(snap.kind,'cutout');
  assert.equal(snap.expected,'show');
  assert.equal(snap.at-ended,12000);
  assert.equal(snap.endedAt,ended);
  assert.equal(snap.age,100);
  assert.equal(snap.durationMs,1500);
  assert.equal(snap.mutedMs.production,1500);
  assert.equal(snap.mutedMs.commentaryGuard,0);
  assert.equal(snap.mutedMs.adaptiveSports,0);
  assert.equal(snap.channel,'ABC');
  assert.equal(snap.player,1);
  assert.equal(snap.reviewing,true);
  assert.equal(snap.modes.production.mute,true);
  assert.equal(snap.modes.commentaryGuard.reason,'COMMENTARY_GAP');
  assert.equal(snap.signals[0][0],'captionLoss');
  assert.equal(Object.keys(snap.modes).length,14);
  assert.ok(!JSON.stringify(entry).includes('private'));
  assert.deepEqual([p.video.muted,p.video.volume,p.s.adLockUntil,p.s.manualOverrideUntil,p.s.correctionMuteUntil,
    ...p.w.api.predictions,...p.w.api.library.keys()],before);
  const totals=p.w.api.totals;
  assert.equal(totals.flags,1);
  assert.equal(totals.softFlags,1);
  assert.equal(totals.corrections,0);
  assert.equal(totals.productionCorrect,0);
  assert.equal(totals.commentaryGuardCorrect,1);
  assert.equal(totals.adaptiveSportsCorrect,1);
  assert.equal(p.ui.reviewBtn.textContent,'Tuning · 30:00');
  assert.match(p.ui.feedbackNote.textContent,/Cutout flagged/);
  p.ui.settingsBtn.click();
  p.d.querySelector('#flagTitle').click();
  assert.match(p.d.querySelector('#flagSnapshots').textContent,/Missed cutout.*last muted sample/);
  p.d.querySelector('#missedCutout').click();
  assert.equal(totals.flags,1);
  assert.equal(p.saved.yttp_feedback_log.length,1);
});

test('a longer mute can be flagged from General after an upload, keeping original TNT predictions and timings',async t=>{
  const p=player(t,{useTrueMute:false},{},false,{yttv_pair_1:'d'.repeat(64)}),w=p.w;
  Object.defineProperty(w.crypto,'subtle',{value:require('node:crypto').webcrypto.subtle});
  w.TextEncoder=TextEncoder;
  w.GM_xmlhttpRequest=req=>req.onerror();
  p.video.parentElement.dataset.networkName='TNT';
  function step(line) { p.video.currentTime++; p.step(line,1000); }
  step('program');
  step('back after this');
  assert.equal(p.video.volume,.01);
  step('commercial in progress');
  await w.api.syncShadow();
  step('private caption');
  step('private caption two');
  step('and we are back');
  assert.equal(p.video.volume,.4);
  for(let i=0;i<60;i++) step('ordinary show');
  p.ui.settingsBtn.click();
  const menu=p.d.querySelector('#missedCutout');
  assert.equal(menu.style.display,'flex');
  assert.equal(menu.disabled,false);
  assert.equal(menu.style.backgroundColor,'rgb(255, 152, 47)');
  menu.click();
  assert.equal(menu.style.display,'flex');
  assert.equal(menu.disabled,true);
  assert.equal(menu.style.backgroundColor,'rgb(75, 77, 80)');
  assert.equal(p.w.api.totals.shortMutes,0);
  assert.equal(p.w.api.totals.flags,1);
  await w.api.syncShadow();
  const queue=p.saved.yttv_outbox_1;
  const packet=queue.find(x=>x.snapshot);
  assert.equal(packet.channel,'TNT');
  assert.equal(packet.snapshot.at-packet.snapshot.endedAt,60000);
  assert.equal(packet.snapshot.durationMs,4000);
  assert.equal(packet.snapshot.mutedMs.production,4000);
  assert.equal(packet.snapshot.player,0);
  assert.equal(packet.snapshot.reviewing,false);
  assert.equal(packet.snapshot.modes.production.mute,true);
  assert.equal(p.video.volume,.4);
  assert.ok(!JSON.stringify(queue).includes('private'));
  assert.ok((Buffer.byteLength(JSON.stringify(packet))+28)*2<=8192);
  assert.equal(queue.find(x=>x.metrics?.flags).metrics.softFlags,1);
});

test('cutouts expire and never cross a channel, seek, route, interrupted playback or manual control',t=>{
  for(const action of ['expired','channel','seek','route','pause','gap','manual','disabled','new mute']){
    const p=sportsReplay(t);
    p.advance('hello');p.advance('back after this');p.advance('and we are back');
    assert.equal(p.ui.cutoutBtn.hidden,false,action);
    if(action==='expired')p.w.Date.now=()=>163001;
    if(action==='channel')p.video.parentElement.dataset.networkName='TNT';
    if(action==='seek')p.video.dispatchEvent(new p.w.Event('seeking'));
    if(action==='route')p.w.history.pushState({},'', '/watch/something_else');
    if(action==='pause')Object.defineProperty(p.video,'paused',{value:true});
    if(action==='gap')p.advance('show',3100);
    if(action==='manual')p.ui.muteBtn.click();
    if(action==='disabled')p.w.dispatchEvent(new p.w.KeyboardEvent('keydown',{ctrlKey:true,key:'m'}));
    if(action==='new mute')p.advance('back after this');
    p.ui.cutoutBtn.click();
    assert.equal(p.ui.cutoutBtn.hidden,true,action);
    assert.equal(p.w.api.totals.flags,0,action);
    assert.equal(p.saved.yttp_feedback_log,undefined,action);
  }
});

test('no late flag offered for a manual, native, already corrected or already flagged mute',t=>{
  for(const action of ['manual','native','corrected','flagged','off','overridden']){
    const p=sportsReplay(t,{startMuted:action==='manual',shadowMode:action!=='off'});
    if(action==='native')p.video.muted=true;
    if(action==='overridden')p.s.manualOverrideUntil=120000;
    p.advance('ordinary play');p.advance('back after this');
    if(action==='corrected')p.ui.flagBtn.click();
    if(action==='flagged')p.ui.softFlagBtn.click();
    p.advance('and we are back');
    assert.equal(p.ui.cutoutBtn.hidden,!['corrected','flagged'].includes(action),action);
    assert.equal(p.ui.cutoutBtn.disabled,true,action);
    assert.equal(p.w.api.totals.cutoutOffers,0,action);
    assert.equal(p.video.muted,action==='native'||action==='manual',action);
    assert.equal(p.w.api.totals.flags,Number(action==='corrected'||action==='flagged'),action);
  }
});

test('a second cutout replaces the first and credits only the final muted sample of a late return',t=>{
  const p=sportsReplay(t);
  p.advance('show');p.advance('back after this');p.advance('and we are back');
  assert.equal(p.ui.cutoutBtn.hidden,false);
  const start=p.w.Date.now()+1000;
  p.advance('back after this');
  assert.equal(p.ui.cutoutBtn.hidden,true);
  p.advance('>> federal reserve');
  p.advance('and we are back');
  assert.equal(p.ui.cutoutBtn.hidden,false);
  p.ui.cutoutBtn.click();
  const snap=p.saved.yttp_feedback_log[0].snapshot;
  assert.equal(snap.endedAt-start,2000);
  assert.equal(snap.durationMs,2000);
  assert.equal(snap.modes.production.reason,'HOLD_WAIT');
  assert.equal(snap.mutedMs.legacy520,1000);
  assert.equal(snap.modes.legacy520.mute,false);
  assert.equal(p.w.api.totals.legacy520Correct,1);
  assert.equal(p.w.api.totals.flags,1);
  assert.equal(p.w.api.totals.shortMutes,2);
});

function cutoutPlayer(t,options={},initial={}) {
  const p=player(t,{confidenceThreshold:65,...options},initial,false,{yttv_pair_1:'c'.repeat(64)});
  const w=p.w;
  Object.defineProperty(w.crypto,'subtle',{value:require('node:crypto').webcrypto.subtle});
  w.TextEncoder=TextEncoder;
  w.GM_xmlhttpRequest=req=>req.onerror();
  const container=p.video.parentElement;
  container.dataset.networkName='TNT';
  p.ui.reviewBtn.click();
  function advance(line,ms=1000){
    const video=container.querySelector('video');
    if(video)video.currentTime+=ms/1000;
    p.step(line,ms);
  }
  advance('ordinary show');
  function replace(){
    const next=p.video.cloneNode();
    next.volume=.4;
    if(p.video.isConnected)p.video.replaceWith(next);
    else container.prepend(next);
    return next;
  }
  async function summaries(){
    await w.api.syncShadow();
    return Array.from(p.saved.yttv_outbox_1||[]).filter(x=>x.metrics);
  }
  return {...p,advance,replace,container,summaries};
}

test('replay splits on discontinuities, excludes text and keeps a delayed cutout on its last muted frame',async t=>{
  const p=cutoutPlayer(t,{volumeRampMs:0});
  p.container.classList.add('ad-interrupting');
  p.advance('private example.com text');
  await p.w.api.syncShadow();
  const packet=p.saved.yttv_replay_outbox_1.at(-1);
  assert.equal(packet.trace.v,2);
  assert.ok(packet.trace.rows.every(r=>((r[1]>>14)&3)===3));
  const ref=[packet.trace.sid,packet.trace.seq,packet.trace.rows.length-1];
  p.container.classList.remove('ad-interrupting');
  p.advance('ordinary words');
  p.advance('fresh speech');
  p.ui.cutoutBtn.click();
  p.advance('ordinary words',3000);
  p.container.dataset.networkName='ABC';
  p.advance('other words');
  await p.w.api.syncShadow();
  assert.deepEqual(Array.from(p.saved.yttv_outbox_1.find(x=>x.snapshot).snapshot.frame),ref);
  const packets=p.saved.yttv_replay_outbox_1.filter(x=>x.channel!=='Unknown');
  assert.equal(new Set(packets.map(x=>x.trace.sid)).size,3);
  assert.equal(packets.at(-1).channel,'ABC');
  assert.equal(packets.at(-1).trace.v,1);
  assert.ok(!JSON.stringify(packets).includes('example'));
  assert.ok(packets.every(p=>p.trace.rows.every(r=>r.every(Number.isInteger))));
  p.ui.settingsBtn.click();
  p.d.querySelector('#replayLogging').click();
  p.d.querySelector('#yttp-save').click();
  p.advance('other speech');
  await p.w.api.syncShadow();
  assert.equal(p.saved.yttv_replay_outbox_1.length,0);
  assert.ok(p.saved.yttv_outbox_1.some(x=>x.metrics));
});

test('busy replay streams fit the LAN packet limit and retain every tick across chunks',async t=>{
  const p=cutoutPlayer(t);
  for(let i=0;i<550;i++)p.advance('>> visit example.com and get a quote for only $49 now '+i,100);
  await p.w.api.syncShadow();
  const packets=p.saved.yttv_replay_outbox_1.filter(x=>x.channel!=='Unknown');
  assert.ok(packets.length>3);
  assert.equal(packets.reduce((n,x)=>n+x.trace.rows.length,0),551);
  for(const [i,p] of packets.entries()){
    assert.equal(p.trace.seq,i);
    assert.equal(p.trace.sid,packets[0].trace.sid);
    assert.ok(2*(Buffer.byteLength(JSON.stringify(p))+28)<=8192);
  }
});

test('Guarded handles ad controls on TNT, skips unrelated UI and keeps Conservative independent',async t=>{
  const p=cutoutPlayer(t,{volumeRampMs:0});
  const node=p.d.createElement('button');
  node.className='ytp-skip-ad-button';
  node.setAttribute('aria-label','Skip ad');
  node.getClientRects=()=>[{}];
  p.d.body.append(node);
  p.advance('ordinary commentary');
  assert.equal(p.video.muted,false);
  p.cc.append(node);
  p.advance();
  assert.equal(p.video.muted,false);
  p.container.append(node);
  node.style.opacity='0';
  p.advance();
  assert.equal(p.video.muted,false);
  node.style.opacity='1';
  node.setAttribute('aria-label','More info');
  p.advance();
  assert.equal(p.video.muted,false);
  node.setAttribute('aria-label','Skip ad');
  p.advance();
  assert.equal(p.video.muted,true);
  assert.equal(p.w.api.predictions[2],false);
  node.hidden=true;
  p.advance();
  assert.equal(p.video.muted,false);
  assert.equal(p.ui.cutoutBtn.disabled,false);
  p.ui.cutoutBtn.click();
  const f=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(f.liveMode,'guarded');
  assert.equal(f.modes.production.reason,'START_PLAYER');
  assert.equal(f.mutedMs.breakStart,1000);
  assert.equal(f.mutedMs.conservative,0);
  const metrics=(await p.summaries()).at(-1).metrics;
  assert.equal(metrics.startLive,0);
  assert.equal(metrics.guardedLive,1);
  assert.equal(metrics.startPlayer,1);
  assert.equal(metrics.startShort,1);
  assert.equal(metrics.conservativeDiff,1000);
  assert.equal(metrics.breakStartDiff,0);
});

test('With Guarded off, Break Start runs live offline on TNT only and the switch restores Conservative immediately',async t=>{
  for(const shadowMode of [true,false]){
    const p=cutoutPlayer(t,{guardedPlayback:false,shadowMode,volumeRampMs:0});
    p.container.classList.add('ad-interrupting');
    p.advance('ordinary words');
    assert.equal(p.video.muted,true);
    p.ui.settingsBtn.click();
    const checkbox=p.d.querySelector('#tntBreakStart');
    assert.equal(checkbox.checked,true);
    checkbox.click();
    p.d.querySelector('#yttp-save').click();
    assert.equal(p.video.muted,false);
    p.advance();
    if(shadowMode){
      const f=p.w.api.shadowFlag('',false,true);
      assert.equal(f.liveMode,'conservative');
      assert.equal(f.modes.breakStart.reason,'START_PLAYER');
      const modes=(await p.summaries()).filter(r=>r.channel==='TNT').map(r=>r.metrics.startLive);
      assert.deepEqual([...new Set(modes)],[1,0]);
      assert.equal(modes.at(-1),0);
    }
  }
  for(const channel of ['ABC','CNBC','Unknown','TNT']){
    const p=cutoutPlayer(t,{guardedPlayback:false,tntConservative:channel!=='TNT'});
    p.container.dataset.networkName=channel;
    p.container.classList.add('ad-interrupting');
    p.advance();
    assert.equal(p.video.muted,false,channel);
    assert.equal(p.w.api.predictions[13],true);
  }
});

test('a missing TNT label survives the same break only, with no inference across watches or conflicts',t=>{
  for(const event of ['expire','conflict','route','switch','player']){
    const p=cutoutPlayer(t);
    delete p.container.dataset.networkName;
    p.advance('ordinary words',120000);
    assert.equal(p.w.api.shadowFlag('',false,true).liveMode,'guarded');
    if(event==='conflict'){
      p.container.dataset.networkName='TNT';
      p.video.dataset.networkName='ABC';
    }
    if(event==='route')p.w.history.pushState({},'', '/watch/next');
    if(event==='switch')p.container.dataset.networkName='CNBC';
    if(event==='player')p.container.replaceWith(p.container.cloneNode(true));
    p.advance('',event==='expire'?480001:1200);
    const f=p.w.api.shadowFlag('',false,true);
    assert.equal(f.channel,event==='switch'?'CNBC':'Unknown',event);
    assert.equal(f.liveMode,event==='switch'?'hybrid':'hold15');
  }
});

test('Use TNT restores the detector immediately on an unidentified watch and unpins on navigation',t=>{
  const p=player(t,{showTuningUI:true,volumeRampMs:0});
  p.video.parentElement.classList.add('ad-interrupting');
  p.step('ordinary words');
  assert.equal(p.video.muted,false);
  assert.equal(p.ui.channelBtn.hidden,false);
  p.ui.channelBtn.click();
  assert.equal(p.video.muted,true);
  assert.equal(p.ui.channelBtn.textContent,'Unpin TNT');
  p.ui.channelBtn.click();
  assert.equal(p.video.muted,false);
  p.ui.channelBtn.click();
  p.w.history.pushState({},'', '/watch/next');
  p.step('other words');
  assert.equal(p.video.muted,false);
  assert.equal(p.ui.channelBtn.textContent,'Use TNT');
});

const openingLine='several little green birds landed beside the wooden garden fence';
test('a missed opening is learned after scoring, never self-credited and only matched on its own channel',async t=>{
  const p=cutoutPlayer(t,{captionWindowSize:1,volumeRampMs:0});
  p.advance(openingLine);
  p.advance('ordinary words');
  p.ui.softFlagBtn.click();
  assert.equal(p.saved.yttp_feedback_log.at(-1).snapshot.modes.breakStart.mute,false);
  assert.equal(p.w.api.totals.startLearned,1);
  assert.equal(p.w.api.totals.breakStartCorrect,0);
  p.advance(openingLine);
  assert.equal(p.video.muted,false);
  p.advance('other words',121000);
  p.container.dataset.networkName='ABC';
  p.advance(openingLine);
  assert.equal(p.w.api.predictions[13],false);
  p.container.dataset.networkName='TNT';
  p.advance('other words');
  p.advance(openingLine);
  assert.equal(p.video.muted,true);
  assert.equal(p.w.api.predictions[2],false);
  for(let i=1;i<=12;i++){
    p.advance();
    assert.equal(p.video.muted,i<12);
  }
  p.advance('other words');
  p.advance(openingLine);
  assert.equal(p.video.muted,true);
  p.advance('third and 7');
  assert.equal(p.video.muted,false);
  p.ui.cutoutBtn.click();
  assert.equal(p.saved.yttp_feedback_log.at(-1).snapshot.modes.production.reason,'START_REPEAT');
  assert.equal(p.saved.yttv_openings_1.length,0);
  p.advance(openingLine);
  assert.equal(p.video.muted,false);
  await p.summaries();
  const sent=JSON.stringify(p.saved.yttv_outbox_1);
  assert.ok(!sent.includes('openingMatch') && !sent.includes('wooden'));
  assert.equal(p.w.api.totals.startRepeat,2);
});

test('only recent unambiguous local TNT misses seed Break Start once and Forget removes them',t=>{
  const p=cutoutPlayer(t,{captionWindowSize:1});
  p.advance(openingLine);
  p.ui.flagBtn.click();
  const storage={yttp_feedback_log:p.saved.yttp_feedback_log,yttv_fingerprints_1:p.saved.yttv_fingerprints_1};
  // Each new mock browser starts at 100000 ms.
  storage.yttp_feedback_log[0].snapshot.at=95000;
  function load(saved){
    const q=player(t,{volumeRampMs:0},{},false,saved);
    q.video.parentElement.dataset.networkName='TNT';
    q.step('ordinary words',4000);
    q.step(openingLine,125000);
    return q;
  }
  const q=load(storage);
  assert.equal(q.video.muted,true);
  assert.equal(q.w.api.totals.startRepeat,1);
  q.ui.settingsBtn.click();
  q.w.confirm=()=>true;
  q.d.querySelector('#forgetAds').click();
  assert.equal(load(storage).video.muted,false);
});

test('TNT uses the existing Conservative decision at 70 and keeps the original 65 detector in shadow',async t=>{
  const p=cutoutPlayer(t,{guardedPlayback:false,captionWindowSize:1,showHUD:true});
  p.cc.style.bottom='10px';
  p.advance('ordinary talk');
  p.advance('get on the field');
  assert.equal(p.video.muted,false);
  assert.equal(p.s.autoMuted,false);
  assert.match(p.ui.hudEl.textContent,/68\/70/);
  const f=p.w.api.shadowFlag('',false,true);
  assert.equal(f.liveMode,'breakStart');
  assert.equal(f.modes.production.score,68);
  assert.equal(f.modes.production.threshold,70);
  assert.deepEqual(f.modes.production,f.modes.conservative);
  assert.equal(f.modes.hold15.threshold,65);
  assert.equal(f.modes.hold15.mute,true);
  assert.equal(f.modes.hold15.reason,'CONFIDENCE_HIGH');
  p.advance('ordinary commentary');
  p.advance('>> hello');
  assert.equal(p.video.muted,false);
  assert.equal(p.w.api.predictions[11],true);
  assert.equal(p.ui.cutoutBtn.disabled,true);
  assert.equal(p.w.api.totals.cutoutOffers,0);
  const m=(await p.summaries()).find(r=>r.channel==='TNT').metrics;
  assert.equal(m.tntLive,1);
  assert.equal(m.productionMuted,0);
  assert.equal(m.conservativeDiff,0);
  assert.equal(m.hold15Muted,2000);
  assert.equal(m.hold15Diff,2000);
  assert.equal(m.hold15Correct,1);
  assert.equal(m.productionCorrect,0);
  p.ui.settingsBtn.click();
  assert.match(p.d.querySelector('#shadowStats').textContent,/Live · Break Start · threshold 70/);
});

test('TNT setting defaults on, survives saves, and splits the same watch into separate live comparisons',async t=>{
  const p=cutoutPlayer(t,{volumeRampMs:0});
  p.advance('back after this');
  p.advance('>> federal reserve');
  assert.equal(p.video.muted,false);
  assert.equal(p.w.api.predictions[11],true);
  assert.equal(p.ui.cutoutBtn.disabled,false);
  p.ui.settingsBtn.click();
  const toggle=p.d.querySelector('#tntConservative');
  assert.equal(toggle.checked,true);
  toggle.click();
  p.d.querySelector('#yttp-save').click();
  assert.equal(p.saved.yttp_settings_v5.tntConservative,false);
  assert.equal(p.saved.yttp_settings_v5.confidenceThreshold,65);
  assert.equal(p.ui.cutoutBtn.disabled,true);
  p.advance('back after this');
  p.advance('>> federal reserve');
  assert.equal(p.video.muted,true);
  p.ui.flagBtn.click();
  const f=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(f.liveMode,'hold15');
  assert.deepEqual(f.modes.production,f.modes.hold15);
  assert.equal(f.modes.production.reason,'HOLD_WAIT');
  assert.equal(f.modes.conservative.mute,false);
  const packets=(await p.summaries()).filter(r=>r.channel==='TNT');
  assert.deepEqual(packets.map(r=>r.metrics.tntLive),[1,0]);
  assert.equal(packets[0].metrics.conservativeDiff,0);
  assert.equal(packets[1].metrics.hold15Diff,0);
  assert.equal(p.saved.yttv_pair_1,'c'.repeat(64));
  p.ui.settingsBtn.click();
  assert.match(p.d.querySelector('#shadowStats').textContent,/Live · Break Hold 15s · threshold 65/);
  toggle.click();
  p.d.querySelector('#yttp-save').click();
  assert.equal(p.saved.yttp_settings_v5.tntConservative,true);
});

test('only identified TNT and CNBC skip the hold, including without reporting, with manual audio preserved',t=>{
  for(const shadowMode of [true,false])for(const channel of ['TNT','ABC','CNBC','Unknown']){
    const p=player(t,{shadowMode,volumeRampMs:0,confidenceThreshold:60});
    p.video.parentElement.dataset.networkName=channel;
    p.step('ordinary program',1100);
    p.step('back after this');
    if(channel==='CNBC'){
      assert.equal(p.video.muted,false);
      p.step('back after this',250);
    }
    assert.equal(p.video.muted,true);
    p.step('>> federal reserve');
    const guarded=['TNT','CNBC'].includes(channel);
    assert.equal(p.video.muted,!guarded,channel);
    if(shadowMode){
      const f=p.w.api.shadowFlag('',p.s.autoMuted,true);
      assert.equal(f.modes.production.threshold,guarded?65:60);
      assert.equal(f.liveMode,channel==='CNBC'?'hybrid':guarded?'guarded':'hold15');
    } else assert.equal(p.w.api.totals.watched,0);
    p.ui.muteBtn.click();
    p.step('and we are back');
    assert.equal(p.video.muted,true);
    p.ui.muteBtn.click();
    p.step('ordinary program');
    assert.equal(p.video.muted,false);
  }
});

test('TNT ad corrections survive UI saves and native controls still take priority',t=>{
  const p=cutoutPlayer(t,{volumeRampMs:0});
  p.ui.flagBtn.click();
  assert.equal(p.video.muted,true);
  assert.equal(p.saved.yttp_feedback_log[0].snapshot.liveMode,'guarded');
  p.ui.settingsBtn.click();
  p.d.querySelector('#showHUD').click();
  p.d.querySelector('#yttp-save').click();
  for(let i=0;i<10;i++)p.advance('ordinary play '+i);
  assert.equal(p.video.muted,true);
  p.video.muted=false;
  assert.equal(p.video.muted,true);
  p.w.api.noteAudioIntent({type:'keydown',key:'m',isTrusted:true,composedPath:()=>[]});
  p.video.muted=false;
  p.advance();
  assert.equal(p.video.muted,false);
  p.advance('and we are back');
  assert.equal(p.ui.cutoutBtn.disabled,true);
});

test('Ad Evidence bridges commercial dialogue on TNT without changing Conservative or creating player cutouts',async t=>{
  const p=cutoutPlayer(t,{captionWindowSize:1,tntBreakStart:false});
  p.advance('the Verizon network');
  assert.equal(p.w.api.predictions[12],false);
  p.advance('details at example.com');
  assert.equal(p.w.api.predictions[12],true);
  assert.equal(p.video.muted,false);
  await p.w.api.syncShadow();
  for(const line of ['>> hello again','>> that was great','>> sounds good']){
    p.advance(line);
    assert.equal(p.video.muted,false);
    assert.equal(p.w.api.predictions[12],true);
  }
  p.ui.softFlagBtn.click();
  const f=p.saved.yttp_feedback_log.at(-1).snapshot;
  assert.equal(f.liveMode,'conservative');
  assert.equal(f.modes.production.mute,false);
  assert.equal(f.modes.production.threshold,70);
  assert.equal(f.modes.production.reason,'PROGRAM_QUORUM_MET');
  assert.equal(f.modes.adEvidence.reason,'AD_PAIR');
  assert.equal(f.modes.adEvidence.lock,9);
  assert.equal(p.w.api.totals.adEvidenceCorrect,1);
  assert.equal(p.w.api.totals.productionCorrect,0);
  p.advance('third and 7 from the forty');
  assert.equal(p.w.api.predictions[12],false);
  assert.equal(p.ui.cutoutBtn.disabled,true);
  const summaries=await p.summaries();
  const sum=k=>summaries.reduce((n,r)=>n+r.metrics[k],0);
  assert.equal(sum('evidenceStarts'),1);
  assert.equal(sum('evidenceShort'),0);
  assert.equal(sum('adEvidenceDiff'),4000);
  assert.equal(sum('adEvidenceActiveDiff'),4000);
  assert.equal(sum('cutoutOffers'),0);
  assert.equal(sum('productionChanges'),0);
  assert.ok(!JSON.stringify(p.saved.yttv_outbox_1).includes('example.com'));
});

test('Ad Evidence ignores commentary cues, isolated sponsors, stale pairs and repeated polling',t=>{
  const p=cutoutPlayer(t,{captionWindowSize:1});
  p.cc.style.bottom='10px';
  for(const line of ['>> hello','>> get on the field','>> a quick pass','>> the Verizon replay',
                     '>> the Verizon replay continues','>> another speaker','>> call the play','>> hello again']){
    p.advance(line);
    assert.equal(p.w.api.predictions[12],false,line);
  }
  p.cc.style.bottom='';
  for(let i=0;i<10;i++)p.advance('ordinary words');
  p.advance('private.example.com');
  p.advance('private.example.com stats');
  assert.equal(p.w.api.predictions[12],false);
  assert.equal(p.w.api.totals.evidenceStarts,0);
  p.advance('Verizon');
  assert.equal(p.w.api.predictions[12],true);
  for(let i=1;i<=12;i++){
    p.advance('Verizon image '+i);
    assert.equal(p.w.api.predictions[12],i<12);
  }
  assert.equal(p.w.api.totals.evidenceStarts,1);
  assert.equal(p.w.api.totals.adEvidenceDiff,12000);
});

test('Ad Evidence requires independent cues even when a brand appears inside a URL or offer',t=>{
  for(const caption of ['verizon.com','benefits card']){
    const p=cutoutPlayer(t,{captionWindowSize:1});
    p.advance(caption);
    assert.equal(p.w.api.predictions[12],false,caption);
    assert.equal(p.w.api.totals.evidenceStarts,0);
  }
});

test('Ad Evidence distinguishes an earlier fingerprint from feedback on the current frame',t=>{
  const p=cutoutPlayer(t,{captionWindowSize:1});
  p.advance(recurring);
  p.ui.softFlagBtn.click();
  assert.equal(p.saved.yttp_feedback_log[0].snapshot.modes.adEvidence.mute,false);
  p.advance('ordinary comments');
  p.advance(recurring);
  const snap=p.w.api.shadowFlag(recurring,false,true);
  assert.equal(snap.modes.adEvidence.reason,'AD_REPEAT');
  assert.equal(snap.modes.adEvidence.lock,12);
  assert.equal(p.video.muted,false);
  p.advance('welcome back to the game');
  assert.equal(p.w.api.predictions[12],false);
  assert.equal(p.w.api.totals.evidenceShort,1);
});

test('Ad Evidence carries a hard ad phrase through speaker changes and clears on specific play by play',t=>{
  const p=cutoutPlayer(t,{captionWindowSize:1,volumeRampMs:0});
  p.advance('terms apply');
  assert.equal(p.video.muted,true);
  p.advance('>> what an incredible moment');
  p.advance('>> here is another idea');
  assert.equal(p.video.muted,false);
  const snap=p.w.api.shadowFlag('',false,true);
  assert.equal(snap.modes.adEvidence.reason,'AD_TERMS');
  assert.equal(snap.modes.adEvidence.lock,10);
  p.advance('shot clock is down to five');
  assert.equal(p.w.api.predictions[12],false);
  assert.equal(p.w.api.totals.evidenceShort,1);
});

test('Ad Evidence never carries old cues across program feedback or playback interruptions',t=>{
  for(const action of ['seek','pause','replacement','gap','channel','route','show','program']){
    const p=cutoutPlayer(t,{captionWindowSize:1});
    p.advance('Verizon');
    p.advance('example.com');
    assert.equal(p.w.api.predictions[12],true);
    if(action==='seek')p.video.dispatchEvent(new p.w.Event('seeking'));
    if(action==='pause'){
      Object.defineProperty(p.video,'paused',{value:true,configurable:true});
      p.advance();
      delete p.video.paused;
    }
    if(action==='replacement')p.replace();
    if(action==='channel')p.container.dataset.networkName='ABC';
    if(action==='route')p.w.history.pushState({},'', '/watch/another');
    if(action==='show')p.w.api.shadowFlag('',true,true);
    p.advance(action==='program'?'and we are back':'>> next speaker',action==='gap'?3000:1000);
    assert.equal(p.w.api.predictions[12],false,action);
    assert.equal(p.w.api.totals.cutoutOffers,0,action);
  }
});

function unlockedMute(t) {
  // Exercise an immediate weak mute under the previous production setting.
  const p=cutoutPlayer(t,{guardedPlayback:false});
  p.cc.style.bottom='10px';
  p.advance('ordinary talk');
  p.advance('get on the field');
  assert.equal(p.video.muted,true);
  assert.equal(p.s.adLockUntil,0);
  p.advance('ordinary commentary');
  return p;
}

test('Missed cutout is ready as soon as the player restores audio before the prediction ends',async t=>{
  for (const event of [true,false]) {
    const p=unlockedMute(t);
    await p.w.api.syncShadow();
    const ended=p.w.Date.now()+(event ? 0 : 150);
    if(event){
      p.video.muted=false;
      p.video.dispatchEvent(new p.w.Event('volumechange'));
    } else {
      // Simulate a player property reset first noticed by the polling tick.
      Object.defineProperty(p.video,'muted',{value:false,writable:true,configurable:true});
      p.advance(undefined,150);
    }
    assert.equal(p.s.autoMuted,true);
    assert.equal(p.video.muted,false);
    assert.equal(p.s.manualOverrideUntil,ended+8000);
    assert.equal(p.ui.cutoutBtn.disabled,false);
    assert.equal(p.ui.cutoutBtn.style.backgroundColor,'rgb(255, 152, 47)');
    const report=(await p.summaries()).at(-1).metrics;
    assert.equal(report.productionChanges,0);
    assert.equal(report.cutoutReady,1);
    assert.equal(report.cutoutOffers,1);
    assert.equal(report.cutoutPlayerReturns,1);
    assert.equal(report.flags,0);
    p.advance('more commentary');
    if(event)p.advance('and we are back');
    p.ui.cutoutBtn.click();
    p.ui.cutoutBtn.click();
    const snapshot=p.saved.yttp_feedback_log[0].snapshot;
    assert.equal(snapshot.endedAt,ended);
    assert.equal(snapshot.durationMs,event ? 1000 : 1150);
    assert.equal(snapshot.age,event ? 0 : 150);
    assert.equal(snapshot.mutedMs.production,snapshot.durationMs);
    assert.equal(snapshot.modes.production.reason,'CONFIDENCE_HIGH');
    assert.equal(snapshot.player,1);
    assert.equal(snapshot.override,'auto');
    assert.equal(p.video.muted,false);
    assert.equal(p.s.manualOverrideUntil,ended+8000);
    p.advance('and we are back');
    assert.equal(p.ui.cutoutBtn.disabled,true);
    assert.equal(p.w.api.totals.flags,1);
    assert.equal(p.w.api.totals.cutoutOffers,1);
    assert.equal((await p.summaries()).flatMap(r=>r.metrics.cutoutSkips).length,0);
    const queued=p.saved.yttv_outbox_1.filter(r=>r.snapshot);
    assert.equal(queued.length,1);
    assert.equal(queued[0].channel,'TNT');
    assert.ok(!JSON.stringify(queued).includes('ordinary commentary'));
  }
});

test('player returns exclude native controls, volume changes, ambiguous playback and existing flags',t=>{
  for(const action of ['keyboard','pointer','silent','volume','pause','seek','stale','jump',
                       'channel','unidentified','flagged','manual','buffer','replacement']){
    const p=unlockedMute(t);
    if(action==='keyboard')
      p.w.api.noteAudioIntent({type:'keydown',key:'m',isTrusted:true,composedPath:()=>[]});
    if(action==='pointer'){
      const btn=p.d.createElement('button');
      btn.className='ytp-mute-button';
      p.w.api.noteAudioIntent({type:'pointerdown',isTrusted:true,composedPath:()=>[btn]});
    }
    if(action==='silent')p.video.volume=0;
    if(action==='volume')Object.defineProperty(p.video,'volume',{value:.3,writable:true});
    if(action==='pause')Object.defineProperty(p.video,'paused',{value:true});
    if(action==='buffer')Object.defineProperty(p.video,'readyState',{value:1});
    if(action==='seek')p.video.dispatchEvent(new p.w.Event('seeking'));
    if(action==='stale')p.w.Date.now=()=>107000;
    if(action==='jump')p.video.currentTime+=10;
    if(action==='channel')p.container.dataset.networkName='ABC';
    if(action==='unidentified')delete p.container.dataset.networkName;
    if(action==='flagged')p.ui.softFlagBtn.click();
    if(action==='manual')p.ui.muteBtn.click();
    if(action==='replacement')p.replace();
    p.video.muted=false;
    p.video.dispatchEvent(new p.w.Event('volumechange'));
    assert.equal(p.video.muted,action==='manual',action);
    assert.equal(p.ui.cutoutBtn.disabled,true,action);
    assert.equal(p.w.api.totals.cutoutPlayerReturns,0,action);
    assert.equal(p.w.api.totals.flags,Number(action==='flagged'),action);
  }
});

test('player return expires from actual audio release and a new owned mute replaces it',async t=>{
  for(const action of ['expiry','new mute','flag','hold','leave','protected','missing']){
    const p=unlockedMute(t);
    if(action==='protected'){
      p.advance('back after this');
      p.video.muted=false;
      assert.equal(p.video.muted,true);
      assert.equal(p.ui.cutoutBtn.disabled,true);
      assert.equal(p.w.api.totals.cutoutPlayerReturns,0);
      continue;
    }
    p.video.muted=false;
    assert.equal(p.ui.cutoutBtn.disabled,false);
    const ended=p.w.Date.now();
    if(action==='expiry'){
      p.advance('and we are back');
      p.w.Date.now=()=>ended+60000;
      p.w.api.updateReview();
      assert.equal(p.ui.cutoutBtn.disabled,false);
      p.w.Date.now=()=>ended+60001;
      p.w.api.updateReview();
    }
    if(action==='new mute'){
      for(let i=0;i<8;i++)p.advance('get on the field '+i);
      assert.equal(p.video.muted,true);
      assert.equal(p.ui.cutoutBtn.disabled,true);
      p.advance('and we are back');
      p.ui.cutoutBtn.click();
      assert.equal(p.saved.yttp_feedback_log[0].snapshot.durationMs,1000);
      assert.equal(p.w.api.totals.cutoutOffers,2);
    }
    if(action==='flag')p.ui.softFlagBtn.click();
    if(action==='hold'){p.ui.muteBtn.click();p.advance()}
    if(action==='missing'){
      p.video.remove();
      p.advance();
      assert.equal((await p.summaries()).at(-1).metrics.cutoutReady,0);
      p.w.api.updateReview();
    }
    if(action==='leave'){p.w.history.pushState({},'', '/watch/another');p.advance('and we are back')}
    assert.equal(p.ui.cutoutBtn.disabled,true,action);
    p.ui.cutoutBtn.click();
    assert.equal(p.w.api.totals.flags,Number(['new mute','flag'].includes(action)),action);
    assert.equal(p.w.api.totals.cutoutPlayerReturns,1,action);
    assert.equal((await p.summaries()).flatMap(r=>r.metrics.cutoutSkips).length,0,action);
  }
});

test('both TNT durations survive brief same-channel seek events and player replacements across uploads',async t=>{
  for(const tntConservative of [false,true])for(const [duration,delay] of [[12356,1901],[14125,2279]])for(const reset of ['seek','swap']){
    const p=cutoutPlayer(t,{tntConservative});
    p.advance('back after this');
    let video=p.video;
    let remaining=duration-delay;
    for(let i=1;remaining>1000;i++,remaining-=1000){
      if(i===5){
        if(reset==='seek')video.dispatchEvent(new p.w.Event('seeking'));
        else video=p.replace();
      }
      p.advance();
      assert.equal(video.muted,true);
      if(i===4)await p.w.api.syncShadow();
    }
    p.advance('>> federal reserve',remaining);
    p.advance('and we are back',delay);
    assert.equal(video.muted,false);
    assert.equal(p.ui.cutoutBtn.disabled,false);
    assert.equal(p.w.api.totals.hold15DelayMs,delay);
    assert.equal(p.w.api.totals.cutoutResumes,1);
    assert.equal(p.w.api.totals.cutoutOffers,1);
    p.ui.cutoutBtn.click();p.ui.cutoutBtn.click();
    assert.equal(p.w.api.totals.flags,1);
    const f=p.saved.yttp_feedback_log[0].snapshot;
    const actual=tntConservative ? duration-delay : duration;
    assert.equal(f.durationMs,actual);
    assert.equal(f.mutedMs.production,actual);
    assert.equal(f.mutedMs.hold15,actual);
    assert.equal(f.liveMode,tntConservative ? 'guarded' : 'hold15');
    assert.deepEqual(f.modes.production,f.modes[tntConservative?'breakStart':'hold15']);
    assert.equal(f.mutedMs.legacy520,duration-delay);
    assert.equal(f.channel,'TNT');
    if(!tntConservative)assert.equal(f.modes.production.reason,'HOLD_WAIT');
    assert.equal((await p.summaries()).flatMap(r=>r.metrics.cutoutSkips).length,0);
  }
});

test('a missing player or buffering sample can recover at release without manufacturing playback time',async t=>{
  for(const mode of ['missing','buffer','seeking']){
    const p=cutoutPlayer(t);
    p.advance('back after this');
    await p.w.api.syncShadow();
    if(mode==='missing')p.video.remove();
    if(mode==='buffer')Object.defineProperty(p.video,'readyState',{value:1,configurable:true});
    if(mode==='seeking')Object.defineProperty(p.video,'seeking',{value:true,configurable:true});
    p.advance(undefined,500);
    if(mode==='missing')p.replace();
    if(mode==='buffer')delete p.video.readyState;
    if(mode==='seeking')delete p.video.seeking;
    p.advance('and we are back',600);
    assert.equal(p.ui.cutoutBtn.disabled,false,mode);
    p.advance('ordinary show',500);
    const m=(await p.summaries()).at(-1).metrics;
    assert.equal(m.cutoutResumes,1);
    assert.equal(m.productionChanges,0);
    assert.equal(m.watched,500);
    assert.equal(m.cutoutOffers,1);
    assert.equal(m.cutoutReady,1);
    assert.equal(m.shortMutes,0);
    p.ui.cutoutBtn.click();
    assert.equal(p.saved.yttp_feedback_log[0].snapshot.durationMs,1100);
  }
});

test('skip diagnostics retain the precise cause without enabling a second report or crossing channels',async t=>{
  for(const reason of ['manualHold','nativeMuted','zeroVolume','unknownChannel','timelineJump',
                       'playerUnmuted','alreadyFlagged','corrected','paused','channelChanged',
                       'resetTimeout','sampleGap','automationOff','watchChanged','unmuteOverride']){
    const p=cutoutPlayer(t,{startMuted:reason==='manualHold'},
      {muted:reason==='nativeMuted',volume:reason==='zeroVolume'?0:.4});
    if(reason==='unmuteOverride')p.s.manualOverrideUntil=200000;
    p.advance('back after this');
    if(reason==='unknownChannel')p.video.dataset.networkName='ABC';
    if(reason==='channelChanged')p.container.dataset.networkName='ABC';
    if(reason==='watchChanged')p.w.history.pushState({},'', '/watch/different');
    if(reason==='playerUnmuted'){
      p.w.api.noteAudioIntent({type:'keydown',key:'m',isTrusted:true,target:p.video,composedPath:()=>[p.video]});
      p.video.muted=false;
      p.video.dispatchEvent(new p.w.Event('volumechange'));
    }
    if(reason==='alreadyFlagged')p.ui.softFlagBtn.click();
    if(reason==='corrected')p.ui.flagBtn.click();
    if(reason==='automationOff')p.w.dispatchEvent(new p.w.KeyboardEvent('keydown',{ctrlKey:true,key:'m'}));
    if(reason==='paused'){
      Object.defineProperty(p.video,'paused',{value:true,configurable:true});
      p.advance(undefined,150);
      delete p.video.paused;
    }
    if(reason==='timelineJump'){
      p.video.currentTime+=20;
      p.video.dispatchEvent(new p.w.Event('seeking'));
    }
    if(['manualHold','channelChanged','alreadyFlagged','resetTimeout'].includes(reason))p.replace();
    if(reason==='resetTimeout'||reason==='sampleGap')p.advance(undefined,2600);
    p.advance('and we are back');
    assert.equal(p.ui.cutoutBtn.disabled,true,reason);
    p.ui.cutoutBtn.click();
    assert.equal(p.w.api.totals.cutoutOffers,0,reason);
    assert.equal(p.w.api.totals.flags,Number(['corrected','alreadyFlagged'].includes(reason)),reason);
    if(reason==='manualHold')assert.equal(p.container.querySelector('video').muted,true);
    const rows=await p.summaries();
    const skips=rows.flatMap(r=>Array.from(r.metrics.cutoutSkips,event=>[r.channel,event[2]]));
    assert.deepEqual(skips,[['TNT',reason]],reason);
  }
});

test('repeated skipped predictions split into bounded packets and never become flags',async t=>{
  const p=cutoutPlayer(t,{startMuted:true});
  for(let i=0;i<35;i++){
    p.advance('back after this',300);
    p.advance('and we are back',500);
  }
  const records=await p.summaries();
  assert.deepEqual(records.map(r=>r.metrics.cutoutSkips.length),[16,16,3]);
  for(const packet of records){
    assert.ok((Buffer.byteLength(JSON.stringify(packet))+28)*2<=8192);
    assert.equal(packet.metrics.flags,0);
    assert.ok(packet.metrics.cutoutSkips.every(([,ms,reason])=>ms===500 && reason==='manualHold'));
    assert.ok(!JSON.stringify(packet).includes('back after this'));
  }
});

test('Guarded suppresses testimonial-only starts, waits on weak scores and honors direct evidence',t=>{
  const p=player(t);
  const {guardedDecision,newDetector}=p.w.api;
  let state=newDetector();
  const run=(sources,ms,score=74,marker=false,repeat=0)=>{
    p.step(undefined,ms);
    return guardedDecision(state,score,70,sources.map(source=>({source,weight:12})),
      true,true,false,false,20,marker,repeat,p.w.Date.now()).row;
  };
  const weak=['testimonialAd','captionBottomed','shortPunchyLines','textFeatures'];
  assert.equal(run(weak,100).mute,false);
  assert.equal(run(weak,1000).mute,false);
  assert.equal(run([],100,48).mute,false);
  assert.equal(run(['brandDetected'],100).mute,false);
  assert.equal(run(['brandDetected'],499).mute,false);
  assert.equal(run(['brandDetected'],1).mute,true);
  state=newDetector();
  assert.equal(run(['hardPhrase'],50).mute,true);
  state=newDetector();
  assert.equal(run([],1,30,true).reason,'START_PLAYER');
  assert.equal(run([],1,30,false,12000).reason,'START_REPEAT');
  assert.equal(run(['domAdShowing'],1,30).reason,'PLAYER_AD');
});

test('Guarded counts distinct plays or consecutive conversational lines after the initial lock',t=>{
  for(const plays of [true,false]){
    const p=player(t);
    const state=p.w.api.newDetector();
    function run(ms,play=false,lines=[]){
      p.step(undefined,ms);
      return p.w.api.guardedDecision(state,90,70,lines.map(source=>({source,weight:10})),
        true,true,false,play,20,false,0,p.w.Date.now()).row;
    }
    const talk=['speakerMarker','conversational','captionBottomed'];
    assert.equal(run(1,false,['domAdShowing']).mute,true);
    for(let i=1;i<=14;i++)assert.equal(run(1000,i%2===1,plays?[]:talk).mute,true);
    assert.equal(run(1000,false,['brandDetected']).mute,true);
    assert.equal(run(1000,plays,plays?[]:talk).mute,true);
    assert.equal(run(1000,plays,plays?[]:talk).mute,true);
    if(plays){
      assert.equal(run(1000,true).mute,true);
      assert.equal(run(250,false).mute,true);
    }
    const back=run(1000,plays,plays?[]:talk);
    assert.equal(back.mute,false);
    assert.equal(back.reason,'corroborated');
    assert.equal(state.adLockUntil,0);
  }
});

test('Guarded separates mute decisions from the previous mode and saves rollback without unpairing',async t=>{
  for(const channel of ['TNT','CNBC']){
    const p=cutoutPlayer(t,{volumeRampMs:0,cnbcHybrid:false});
    p.container.dataset.networkName=channel;
    p.cc.style.bottom='10px';
    p.advance('ordinary talk');
    p.advance('get on the field');
    const f=p.w.api.shadowFlag('',false,true);
    assert.equal(f.liveMode,'guarded');
    assert.equal(f.modes.production.mute,false);
    assert.equal(f.modes[channel==='TNT'?'breakStart':'hold15'].mute,true);
    assert.equal(p.video.muted,false);
    p.ui.settingsBtn.click();
    assert.ok(p.d.querySelector('#guardedPlayback').checked);
    p.d.querySelector('#guardedPlayback').click();
    p.d.querySelector('#yttp-save').click();
    assert.equal(p.saved.yttp_settings_v5.guardedPlayback,false);
    assert.equal(p.saved.yttv_pair_1,'c'.repeat(64));
    p.advance('ordinary words');
    assert.equal(p.w.api.shadowFlag('',false,true).liveMode,channel==='TNT'?'breakStart':'hold15');
    const batches=(await p.summaries()).filter(x=>x.channel===channel);
    assert.ok(batches.some(b=>b.metrics.guardedLive===1));
    assert.equal(batches.at(-1).metrics.guardedLive,undefined);
  }
});

test('TNT waits on pure caption loss after rolling commentary and keeps direct markers immediate',t=>{
  for(const [tnt,rolls,guarded] of [[true,12,true],[false,12,false],[true,11,false]]){
    const p=player(t);
    const state=p.w.api.newDetector();
    const run=(ms,count,direct=false)=>{
      p.step(undefined,ms);
      return p.w.api.guardedDecision(state,70,70,[{source:'captionLoss',weight:20}],
        false,false,false,false,count,direct,0,p.w.Date.now(),tnt).row;
    };
    assert.equal(run(100,rolls).mute,false);
    assert.equal(run(500,11).mute,!guarded);
    if(guarded){
      for(let i=0;i<9;i++)assert.equal(run(1000,0).mute,false);
      assert.equal(run(500,0).mute,true);
      Object.assign(state,p.w.api.newDetector(),{at:null});
      assert.equal(run(100,rolls).mute,false);
      assert.equal(run(200,rolls,true).mute,true);
    }
  }
});

test('native restoration of an owned mute emits one numeric review flag only on trusted intent',async t=>{
  for(const trusted of [false,true]){
    const p=cutoutPlayer(t,{volumeRampMs:0});
    p.container.classList.add('ad-interrupting');
    p.advance('ordinary words');
    assert.equal(p.video.muted,true);
    if(trusted)p.w.api.noteAudioIntent({type:'keydown',key:'m',isTrusted:true,composedPath:()=>[]});
    p.video.muted=false;
    p.video.dispatchEvent(new p.w.Event('volumechange'));
    p.advance();
    p.advance();
    await p.summaries();
    const rows=p.saved.yttv_replay_outbox_1.flatMap(x=>x.trace.rows).filter(r=>r[1]&(1<<17));
    assert.equal(rows.length,trusted?1:0);
    if(trusted)assert.ok(rows[0][1]&(1<<10));
    assert.equal(p.w.api.totals.flags,0);
  }
});


test('CNBC Hybrid releases a Guarded lock even offline, but manual mute and player ads still win',t=>{
  for(const shadowMode of [true,false]){
    const p=player(t,{shadowMode,volumeRampMs:0});
    const c=p.video.parentElement;
    c.dataset.networkName='CNBC';
    p.step('ordinary program words',1100);
    c.classList.add('ad-showing');
    p.step('ad copy',1000);
    assert.equal(p.video.muted,true);
    c.classList.remove('ad-showing');
    p.step('federal reserve 0',1000);
    assert.equal(p.video.muted,false);
    if(shadowMode) assert.equal(p.w.api.shadowFlag('',false,true).modes.production.reason,'HYBRID_RELEASE');
    p.step('ordinary words',1000);
    assert.equal(p.video.muted,false);
    c.classList.add('ad-showing');
    p.step('ad copy',1000);
    assert.equal(p.video.muted,true);
    p.ui.muteBtn.click();
    c.classList.remove('ad-showing');
    p.step('welcome back',1000);
    p.step('the dow',120000);
    assert.equal(p.s.manualMuteActive,true);
    assert.equal(p.video.muted,true);
  }
});

test('CNBC Hybrid has its own trace, keeps 5.8 predictions, respects corrections and rolls back in place',async t=>{
  const p=cutoutPlayer(t,{volumeRampMs:0,confidenceThreshold:60});
  p.container.dataset.networkName='CNBC';
  p.advance('ordinary program words',1100);
  p.container.classList.add('ad-showing');
  p.advance('ad copy');
  p.container.classList.remove('ad-showing');
  p.advance('federal reserve 0');
  const f=p.w.api.shadowFlag('',false,true);
  assert.equal(f.liveMode,'hybrid');
  assert.equal(f.modes.production.reason,'HYBRID_RELEASE');
  assert.equal(f.modes.production.threshold,65);
  const batches=await p.summaries();
  assert.ok(batches.some(b=>b.channel==='CNBC' && b.metrics.hybridLive===1 && !b.metrics.guardedLive));
  const trace=p.saved.yttv_replay_outbox_1.at(-1).trace;
  assert.equal(trace.v,4);
  assert.ok(trace.rows.at(-1)[1] & (1<<18));
  assert.equal(trace.rows.at(-1)[9]&((1<<14)|1),1<<14);
  assert.ok(!JSON.stringify(trace).includes('reserve'));
  p.ui.flagBtn.click();
  for(let i=0;i<10;i++)p.advance('ordinary words '+i);
  assert.equal(p.video.muted,true);
  p.ui.flagBtn.click();
  p.container.classList.add('ad-showing');
  p.advance('ad copy');
  assert.equal(p.video.muted,false);
  p.ui.settingsBtn.click();
  assert.ok(p.d.querySelector('#cnbcHybrid').checked);
  p.d.querySelector('#cnbcHybrid').click();
  p.d.querySelector('#yttp-save').click();
  p.advance('ad copy');
  assert.equal(p.saved.yttv_pair_1,'c'.repeat(64));
  assert.equal(p.saved.yttp_settings_v5.confidenceThreshold,60);
  assert.equal(p.w.api.shadowFlag('',false,true).liveMode,'guarded');
  await p.summaries();
  assert.equal(p.saved.yttv_replay_outbox_1.at(-1).trace.v,2);
});

test('Hybrid preserves direct markers and requires a new start after a release or discontinuity',t=>{
  const {hybridStep}=player(t).w.api;
  const state={previous:null,muted:false};
  const step=(reason,old,mute=true)=>hybridStep(state,{reason,mute},old);
  assert.equal(step('AD_LOCK',1),false);
  assert.equal(step('LOW_CONFIDENCE',5,false),false);
  assert.equal(step('CONFIDENCE_HIGH',0),true);
  assert.equal(step('AD_LOCK',2),true);
  assert.equal(step('AD_LOCK',4),false);
  assert.equal(step('CONFIDENCE_HIGH',1),false);
  for(const marker of ['PLAYER_AD','START_PLAYER','START_REPEAT']){
    assert.equal(step(marker,0),true);
    assert.equal(step('AD_LOCK',5),false);
  }
});

test('manual mute keeps the outgoing video silent through a player swap',t=>{
  const p=player(t,{startMuted:true,volumeRampMs:0});
  const next=p.d.createElement('video');
  next.volume=.32;
  p.video.replaceWith(next);
  p.step('next program');
  assert.equal(p.video.muted,true,'outgoing video was unmuted by bindPlayer');
  assert.equal(next.muted,true);
  p.ui.muteBtn.click();p.step();
  assert.equal(next.muted,false);
  assert.equal(next.volume,.32);
});

test('manual mute blocks a reset before volumechange and stays local to the tab',t=>{
  const p=player(t,{volumeRampMs:0},{volume:.17});
  const other=player(t,{volumeRampMs:0},{volume:.53});
  p.video.parentElement.dataset.networkName='Bloomberg';
  other.video.parentElement.dataset.networkName='CNBC';
  p.ui.muteBtn.click();
  const defer=e=>e.stopImmediatePropagation();
  p.w.addEventListener('volumechange',defer,true);
  p.video.muted=false;
  assert.equal(p.video.muted,false);
  assert.equal(p.video.volume,0,'player could emit sound before the asynchronous event');
  p.w.removeEventListener('volumechange',defer,true);
  p.video.dispatchEvent(new p.w.Event('volumechange'));
  assert.equal(p.video.muted,true);
  p.video.volume=.9;
  p.video.dispatchEvent(new p.w.Event('volumechange'));
  assert.equal(p.video.volume,0);
  assert.equal(other.video.muted,false);
  assert.equal(other.video.volume,.53);
  p.ui.muteBtn.click();p.step();
  assert.equal(p.video.muted,false);
  assert.equal(p.video.volume,.17);
});

test('manual hold silences overlapping media before the next detector tick',async t=>{
  const p=player(t,{startMuted:true,volumeRampMs:0});
  const incoming=p.d.createElement('video');
  const sound=p.d.createElement('audio');
  incoming.volume=.31;
  sound.volume=.13;
  sound.muted=true;
  p.video.parentElement.append(incoming,sound);
  incoming.dispatchEvent(new p.w.Event('play'));
  assert.equal(incoming.muted,true);
  await Promise.resolve();
  assert.equal(sound.volume,0);
  sound.muted=false;
  sound.dispatchEvent(new p.w.Event('volumechange'));
  assert.equal(sound.muted,true);
  p.ui.muteBtn.click();p.step();
  assert.equal(incoming.muted,false);
  assert.equal(incoming.volume,.31);
  assert.equal(sound.volume,.13);
  assert.equal(sound.muted,true);
});

test('leaving a manual hold respects native mute, native zero volume and active automated mutes',t=>{
  for(const initial of [{muted:true,volume:.2},{muted:false,volume:0}]){
    const p=player(t,{startMuted:true,volumeRampMs:0},initial);
    p.ui.muteBtn.click();p.step();
    assert.equal(p.video.muted,initial.muted);
    assert.equal(p.video.volume,initial.volume);
  }
  const p=player(t,{volumeRampMs:0});
  p.video.parentElement.classList.add('ad-showing');
  p.step('ad');
  p.ui.muteBtn.click();
  p.ui.muteBtn.click();
  p.step('still an ad');
  assert.equal(p.video.muted,true);
  p.video.parentElement.classList.remove('ad-showing');
  p.step('and we are back');
  assert.equal(p.video.muted,false);
  assert.equal(p.video.volume,.4);
});

test('manual mute logs repairs locally and restores volume after a combined reset',t=>{
  const p=player(t,{startMuted:true,volumeRampMs:0},{volume:.23});
  // Model a browser queuing the notification until both properties change.
  const defer=e=>e.stopImmediatePropagation();
  p.w.addEventListener('volumechange',defer,true);
  p.video.muted=false;
  p.video.volume=.9;
  p.w.removeEventListener('volumechange',defer,true);
  p.video.dispatchEvent(new p.w.Event('volumechange'));
  assert.equal(p.video.muted,true);
  assert.equal(p.video.volume,0);
  p.ui.settingsBtn.click();
  p.d.querySelector('#shadowTitle').click();
  assert.match(p.d.querySelector('#shadowStats').textContent,/Manual mute repairs in this tab · mute 0 · volume 0 · both 1/);
  p.ui.muteBtn.click();p.step();
  assert.equal(p.video.volume,.23);
  assert.equal(p.video.muted,false);
  p.video.volume=.77;
  p.video.dispatchEvent(new p.w.Event('volumechange'));
  assert.equal(p.video.volume,.77);
});

test('manual mute protects a hidden tab and a soft mute through replacement and reuse',async t=>{
  const p=player(t,{useTrueMute:false,volumeRampMs:0});
  Object.defineProperty(p.d,'hidden',{value:true,configurable:true});
  p.video.parentElement.classList.add('ad-showing');
  p.step('ad');
  assert.equal(p.video.volume,.01);
  p.ui.muteBtn.click();
  assert.equal(p.video.volume,0);
  const replacement=p.d.createElement('video');
  replacement.volume=.21;
  p.video.replaceWith(replacement);
  await Promise.resolve();
  assert.equal(replacement.muted,true);
  assert.equal(replacement.volume,0);
  p.step('ad');
  replacement.parentElement.classList.remove('ad-showing');
  replacement.replaceWith(p.video);
  p.step('and we are back');
  assert.equal(p.video.muted,true);
  assert.equal(p.video.volume,0);
  p.ui.muteBtn.click();p.step();
  assert.equal(p.video.volume,.4);
  assert.equal(p.video.muted,false);
});

test('CNBC timing filters brief starts and never delays a player or repeat start',t=>{
  const {timing591}=player(t).w.api;
  const state={};
  const step=(now,on,reason='',score=70)=>timing591(state,now,on,
    {score,threshold:65,reason},[{source:'conversational'}],false,{},reason==='PLAYER_AD');
  assert.equal(step(0,true),false);
  assert.equal(step(1999,true),false);
  assert.equal(step(2000,true),true);
  assert.equal(step(2080,false),false);
  assert.equal(step(2100,true,'',71),false);
  assert.equal(step(2349,true),false);
  assert.equal(step(2350,true),true);
  assert.equal(step(2360,false),false);
  assert.equal(step(2400,true),false);
  assert.equal(step(2401,true,'START_REPEAT'),true);
  assert.equal(step(2402,true),true);
  assert.equal(step(2500,false),false);
  assert.equal(step(2600,true,'PLAYER_AD'),true);
});

test('CNBC return needs a clean speaker cue or two fresh caption updates after the marker',t=>{
  const {timing591}=player(t).w.api;
  const state={};
  const step=(now,marker=false,sources=[],fresh=true,unavailable=false)=>timing591(
    state,now,true,{},sources.map(source=>({source})),fresh,{captionsExist:true,unavailable},marker);
  assert.equal(step(0,true),true);
  assert.equal(step(100,false,['speakerMarker','brandDetected']),true);
  assert.equal(step(200,false,['speakerMarker'],false),true);
  assert.equal(step(300,false,['speakerMarker']),false);
  assert.equal(step(400),false);
  assert.equal(step(500,true),true);
  assert.equal(step(600),true);
  assert.equal(step(1600,false,['urlOrPhone']),true);
  assert.equal(step(1700),true);
  assert.equal(step(2700,false,[],true,true),true);
  assert.equal(step(2800),true);
  assert.equal(step(8801),true);
  assert.equal(step(9800),true);
  assert.equal(step(9801),false);
  assert.equal(step(10000,true),true);
  assert.equal(step(10100),true);
  assert.equal(step(40101,false,['speakerMarker']),true);
});

test('CNBC replay isolates other players and retains the original prediction during a wait',async t=>{
  const p=cutoutPlayer(t,{volumeRampMs:0,confidenceThreshold:60});
  p.container.dataset.networkName='CNBC';
  p.container.insertAdjacentHTML('beforeend','<div hidden class="ytp-ad-text">Private label</div>');
  p.d.body.insertAdjacentHTML('beforeend','<div class="html5-video-player ad-showing"></div>');
  p.advance('ordinary program',1100);
  p.advance('back after this',100);
  assert.equal(p.video.muted,false);
  await p.summaries();
  const trace=p.saved.yttv_replay_outbox_1.at(-1).trace;
  const row=trace.rows.at(-1);
  assert.equal(trace.v,4);
  assert.equal((row[1]>>18)&7,7);
  assert.equal(row[1] & (1<<16),0);
  assert.equal(row.slice(10).some((v,i)=>i%2===0 && v===0),false);
  assert.equal(row[9]&0xc001,0xc000);
  assert.ok(!JSON.stringify(trace).includes('Private'));
});
