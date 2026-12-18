// Run with node --test tests/playback.cjs after installing jsdom 26.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {JSDOM} = require('jsdom');
const script = require('node:fs').readFileSync(require.resolve('../youtubetv-auto-mute.user.js'),'utf8');
function player(t, options={}, initial={}, restore=false) {
  const dom = new JSDOM('<div class="html5-video-player"><video></video><div class="caption-window"></div></div>',
    {url:'https://tv.youtube.com/watch/test', runScripts:'outside-only',pretendToBeVisual:true});
  const w = dom.window, d = w.document;
  t.after(()=>w.close());
  let time=100000, frame=0;
  const frames=new Map(), saved={yttp_settings_v5:options};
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
  if (restore) w.sessionStorage.setItem("yttp_mute_persist_v5",JSON.stringify({url:w.location.href,t:time}));
  w.eval(script.replace(/\}\)\(\);\s*$/, 'window.api={State,NS,tick};})();'));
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
