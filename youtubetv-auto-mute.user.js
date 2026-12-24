// ==UserScript==
// @name         YTTV Auto-Mute (v5.1.0)
// @namespace    http://tampermonkey.net/
// @description  Mute YouTube TV commercial breaks using captions and player signals. Includes optional start muted and local diagnostics.
// @version      5.9.1
// @updateURL    https://raw.githubusercontent.com/HouseofTyrell/YTTV-CNBC-AutoMute/main/youtubetv-auto-mute.user.js
// @downloadURL  https://raw.githubusercontent.com/HouseofTyrell/YTTV-CNBC-AutoMute/main/youtubetv-auto-mute.user.js
// @match        https://tv.youtube.com/watch/*
// @match        https://tv.youtube.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @connect      10.0.0.180
// @grant        GM_listValues
// @grant        GM_deleteValue
// @run-at       document-start
// @license      MIT
// @noframes
// ==/UserScript==

(function(){
  'use strict';

  /* ---------- SINGLE NAMESPACE ---------- */
  const NSKEY='__yttpMute__';
  const NS=window[NSKEY]=window[NSKEY]||{};
  try{
    if(NS.intervalId)clearInterval(NS.intervalId);
    if(NS.ccAttachTimer)clearInterval(NS.ccAttachTimer);
    if(NS.ccObserver?.disconnect)NS.ccObserver.disconnect();
    if(NS.videoObserver?.disconnect)NS.videoObserver.disconnect();
    // routeObserver removed — using History API interception
    if(NS.hudTimer)clearTimeout(NS.hudTimer);
    if(NS.hudAnimTimer)clearTimeout(NS.hudAnimTimer);
  }catch{}
  Object.assign(NS,{intervalId:null,ccAttachTimer:null,ccObserver:null,
    hudEl:null,panelEl:null,hudText:'',hudTimer:null,hudAnimTimer:null,
    flagBtn:null,btnContainer:null,settingsBtn:null,muteBtn:null,tuningBtn:null,softFlagBtn:null,
    cutoutBtn:null,cutoutMenu:null,channelBtn:null,addMinBtn:null,_lastUrl:location.href});

  /* ---------- TRUSTED TYPES POLICY ---------- */
  let _ttPolicy;
  try { _ttPolicy = (typeof trustedTypes!=='undefined'&&trustedTypes.createPolicy) ? trustedTypes.createPolicy('yttp',{createHTML:s=>s}) : null; } catch(e){ _ttPolicy=null; }
  function _html(s){ return _ttPolicy ? _ttPolicy.createHTML(s) : s; }

  /* ---------- STORAGE SHIMS ---------- */
  const hasGM_get = typeof GM_getValue==='function';
  const hasGM_set = typeof GM_setValue==='function';
  const hasGM_dl  = typeof GM_download==='function';
  const hasGM_list = typeof GM_listValues==='function';
  const hasGM_del  = typeof GM_deleteValue==='function';
  const kvGet=(k,d)=>{try{if(hasGM_get)return GM_getValue(k,d);const r=localStorage.getItem('yttp__'+k);return r?JSON.parse(r):d;}catch{return d;}};
  const kvSet=(k,v)=>{try{if(hasGM_set)return GM_setValue(k,v);localStorage.setItem('yttp__'+k,JSON.stringify(v));}catch{}};
  const kvClearAll=()=>{
    let count=0;
    // Clear GM storage
    if(hasGM_list&&hasGM_del){try{const keys=GM_listValues();keys.forEach(k=>{GM_deleteValue(k);count++;});}catch{}}
    // Clear localStorage entries with yttp__ prefix
    const toRemove=[];
    for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k&&k.startsWith('yttp__'))toRemove.push(k);}
    toRemove.forEach(k=>{localStorage.removeItem(k);count++;});
    return count;
  };
  const downloadText=(name,text)=>{
    try{if(hasGM_dl){const url='data:text/plain;charset=utf-8,'+encodeURIComponent(text);GM_download({url,name,saveAs:false});return;}}catch{}
    const blob=new Blob([text],{type:'text/plain;charset=utf-8'});const url=URL.createObjectURL(blob);
    const a=document.createElement('a');a.href=url;a.download=name;document.documentElement.appendChild(a);a.click();
    setTimeout(()=>{URL.revokeObjectURL(url);a.remove();},300);
  };

  /* ---------- UTILITIES ---------- */
  const truncate = (text, max = 140) =>
    text ? (text.length > max ? text.slice(0, max - 3) + '\u2026' : text) : '';

  /* ---------- DEBOUNCED LOG FLUSH ---------- */
  let _logDirty = false;
  let _logFlushTimer = null;
  function scheduleLogFlush() {
    _logDirty = true;
    if (_logFlushTimer) return;
    _logFlushTimer = setTimeout(() => {
      _logFlushTimer = null;
      if (!clearing && _logDirty) { kvSet(CAPLOG_KEY, window._captions_log); _logDirty = false; }
    }, 5000);
  }

  /* ---------- DEFAULTS ---------- */
  const DEFAULTS={
    useTrueMute:true,
    intervalMs:150,
    debug:false,
    startMuted:false,
    tntConservative:true,
    tntBreakStart:true,
    guardedPlayback:true,
    cnbcHybrid:true,
    shadowMode:true,
    replayLogging:true,
    learnCorrections:false,
    keepCaptions:false,

    // Review / tuning
    showTuningUI:false,

    // Caption visibility
    hideCaptions:true,

    // HUD
    showHUD:false,
    hudAutoOnMute:true,
    hudAutoDelayMs:1000,
    hudFadeMs:250,
    hudSlidePx:8,

    // Confidence Meter
    showConfidenceMeter:true,
    confidenceMeterStyle:'bar',  // 'bar', 'numeric', 'both'
    confidenceThreshold:65,      // Mute when confidence >= this value (0-100)
    showHudSlider:false,          // Show threshold slider on HUD (can disable to reduce HUD size)

    // Timing / CC loss
    muteOnNoCCDelayMs:2500,  // ms before muting on caption loss
    noCcHitsToMute:2,        // needs consecutive hits
    unmuteDebounceMs:350,    // reduced from 500 for faster unmute

    // Ad lock
    minAdLockMs:45000,       // 45s covers typical CNBC ad breaks

    // Program gating
    programVotesNeeded:2,
    programQuorumLines:3,    // reduced from 4 for faster unmute
    fastRecheckRAF:true,

    // Manual override window after FP flag (prevents immediate re-mute unless hard ad)
    manualOverrideMs:8000,

    captionWindowSize:5,     // Number of recent caption lines to keep
    volumeRampMs:800,       // Volume ramp duration on unmute (0 = instant)
    tuningDurationMs:300000, // Tuning session length (5 min default)

    captionLogLimit:8000,

    // Passive logging
    passiveLogging:false,
    passiveLogIntervalMs:5000,
    passiveSaveIntervalMs:900000, // 15 min
    passiveLogCapacity:2500,

    // --- Phrase sets ---
    // Medicare / benefits: heavily weighted in hard/ad-context
    hardPhrases: [
      // classic Rx disclaimers
      "ask your doctor","talk to your doctor","call your doctor","side effects include",
      "do not take if you are allergic","risk of serious","use as directed","available by prescription",
      "eligible patients",
      // additional pharma disclaimers
      "tell your doctor about all the medicines you take","important safety information",
      "results may vary","individual results","injection site reactions","risk of thyroid tumors",
      // paid programming
      "paid programming","paid advertisement","the following is a paid","the preceding was a paid",

      // finance/offer
      "terms apply","limited time offer","0% apr","zero percent apr","get started today","apply today",
      "see store for details","not available in all states",
      "get your money right","policy for only","guaranteed buyback option","own your place in the future",

      // MEDICARE/BENEFITS — strong ad signals kept here
      "licensed agent","call the number","tty users","tty number","tty relay",
      "$0 premium","$0 copay","speak to a licensed agent","talk to a licensed agent",
      "before investing, carefully read","investment objectives, risks, charges","read the prospectus"
    ].join('\n'),

    brandTerms: [
      // Telecom
      "capital one","t-mobile","tmobile","verizon","at&t","comcast","comcast business","xfinity",
      // Insurance
      "liberty mutual","progressive","geico","state farm","allstate","nationwide","usaa","farmers","travelers",
      // Pharma
      "ozempic","mounjaro","trulicity","jardiance","humira","rinvoq","skyrizi",
      "dupixent","keytruda","eliquis","xarelto","otezla","cosentyx","entresto","farxiga","rybelsus","wegovy",
      // Medicare / health plan brands (moved from hardPhrases for context-aware scoring)
      "medicare","medicare advantage","part c","dual-eligible","special needs plan",
      "enrollment ends","annual election period","aep","open enrollment","enroll by",
      "humana","unitedhealthcare","anthem","aetna","cigna","centene","molina",
      "over-the-counter","otc","benefits card","allowance","prepaid card","supplemental benefits",
      "in-network","out-of-network","formulary","prescription drug coverage",
      // Financial (only brands that are primarily advertisers, not editorial subjects)
      "sofi","ally bank","chime",
      // Tech (only consumer product brands, not CNBC editorial staples)
      "iphone","samsung","google pixel",
      // Gold / precious metals
      "rosland capital","goldco","augusta precious metals","birch gold","noble gold",
      // Auto
      "toyota","ford","chevrolet","chevy","honda","hyundai","kia","nissan","bmw","mercedes","lexus",
      // Legal
      "if you or a loved one","class action","lawsuit","mesothelioma",
      // Other
      "aarp","whopper","subway","expedia","trivago","indeed","ziprecruiter",
      "invesco","coventry direct",
      "cdw","vrbo",
      "dexcom","fidelity trader",
      "shopify","e*trade","etrade",
      "godaddy","ameriprise","noom",
      "crowdstrike","servicenow","quo phone"
    ].join('\n'),

    adContext: [
      "sponsored by","brought to you by","presented by","paid for by","underwritten by",
      "offer ends","apply now","apply today","sign up","join now",
      "get started","start today","enroll","enrollment","speak to an agent","licensed agent",
      "call now","call today","call the number","free shipping","save today",
      "see details","member fdic","not fdic insured",
      "get a quote","free quote","quote today","quote now",
      "promo code","use code","discount code","limited supply","while supplies last",
      "satisfaction guaranteed","money-back guarantee","no obligation","risk-free",
      "available at","sold at","find it at","order yours","order now","shop now",
      "for more information","available now","now available","act now","don't wait",
      "official sponsor","proud sponsor","proud partner","as seen on",
      "prospectus","gps voice","rerouting",
      "life insurance","qualify"
    ].join('\n'),

    ctaTerms: ["apply","sign up","join now","call us","visit","learn more","enroll","enrollment","get started","download","claim","see details","speak to an agent","licensed agent"],
    offerTerms: ["policy for only","only $","per month","per mo","per year","limited time","guarantee","guaranteed","get a quote","$0 premium","$0 copay","allowance","benefits card","prepaid card","over-the-counter"],

    // Strong program cues — instant allow override (clear lock + unmute)
    allowPhrases: [
      "joining me now","joins us now","from washington","live in","live at",
      "earnings season","earnings beat","earnings miss","earnings surprise","reported earnings","earnings call",
      "guidance","conference call","analyst","beat estimates","raised guidance",
      "tariff","tariffs","supreme court","breaking news",
      "economic data","cpi data","cpi report","cpi number","consumer price","ppi data","ppi report","ppi number","producer price","jobs report","nonfarm payrolls",
      "market breadth","s&p","the nasdaq","nasdaq composite","nasdaq is","nasdaq was","the dow","dow jones","dow industrials","back to you","we're back","we are back","back with",
      "chief investment officer","portfolio manager","senior analyst","ceo","cfo","chair",
      "welcome to closing bell","overtime is back","welcome back",
      // CNBC show names
      "squawk box","squawk on the street","power lunch","fast money","mad money",
      "halftime report","money movers","last call","worldwide exchange","the exchange",
      "cnbc special report",
      // Welcome variants
      "welcome to squawk","welcome to power lunch","welcome to fast money",
      "welcome to the halftime report","welcome to mad money",
      // Conversational anchoring
      "let's get to","let's bring in","let's go to","i want to bring in",
      "thanks for being with us","thank you for joining us","good to have you",
      "appreciate your time","let's get a check on",
      // Market / macro terms
      "the ten-year","treasury yield","federal reserve","rate cut","rate hike","basis points",
      // Teaser / transition
      "take a look at this","straight ahead","still to come","coming up","up next on"
    ],

    // Explicit break cues — enter ad-lock quickly
    breakPhrases: [
      "back after this","we'll be right back","we will be right back",
      "stay with us","more after the break","right after this break",
      "the exchange is back after this",
      "don't go anywhere","stick around for","we'll stick around","after the break","when we come back",
      "we'll have more after this","quick break","take a quick break","much more ahead",
      "we'll be back in two minutes","we'll be back in just a moment"
    ],

    // CNBC anchor names — program signal
    anchorNames: [
      "sara eisen","scott wapner","jim cramer","carl quintanilla","david faber",
      "melissa lee","kelly evans","joe kernen","becky quick","andrew ross sorkin",
      "brian sullivan","tyler mathisen","rick santelli","steve liesman","mike santoli",
      "diana olick","robert frank","meg tirrell","dominic chu","leslie picker",
      "kate rooney","courtney reagan","deirdre bosa","julia boorstin","frank holland",
      "contessa brewer","seema mody","kristina partsinevelos","bertha coombs",
      "guy adami","karen finerman","tim seymour","dan nathan"
    ],

    // Named CNBC segments — program signal
    segmentNames: [
      "final trades","lightning round","stop trading","call of the day","stock draft",
      "investment committee","options action","cramer's game plan","cramer's lightning round",
      "off the charts","the bottom line","market zone","halftime overtime","unusual activity"
    ],

    // Return-from-break phrases — strong program signal
    returnFromBreakPhrases: [
      "and we are back","all right we are back","okay we are back",
      "welcome back everybody","welcome back to squawk","welcome back to closing bell",
      "welcome back to the halftime report","welcome back to power lunch",
      "welcome back to fast money","before the break we were","as we were discussing"
    ],
  };

  const SETTINGS_KEY='yttp_settings_v5';
  const MUTE_PERSIST_KEY='yttp_mute_persist_v5';
  const saveSettings=s=>kvSet(SETTINGS_KEY,s);
  let clearing = false;
  const saved = kvGet(SETTINGS_KEY,null);
  const legacy = saved ? null : kvGet('yttp_settings_v4_5_0',null);
  let S = {...DEFAULTS, ...(saved || legacy)};
  if (legacy) {
    // The old toolbar, console logs and periodic exports were on by default.
    S.showTuningUI = S.debug = S.passiveLogging = false;
    saveSettings(S);
  }

  /* ---------- WEIGHT CONSTANTS ---------- */
  const WEIGHT = Object.freeze({
    BASE: 50,
    HARD_PHRASE: 40,
    BREAK_CUE: 38,
    BRAND_DETECTED: 12,
    AD_CONTEXT: 10,
    CTA_DETECTED: 8,
    OFFER_DETECTED: 8,
    URL_PRESENT: 10,
    PHONE_PRESENT: 10,
    IMPERATIVE_VOICE: 8,
    SHORT_PUNCHY: 6,
    CAPS_HEAVY: 6,
    PUNCT_HEAVY: 4,
    PRICE_MENTION: 5,
    CAPTION_LOSS_MAX: 25,
    CAPTION_BOTTOMED: 10,
    PROGRAM_ALLOW: -45,
    RETURN_FROM_BREAK: -42,
    ANCHOR_NAME: -28,
    GUEST_INTRO: -22,
    SEGMENT_NAME: -18,
    CASE_SHIFT_AD: 28,
    CASE_SHIFT_PROGRAM: -28,
    SPEAKER_MARKER: -15,
    DOM_AD_SHOWING: 45,
    TESTIMONIAL_AD: 12,
    CONVERSATIONAL: -12,
    THIRD_PERSON: -8,
    LOCK_FLOOR: 65,
    QUORUM_REDUCTION_PER: 4,
  });

  /* ---------- STATE ---------- */
  const log=(...a)=>{if(S.debug)console.log('[YTTV-Mute]',...a);};
  const nowStr=()=>{const t=new Date(),p=n=>String(n).padStart(2,'0');return `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;};
  const CAPLOG_KEY='captions_log';
  const _loadedLog = kvGet(CAPLOG_KEY, []);
  window._captions_log = Array.isArray(_loadedLog) ? _loadedLog : [];

  const FEEDBACK_KEY = 'yttp_feedback_log';
  let _feedbackLog = kvGet(FEEDBACK_KEY, []);
  if (!Array.isArray(_feedbackLog)) _feedbackLog = [];

  const State = {
    enabled: true,
    videoRef: null,
    lastMuteState: null,
    lastCaptionLine: '',
    lastCcSeenMs: 0,
    lastProgramGoodMs: 0,
    lastStrongProgramMs: 0,
    rafScheduled: false,
    adLockUntil: 0,
    programVotes: 0,
    correctionMuteUntil: 0,
    manualOverrideUntil: 0,
    noCcConsec: 0,
    bottomConsec: 0,
    programQuorumCount: 0,
    lastCaptionLossEndMs: 0,
    lastCaptionVisibility: null,
    currentConfidence: 0,
    manualMuteActive: false,
    lastTickMs: 0,
    bootGraceUntil: 0,
    captionReturnBoostUntil: 0,
    lastCaptionGapMs: 0,
    captionWindow: [],
    lastSignals: [],
    recentCapsRatios: [],  // last N capsRatios for case shift detection
    _lastCapsText: '',
    tuningActive: false,
    tuningStartMs: 0,
    tuningEndMs: 0,
    tuningSnapshots: [],
    tuningFlags: [],
    tuningCaptions: [],
    // Passive logging
    passiveLog: [],
    passiveSessionStart: 0,
    passiveLastSnapshotMs: 0,
    passiveSaveTimer: null,
    passiveBoundaryState: 'program', // 'program' or 'ad'
    passiveBoundaryLastChangeMs: 0,

    reset(full = false) {
      if (full) {
        this.lastMuteState = null;
        this.lastCaptionLine = '';
        this.videoRef = null;
      }
      this.lastCcSeenMs = this.lastTickMs = this.captionReturnBoostUntil = 0;
      this.lastChange = Date.now();
      this.autoMuted = this.baseMuted = false;
      this.phase = 'program';
      this.lastProgramGoodMs = 0;
      this.lastStrongProgramMs = 0;
      this.adLockUntil = this.graceUntil = this.returnVote = 0;
      this.programVotes = 0;
      this.correctionMuteUntil = this.manualOverrideUntil = 0;
      this.noCcConsec = 0;
      this.bottomConsec = 0;
      this.programQuorumCount = 0;
      this.lastCaptionLossEndMs = 0;
      this.lastCaptionVisibility = null;
      this.currentConfidence = 0;
      this.captionWindow = [];
      this.recentCapsRatios = [];
      this._lastCapsText = '';
    }
  };

  const URL_RE=/\b[a-z0-9][a-z0-9-]{3,}(?:\.[a-z0-9-]+)*\.(?:com|org|net|edu|gov|io|co|us|biz|info|tv|me|app|dev)\b/i;
  const PHONE_RE=/\b(?:\d{3}[-\s.]?\d{3}[-\s.]?\d{4})\b/;

  /* ---------- PHRASE INDEX ---------- */
  const PhraseIndex = {
    _compiled: {},
    lists: {},

    rebuild(settings) {
      const norm = (val) => {
        const raw = Array.isArray(val) ? val.join('\n') : (val || '');
        return raw.split('\n').map(s => s.trim().toLowerCase()).filter(Boolean);
      };
      const compile = (phrases, wordBound) => {
        if (!phrases.length) return null;
        const escaped = phrases.map(p => {
          const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          // Only apply \b for short terms (<6 chars) — longer terms are specific enough
          // and CNBC captions concatenate words (e.g., "TOSHOPIFY") which breaks \b
          return (wordBound && p.length < 6) ? '\\b' + esc + '\\b' : esc;
        });
        return new RegExp('(' + escaped.join('|') + ')', 'i');
      };

      this.lists = {
        hard: norm(settings.hardPhrases),
        brand: norm(settings.brandTerms),
        adContext: norm(settings.adContext),
        cta: norm(settings.ctaTerms),
        offer: norm(settings.offerTerms),
        allow: norm(settings.allowPhrases),
        break_: norm(settings.breakPhrases),
        anchor: norm(settings.anchorNames || []),
        segment: norm(settings.segmentNames || []),
        returnBreak: norm(settings.returnFromBreakPhrases || []),
      };

      for (const [key, list] of Object.entries(this.lists)) {
        this._compiled[key] = compile(list, key === 'brand' || key === 'cta');
      }
    },

    match(category, text) {
      const re = this._compiled[category];
      if (!re) return null;
      const m = text.match(re);
      return m ? m[1] : null;
    },

  };
  PhraseIndex.rebuild(S);

  /* ---------- TEXT ANALYZER CONSTANTS ---------- */
  const _PRONOUNS = new Set(['you', 'your', "you're", 'yourself']);
  const _IMPERATIVES = new Set(['get', 'call', 'ask', 'switch', 'start', 'save', 'protect', 'discover', 'order', 'apply', 'enroll', 'join', 'claim']);
  const _THIRD_PERSON = new Set(['they', 'their', 'them', 'analysts', 'investors']);
  const _ANALYTICAL = new Set(['reported', 'expects', 'estimates', 'revenue', 'growth', 'decline', 'forecast', 'quarter', 'consensus', 'guidance',
    'earnings', 'economy', 'inflation', 'equities', 'market', 'stocks', 'rates', 'yields', 'fiscal', 'tariffs', 'monetary', 'cyclical', 'sector']);

  /* ---------- TEXT ANALYZER ---------- */
  const TextAnalyzer = {
    analyze(text) {
      if (!text) return { capsRatio: 0, punctDensity: 0, shortText: false, priceCount: 0, wordCount: 0 };
      let upper = 0, letter = 0, punct = 0, wordCount = 0, inWord = false;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c >= 65 && c <= 90) { upper++; letter++; }
        else if (c >= 97 && c <= 122) { letter++; }
        else if (c === 33 || c === 63) { punct++; }
        const isAlpha = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
        if (isAlpha && !inWord) { wordCount++; inWord = true; }
        else if (!isAlpha) { inWord = false; }
      }
      const priceCount = (text.match(/\$\d+|\d+\s?(?:dollars?|cents?)/gi) || []).length;
      return {
        capsRatio: letter > 0 ? upper / letter : 0,
        punctDensity: text.length > 0 ? punct / text.length : 0,
        shortText: text.length > 0 && text.length < 50,
        priceCount,
        wordCount,
      };
    },

    imperativeScore(text) {
      const words = text.toLowerCase().split(/\s+/);
      if (words.length < 3) return 0;
      let pronouns = 0, verbs = 0;
      for (const w of words) {
        if (_IMPERATIVES.has(w)) verbs++;
        else if (_PRONOUNS.has(w)) pronouns++;
      }
      // Require at least one imperative verb — pronouns alone
      // ("you know", "what do you mean") are normal in interviews
      if (verbs === 0) return 0;
      return (pronouns + verbs) / words.length;
    },

    conversationalScore(text) {
      const words = text.toLowerCase().split(/\s+/);
      if (words.length < 5) return 0;
      let count = 0;
      for (const w of words) {
        if (_THIRD_PERSON.has(w) || _ANALYTICAL.has(w)) count++;
      }
      return count / words.length;
    }
  };

  /* ---------- SIGNAL COLLECTOR ---------- */
  const SignalCollector = {
    signals: [],
    register(name, fn) { this.signals.push({ name, fn }); },
    collectAll(ccText, env) {
      const results = [];
      for (const s of this.signals) {
        const r = s.fn(ccText, env);
        if (r) results.push({ source: s.name, ...r });
      }
      return results;
    }
  };

  // --- Ad-leaning signals ---
  SignalCollector.register('domAdShowing', (text, env) => {
    if (!env.domAdShowing) return null;
    return { weight: WEIGHT.DOM_AD_SHOWING, label: 'DOM ad-showing', match: 'player class' };
  });

  SignalCollector.register('hardPhrase', (text) => {
    const match = PhraseIndex.match('hard', text);
    return match ? { weight: WEIGHT.HARD_PHRASE, label: 'Hard ad phrase', match } : null;
  });

  SignalCollector.register('breakCue', (text) => {
    const match = PhraseIndex.match('break_', text);
    return match ? { weight: WEIGHT.BREAK_CUE, label: 'Break cue', match } : null;
  });

  SignalCollector.register('brandDetected', (text, env) => {
    const match = PhraseIndex.match('brand', text);
    if (!match) return null;
    if (env.guestIntroDetected) return null;
    const w = (env.detector.adLockUntil > Date.now()) ? WEIGHT.BRAND_DETECTED : Math.round(WEIGHT.BRAND_DETECTED * 0.3);
    return { weight: w, label: 'Brand detected', match };
  });

  SignalCollector.register('adContext', (text) => {
    const match = PhraseIndex.match('adContext', text);
    return match ? { weight: WEIGHT.AD_CONTEXT, label: 'Ad context', match } : null;
  });

  SignalCollector.register('ctaDetected', (text) => {
    const match = PhraseIndex.match('cta', text);
    return match ? { weight: WEIGHT.CTA_DETECTED, label: 'CTA', match } : null;
  });

  SignalCollector.register('offerDetected', (text) => {
    const match = PhraseIndex.match('offer', text);
    return match ? { weight: WEIGHT.OFFER_DETECTED, label: 'Offer', match } : null;
  });

  SignalCollector.register('urlOrPhone', (text) => {
    const hasUrl = URL_RE.test(text);
    const hasPhone = PHONE_RE.test(text);
    if (!hasUrl && !hasPhone) return null;
    const w = (hasUrl ? WEIGHT.URL_PRESENT : 0) + (hasPhone ? WEIGHT.PHONE_PRESENT : 0);
    return { weight: w, label: hasUrl && hasPhone ? 'URL+Phone' : hasUrl ? 'URL' : 'Phone', match: null };
  });

  SignalCollector.register('textFeatures', (text, env) => {
    const f = env.textFeatures;
    let w = 0, parts = [];
    const _hist = State.recentCapsRatios;
    const _avgCaps = _hist.length >= 3 ? _hist.reduce((s,v) => s+v, 0) / _hist.length : 0;
    if (f.capsRatio > 0.95 && !(_hist.length >= 3 && _avgCaps > 0.85)) { w += WEIGHT.CAPS_HEAVY; parts.push('caps'); }
    if (f.punctDensity > 0.05) { w += WEIGHT.PUNCT_HEAVY; parts.push('punct'); }
    // Suppress price signal on financial news — dollar amounts are normal on CNBC
    const recentProgram = env.detector.lastStrongProgramMs && (Date.now() - env.detector.lastStrongProgramMs < 90000);
    if (f.priceCount > 0) {
      if (!recentProgram) { w += f.priceCount * WEIGHT.PRICE_MENTION; parts.push('price'); }
    }
    // Cap total textFeatures weight during confirmed program content
    if ((recentProgram || env.detector.programQuorumCount > 0) && w > 12) { w = 12; parts.push('dampened'); }
    return w > 0 ? { weight: w, label: 'Text features: ' + parts.join('+'), match: parts.join('+') } : null;
  });

  SignalCollector.register('caseShift', (text, env) => {
    if (!text || text.length < 10) return null;
    const currentCaps = env.textFeatures.capsRatio;
    const history = State.recentCapsRatios;
    // Need at least 3 prior samples to establish a baseline
    if (history.length < 3) return null;
    const avgCaps = history.reduce((s, v) => s + v, 0) / history.length;
    // Mixed case line after ALL CAPS program → strong ad signal
    if (currentCaps < 0.5 && avgCaps > 0.85) {
      return { weight: WEIGHT.CASE_SHIFT_AD, label: 'Case shift → ad', match: `caps=${currentCaps.toFixed(2)},avg=${avgCaps.toFixed(2)}` };
    }
    // ALL CAPS line after mixed case ads → strong program signal
    if (currentCaps > 0.85 && avgCaps < 0.5) {
      return { weight: WEIGHT.CASE_SHIFT_PROGRAM, label: 'Case shift → program', match: `caps=${currentCaps.toFixed(2)},avg=${avgCaps.toFixed(2)}` };
    }
    return null;
  });

  SignalCollector.register('imperativeVoice', (text, env) => {
    const score = env.imperativeScore;
    if (score <= 0.08) return null;
    const w = Math.min(WEIGHT.IMPERATIVE_VOICE, Math.round(score * 100));
    return { weight: w, label: 'Imperative voice', match: `ratio=${score.toFixed(2)}` };
  });

  SignalCollector.register('shortPunchyLines', () => {
    const win = State.captionWindow;
    if (win.length < 3) return null;
    const avgLen = win.reduce((s, l) => s + l.length, 0) / win.length;
    if (avgLen >= 50) return null;
    return { weight: WEIGHT.SHORT_PUNCHY, label: 'Short punchy lines', match: `avgLen=${Math.round(avgLen)}` };
  });

  SignalCollector.register('captionLoss', (text, env) => {
    if (env.skipLoss || env.captionsExist || env.unavailable || Date.now() < State.bootGraceUntil) return null;
    if (env.noCcMs < S.muteOnNoCCDelayMs || State.noCcConsec < S.noCcHitsToMute) return null;
    const w = Math.min(WEIGHT.CAPTION_LOSS_MAX, Math.round(env.noCcMs / 400));
    return { weight: w, label: 'Caption loss', match: `noCcMs=${env.noCcMs}` };
  });

  // Caption gap return — boosts confidence when captions reappear after a 1s+ gap.
  // Require supporting evidence before muting on a brief gap.
  SignalCollector.register('captionGapReturn', (text, env) => {
    if (!text) return null;
    const now = Date.now();
    if (now > State.captionReturnBoostUntil) return null;
    if (now < State.bootGraceUntil) return null;
    return { weight: 8, label: 'Caption gap return', match: `gap=${State.lastCaptionGapMs}ms` };
  });

  SignalCollector.register('captionBottomed', (text, env) => {
    if (!env.captionsBottomed) return null;
    return State.bottomConsec >= 2 ? { weight: WEIGHT.CAPTION_BOTTOMED, label: 'Bottom captions', match: null } : null;
  });

  SignalCollector.register('testimonialAd', (text, env) => {
    if (!env.captionsBottomed) return null;
    if (env.textFeatures.capsRatio >= 0.85) return null;
    if (!State.lastCaptionLossEndMs || Date.now() - State.lastCaptionLossEndMs > 60000) return null;
    const windowText = State.captionWindow.join(' ');
    if (windowText.includes('>>')) return null;
    if (PhraseIndex.match('anchor', windowText)) return null;
    return { weight: WEIGHT.TESTIMONIAL_AD, label: 'Testimonial ad pattern', match: null };
  });

  // --- Program-leaning signals ---
  SignalCollector.register('programAllow', (text) => {
    const match = PhraseIndex.match('allow', text);
    return match ? { weight: WEIGHT.PROGRAM_ALLOW, label: 'Program allow', match } : null;
  });

  SignalCollector.register('returnFromBreak', (text) => {
    const match = PhraseIndex.match('returnBreak', text);
    return match ? { weight: WEIGHT.RETURN_FROM_BREAK, label: 'Return from break', match } : null;
  });

  SignalCollector.register('anchorName', (text) => {
    const match = PhraseIndex.match('anchor', text);
    return match ? { weight: WEIGHT.ANCHOR_NAME, label: 'Anchor name', match } : null;
  });

  SignalCollector.register('guestIntro', (text, env) => {
    if (!env.guestIntroDetected) return null;
    return { weight: WEIGHT.GUEST_INTRO, label: 'Guest intro', match: env.guestIntroMatch };
  });

  SignalCollector.register('segmentName', (text) => {
    const match = PhraseIndex.match('segment', text);
    return match ? { weight: WEIGHT.SEGMENT_NAME, label: 'Segment name', match } : null;
  });

  SignalCollector.register('speakerMarker', (text) => {
    if (!text) return null;
    // Speaker changes also occur inside ads. Confirmed Break ignores them.
    if (text.includes('>>')) {
      return { weight: WEIGHT.SPEAKER_MARKER, label: 'Speaker marker >>', match: null };
    }
    return null;
  });

  SignalCollector.register('conversational', (text, env) => {
    const score = env.conversationalScore;
    const longLine = text.length > 80;
    if (score <= 0.05 && !longLine) return null;
    let w = 0;
    if (score > 0.05) w += Math.min(Math.abs(WEIGHT.CONVERSATIONAL), Math.round(score * 120));
    if (longLine) w += Math.abs(WEIGHT.THIRD_PERSON);
    return { weight: -w, label: 'Conversational', match: `score=${score.toFixed(2)},len=${text.length}` };
  });

  /* ---------- CONFIDENCE SCORER ---------- */
  function calculateConfidence(signalResults, detector) {
    let score = WEIGHT.BASE;
    for (const signal of signalResults) {
      score += signal.weight;
    }
    if (detector.adLockUntil > Date.now()) {
      const lockRemaining = detector.adLockUntil - Date.now();
      const dynamicFloor = WEIGHT.BASE + (WEIGHT.LOCK_FLOOR - WEIGHT.BASE) * Math.min(1, lockRemaining / S.minAdLockMs);
      if (score < dynamicFloor) score = dynamicFloor;
    }
    score -= detector.programQuorumCount * WEIGHT.QUORUM_REDUCTION_PER;
    return Math.max(0, Math.min(100, Math.round(score)));
  }

  /* ---------- DECISION ENGINE ---------- */
  function decide(confidence, signals, fresh, newLine, unavailable, state=State, threshold=S.confidenceThreshold, modern=true) {
    const t = Date.now();
    const has = name => signals.some(s => s.source === name);
    const finish = (shouldMute, reason, phase) => {
      state.phase = phase;
      state.baseMuted = shouldMute;
      if (!shouldMute) state.graceUntil = state.returnVote = 0;
      return {shouldMute, reason, phase};
    };
    function clearVotes() {
      state.programVotes = state.programQuorumCount = state.lastProgramGoodMs = 0;
    }
    function lockAd() {
      // An automatic cue cannot shorten a user-confirmed break.
      const until = t + S.minAdLockMs;
      state.adLockUntil = modern ? Math.max(state.adLockUntil, until) : until;
      if (modern && S.minAdLockMs) state.graceUntil = Math.max(state.graceUntil || 0, until + 15000);
      state.returnVote = 0;
    }
    function program(trigger) {
      state.returnVote = state.graceUntil = 0;
      state.adLockUntil = 0;
      state.lastStrongProgramMs = t;
      clearVotes();
      return {...finish(false, 'PROGRAM_CONFIRMED', 'program'), trigger};
    }
    if (has('domAdShowing')) {
      clearVotes();
      lockAd();
      return finish(true, 'PLAYER_AD', 'commercial');
    }
    if (unavailable) {
      // Only established ad evidence sets graceUntil. Caption outages never renew it.
      if (state.baseMuted && t < state.adLockUntil) return finish(true, 'AD_LOCK', 'commercial');
      clearVotes();
      state.returnVote = 0;
      if (modern && state.baseMuted && t < state.graceUntil) {
        return finish(true, 'CC_EXTENSION', 'commercial');
      }
      return finish(false, 'CC_UNAVAILABLE', 'program');
    }
    const guarded = modern && t < state.adLockUntil;
    if ((!guarded || fresh) && has('returnFromBreak') && !has('breakCue')) return program('returnFromBreak');
    const explicit = has('breakCue') || has('hardPhrase');
    const anchor = has('anchorName') || has('speakerMarker');
    const allow = !has('correction') && has('programAllow') && !explicit && !has('brandDetected') &&
      !has('testimonialAd') && !has('captionBottomed') &&
      (!state.lastCaptionLossEndMs || t - state.lastCaptionLossEndMs >= 30000 || anchor);
    if (!guarded && allow) return program('programAllow');
    if ((!guarded || fresh) && !explicit && signals.some(s => s.source === 'correction' && s.weight < 0)) return program('correction');
    const high = confidence >= threshold;
    const loss = has('captionLoss');
    const lock = t < state.adLockUntil;
    const strong = signals.some(s => s.weight <= -12 && s.source !== 'programAllow');
    if (guarded && fresh) {
      const conflict = explicit || ['ctaDetected','brandDetected','adContext','urlOrPhone',
        'testimonialAd','offerDetected','correction','captionBottomed'].some(has);
      const cues = [allow, has('anchorName'), has('speakerMarker'), has('segmentName'), has('guestIntro')].filter(Boolean).length;
      if (conflict || !cues) state.returnVote = 0;
      else if (cues >= 2 || (newLine && state.returnVote && t - state.returnVote <= 8000))
        return program('corroborated');
      else if (newLine) state.returnVote = t;
    }
    if (!modern && fresh && !explicit && !high && lock && anchor &&
        !has('ctaDetected') && !has('adContext') && !has('brandDetected')) return program('anchorOrSpeaker');
    if (high && (fresh || loss || has('captionGapReturn') || has('captionBottomed'))) {
      clearVotes();
      if ((fresh && (explicit || confidence >= 82)) || (loss && !state.baseMuted)) {
        if (loss && !fresh) state.adLockUntil = t + S.minAdLockMs;
        else lockAd();
      } else if (fresh && lock && ['ctaDetected','adContext','brandDetected','urlOrPhone'].some(has)) {
        state.adLockUntil = Math.max(state.adLockUntil, t + Math.min(15000, S.minAdLockMs));
      }
      return finish(true, 'CONFIDENCE_HIGH', 'commercial');
    }
    if (guarded) return finish(true, 'AD_LOCK', 'commercial');
    if (loss || t - state.lastStrongProgramMs > 15000) clearVotes();
    if (newLine && strong && !explicit && !high) {
      state.lastStrongProgramMs = t;
      state.lastProgramGoodMs ||= t;
      state.programVotes = Math.min(S.programVotesNeeded, state.programVotes + 1);
      state.programQuorumCount = Math.min(S.programQuorumLines, state.programQuorumCount + 1);
    } else if (newLine) clearVotes();
    if (state.programVotes >= S.programVotesNeeded && state.programQuorumCount >= S.programQuorumLines &&
        t - state.lastProgramGoodMs >= S.unmuteDebounceMs) {
      state.adLockUntil = 0;
      return finish(false, 'PROGRAM_QUORUM_MET', 'program');
    }
    if (state.baseMuted && (lock || high || (state.programQuorumCount && strong) ||
        (confidence > WEIGHT.BASE && confidence >= threshold - 10))) {
      return finish(true, lock ? 'AD_LOCK' : 'CHECKING_RETURN', strong ? 'suspected return' : 'commercial');
    }
    return finish(false, high || confidence >= threshold - 10 ? 'CHECKING_AD' : 'LOW_CONFIDENCE',
      high || confidence >= threshold - 10 ? 'suspected ad' : 'program');
  }


  // Each candidate keeps separate decision history. Only production calls setMuted.
  const holdLimits = {breakHold:6000, hold15:15000, hold30:30000};
  const modes = ['production','aggressive','conservative','adaptive','breakHold','legacy516','legacy520','hold30','confirmedBreak','adaptiveSports','commentaryGuard','hold15','adEvidence','breakStart'];
  const modeLabel = name => name === 'hybrid' ? 'Hybrid' : name === 'guarded' ? 'Guarded' : name === 'breakStart' ? 'Break Start' :
    name === 'adEvidence' ? 'Ad Evidence' :
    name === 'conservative' ? 'Conservative' :
    name === 'commentaryGuard' ? 'Commentary Guard' :
    name === 'adaptiveSports' ? 'Adaptive Sports' :
    name === 'confirmedBreak' ? 'Confirmed Break' :
    name === 'legacy520' ? 'v5.2.0' :
    name === 'legacy516' ? 'v5.1.6' :
    holdLimits[name] ? 'Break Hold ' + holdLimits[name]/1000 + 's' : name;
  const holdField = (name,key) => name === 'breakHold' ? key : name + key[0].toUpperCase() + key.slice(1);
  // Keep @name, @namespace and pairKey stable across releases. Pairing is separate from preferences.
  const fpKey = 'yttv_fingerprints_1', pairKey = 'yttv_pair_1';
  const queueKey = 'yttv_outbox_1';
  const replayKey = 'yttv_replay_outbox_1';
  let replayRun=null, replayPacket=null, replayPending=[], replayBytes=0;
  const replayRefs = new WeakMap();
  const library = new Map();
  let dirty = false;
  const storedPrints = kvGet(fpKey, []);
  if (Array.isArray(storedPrints)) {
    for (const row of storedPrints.slice(-4096)) {
      if (Array.isArray(row) && row[1]?.until > Date.now()) library.set(row[0], row[1]);
      else dirty = true;
    }
  }
  function tokens(line) {
    const words = line.toLowerCase().match(/[a-z0-9]+/g) || [];
    const keys = new Set();
    for (let i = 0; i + 6 <= words.length && i < 96; i++) {
      const phrase = words.slice(i,i+6).join(' ');
      if (phrase.length < 24) continue;
      // Two 32-bit rolling hashes. Local lookup only, not anonymization.
      let a = 2166136261, b = 5381;
      for (const ch of phrase) {
        a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
        b = Math.imul(b, 33) ^ ch.charCodeAt(0);
      }
      keys.add((a >>> 0).toString(36) + '-' + (b >>> 0).toString(36));
    }
    return [...keys];
  }
  function remember(keys, label) {
    const now = Date.now();
    for (const k of keys) {
      const old = library.get(k);
      if (label === 'player' && old?.until > now && ['program','ad'].includes(old.label)) continue;
      library.delete(k);
      library.set(k,{label, eligible: label === 'player' ? (old?.eligible ?? now + 120000) : now,
        until:now + 30*86400000});
    }
    while (library.size > 4096) library.delete(library.keys().next().value);
    if (keys.length) dirty = true;
  }
  function saveLibrary() {
    if (clearing || !dirty) return;
    for (const [k,v] of library) if (v.until <= Date.now()) library.delete(k);
    kvSet(fpKey,[...library]);
    dirty = false;
  }
  // Only canonical names cross the LAN. Ignore guide tiles, caption text and free-form titles.
  const networks = 'ABC|ABC News Live|ACC Network|AMC|Animal Planet|BBC America|BBC News|BET|Big Ten Network|Bloomberg TV|Bravo|CBS|CBS News|CBS Sports Network|CNBC|CNBC World|CNN|CNN International|Cartoon Network|Cheddar News|Comedy Central|Court TV|Discovery|Disney Channel|Disney Junior|Disney XD|E!|ESPN|ESPN2|ESPNews|ESPNU|ESPN Deportes|ESPN 4K|FOX|FOX 4K|FS1|FS2|FX|FXM|FXX|Food Network|Fox Business|Fox News|Fox Weather|Freeform|Golf Channel|HGTV|HLN|Hallmark Channel|ID|ION|MLB Network|MSNBC|MS NOW|MTV|MotorTrend|NBA TV|NBC|NBC 4K|NBC News NOW|NBC Sports|NFL Network|NFL RedZone|NHL Network|Nat Geo Wild|National Geographic|NewsNation|Nick Jr|Nickelodeon|OWN|Oxygen|PBS|PBS Kids|Paramount Network|SEC Network|SNY|SYFY|Smithsonian Channel|TBS|TCM|TLC|TNT|TV Land|Telemundo|Tennis Channel|The CW|The Weather Channel|Travel Channel|USA Network|Univision|VH1|We TV|truTV|beIN Sports|NFL Sunday Ticket'.split('|');
  const networkKey = value => value.toUpperCase().replace(/[^A-Z0-9]/g,'');
  const networkNames = new Map(networks.map(name=>[networkKey(name),name]));
  for (const [alias,name] of Object.entries({
    BLOOMBERG:'Bloomberg TV',BLOOMBERGTV4K:'Bloomberg TV',
    FOXSPORTS1:'FS1',FOXSPORTS2:'FS2',FOXNEWSCHANNEL:'Fox News',FOXBUSINESSNETWORK:'Fox Business',
    BTN:'Big Ten Network',ACCN:'ACC Network',SECN:'SEC Network',NATGEO:'National Geographic',
    USA:'USA Network',CW:'The CW',KUSA:'NBC',KCNC:'CBS',KDVR:'FOX',KMGH:'ABC',
    NBC9NEWS:'NBC','9NEWS':'NBC','CBS COLORADO':'CBS',DENVER7:'ABC',FOX31:'FOX'
  })) networkNames.set(networkKey(alias),name);
  function networkName(value) {
    if (typeof value !== 'string' || value.length > 90) return;
    const label = value.trim().replace(/^(?:watch |network[: ]+|channel[: ]+|logo for )/i,'')
      .replace(/\s+(?:logo|live stream|HD)$/i,'').trim();
    if (networkKey(label) === 'E' && label !== 'E!') return;
    const affiliate = label.match(/^(ABC|NBC|CBS|FOX|PBS|THE CW)(?:\s*[-(·]?\s*[KW][A-Z]{2,4}(?:-TV)?\)?|\s*\d{1,2})$/i);
    return networkNames.get(networkKey(affiliate ? affiliate[1] : label));
  }
  function detectChannel(video) {
    const player = video?.closest('.html5-video-player');
    if (!player || !location.pathname.startsWith('/watch')) return 'Unknown';
    const found = new Set();
    const consider = value => {
      const name = networkName(value);
      if (name) found.add(name);
    };
    const fields = ['data-network-name','data-channel-name','data-network','data-channel'];
    let explicitLabel = false;
    const inspectFields = el => {
      for (const key of fields) {
        const value = el.getAttribute(key);
        if (value?.trim()) explicitLabel = true;
        consider(value);
      }
    };
    const inspect = el => {
      if (el.closest('[hidden],[aria-hidden="true"],[role="listbox"],[role="grid"],.caption-window,.ytp-ce-element,.ytp-videowall-still')) return;
      inspectFields(el);
      if (el.matches('[class*="network-name"],[class*="channel-name"],.ytp-title-channel') &&
          el.textContent.trim()) explicitLabel = true;
      for (const key of ['aria-label','title','alt']) consider(el.getAttribute(key));
      if (el.childElementCount === 0) consider(el.textContent);
    };
    for (const el of [player, video]) inspectFields(el);
    const selector = '[data-network-name],[data-channel-name],[data-network],[data-channel],'+
      '[class*="network-name"],[class*="channel-name"],[class*="network-logo"],[class*="channel-logo"],'+
      '[class*="network-logo"] img,[class*="channel-logo"] img,.ytp-title-channel, .ytp-title img[alt]';
    const scope = player.closest('ytv-player-page,ytv-watch-page,ytlr-watch-page') || player;
    for (const el of scope.querySelectorAll(selector)) {
      if (!el.closest('a[href*="/watch"],[class*="guide-"],[class*="recommend"],[class*="carousel"]')) inspect(el);
    }
    if (!found.size) {
      for (const el of player.querySelectorAll('img[alt],[aria-label^="Network:"],[aria-label^="Channel:"],.ytp-title-link'))
        if (!el.closest('a[href*="/watch/"],[class*="suggest"],[class*="related"]')) inspect(el);
    }
    if (!found.size) {
      try { consider(player.getVideoData?.()?.author); } catch {}
      const media = navigator.mediaSession?.metadata;
      consider(media?.artist);
      consider(media?.album);
      for (const el of document.head.querySelectorAll('meta[itemprop="channelName"],meta[name="author"],meta[property="og:video:network"]'))
        consider(el.content);
      for (const part of document.title.split(/\s+(?:[-–—|·])\s+/)) consider(part);
    }
    // Missing metadata can be transient during a break. Conflicts cannot.
    return !found.size && !explicitLabel ? '' : found.size === 1 ? [...found][0] : 'Unknown';
  }
  let channel = 'Unknown', channelOverride = '', nextChannelCheck = 0, blockedChannel = '';
  let liveMode = 'hold15';
  let lastTnt = null;
  let guardedState, hybrid = null;
  const usesGuarded = () => liveMode==='guarded' || liveMode==='hybrid';
  const liveDetector = () => usesGuarded() ? guardedState : liveMode !== 'hold15' ? candidates[1] : State;
  const liveThreshold = () => liveMode !== 'hold15' ? Math.min(100,S.confidenceThreshold+5) : S.confidenceThreshold;
  let unblockAt = 0;
  let sealed = [], pendingSkips = [];
  function sealMetrics(probe=false) {
    if (!paired() || !(pending.watched || pending.flags || pending.cutoutOffers || pending.cutoutResumes ||
        pending.evidenceStarts || pending.evidenceShort || pending.startPlayer || pending.startRepeat ||
        pending.startShort || pending.startLearned || pendingSkips.length || probe)) return;
    const metrics = {...pending,activeTuning:Number(Date.now()<activeUntil),tntLive:Number(channel==='TNT' && liveMode!=='hold15'),
      ...(liveMode==='hybrid' ? {hybridLive:1} : usesGuarded() ? {guardedLive:1} : {}),
      startLive:Number(liveMode==='breakStart'),
      cutoutReady:Number(cutoutAvailable(Date.now())), cutoutSkips:pendingSkips,
      manualHold:Number(State.manualMuteActive),playerMuted:State.videoRef ? Number(State.videoRef.muted) : -1};
    pendingSkips = [];
    sealed.push({channel,stamp:Math.floor(Date.now()/1000),metrics});
    if (sealed.length>288) sealed.shift();
    pending = emptyMetrics();
  }
  function setChannel(next) {
    const priorMode = next === 'TNT' && S.tntConservative === true ?
      (S.tntBreakStart === true ? 'breakStart' : 'conservative') : 'hold15';
    const nextMode = S.guardedPlayback===true && (next==='CNBC' || priorMode==='breakStart') ?
      (next==='CNBC' && S.cnbcHybrid===true ? 'hybrid' : 'guarded') : priorMode;
    if (next === channel && nextMode === liveMode) return;
    endPrediction(next === channel ? 'settingsReset' : next === 'Unknown' ? 'unknownChannel' : 'channelChanged');
    sealMetrics();
    channel = next;
    liveMode = nextMode;
    hybrid = null;
    guardedState = newDetector();
    endReplay();
    opening = null;
    adWindow = null;
    guard = null;
    shortMute = null;
    sports = null;
    confirmed = null;
    // Never count an interval spanning a channel boundary or score the prior channel's frame.
    previous = lastEvaluation = null;
  }
  function refreshChannel(force=false) {
    if (!force && Date.now()<nextChannelCheck) return;
    nextChannelCheck = Date.now()+1000;
    let next = 'Unknown';
    try { next = detectChannel(State.videoRef); } catch {}
    const now = Date.now(), root = State.videoRef?.closest('.html5-video-player');
    if (now >= unblockAt || (next && next !== 'Unknown' && next !== blockedChannel)) blockedChannel = '';
    if (next && next === blockedChannel) next = 'Unknown';
    if (channelOverride || !S.tntConservative || !S.tntBreakStart || !root) lastTnt = null;
    else if (next === 'TNT') lastTnt = {root,at:now};
    else if (!next && lastTnt?.root===root && now>=lastTnt.at && now-lastTnt.at<=10*60000) next = 'TNT';
    else lastTnt = null;
    setChannel(channelOverride || next || 'Unknown');
    if (NS.channelBtn) {
      const pinned = channelOverride==='TNT';
      NS.channelBtn.hidden = !pinned && channel!=='Unknown';
      const title = pinned ? 'Unpin TNT' : 'Use TNT';
      if (NS.channelBtn.textContent!==title) NS.channelBtn.textContent = title;
      NS.channelBtn.title = pinned ? 'Return this watch to automatic channel detection' :
        'Channel unknown. Select TNT for this watch if you are on TNT.';
    }
  }
  function chooseChannel(name) {
    channelOverride = networks.includes(name) ? name : '';
    refreshChannel(true);
    tick();
    updateSummary();
    syncShadow(true);
  }
  function emptyMetrics() {
    const m = {shortMutes:0, shortAvoided:0, evidenceStarts:0, evidenceShort:0,
      startPlayer:0, startRepeat:0, startShort:0, startLearned:0,
      cutoutOffers:0, cutoutResumes:0, cutoutPlayerReturns:0,
      activeMs:0, watched:0, matches:0, flags:0, manualMs:0, corrections:0, softFlags:0, manualFlags:0};
    for (const name of Object.keys(holdLimits))
      for (const key of ['bridged','delayed','delayMs']) m[holdField(name,key)] = 0;
    for (const name of modes) for (const suffix of ['Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff']) m[name+suffix]=0;
    return m;
  }
  let totals = emptyMetrics(), pending = emptyMetrics();
  function add(field, n=1) {
    totals[field] += n;
    if (paired()) pending[field] += n;
  }
  let pair = hasGM_get ? kvGet(pairKey,'') : '';
  function paired() { return !!pair && S.shadowMode; }
  const recordingReplay = () => paired() && S.replayLogging===true && !clearing;
  // New wire versions append to the existing signal and prediction order. Keep these numeric IDs stable across releases (analysis/replay.py).
  const replaySignals = 'domAdShowing hardPhrase breakCue brandDetected adContext ctaDetected offerDetected urlOrPhone textFeatures caseShift imperativeVoice shortPunchyLines captionLoss captionGapReturn captionBottomed testimonialAd programAllow returnFromBreak anchorName guestIntro segmentName speakerMarker conversational correction mildGate'.split(' ');
  const replayReasons = 'START_PLAYER START_REPEAT corroborated CC_EXTENSION HOLD_WAIT HOLD_CONFIRMED HOLD_TIMEOUT PLAYER_AD AD_LOCK CC_UNAVAILABLE returnFromBreak programAllow correction anchorOrSpeaker CONFIDENCE_HIGH PROGRAM_QUORUM_MET CHECKING_RETURN CHECKING_AD LOW_CONFIDENCE HYBRID_RELEASE HYBRID_HOLD'.split(' ');
  function sealReplay() {
    if (!replayPacket) return;
    replayPending.push(replayPacket);
    if (replayPending.length>128) replayPending.shift();
    replayPacket=null;
  }
  function endReplay() {
    sealReplay();
    replayRun=null;
    State.nativeReturnAt = null;
  }
  function discardReplay(storage=true) {
    replayPacket=replayRun=null;
    State.nativeReturnAt = null;
    replayPending=[];
    if (storage) kvSet(replayKey,[]);
  }
  function captureReplay(sample, text, fresh, newLine, env, mild, decision, guardedMute) {
    if (!recordingReplay()) return;
    if (!sample) return endReplay();
    const {at,rows,signals}=sample, p=rows.production;
    if (replayRun && (at<replayRun.last || at-replayRun.last>2500)) endReplay();
    if (!replayRun) replayRun={id:hex(crypto.getRandomValues(new Uint8Array(8))),seq:0};
    let flags=[fresh,newLine,env.unavailable,mild,env.captionsExist,env.captionsBottomed,
      playByPlay.test(text),matched,State.manualMuteActive,!State.enabled,
      at<State.manualOverrideUntil,at<State.correctionMuteUntil,at<activeUntil,decision.shouldMute,
      liveMode==='breakStart' || usesGuarded(),liveMode==='conservative' || usesGuarded(),
      opening?.playerMarker, State.nativeReturnAt!=null && at>=State.nativeReturnAt &&
        at-State.nativeReturnAt<=2500 && decision.reason==='MANUAL_OVERRIDE'].reduce((n,v,i)=>v?n|(1<<i):n,0);
    State.nativeReturnAt = null;
    // v4 keeps the v3 Guarded bit and adds the unfiltered Hybrid prediction.
    let baselineBit = 0;
    if (liveMode==='hybrid') {
      flags |= playerDiagnostics(State.videoRef,at);
      if (guardedMute) baselineBit |= 1<<modes.length;
      if (hybrid?.baseline ?? guardedMute) baselineBit |= 1<<(modes.length+1);
    }
    const predictions=modes.reduce((n,name,i)=>rows[name].mute?n|(1<<i):n,baselineBit);
    // Only numbers. Never serialize signal matches, caption text, fingerprints or player metadata.
    const row=[0,flags,p.score,p.threshold,Math.min(60000,Math.max(0,env.noCcMs)),
      p.lock,p.votes,rows.adaptiveSports.score,replayReasons.indexOf(p.reason),predictions];
    for (const {source,weight} of signals) row.push(replaySignals.indexOf(source),weight);
    if (row.some((v,i)=>!Number.isInteger(v) || (v<0 && (i<10 || i%2===0)))) {
      endReplay();
      return;
    }
    // Leave room for envelope, nonce, tag and hex encoding under 8192 bytes.
    const size=JSON.stringify(row).length+6;
    if (replayPacket && (replayBytes+size>3500 || at-replayPacket.trace.start>60000 ||
        replayPacket.trace.rows.length>=128)) sealReplay();
    if (!replayPacket) {
      replayBytes=0;
      replayPacket={channel,trace:{v:liveMode==='hybrid'?4:usesGuarded()?2:1,sid:replayRun.id,seq:replayRun.seq++,start:at,rows:[]}};
    }
    const trace=replayPacket.trace;
    row[0]=at-trace.start;
    replayRefs.set(rows,[trace.sid,trace.seq,trace.rows.length]);
    trace.rows.push(row);
    replayPacket.stamp=Math.floor(at/1000);
    replayRun.last=at;
    replayBytes+=size;
  }
  let lastEvaluation = null, pendingFlags = [];
  function modeRecord(decision, score, threshold, state, bonus, now) {
    return {mute:decision.shouldMute, score, threshold, reason:decision.trigger || decision.reason,
      bonus, lock:Math.max(0, Math.ceil(((decision.reason === 'CC_EXTENSION' ? state.graceUntil : state.adLockUntil)-Math.max(now,Date.now()))/1000)), votes:state.programVotes};
  }
  let previousHold = false, previous, candidates, lastSample, matched, lastKeys, lastHit;
  let holds, baseline, confirmed = null, sports = null, guard = null, adWindow = null, opening = null;
  let shortMute = null, predictionRun = null, muteRun = null, recentCutout = null;
  const cutoutWindowMs = 60000;
  function resetHolds() {
    opening = null;
    guard = shortMute = adWindow = null;
    holds = Object.fromEntries(Object.keys(holdLimits).map(name => [name,{start:null,votes:0,last:null,muted:false}]));
  }
  function newDetector() {
    return {adLockUntil:0, baseMuted:false, lastStrongProgramMs:0,
      lastProgramGoodMs:0, lastCaptionLossEndMs:0, programVotes:0, programQuorumCount:0};
  }
  function resetShadow(preserveLive=false) {
    endReplay();
    endPrediction('settingsReset');
    sports = null;
    confirmed = null;
    previous = null;
    resetHolds();
    baseline = newDetector();
    if (!preserveLive || !usesGuarded()) { guardedState = newDetector(); hybrid = null; }
    else clearGuardCues(guardedState);
    const active = preserveLive && liveMode!=='hold15' && candidates?.[1];
    candidates = modes.slice(1,4).map(newDetector);
    if (active) candidates[1] = active;
    matched = false;
    lastKeys = [];
    lastSample = lastHit = 0;
  }
  resetShadow();
  // Explicit feedback renews the window. Detector events cannot extend it.
  let activeUntil = 0, activeFrom = 0;
  function setReview(active) {
    const now = Date.now();
    if (active) {
      if (now >= activeUntil) activeFrom = now;
      activeUntil = now + 30*60000;
    } else activeUntil = Math.min(activeUntil, now);
    updateReview();
  }
  function updateReview() {
    if (!NS.reviewBtn) return;
    updateCutoutButton();
    const seconds = Math.max(0, Math.ceil((activeUntil-Date.now())/1000));
    const label = seconds ? 'Tuning · ' + Math.floor(seconds/60) + ':' +
      String(seconds%60).padStart(2,'0') : 'Passive';
    const btn = NS.reviewBtn;
    if (btn.textContent !== label) {
      btn.textContent = label;
      btn.setAttribute('aria-pressed',String(!!seconds));
      btn.title = seconds ? 'End active tuning now' : 'Start 30 minutes of active tuning';
      btn.style.background = seconds ? '#16664f' : '#394352';
    }
    NS.btnContainer.style.display = S.showTuningUI || State.tuningActive || seconds ? 'flex' : 'none';
  }
  // All three holds start from the same unmodified v5.2 decision.
  // Track continuity here so the standard detector works with shadow collection disabled.
  function breakHold(name, base, signals, newLine, now, h=holds[name]) {
    const limit = holdLimits[name];
    const continuous = h.last !== null && now >= h.last && now-h.last <= Math.max(2500,S.intervalMs*2);
    const wasMuted = h.muted;
    h.last = now;
    h.muted = base.mute;
    const count = (key,n) => { if (S.shadowMode && h===holds[name]) add(holdField(name,key),n); };
    if (!continuous) { h.start = null; h.votes = 0; return base; }
    const elapsed = h.start === null ? 0 : now - h.start;
    if (base.mute) {
      if (h.start !== null && elapsed < limit) count('bridged');
      h.start = null;
      h.votes = 0;
      return base;
    }
    if (!wasMuted && h.start === null) return base;
    h.start ??= now;
    const has = key => signals.some(s=>s.source===key);
    const clearReturn = ['returnFromBreak','correction','PROGRAM_QUORUM_MET'].includes(base.reason);
    if (newLine) {
      const program = ['anchorName','speakerMarker','programAllow','segmentName'].some(has);
      const ad = ['hardPhrase','breakCue','ctaDetected','brandDetected','adContext','urlOrPhone'].some(has);
      h.votes = program && !ad ? h.votes + 1 : 0;
    }
    if (clearReturn || h.votes >= 2 || elapsed >= limit) {
      if (elapsed > 0) { count('delayed'); count('delayMs',elapsed); }
      const reason = clearReturn ? base.reason : h.votes >= 2 ? 'HOLD_CONFIRMED' : 'HOLD_TIMEOUT';
      h.start = null;
      h.votes = 0;
      return {...base,reason};
    }
    return {...base,mute:true,reason:'HOLD_WAIT',lock:Math.ceil((limit-elapsed)/1000),votes:h.votes};
  }
  // This shadow can only add mute time after an explicit ad label. Production
  // keeps its own state and always has the final say over the actual player.
  function confirmedBreak(base, text, signals, fresh, newLine, unavailable, now) {
    if (!confirmed) return base;
    const remaining = confirmed.until - now;
    if (remaining <= 0) {
      confirmed = null;
      return base;
    }
    const conflict = signals.some(s => ['domAdShowing','hardPhrase','breakCue','brandDetected',
      'adContext','ctaDetected','urlOrPhone','offerDetected','testimonialAd'].includes(s.source) ||
      (s.source === 'correction' && s.weight > 0));
    if (conflict || unavailable || now-confirmed.voteAt > 8000) confirmed.voteAt = 0;
    if (fresh && !unavailable && !conflict) {
      const explicit = signals.some(s => s.source === 'returnFromBreak' ||
        (s.source === 'correction' && s.weight < 0));
      // Check the current line only. Window history, polls and speaker markers cannot vote.
      const football = /\b(?:(?:first|second|third|fourth|[1-4](?:st|nd|rd|th)) (?:and|&) (?:goal|ten|\d{1,2})|line of scrimmage|yards? to go|yard line|play clock)\b/i;
      const specific = newLine && (football.test(text) ||
        ['anchor','segment','allow'].some(category => PhraseIndex.match(category,text)));
      if (explicit || (specific && confirmed.voteAt)) {
        confirmed = null;
        return base;
      }
      if (specific) confirmed.voteAt = now;
    }
    return {...base, mute:true, reason:'CONFIRMED_BREAK', lock:Math.ceil(remaining/1000),
      votes:confirmed.voteAt ? 1 : 0};
  }

  // Sample the same rendered caption changes as the VM lab, about once per second.
  // No channel assumptions, correction history, confidence score or audio access.
  function sportsShape(previous, text) {
    if (!text || !previous || text === previous) return 0;
    if (text.startsWith(previous)) return 1;
    const old = previous.split(' '), words = text.split(' ');
    for (let n=Math.min(old.length,words.length); n>=2; n--)
      if (old.slice(-n).join(' ') === words.slice(0,n).join(' ')) return 1;
    return 2;
  }
  function sportsStep(s, now, shape) {
    const expired = s.until && now >= s.until;
    if (expired) { s.until = 0; s.ready = false; }
    if (shape) s.history.push({at:now,shape});
    while (s.history.length && now-s.history[0].at > 40000) s.history.shift();
    const rolls = s.history.filter(h=>h.shape===1).length;
    const returned = shape===1 && !!s.until;
    if (shape===1) {
      s.until = 0;
      s.lastRoll = now;
      s.ready = rolls >= 12;
    }
    const gap = now-s.lastRoll;
    if (s.ready && gap>=60000) s.ready=false;
    if (!s.until && s.ready && gap>10000 && shape===2 &&
        s.history.filter(h=>h.shape===2 && now-h.at<12000).length>=2) {
      s.until = now+240000;
      s.ready = false;
    }
    return {mute:!!s.until, score:rolls, threshold:12, bonus:0, votes:0,
      lock:s.until ? Math.ceil((s.until-now)/1000) : 0,
      reason:s.until ? 'SPORTS_BREAK' : returned ? 'SPORTS_RETURN' : expired ? 'SPORTS_LIMIT' :
        s.ready ? 'SPORTS_TRACKING' : 'SPORTS_WARMUP'};
  }
  function sportsSample(now, continuous) {
    const video=State.videoRef, position=video?.currentTime*1000;
    const elapsed=now-sports?.at;
    const advance=position-sports?.position;
    if (!continuous || !sports || sports.video!==video || elapsed<0 || elapsed>2500 ||
        !Number.isFinite(position) || video.playbackRate!==1 ||
        (elapsed>=1000 && (advance<100 || Math.abs(advance-elapsed)>=800))) {
      // Sports needs steady 1x playback. A rate change or a stalled playback
      // clock should not discard a mute owned by the script.
      guard = null;
      sports={video, at:now, position, history:[], lastRoll:0, ready:false, until:0, text:''};
      sports.row=sportsStep(sports,now,0);
    } else if (elapsed>=1000) {
      const cc=video.closest('.html5-video-player')?.querySelector(
        '.ytp-caption-window-container,.caption-window,.ytp-caption-window');
      const lines=cc?.querySelectorAll('.caption-visual-line');
      const raw=lines?.length ? [...lines].map(node=>node.textContent).join(' ') : cc?.textContent;
      const text=(raw||'').toLowerCase().replace(/\s+/g,' ').trim().slice(-500);
      const shape=sportsShape(sports.text,text);
      sports.at=now;
      sports.position=position;
      sports.text=text;
      sports.row=sportsStep(sports,now,shape);
    }
    return sports.row;
  }

  // Commentary Guard still follows the original 15s detector on every channel.
  // Save only the pre-decision counters, never the ad lock triggered by that gap.
  function gapSeed(env, signals, now) {
    if (!S.shadowMode || guard || env.noCcMs >= 10000 || env.domAdShowing ||
        !sports?.ready || State.baseMuted || holds.hold15.start !== null || now < State.adLockUntil ||
        !signals.some(s=>s.source==='captionLoss')) return null;
    const {lastStrongProgramMs,lastProgramGoodMs,programVotes,programQuorumCount} = State;
    return {lastStrongProgramMs,lastProgramGoodMs,programVotes,programQuorumCount,
      adLockUntil:0,baseMuted:false,autoMuted:false,
      hold:{start:null,votes:0,last:null,muted:false}};
  }
  function commentaryGuard(production, seed, text, env, fresh, newLine, unavailable, now) {
    if (!env) return production;
    const recent = sports?.ready && sports.video===State.videoRef && now-sports.at<1500 &&
      State.lastCcSeenMs-sports.lastRoll<=10000;
    if (!guard && production.mute && seed && recent) guard=seed;
    if (!guard) return production;
    const skipLoss = recent && !env.captionsExist && env.noCcMs<10000 && !env.domAdShowing &&
      !guard.autoMuted && !guard.baseMuted && now>=guard.adLockUntil;
    guard.lastCaptionLossEndMs=State.lastCaptionLossEndMs;
    const {signals,confidence}=scoreFrame(text,skipLoss ? {...env,skipLoss:true} : env,guard,now);
    const choice=decide(confidence,signals,fresh,newLine,unavailable,guard);
    const row=modeRecord(choice,confidence,S.confidenceThreshold,guard,0,now);
    const result=breakHold('hold15',row,signals,newLine,now,guard.hold);
    guard.autoMuted=result.mute;
    if (!result.mute && !production.mute) guard=null;
    if (!result.mute && production.mute && (skipLoss || env.captionsExist))
      return {...result,reason:skipLoss ? 'COMMENTARY_GAP' : 'COMMENTARY_RETURN'};
    return result;
  }

  // Count new evidence on the current caption, never on the
  // sliding scoring window. A rolling caption must not keep extending the lock.
  const playByPlay = /\b(?:(?:first|second|third|fourth|[1-4](?:st|nd|rd|th)) (?:and|&) (?:goal|ten|\d{1,2})|line of scrimmage|yards? to go|yard line|play clock|first down|touchdown|field goal|pass (?:is )?incomplete|shot clock|free throws?|three.pointer)\b/i;
  const evidenceLabels = {
    START_PLAYER:'Player ad interruption or visible ad controls',
    START_REPEAT:'Repeated opening from an earlier ad flag on this channel',
    AD_REPEAT:'Known commercial fingerprint',
    AD_TERMS:'Strong ad phrase',
    AD_PAIR:'Offer or contact details plus another sales cue within 8s'
  };
  function adEvidence(base, text, signals, fresh, unavailable, continuous, now) {
    if (!continuous) adWindow = null;
    const w = adWindow ??= {seen:new Set(), cues:new Map(), until:0, extraSince:null};
    if (fresh && !unavailable) {
      const has = category => PhraseIndex.match(category,text);
      const program = playByPlay.test(text) || has('returnBreak') || has('anchor') ||
        has('segment') || has('allow') || signals.some(s=>s.source==='correction' && s.weight<0);
      const current = new Set();
      if (matched) current.add('repeat');
      if (has('hard')) current.add('terms');
      // A brand embedded in a URL or a phrase in two lists is one cue.
      const words = text.replace(URL_RE,' ').replace(PHONE_RE,' ');
      if (words!==text) current.add('contact');
      const offer = PhraseIndex.match('offer',words);
      if (offer) current.add('offer');
      const rest = offer ? words.replace(offer,' ') : words;
      if (PhraseIndex.match('brand',rest)) current.add('brand');
      if (PhraseIndex.match('cta',rest)) current.add('cta');
      if (program) {
        w.cues.clear();
        w.until = 0;
      } else {
        for (const [kind,at] of w.cues) if (now-at>8000) w.cues.delete(kind);
        const added = kind => current.has(kind) && !w.seen.has(kind);
        for (const kind of ['brand','cta','offer','contact'])
          if (added(kind)) w.cues.set(kind,now);
        const pair = w.cues.size>=2 && (w.cues.has('offer') || w.cues.has('contact'));
        const reason = added('repeat') ? 'AD_REPEAT' : added('terms') ? 'AD_TERMS' : pair ? 'AD_PAIR' : null;
        if (reason) {
          w.cues.clear();
          w.reason = reason;
          w.until = now+12000;
        }
      }
      w.seen = current;
    }
    // Measure the extra mute time independently of actual player cutouts.
    // A bridge starts when live releases early, or when only this shadow mutes.
    const extra = !base.mute && now<w.until;
    if (extra && w.extraSince===null) {
      w.extraSince = now;
      add('evidenceStarts');
    } else if (!extra && w.extraSince!==null) {
      const length = now-w.extraSince;
      if (length>0 && length<=3000) add('evidenceShort');
      w.extraSince = null;
    }
    return extra ? {...base,mute:true,reason:w.reason,lock:Math.ceil((w.until-now)/1000),votes:0} : base;
  }

  // Break Start adds mute time without changing Conservative's locks or votes.
  // The short lookback holds only hashes in order of first observation.
  const openingKey = 'yttv_openings_1';
  const storedOpenings = kvGet(openingKey,null);
  let openings = Array.isArray(storedOpenings) ? storedOpenings.slice(-128).filter(o=>
    o && networks.includes(o.channel) && Number.isFinite(o.at) && Date.now()-o.at<30*86400000 &&
    Array.isArray(o.keys) && o.keys.length>=3 && o.keys.length<=48 &&
    o.keys.every(k=>typeof k==='string' && /^[a-z0-9]+-[a-z0-9]+$/.test(k))) : [];

  function programLine(text) {
    return playByPlay.test(text) || ['returnBreak','anchor','segment','allow'].some(k=>PhraseIndex.match(k,text));
  }
  // On first upgrade, use only the flagged caption of a recent confirmed TNT
  // miss whose hashes are still labeled ad locally. Respect Forget fingerprints.
  if (storedOpenings===null && S.shadowMode && S.tntBreakStart && S.tntConservative) {
    const now = Date.now();
    for (const entry of _feedbackLog.slice(-128)) {
      const f = entry?.snapshot, text = entry?.captionText;
      if (f?.channel!=='TNT' || f.expected!=='ad' || f.modes?.production?.mute!==false ||
          !['auto','manual'].includes(f.override) || !Number.isFinite(f.at) || f.at>now ||
          now-f.at>86400000 || typeof text!=='string' || programLine(text)) continue;
      const keys = tokens(text).slice(-48);
      if (keys.length>=3 && keys.every(key=>library.get(key)?.label==='ad'))
        openings.push({channel:'TNT',at:f.at,keys});
    }
    kvSet(openingKey,openings);
  }

  const adControls = '.ytp-ad-preview-container,.ytp-ad-text,.ytp-ad-player-overlay-instream-info,'+
      '.ytp-ad-skip-button,.ytp-skip-ad-button,.ytp-ad-visit-advertiser-button';
  // Coarse replay-only observations. A hidden control, unrelated player or
  // inactive video is never evidence for a live mute.
  function playerDiagnostics(video, at) {
    if (!video || !hybrid) return 0;
    if (at-hybrid.probeAt<1000 && hybrid.probeVideo===video) return hybrid.probe;
    const root = video.closest('.html5-video-player');
    const elsewhere = [...document.querySelectorAll('.html5-video-player.ad-showing,.html5-video-player.ad-interrupting')]
      .some(player=>player!==root);
    const controls = root ? [...root.querySelectorAll(adControls)].filter(node=>
      node.closest('.html5-video-player')===root) : [];
    const checks = [!!root, controls.length>0, elsewhere, video.paused || !video.isConnected,
      [...document.querySelectorAll('video')].some(v=>v!==video && !v.paused && !v.ended),
      controls.some(node=>node.getClientRects().length>0)];
    hybrid.probeAt = at;
    hybrid.probeVideo = video;
    return hybrid.probe = checks.reduce((bits,v,i)=>v ? bits|(1<<(18+i)) : bits,0);
  }

  function extraPlayerAd(video) {
    const root = video?.closest('.html5-video-player');
    if (!root || !video.isConnected || root.closest('[hidden],[aria-hidden="true"]')) return false;
    if (root.classList.contains('ad-interrupting')) return true;
    for (const node of root.querySelectorAll(adControls)) {
      if (node.closest('.html5-video-player')!==root || !node.getClientRects().length ||
          node.closest('[hidden],[aria-hidden="true"],.caption-window,.ytp-caption-window-container')) continue;
      const label = [node.getAttribute('aria-label'),node.textContent].join(' ');
      if (!/\b(?:ad \d+ of \d+|visit advertiser|why this ad|skip ads?)\b/i.test(label)) continue;
      let visible = true;
      for (let el=node; el; el=el.parentElement) {
        const style = getComputedStyle(el);
        if (style.visibility==='hidden' || style.display==='none' || style.opacity==='0') {
          visible = false;
          break;
        }
        if (el===root) break;
      }
      if (visible) return true;
    }
    return false;
  }

  function learnOpening(snapshot, text) {
    const w = opening;
    if (!w || channel==='Unknown' || snapshot.age<0) return;
    const now = snapshot.at;
    const recent = w.history.filter(r=>now-r.at<=8000).map(r=>r.key);
    if (snapshot.expected==='show') {
      const rejected = new Set([...recent,...tokens(text)]);
      openings = openings.filter(o=>o!==w.match && (o.channel!==channel || !o.keys.some(k=>rejected.has(k))));
    } else {
      // Only learn missed starts, never an override of an existing ad prediction.
      if (snapshot.modes.production.mute || recent.length<3 ||
          !['auto','manual'].includes(snapshot.override)) return;
      openings = openings.filter(o=>now-o.at<30*86400000).slice(-127);
      openings.push({channel,at:now,keys:recent});
      add('startLearned');
    }
    w.history = [];
    kvSet(openingKey,openings);
  }

  function repeatedOpening(w, keys, now) {
    w.history = w.history.filter(r=>now-r.at<=8000);
    let hit = false;
    for (const key of keys) {
      if (w.seen.has(key) || w.history.some(r=>r.key===key)) continue;
      if (library.get(key)?.label==='program' && library.get(key).until>now) {
        w.history = [];
        continue;
      }
      w.history.push({key,at:now});
      if (w.history.length>48) w.history.shift();
      if (hit || w.history.length<3 || now<w.until) continue;
      const [a,b,c] = w.history.slice(-3);
      if (now-a.at>4000) continue;
      // Three different six-word fragments must recur in the same order from
      // one prior flag. The delay prevents an ad from recognizing itself.
      hit = openings.find(o=>{
        if (o.channel!==channel || now-o.at<120000 || now-o.at>=30*86400000) return false;
        const i = o.keys.indexOf(a.key);
        return i>=0 && o.keys[i+1]===b.key && o.keys[i+2]===c.key;
      });
    }
    w.seen = new Set(keys);
    return hit;
  }

  function breakStart(base, text, signals, fresh, unavailable, now) {
    if (opening && (now<opening.at || now-opening.at>Math.max(2500,S.intervalMs*2))) opening = null;
    const w = opening ??= {history:[],seen:new Set(),until:0,extraSince:null};
    w.at = now;
    const keys = fresh ? tokens(text) : [];
    const program = fresh && (programLine(text) ||
      signals.some(s=>s.source==='correction' && s.weight<0));
    if (base.mute || program || unavailable) {
      w.history = [];
      w.until = 0;
      if (fresh) w.seen = new Set(keys);
    } else if (fresh && channel!=='Unknown') {
      const match = repeatedOpening(w,keys,now);
      if (match) {
        w.match = match;
        w.until = now+12000;
      }
    }
    if (now>=w.until) w.match = null;
    w.playerMarker = (!base.mute || usesGuarded() || recordingReplay()) && extraPlayerAd(State.videoRef);
    const marker = !base.mute && w.playerMarker;
    const extra = !base.mute && (marker || now<w.until);
    if (extra && w.extraSince===null) {
      w.extraSince = now;
      add(marker ? 'startPlayer' : 'startRepeat');
    } else if (!extra && w.extraSince!==null) {
      if (now>w.extraSince && now-w.extraSince<=3000) add('startShort');
      w.extraSince = null;
    }
    return extra ? {...base,mute:true,reason:marker?'START_PLAYER':'START_REPEAT',
      lock:marker?0:Math.ceil((w.until-now)/1000),votes:0} : base;
  }

  // Prediction totals include manual holds and overrides. Keep these independent
  // of the actual audio interval that the viewer can report.
  function countShortMutes(rows, continuous, now) {
    if (!continuous) {
      shortMute = null;
      if (!muteRun?.reset) blockCutout('sampleGap');
      return;
    }
    if (rows.production.mute) {
      if (!previous[0]) shortMute = {start:now, avoided:true};
      if (shortMute && rows.commentaryGuard.mute) shortMute.avoided = false;
    } else if (shortMute) {
      const duration = now-shortMute.start;
      if (duration>0 && duration<=3000) {
        add('shortMutes');
        if (shortMute.avoided) add('shortAvoided');
      }
      shortMute = null;
    }
  }
  function automaticAudio(now) {
    return State.enabled && !State.manualMuteActive &&
      now >= State.manualOverrideUntil && now >= State.correctionMuteUntil;
  }
  // Preserve the first disqualifying condition across uploads and player swaps.
  // A player release can finish the audio interval before the prediction ends.
  const resetGraceMs = 2500;
  function blockCutout(reason) {
    if (predictionRun) predictionRun.reason ||= reason;
    muteRun = recentCutout = null;
  }
  function endPrediction(reason, at=Date.now()) {
    if (predictionRun && !predictionRun.offered) {
      const why = predictionRun.reason || reason;
      const duration = Math.min(86400000,Math.max(0,at-predictionRun.start));
      if (paired()) {
        // No URLs, captions or identifiers from the player. Bound each packet.
        pendingSkips.push([at,duration,why]);
        if (pendingSkips.length >= 16) sealMetrics();
      }
    }
    predictionRun = muteRun = recentCutout = null;
  }
  function markPlayerReset(kind) {
    endReplay();
    opening = null;
    adWindow = null;
    shortMute = null;
    if (!muteRun) {
      if (kind === 'seek' || channel === 'Unknown') recentCutout = null;
      return;
    }
    if (channel === 'Unknown') return blockCutout('unknownChannel');
    if (Date.now()-muteRun.sample.at > resetGraceMs) return blockCutout('resetTimeout');
    // Keep the last valid sample. Repeated waiting events cannot extend the deadline.
    muteRun.reset ||= kind;
    nextChannelCheck = 0;
  }
  function onCutoutSeek() {
    hybrid = null;
    guardedState.explicitUntil = 0;
    clearGuardCues(guardedState);
    markPlayerReset('seek');
  }
  function playbackIssue(video, now) {
    const run = muteRun;
    const elapsed = now-run.sample.at;
    if (elapsed < 0 || elapsed > resetGraceMs) return 'resetTimeout';
    if (channel !== run.channel || channel === 'Unknown') return 'channelChanged';
    if (NS._lastUrl !== location.href) return 'watchChanged';
    if (run.video === video) {
      const advance = (video.currentTime-run.position)*1000;
      // A brief seek event at the live edge is safe. A jump to different
      // content is not. A replacement element can have a new media timebase.
      if (!Number.isFinite(advance) || advance < -500 ||
          advance > elapsed * Math.max(1, video.playbackRate) + 1500) return 'timelineJump';
    }
    return null;
  }
  function checkReset(video, now, wasOurs) {
    const issue = playbackIssue(video,now);
    if (issue) return issue;
    if (!wasOurs) return video.muted ? 'nativeMuted' : 'controlLost';
    if ((audio?.volume ?? video.volume) <= 0) return 'zeroVolume';
    return null;
  }
  function cutoutAvailable(now) {
    if (!S.shadowMode || !recentCutout || now < recentCutout.endedAt ||
        now-recentCutout.endedAt > cutoutWindowMs) return false;
    if (!recentCutout.playerReturn) return !State.autoMuted && automaticAudio(now);
    // The normal temporary unmute protects playback here. The user can report
    // the just-ended mute immediately, even while the detector predicts an ad.
    const v = State.videoRef;
    return State.enabled && !State.manualMuteActive && now >= State.correctionMuteUntil &&
      now >= nativeIntentUntil && !!v?.isConnected && !v.paused && !v.seeking && v.readyState >= 2 &&
      !v.muted && v.volume > 0 && !ownsMute(v);
  }
  function ownsMute(video) {
    return audio?.video === video && !audio.frame;
  }
  function audioBlockReason(now) {
    if (State.manualMuteActive) return 'manualHold';
    if (!State.enabled) return 'automationOff';
    if (now < State.correctionMuteUntil) return 'correctionMute';
    if (now < State.manualOverrideUntil) return 'unmuteOverride';
    return null;
  }
  function accrueMuteTime(now) {
    const prior = muteRun.sample;
    for (const name of modes) {
      if (prior.rows[name].mute) muteRun.mutedMs[name] += now-prior.at;
    }
  }
  function offerCutout(now, playerReturn=false) {
    const prior = muteRun.sample, durationMs = now-muteRun.start;
    if (durationMs<=0 || durationMs>86400000) return endPrediction('duration',now);
    if (!prior || now<prior.at || now-prior.at>3000) return endPrediction('noSample',now);
    recentCutout = {
      playerReturn, openingMatch:muteRun.openingMatch, liveMode, kind:'cutout', expected:'show', endedAt:now, durationMs, mutedMs:muteRun.mutedMs,
      reviewing:muteRun.reviewing, hold:false, player:muteRun.player, override:'auto',
      age:now-prior.at, modes:prior.rows,
      signals:prior.signals.map(({source,weight})=>[source,weight])
    };
    add('cutoutOffers');
    if (playerReturn) {
      add('cutoutPlayerReturns');
      predictionRun.offered = true;
    } else predictionRun = null;
    muteRun = null;
  }
  function canReportPlayerReturn(video, now) {
    // Only a tracked hard mute on uninterrupted playback can qualify. Another
    // volume setting or a recent user gesture makes the release ambiguous.
    if (!muteRun?.sample || muteRun.reset || !automaticAudio(now) || now < nativeIntentUntil ||
        video !== muteRun.video || video !== State.videoRef || !video.isConnected ||
        video.paused || video.seeking || video.readyState < 2 || video.volume <= 0 ||
        playbackIssue(video,now)) return false;
    try {
      return (channelOverride || detectChannel(video)) === channel;
    } catch { return false; }
  }
  // Observe ownership after applyMute. Tracking never changes player audio.
  function trackCutout(video, sample, wasOurs, wasAudible, reason) {
    if (!sample) {
      if (reason === 'FLAG_UNMUTE') endPrediction('corrected');
      else if (reason !== 'WAITING' && reason !== 'FLAG_MUTE') blockCutout('noSample');
      return;
    }
    const now = sample.at, muted = sample.rows.production.mute, owned = ownsMute(video);
    if (predictionRun?.offered) {
      // Ignore the rest of a prediction already reported as an opportunity.
      // After the override expires a fresh audible-to-muted edge can start another.
      if (muted && !(owned && !wasOurs && wasAudible)) return;
      predictionRun = null;
    }
    if (muted && !predictionRun) {
      predictionRun = {start:now,reason:null};
      recentCutout = null;
    }
    if (!predictionRun) return;
    const blocked = audioBlockReason(now);
    if (blocked) blockCutout(blocked);
    if (muteRun?.reset) {
      const issue = checkReset(video, now, wasOurs);
      if (issue) blockCutout(issue);
      else {
        muteRun.reset = null;
        add('cutoutResumes');
      }
    }
    // An override can expire before the detector releases. A genuinely new
    // automatic audio interval may start then, but never after a user label.
    if (muted && !blocked && !muteRun && owned && !wasOurs && wasAudible &&
        [null,'unmuteOverride'].includes(predictionRun.reason)) {
      predictionRun.reason = null;
      muteRun = {start:now,channel,mutedMs:Object.fromEntries(modes.map(name=>[name,0]))};
    }
    if (!muteRun) {
      if (!muted) return endPrediction('noOwnedMute',now);
      if (!predictionRun.reason) {
        blockCutout(wasOurs ? 'alreadyOwned' : !wasAudible && video.volume === 0 ? 'zeroVolume' :
          video.muted ? 'nativeMuted' : video.volume <= 0.01 ? 'lowVolume' : 'noOwnedMute');
      }
      return;
    }
    const prior = muteRun.sample;
    if (prior) {
      if (!wasOurs) {
        blockCutout('controlLost');
        if (!muted) endPrediction('controlLost',now);
        return;
      }
      accrueMuteTime(now);
    }
    if (muted) {
      if (!owned) return blockCutout('controlLost');
      muteRun.sample = sample;
      if (sample.rows.production.reason==='START_REPEAT') muteRun.openingMatch = opening?.match;
      muteRun.reviewing = now < activeUntil;
      muteRun.player = Number(video.muted);
      muteRun.video = video;
      muteRun.position = video.currentTime;
      return;
    }
    if (owned || video.muted) return endPrediction('stillMuted',now);
    offerCutout(now);
  }

  // Use the exact same score, state and votes whether a candidate is live or in shadow.
  function candidateDecision(i, confidence, signals, fresh, newLine, unavailable, mild, now, bonus=0) {
    const state = candidates[i];
    const threshold = Math.max(1, Math.min(100,S.confidenceThreshold + [-5,5,0][i]));
    state.lastCaptionLossEndMs = State.lastCaptionLossEndMs;
    const score = mild && !bonus ? Math.min(confidence, threshold-1) : Math.min(100,confidence+bonus);
    const choice = decide(score,signals,fresh,newLine,unavailable,state,threshold);
    return {choice, row:modeRecord(choice,score,threshold,state,bonus,now)};
  }
  // The guarded detector owns its own lock and votes. Its input is the same
  // score as Conservative. Break Start and Hold 15s remain independent controls.
  function clearGuardCues(state) {
    state.pending = state.firstLock = state.lastPlay = state.lastTalk = null;
    state.lossStart = null;
    state.wasPlay = false;
    state.lastAd = 0;
    state.at = null;
  }
  function guardedDecision(state, score, threshold, signals, fresh, newLine, unavailable,
                           play, rolls, playerMarker, repeatMs, now, tnt=false) {
    if (state.at == null || now < state.at || now-state.at > 2500) clearGuardCues(state);
    state.at = now;
    const has = name => signals.some(s=>s.source===name);
    const direct = playerMarker || has('domAdShowing') || repeatMs>0;
    const explicit = has('hardPhrase') || has('breakCue');
    const sales = explicit || ['adContext','urlOrPhone','offerDetected','brandDetected','ctaDetected'].some(has);
    const rising = fresh && play && !state.wasPlay;
    if (fresh) state.wasPlay = play;
    if (sales || direct) state.lastAd = now;

    // A short first-person quote and caption position alone often describe a game.
    const entering = !state.baseMuted && now>=state.adLockUntil && !direct && !unavailable;
    const weak = entering && !sales && has('testimonialAd') && signals.every(s=>
      s.weight<=0 || ['shortPunchyLines','captionBottomed','captionGapReturn','testimonialAd','textFeatures'].includes(s.source));
    if (entering && !explicit && score>=threshold) state.pending ??= now;
    else state.pending = null;
    const wait = state.pending!==null && now-state.pending<500;
    // On TNT a stretch of rolling commentary may go completely quiet.
    // Latch eligibility at the first qualifying score, even as old rolls expire.
    const pureLoss = tnt && entering && signals.length===1 && has('captionLoss');
    if (!pureLoss) state.lossStart = null;
    else if (score>=threshold && state.lossStart===null) state.lossStart = rolls>=12 ? now : -1;
    const gapWait = state.lossStart!==null && state.lossStart>=0 && now-state.lossStart<10000;
    let choice = decide(weak || wait || gapWait ? threshold-1 : score, signals, fresh, newLine, unavailable, state, threshold);

    // Count new play-by-play sequences, never individual words of one caption.
    if (state.adLockUntil>now) state.firstLock ??= now;
    else state.firstLock = null;
    if (state.firstLock===null || sales || direct || unavailable) {
      state.lastPlay = state.lastTalk = null;
    } else {
      const talk = newLine && rolls>=12 && has('speakerMarker') && has('conversational') &&
        !has('shortPunchyLines') && !has('imperativeVoice');
      const returned = (rising && state.lastPlay!==null && now-state.lastPlay<=10000) ||
        (talk && state.lastTalk!==null && now-state.lastTalk<=8000);
      if (rising) state.lastPlay = now;
      if (newLine) state.lastTalk = talk ? now : null;
      if (returned && now-state.firstLock>=15000 && now-state.lastAd>=3000) {
        state.baseMuted = false;
        state.adLockUntil = state.graceUntil = state.returnVote = 0;
        state.programVotes = state.programQuorumCount = state.lastProgramGoodMs = 0;
        state.lastStrongProgramMs = now;
        state.firstLock = null;
        choice = {shouldMute:false, reason:'PROGRAM_CONFIRMED', trigger:'corroborated', phase:'program'};
      }
    }
    const row = modeRecord(choice,score,threshold,state,0,now);
    if (direct && !choice.shouldMute) {
      const marker = playerMarker || has('domAdShowing');
      const reason = marker ? 'START_PLAYER' : 'START_REPEAT';
      choice = {shouldMute:true, reason, phase:'commercial'};
      Object.assign(row,{mute:true, reason, lock:marker ? 0 : Math.ceil(repeatMs/1000), votes:0});
    }
    return {choice,row};
  }
  // Advance once per evaluation, even with reporting off. A lingering Guarded
  // lock cannot restart a break that the independent 4.5.2 detector released.
  function hybridStep(state, row, legacyReason) {
    const start = row.mute && (['PLAYER_AD','START_PLAYER','START_REPEAT'].includes(row.reason) ||
      state.previous===false || (state.previous===null && row.reason==='CONFIDENCE_HIGH'));
    state.previous = row.mute;
    if (start) state.muted = true;
    else if ([0,4,5].includes(legacyReason)) state.muted = false; // confirmed, quorum or low
    return state.muted;
  }

  // Filter the unmodified 5.9.0 stream. Never feed a delayed start or early
  // return back into the legacy detector or its Guarded lock.
  function timing591(state, now, on, row, signals, fresh, env, marker) {
    const direct = marker || ['PLAYER_AD','START_PLAYER','START_REPEAT'].includes(row.reason);
    if (!on || direct) {
      state.ready = state.end = state.anchor = null;
      state.released = false;
    } else if (!state.on) {
      const weak = row.score<=row.threshold+5 && signals.some(s=>s.source==='conversational');
      state.ready = now + (weak ? 2000 : 250);
    } else if (state.marker) {
      state.end = now;
    }
    state.marker = marker;
    state.on = on;
    if (state.end!=null && !state.released && now-state.end<=30000) {
      if (env.unavailable || signals.some(s=>['hardPhrase','breakCue','brandDetected',
          'adContext','ctaDetected','offerDetected','urlOrPhone'].includes(s.source))) {
        state.anchor = null;
      } else if (fresh && env.captionsExist) {
        if (signals.some(s=>s.source==='speakerMarker')) state.released = true;
        else if (state.anchor==null || now-state.anchor>6000) state.anchor = now;
        else if (now-state.anchor>=1000) state.released = true;
      }
    }
    return on && !state.released && (state.ready==null || now>=state.ready);
  }

  function hybridDecision(guarded, video, captionWindow, now, signals, fresh, env) {
    try {
      if (!hybrid || now<hybrid.at || now-hybrid.at>2500) {
        const state = {at:now,previous:null,muted:false,timing:{}};
        state.sample = make452({now:()=>state.at});
        hybrid = state;
      }
      hybrid.at = now;
      const legacyReason = hybrid.sample(video,captionWindow)[2];
      const baseline = hybridStep(hybrid,guarded.row,legacyReason);
      const mute = timing591(hybrid.timing,now,baseline,guarded.row,signals,fresh,env,
        !!(env.domAdShowing || opening?.playerMarker));
      // An explicit ad correction or a restored mute keeps its original Guarded
      // protection. A normal Guarded return or the original deadline clears it.
      if (guardedState.explicitUntil) {
        if (guarded.row.mute && now<guardedState.explicitUntil) {
          hybrid.baseline = true;
          return guarded;
        }
        guardedState.explicitUntil = 0;
      }
      hybrid.baseline = baseline;
      if (mute===guarded.row.mute) return guarded;
      const reason = mute ? 'HYBRID_HOLD' : 'HYBRID_RELEASE';
      return {row:{...guarded.row,mute,reason,lock:0,votes:0},
        choice:{shouldMute:mute,reason,phase:mute?'commercial':'program'}};
    } catch (error) {
      hybrid = null;
      log('Hybrid unavailable, using Guarded',error);
      return guarded;
    }
  }

  function shadowSample(text, signals, confidence, fresh, newLine, unavailable, automatic, playerAd, mild, oldFrame={signals,confidence}, hold15, now=Date.now(), env, seed, conservative, start, guardedRow, sportsRow) {
    if (!S.shadowMode) return;
    if (fresh) {
      lastKeys = tokens(text);
      matched = lastKeys.filter(k => {
        const item = library.get(k);
        return item && item.eligible <= now && item.until > now && item.label !== 'program';
      }).length >= 2;
      if (matched && (!lastHit || now-lastHit >= 15000)) {
        add('matches');
        lastHit = now;
      }
      // No implicit self-training from the confidence score or a shadow prediction.
      const evidence = new Set(signals.map(s => s.source));
      const corroborated = evidence.has('hardPhrase') &&
        ['urlOrPhone','ctaDetected','brandDetected','offerDetected'].some(x=>evidence.has(x));
      if (playerAd || corroborated) remember(lastKeys,'player');
    }
    if (!text || unavailable) matched = false;
    const legacy520 = modeRecord(automatic,confidence,S.confidenceThreshold,State,0,now);
    const rows = {production:null, legacy520, hold15:hold15 || legacy520};
    for (const i of candidates.keys()) {
      const bonus = i === 2 && matched ? 20 : 0;
      rows[modes[i+1]] = i===1 && conservative ? conservative :
        candidateDecision(i,confidence,signals,fresh,newLine,unavailable,mild,now,bonus).row;
    }
    rows.breakStart = start || rows.hold15;
    rows.production = guardedRow || rows[liveMode];
    const dt = now-lastSample;
    const continuous = previous && dt >= 0 && dt <= Math.max(2500, S.intervalMs*2);
    baseline.lastCaptionLossEndMs = State.lastCaptionLossEndMs;
    const oldChoice = decide(oldFrame.confidence,oldFrame.signals,fresh,newLine,unavailable,
      baseline,S.confidenceThreshold,false);
    rows.legacy516 = modeRecord(oldChoice,oldFrame.confidence,S.confidenceThreshold,baseline,0,now);
    for (const name of ['breakHold','hold30'])
      rows[name] = breakHold(name, legacy520, signals, newLine, now);
    if (!continuous) confirmed = null;
    rows.confirmedBreak = confirmedBreak(rows.production,text,signals,fresh,newLine,unavailable,now);
    rows.adaptiveSports = sportsRow || sportsSample(now,continuous);
    rows.commentaryGuard = commentaryGuard(rows.hold15,seed,text,env,fresh,newLine,unavailable,now);
    rows.adEvidence = adEvidence(rows.production,text,signals,fresh,unavailable,continuous,now);
    countShortMutes(rows,continuous,now);
    const predictions = modes.map(name => rows[name].mute);
    if (continuous) {
      const active = Math.max(0, Math.min(now,activeUntil)-Math.max(lastSample,activeFrom));
      add('activeMs',active);
      add('watched',dt);
      if (previousHold) add('manualMs',dt);
      for (const [i,name] of modes.entries()) {
        if (previous[i]) add(name+'ActiveMuted',active);
        if (previous[i] !== previous[0]) add(name+'ActiveDiff',active);
        if (previous[i]) add(name+'Muted',dt);
        if (previous[i] !== previous[0]) add(name+'Diff',dt);
        if (previous[i] !== predictions[i]) add(name+'Changes');
      }
    }
    lastSample = now;
    previousHold = State.manualMuteActive;
    previous = predictions;
    lastEvaluation = {rows, signals, at:now};
    return lastEvaluation;
  }
  function shadowFlag(text, wasMuted, soft=false) {
    const at = Date.now();
    const reviewing = at < activeUntil;
    setReview(true);
    if (!S.shadowMode) return null;
    const video = State.videoRef;
    refreshChannel(true);
    const valid = previous && lastEvaluation && at>=lastSample && at-lastSample<=3000 &&
      video?.isConnected && !video.paused && !video.seeking && video.readyState>=2;
    // Whitelist numeric weights and signal names. Never send raw matches, captions or URLs.
    const snapshot = {
      at, liveMode, kind:soft ? 'flag' : 'correction', expected:wasMuted ? 'show' : 'ad',
      reviewing, hold:State.manualMuteActive, player:video ? Number(video.muted) : -1,
      override:State.manualMuteActive ? 'manual' : !State.enabled ? 'paused' :
        at<State.manualOverrideUntil ? 'unmute' : at<State.correctionMuteUntil ? 'mute' : 'auto',
      age:valid ? at-lastSample : -1,
      modes:valid ? lastEvaluation.rows : {},
      signals:valid ? lastEvaluation.signals.map(({source,weight})=>[source,weight]) : []
    };
    if (wasMuted && predictionRun) {
      predictionRun.reason = soft ? 'alreadyFlagged' : 'corrected';
      muteRun = recentCutout = null;
      updateCutoutButton();
    }
    recordSnapshot(snapshot);
    // Only future frames see this feedback. Never credit the triggering flag.
    learnOpening(snapshot,text);
    if (wasMuted) confirmed = adWindow = null;
    if (!valid) return {...snapshot,channel};
    if (!wasMuted) confirmed = {until:at+90000, voteAt:0};
    remember(tokens(text),wasMuted ? 'program' : 'ad');
    saveLibrary();
    return {...snapshot,channel};
  }
  function recordSnapshot(snapshot) {
    if (paired()) {
      const ref = recordingReplay() && replayRefs.get(snapshot.modes);
      if (ref) snapshot.frame=ref;
      pendingFlags.push({channel, snapshot});
      setTimeout(()=>syncShadow(),250);
    }
    if (snapshot.age < 0) return;
    add('flags');
    add(snapshot.kind === 'correction' ? 'corrections' : 'softFlags');
    if (snapshot.hold) add('manualFlags');
    for (const name of modes) {
      if (snapshot.modes[name].mute === (snapshot.expected === 'ad')) add(name+'Correct');
    }
  }
  let sending = false, syncMessage = '';
  const hex = bytes => Array.from(bytes,x=>x.toString(16).padStart(2,'0')).join('');
  function showFlagSnapshots() {
    const el=NS.panelEl?.querySelector('#flagSnapshots');
    if (!el) return;
    const recent=_feedbackLog.slice(-50).filter(f=>f.snapshot).slice(-10).reverse();
    el.textContent = recent.map(({snapshot:f})=>{
      const kind = f.kind === 'cutout' ? 'Missed cutout · '+(f.durationMs/1000).toFixed(2)+
        's mute ended '+new Date(f.endedAt).toLocaleTimeString()+' · last muted sample' : f.kind;
      const header = new Date(f.at).toLocaleTimeString()+' · '+(f.channel || 'Unknown')+' · '+kind+' · labeled '+f.expected+
        (f.liveMode?' · live '+modeLabel(f.liveMode):'')+
        ' · '+f.override+' · player '+(['unmuted','muted'][f.player] || 'unknown');
      if (f.age < 0) return header+'\nNo recent prediction';
      const lines = modes.filter(name=>f.modes[name]).map(name=>{
        const m=f.modes[name];
        return (m.mute === (f.expected==='ad') ? '✓ ' : '× ')+modeLabel(name)+' · '+(m.mute?'mute':'play')+
          ' · '+m.score+'/'+m.threshold+(name==='adaptiveSports'?' rolling updates':'')+' · '+m.reason+(m.lock?' · lock '+m.lock+'s':'')+
          (evidenceLabels[m.reason]?' · '+evidenceLabels[m.reason]:'')+
          (m.reason==='CONFIRMED_BREAK'?' · '+m.votes+'/2 return lines':'')+
          (m.bonus?' · fingerprint +'+m.bonus:'')+
          (f.mutedMs?' · '+(f.mutedMs[name]/1000).toFixed(2)+'s muted during interval':'');
      });
      const signals = f.signals.map(([key,w])=>key+' '+(w>0?'+':'')+w).join(', ');
      return [header,...lines,signals || 'No weighted cues'].join('\n');
    }).join('\n\n') || 'No flag snapshots yet.';
  }
  function updateSummary() {
    const el = NS.panelEl?.querySelector('#shadowStats');
    if (!el) return;
    const picker = NS.panelEl.querySelector('#reportChannel');
    if (picker) picker.value = channelOverride;
    el.textContent = 'Channel · '+channel+(channelOverride?' (manual)':
      channel==='TNT' && lastTnt && Date.now()-lastTnt.at>1500?' (last seen on this watch)':' (auto)')+'\n'+
      'Live · '+modeLabel(liveMode)+' · threshold '+liveThreshold()+'\n'+
      'Backtesting · '+(recordingReplay()?'Recording numeric signals':'Off')+'\n'+
      (S.shadowMode ? 'Session' : 'Off') + ' · ' + Math.round(totals.watched/1000) +
      's observed · ' + totals.matches + ' repeat hits · ' + totals.flags + ' flags\n' +
      'Manual hold ' + (State.manualMuteActive ? 'on' : 'off') + ' · ' +
      Math.round(totals.manualMs/1000) + 's held · ' + totals.manualFlags + ' flags while held\n' +
      'Manual mute repairs in this tab · mute '+manualRepairs.unmute+' · volume '+manualRepairs.volume+' · both '+manualRepairs.both+'\n'+
      Object.keys(holdLimits).map(name => modeLabel(name)+' · '+totals[holdField(name,'bridged')]+
        ' gaps bridged · '+totals[holdField(name,'delayed')]+' delayed releases · '+
        (totals[holdField(name,'delayMs')]/1000).toFixed(1)+'s total delay').join('\n')+'\n' +
      'Commentary Guard · would avoid '+totals.shortAvoided+'/'+totals.shortMutes+' production mutes of 3s or less\n'+
      'Ad Evidence · '+totals.evidenceStarts+' extra mute intervals · '+totals.evidenceShort+' lasted 3s or less\n'+
      'Break Start · '+totals.startLearned+' openings learned · '+totals.startPlayer+' extra starts from player indicators · '+
        totals.startRepeat+' from repeats · '+totals.startShort+' lasted 3s or less\n'+
      modes.map(n=>modeLabel(n)+'   '+ Math.round(totals[n+'Muted']/1000)+'s predicted mute · '+
        Math.round(totals[n+'Diff']/1000)+'s different').join('\n') +
      '\n' + (pair ? syncMessage || 'Paired locally · pending upload' : 'Local only');
  }
  async function syncShadow(probe=false) {
    saveLibrary();
    if (!paired() || sending || clearing) return;
    if (probe) refreshChannel(true);
    if (kvGet(pairKey,'') !== pair) {
      discardReplay(false);
      pair = '';
      pendingSkips = [];
      sealed = [];
      pendingFlags = [];
      pending = emptyMetrics();
      updateSummary();
      return;
    }
    sending = true;
    const activePair = pair;
    try {
      const now = Math.floor(Date.now()/1000);
      const queue = kvGet(queueKey,[]).filter(x=>x.stamp>=now-86300);
      sealMetrics(probe);
      for (const item of sealed) queue.push({id:hex(crypto.getRandomValues(new Uint8Array(16))),...item});
      sealed = [];
      for (const {channel, snapshot} of pendingFlags) {
        const id = hex(crypto.getRandomValues(new Uint8Array(16)));
        queue.push({id,channel,stamp:Math.floor(snapshot.at/1000),snapshot});
      }
      pendingFlags = [];
      while (queue.length>288) queue.shift();
      kvSet(queueKey,queue);
      // Keep replay separate so it cannot evict flags or block later summaries.
      let traces=[];
      if (recordingReplay()) {
        sealReplay();
        traces=kvGet(replayKey,[]).filter(x=>x.stamp>=now-86300);
        for (const item of replayPending) traces.push({id:hex(crypto.getRandomValues(new Uint8Array(16))),...item});
        replayPending=[];
        traces=traces.slice(-128);
        kvSet(replayKey,traces);
      }
      if (!queue.length && !traces.length) return;
      const key = await crypto.subtle.importKey('raw',
        Uint8Array.from(activePair.match(/../g),x=>parseInt(x,16)), 'AES-GCM',false,['encrypt']);
      const enc = new TextEncoder();
      const send = async (items,storage,limit) => {
        const enabled = () => activePair===pair && paired() && !clearing && (storage!==replayKey || recordingReplay());
        for (let i=0; i<limit && items.length; i++) {
          if (!enabled()) return;
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const encrypted = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode('yttv-1')},
            key,enc.encode(JSON.stringify(items[0])));
          if (!enabled()) return;
          const ack = await new Promise((resolve,reject)=>GM_xmlhttpRequest({
            method:'POST',url:'http://10.0.0.180:8769/v1',anonymous:true,redirect:'error',
            timeout:8000,headers:{'Content-Type':'text/plain'},data:hex(iv)+hex(new Uint8Array(encrypted)),
            onload:r=>resolve(r.status===200 ? r.responseText : ''), onerror:reject, ontimeout:reject,onabort:reject
          }));
          if (!enabled()) return;
          if (ack !== items[0].id) throw Error('No receipt');
          items.shift();
          kvSet(storage,items);
        }
      };
      await send(queue,queueKey,6);
      await send(traces,replayKey,32);
      if (activePair===pair && paired() && !clearing)
        syncMessage = (queue.length || traces.length ? 'Catching up · ' : 'Received by server · ')+nowStr();
    } catch {
      syncMessage = 'Upload pending · check key and LAN';
    } finally {
      sending = false;
      updateSummary();
    }
  }
  function pairServer() {
    if (!hasGM_get || !hasGM_set || typeof GM_xmlhttpRequest !== 'function' || !crypto.subtle)
      return alert('Pairing requires a userscript manager with GM storage and network access.');
    if (!S.shadowMode && !pair) return alert('Enable shadow mode and save first.');
    const value = prompt('Paste the 64-character key from pairing.txt. Leave blank to disconnect and discard queued summaries.');
    if (value === null) return;
    const next = value.trim().toLowerCase();
    if (next && !/^[a-f0-9]{64}$/.test(next)) return alert('Invalid pairing key.');
    if (next !== pair) {
      discardReplay();
      predictionRun = muteRun = recentCutout = null;
      pendingSkips = [];
      sealed = [];
      pendingFlags = [];
      kvSet(queueKey,[]);
      pending = emptyMetrics();
    }
    pair = next;
    kvSet(pairKey,pair);
    syncMessage = '';
    updateSummary();
    syncShadow(true);
  }
  setInterval(() => syncShadow(), 60000);
  setInterval(() => {
    if (NS.panelEl?.style.display === 'flex') updateSummary();
  }, 2000);
  window.addEventListener('pagehide', () => {
    endPrediction('pageClosed');
    endReplay();
    syncShadow();
  });

  /* ---------- HUD ---------- */
  function ensureHUD(){
    if(NS.hudEl)return;
    const el=document.createElement('div');
    el.style.cssText=[
      'position:fixed','left:50%','top:12px','z-index:2147483647',
      'font:11px/1.2 system-ui,sans-serif','background:rgba(0,0,0,.8)','color:#fff',
      'padding:6px 10px','border-radius:6px','pointer-events:none','white-space:nowrap',
      'overflow:hidden',
      `opacity:0`,`transform:translateX(-50%) translateY(-${S.hudSlidePx|0}px)`,
      `transition:opacity ${S.hudFadeMs|0}ms ease,transform ${S.hudFadeMs|0}ms ease`
    ].join(';');
    el.textContent=NS.hudText||'';document.documentElement.appendChild(el);NS.hudEl=el;
  }
  function hudFadeTo(v){ensureHUD();if(!NS.hudEl)return; if(NS.hudAnimTimer){clearTimeout(NS.hudAnimTimer);NS.hudAnimTimer=null;}
    NS.hudEl.style.opacity=v?'1':'0';NS.hudEl.style.transform=v?`translateX(-50%) translateY(0px)`:`translateX(-50%) translateY(-${S.hudSlidePx|0}px)`;}
  let _hudBuilt = false;
  const _hudRefs = {};
  function _buildHUDInner() {
    if (_hudBuilt || !NS.hudEl) return;
    NS.hudEl.style.whiteSpace = 'normal';
    NS.hudEl.style.maxWidth = '420px';
    const thr = parseInt(S.confidenceThreshold, 10) || 65;
    NS.hudEl.innerHTML = _html(
      `<div style="display:flex;align-items:center;gap:4px;white-space:nowrap;">` +
        `<span id="yttp-hud-status" style="font-weight:600"></span>` +
        `<span style="color:#aaa;">·</span><span id="yttp-hud-reason"></span>` +
        `<span style="color:#aaa;">·</span><span id="yttp-hud-meter"></span>` +
      `</div>` +
      `<div id="yttp-hud-slider-wrap" style="display:flex;align-items:center;gap:4px;margin-top:3px;pointer-events:auto;">` +
        `<span style="color:#888;font-size:10px;">Base:</span>` +
        `<input type="range" id="yttp-threshold-slider" min="0" max="100" value="${thr}" style="width:80px;height:12px;cursor:pointer;accent-color:#1f6feb;">` +
        `<input type="number" id="yttp-threshold-number" min="0" max="100" value="${thr}" style="width:42px;background:#222;color:#fff;border:1px solid #555;border-radius:4px;padding:1px 3px;font-size:10px;text-align:center;pointer-events:auto;">` +
        `<span style="color:#888;font-size:10px;">%</span>` +
      `</div>` +
      `<div id="yttp-hud-signals" style="color:#888;font-size:10px;margin-top:2px;white-space:nowrap;"></div>`);
    _hudRefs.status = NS.hudEl.querySelector('#yttp-hud-status');
    _hudRefs.reason = NS.hudEl.querySelector('#yttp-hud-reason');
    _hudRefs.meter = NS.hudEl.querySelector('#yttp-hud-meter');
    _hudRefs.sliderWrap = NS.hudEl.querySelector('#yttp-hud-slider-wrap');
    _hudRefs.slider = NS.hudEl.querySelector('#yttp-threshold-slider');
    _hudRefs.numberInput = NS.hudEl.querySelector('#yttp-threshold-number');
    _hudRefs.signals = NS.hudEl.querySelector('#yttp-hud-signals');
    function syncThreshold(val) {
      val = Math.max(0, Math.min(100, parseInt(val, 10) || 65));
      S.confidenceThreshold = val;
      if (_hudRefs.slider) _hudRefs.slider.value = val;
      if (_hudRefs.numberInput) _hudRefs.numberInput.value = val;
      saveSettings(S);
    }
    if (_hudRefs.slider) {
      _hudRefs.slider.addEventListener('input', (e) => syncThreshold(e.target.value));
    }
    if (_hudRefs.numberInput) {
      _hudRefs.numberInput.addEventListener('change', (e) => syncThreshold(e.target.value));
    }
    _hudBuilt = true;
  }
  function updateHUDText(t, confidence, signals, isMuted) {
    NS.hudText = t;
    if (!NS.hudEl) return;
    _buildHUDInner();

    const parts = t.split('\n').filter(Boolean);
    const status = parts[0] || '';
    const reason = parts[1] ? parts[1].replace('Reason: ', '') : '';

    if (_hudRefs.status) {
      _hudRefs.status.textContent = status;
      _hudRefs.status.style.color = isMuted ? '#ff4444' : '#44dd55';
    }
    if (_hudRefs.reason) _hudRefs.reason.textContent = reason;

    if (S.showConfidenceMeter && _hudRefs.meter) {
      const thr = liveThreshold();
      const aboveThr = confidence >= thr;

      if (S.confidenceMeterStyle === 'bar' || S.confidenceMeterStyle === 'both') {
        const barWidth = 20;
        const notchPos = Math.min(barWidth - 1, Math.max(0, Math.round(thr / 100 * barWidth)));
        const filledTotal = Math.round((confidence / 100) * barWidth);
        let safePart = '', dangerPart = '';
        for (let i = 0; i < notchPos; i++) safePart += i < filledTotal ? '\u2593' : '\u2591';
        for (let i = notchPos + 1; i <= barWidth; i++) dangerPart += i < filledTotal ? '\u2588' : '\u2591';

        // Quorum/lock suffix
        let suffix = '';
        const lockMs = Math.max(0, liveDetector().adLockUntil - Date.now());
        if (lockMs > 0) {
          suffix = ' \uD83D\uDD12' + Math.ceil(lockMs / 1000) + 's';
        } else if (liveDetector().programQuorumCount >= S.programQuorumLines) {
          suffix = ' \u2713' + liveDetector().programQuorumCount + '/' + S.programQuorumLines;
        } else if (liveDetector().programQuorumCount > 0 || liveDetector().programVotes > 0) {
          suffix = ' \u27F3' + Math.max(liveDetector().programQuorumCount, liveDetector().programVotes) + '/' + S.programQuorumLines;
        }

        const labelColor = aboveThr ? '#ff4444' : '#cccccc';
        _hudRefs.meter.innerHTML = _html(
          '<span style="color:#aaa">' + safePart + '</span>' +
          '<span style="color:#00cccc">\u2502</span>' +
          '<span style="color:' + (aboveThr ? '#ff4444' : '#555') + '">' + dangerPart + '</span>' +
          '<span style="color:' + labelColor + '"> ' + confidence + '/' + thr + '</span>' +
          (suffix ? '<span style="color:#888">' + suffix + '</span>' : ''));
      } else {
        const labelColor = aboveThr ? '#ff4444' : '#cccccc';
        _hudRefs.meter.innerHTML = _html('<span style="color:' + labelColor + '">' + confidence + '/' + thr + '</span>');
      }
      _hudRefs.meter.style.display = '';
    } else if (_hudRefs.meter) {
      _hudRefs.meter.style.display = 'none';
    }

    if (_hudRefs.sliderWrap) {
      _hudRefs.sliderWrap.style.display = (S.showConfidenceMeter && S.showHudSlider) ? '' : 'none';
    }

    // Show top 3 signals
    if (_hudRefs.signals && S.showHUD && signals && signals.length > 0) {
      const topSignals = [...signals].sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)).slice(0, 3);
      _hudRefs.signals.textContent = topSignals.map(s => `${s.weight > 0 ? '+' : ''}${s.weight} ${s.source}`).join(', ');
    } else if (_hudRefs.signals) {
      _hudRefs.signals.textContent = '';
    }
  }
  function scheduleHudVisibility(desired){if(NS.hudTimer)clearTimeout(NS.hudTimer);const tok=Symbol('hud');NS._hudDesiredToken=tok;
    NS.hudTimer=setTimeout(()=>{if(NS._hudDesiredToken!==tok)return;const vis=S.showHUD||(S.hudAutoOnMute&&desired);hudFadeTo(vis);},Math.max(0,S.hudAutoDelayMs|0));}

  /* ---------- SETTINGS & MANUAL MUTE BUTTONS ---------- */
  function ensureSettingsButton(){
    if(NS.settingsBtn)return;
    const btn=document.createElement('button');
    btn.textContent='⚙️';
    btn.title='Settings (Ctrl+Shift+S)';
    btn.style.cssText=[
      'position:fixed','right:72px','top:12px','z-index:2147483647',
      'background:#1f6feb','color:#fff','border:none','border-radius:8px',
      'padding:8px 12px','font:16px/1 system-ui,sans-serif',
      'box-shadow:0 6px 18px rgba(0,0,0,.3)','cursor:pointer','pointer-events:auto'
    ].join(';');
    btn.addEventListener('click',togglePanel);
    document.documentElement.appendChild(btn);
    NS.settingsBtn=btn;
    ensureManualMuteButton();
  }

  function ensureManualMuteButton(){
    if(NS.muteBtn)return;
    const btn=document.createElement('button');
    btn.textContent='🔇';
    btn.title='Manual Mute Toggle';
    btn.style.cssText=[
      'position:fixed','right:128px','top:12px','z-index:2147483647',
      'background:#444','color:#fff','border:none','border-radius:8px',
      'padding:8px 12px','font:16px/1 system-ui,sans-serif',
      'box-shadow:0 6px 18px rgba(0,0,0,.3)','cursor:pointer','pointer-events:auto'
    ].join(';');
    btn.addEventListener('click',()=>{
      blockCutout('manualHold');
      State.manualMuteActive = !State.manualMuteActive;
      State.manualOverrideUntil = 0;
      try {
        if (State.manualMuteActive) sessionStorage.setItem(manualKey,'1');
        else sessionStorage.removeItem(manualKey);
      } catch {}
      syncManualHold();
      syncManualButton();
      if (S.passiveLogging) { passiveEvent(State.manualMuteActive ? 'manual_mute_on' : 'manual_mute_off'); schedulePassiveFlush(); }
      log(`Manual mute ${State.manualMuteActive?'ENABLED':'DISABLED'}`);
      scheduleImmediateCheck();
    });
    document.documentElement.appendChild(btn);
    NS.muteBtn=btn;
    syncManualButton();
  }

  /* ---------- LOG ---------- */
  function pushCaption(text){
    const entry=`[${nowStr()}] ${text}`;
    if (State.tuningActive) State.tuningCaptions.push(entry);
    if (!S.keepCaptions) return;
    window._captions_log.push(entry);
    if(window._captions_log.length>S.captionLogLimit*1.25)window._captions_log=window._captions_log.slice(-S.captionLogLimit);
    scheduleLogFlush();
  }
  function pushEventLog(kind,p={}){
    const line=[
      `[${nowStr()}] >>> ${kind}`,
      p.reason?`reason=${p.reason}`:null,
      p.match?`match="${p.match}"`:null,
      p.noCcMs!==undefined?`noCcMs=${p.noCcMs}`:null,
      p.ccSnippet?`cc="${p.ccSnippet}"`:null,
      p.url?`url=${p.url}`:null,
      p.lock?`adLockMsLeft=${p.lock}`:null,
      p.pv!==undefined?`programVotes=${p.pv}`:null,
      p.quorum!==undefined?`programQuorum=${p.quorum}`:null
    ].filter(Boolean).join(' | ');
    if (State.tuningActive) State.tuningCaptions.push(line);
    if (!S.keepCaptions) return;
    window._captions_log.push(line);
    if(window._captions_log.length>S.captionLogLimit*1.25)window._captions_log=window._captions_log.slice(-S.captionLogLimit);
    scheduleLogFlush();
  }
  function downloadCaptionsNow(){
    if (!window._captions_log.length) return alert('No saved captions. Enable caption history under Tuning.');
    const pad=n=>String(n).padStart(2,'0'),d=new Date();
    const name=`youtubetv_captions_${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
    downloadText(name,window._captions_log.join('\n')||'(no captions logged yet)');
  }

  /* ---------- PASSIVE LOG ---------- */
  const PASSIVE_LOG_KEY = 'yttp_passive_log';
  const PASSIVE_META_KEY = 'yttp_passive_meta';

  // Load persisted passive log
  const _loadedPassive = kvGet(PASSIVE_LOG_KEY, []);
  if (Array.isArray(_loadedPassive)) State.passiveLog = _loadedPassive;
  const _passiveMeta = kvGet(PASSIVE_META_KEY, {});
  State.passiveSessionStart = _passiveMeta.sessionStart || Date.now();

  function passiveLogPush(record) {
    if (!S.passiveLogging) return;
    record.t = Date.now();
    record.ts = nowStr();
    State.passiveLog.push(record);
    if (State.passiveLog.length > S.passiveLogCapacity * 1.25) {
      State.passiveLog = State.passiveLog.slice(-S.passiveLogCapacity);
    }
  }

  function passiveSnapshot(confidence, decision, signals, ccText) {
    const rec = {
      conf: confidence,
      muted: decision.shouldMute, autoMuted: State.autoMuted, phase: State.phase,
      reason: decision.reason,
      signals: signals.map(s => ({ s: s.source, w: s.weight, m: s.match || undefined })),
      caption: truncate(ccText, 200),
      adLock: Date.now() < liveDetector().adLockUntil,
      quorum: liveDetector().programQuorumCount,
      pv: liveDetector().programVotes,
      clEnd: State.lastCaptionLossEndMs || undefined,
    };
    if (decision.virtualReason) rec.vr = decision.virtualReason;
    passiveLogPush(rec);
  }

  function passiveTransition(type, confidence, decision, signals, ccText) {
    const rec = {
      event: type,
      conf: confidence,
      muted: decision.shouldMute, autoMuted: State.autoMuted, phase: State.phase,
      reason: decision.reason,
      signals: signals.map(s => ({ s: s.source, w: s.weight, m: s.match || undefined })),
      caption: truncate(ccText, 200),
      adLock: Date.now() < liveDetector().adLockUntil,
      quorum: liveDetector().programQuorumCount,
      pv: liveDetector().programVotes,
    };
    if (decision.virtualReason) rec.vr = decision.virtualReason;
    passiveLogPush(rec);
  }

  function passiveEvent(eventName, extra) {
    passiveLogPush({ event: eventName, ...extra });
  }

  let _passiveDirty = false;
  let _passiveFlushTimer = null;
  function schedulePassiveFlush() {
    _passiveDirty = true;
    if (_passiveFlushTimer) return;
    _passiveFlushTimer = setTimeout(() => {
      _passiveFlushTimer = null;
      if (!clearing && _passiveDirty) {
        kvSet(PASSIVE_LOG_KEY, State.passiveLog);
        kvSet(PASSIVE_META_KEY, { sessionStart: State.passiveSessionStart, version: '5.9.1' });
        _passiveDirty = false;
      }
    }, 10000);
  }

  function passiveBoundaryCheck(confidence, decision) {
    if (!S.passiveLogging) return;
    const next = decision.shouldMute ? 'ad' : 'program';
    if (State.passiveBoundaryState === next) return;
    State.passiveBoundaryState = next;
    passiveLogPush({event:'boundary', type:decision.shouldMute ? 'ad_start' : 'ad_end',
      trigger:decision.reason, conf:confidence});
  }

  function passiveAutoSave() {
    if (State.passiveLog.length === 0) return;
    const boundaries = State.passiveLog
      .filter(r => r.event === 'boundary')
      .map(r => ({ type: r.type, t: r.t, trigger: r.trigger }));
    const report = {
      version: '5.9.1',
      format: 'passive_log',
      sessionStart: new Date(State.passiveSessionStart).toISOString(),
      savedAt: new Date().toISOString(),
      settings: {
        confidenceThreshold: S.confidenceThreshold,
        minAdLockMs: S.minAdLockMs,
        muteOnNoCCDelayMs: S.muteOnNoCCDelayMs,
        programVotesNeeded: S.programVotesNeeded,
        programQuorumLines: S.programQuorumLines,
        captionWindowSize: S.captionWindowSize,
      },
      entries: State.passiveLog,
      boundaries,
    };
    const pad = n => String(n).padStart(2, '0');
    const d = new Date(State.passiveSessionStart);
    const n = new Date();
    const name = `yttp_passive_${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}-${pad(n.getHours())}${pad(n.getMinutes())}_v5.9.1.json`;
    downloadText(name, JSON.stringify(report, null, 2));
    log('Passive log auto-saved:', name, `(${State.passiveLog.length} entries)`);
  }

  function startPassiveSaveTimer() {
    stopPassiveSaveTimer();
    if (!S.passiveLogging) return;
    State.passiveSaveTimer = setInterval(passiveAutoSave, S.passiveSaveIntervalMs);
  }

  function stopPassiveSaveTimer() {
    if (State.passiveSaveTimer) {
      clearInterval(State.passiveSaveTimer);
      State.passiveSaveTimer = null;
    }
  }

  /* ---------- VOLUME RAMP ---------- */
  // Only restore properties that this instance changed on this player.
  let audio = null;
  function syncManualButton() {
    const btn = NS.muteBtn;
    if (!btn) return;
    btn.textContent = State.manualMuteActive ? '🔇' : '🔊';
    btn.title = State.manualMuteActive ? 'Resume automatic audio' : 'Mute until released';
    btn.setAttribute('aria-pressed', String(State.manualMuteActive));
    btn.style.background = State.manualMuteActive ? '#8b0000' : '#444';
  }

  // A volumechange event arrives after the write. Keep two independent
  // barriers on this tab so clearing muted alone cannot expose the sound.
  // Weak keys let replaced players disappear without ever unmuting them.
  const heldMedia = new WeakMap();
  const manualRepairs = {unmute:0, volume:0, both:0};
  function holdManualMute(video) {
    const a = audio?.video === video ? audio : null;
    let saved = heldMedia.get(video);
    if (saved?.writing) return;
    if (!saved) {
      saved = {
        muted: a?.hard ? false : video.muted,
        volume: a && (a.frame || !a.hard) ? a.volume : video.volume
      };
      heldMedia.set(video,saved);
    } else if (!video.muted || video.volume !== 0) {
      manualRepairs[video.muted ? 'volume' : video.volume ? 'both' : 'unmute']++;
    }
    if (a) {
      if (a.frame) cancelAnimationFrame(a.frame);
      audio = null;
    }
    // Some media implementations notify synchronously during these writes.
    saved.writing = true;
    try {
      if (!video.muted) video.muted = true;
      if (video.volume !== 0) video.volume = 0;
    } finally { saved.writing = false; }
  }

  function restoreHeldMedia(video) {
    const saved = heldMedia.get(video);
    if (!saved) return;
    heldMedia.delete(video);
    if (!video.muted) video.muted = true;
    if (video.volume !== saved.volume) video.volume = saved.volume;
    if (saved.muted) return;
    if (video === State.videoRef) {
      // Hand ownership to normal detection. Never force audible playback
      // between manual hold and an automatic commercial mute.
      audio = {video,hard:true,expectedMute:true,volume:saved.volume,expected:saved.volume};
    } else {
      video.muted = false;
    }
  }

  // YouTube TV can start a second media element while the old video is
  // still connected. A query for the main video alone misses this overlap.
  function protectMedia(event) {
    const v = event.target;
    if (v.nodeName !== 'VIDEO' && v.nodeName !== 'AUDIO') return;
    if (State.manualMuteActive) holdManualMute(v);
    else if (heldMedia.has(v)) restoreHeldMedia(v);
  }
  for (const type of ['loadstart','loadedmetadata','canplay','play','playing','volumechange'])
    document.addEventListener(type,protectMedia,true);

  const manualObserver = new MutationObserver(changes=>{
    if (!State.manualMuteActive) return;
    for (const change of changes) for (const el of change.addedNodes) {
      if (el.nodeType !== 1) continue;
      if (el.nodeName==='VIDEO' || el.nodeName==='AUDIO') holdManualMute(el);
      if (el.firstElementChild) el.querySelectorAll('video,audio').forEach(holdManualMute);
    }
  });
  function syncManualHold() {
    if (State.manualMuteActive) {
      manualObserver.observe(document.documentElement,{subtree:true,childList:true});
      if (audio) holdManualMute(audio.video);
      document.querySelectorAll('video,audio').forEach(holdManualMute);
    } else {
      manualObserver.disconnect();
      document.querySelectorAll('video,audio').forEach(restoreHeldMedia);
    }
  }

  // A volumechange event alone cannot distinguish a player reset from an unmute.
  let nativeIntentUntil = 0;
  function noteAudioIntent(event) {
    if (!event.isTrusted || State.manualMuteActive || !State.enabled || !State.videoRef) return;
    const key = event.type === 'keydown';
    if (key && (event.ctrlKey || event.metaKey || event.altKey ||
        event.target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName))) return;
    const control = event.composedPath().some(node =>
      node.matches?.('.ytp-mute-button,.ytp-volume-panel,.ytp-volume-slider,[aria-label*="unmute" i],[aria-label*="volume" i]'));
    if (key ? (event.key?.toLowerCase() === 'm' || (control && ['Enter',' ','ArrowUp','ArrowDown'].includes(event.key))) : control) {
      nativeIntentUntil = Date.now() + 1000;
    }
  }
  for (const type of ['pointerdown','click','keydown']) {
    window.addEventListener(type,noteAudioIntent,true);
  }

  function onVolumeChange(event) {
    const video = event.currentTarget;
    if (State.manualMuteActive) {
      holdManualMute(video);
      return;
    }
    reconcileAudio();
  }

  function reconcileAudio() {
    if (!audio) return;
    const a = audio, v = a.video;
    const changedVolume = v.volume !== a.expected;
    if (!changedVolume && v.muted === a.expectedMute) return;
    // Only repair a hard mute we own during a confirmed ad lock.
    if (a.hard && !a.frame && !v.muted && v === State.videoRef &&
        State.enabled && !State.manualMuteActive && State.autoMuted && State.lastMuteState &&
        (Date.now() < liveDetector().adLockUntil || (State.phase === 'commercial' && Date.now() < liveDetector().graceUntil) ||
          (liveMode==='hold15' && holds.hold15.start !== null && Date.now() < holds.hold15.start + holdLimits.hold15)) && Date.now() >= State.manualOverrideUntil &&
        Date.now() >= nativeIntentUntil) {
      a.expected = a.volume = v.volume;
      v.muted = true;
      return;
    }
    // Native controls and other player changes take priority over a pending fade.
    if (a.frame) {
      cancelAnimationFrame(a.frame);
      audio = null;
      if (!changedVolume) v.volume = a.volume;
    } else if (a.hard && v.muted) {
      a.expected = a.volume = v.volume;
      return;
    } else {
      audio = null;
      if (!a.hard && !changedVolume) v.volume = a.volume;
    }
    if (!v.muted && !State.manualMuteActive) {
      const now = Date.now();
      if (muteRun) {
        if (a.hard && !a.frame && !changedVolume && canReportPlayerReturn(v,now)) {
          accrueMuteTime(now);
          offerCutout(now,true);
        } else blockCutout(a.hard ? 'playerUnmuted' : 'volumeChanged');
      }
      // Only report a trusted control restoring audio we actually muted.
      // A player reset, passive hold, fade or tuning click is not a native unmute.
      if (now<nativeIntentUntil && State.enabled && State.autoMuted && State.lastMuteState &&
          !a.frame && v===State.videoRef && v.volume>0.01 && recordingReplay() &&
          (a.hard ? a.expectedMute : changedVolume && a.expected<=0.01)) {
        State.nativeReturnAt = now;
      }
      State.manualOverrideUntil = now + S.manualOverrideMs;
      if (recentCutout?.playerReturn) updateCutoutButton();
    }
  }

  function releaseAudio(fade = false) {
    reconcileAudio();
    if (!audio) return;
    const a = audio, v = a.video;
    if (a.frame && fade) return;
    if (a.frame) cancelAnimationFrame(a.frame);
    if (!fade || !S.volumeRampMs || !a.hard || !a.volume || document.hidden) {
      audio = null;
      if (!a.hard || a.frame) v.volume = a.volume;
      if (a.hard) v.muted = false;
      return;
    }
    const start = performance.now(), duration = S.volumeRampMs;
    v.volume = a.expected = 0;
    v.muted = a.expectedMute = false;
    function step(now) {
      reconcileAudio();
      if (audio !== a) return;
      const ratio = Math.min(1, Math.max(0, (now - start) / duration));
      v.volume = a.expected = a.volume * ratio * ratio;
      a.expected = v.volume;
      if (ratio < 1) a.frame = requestAnimationFrame(step);
      else audio = null;
    }
    a.frame = requestAnimationFrame(step);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && audio?.frame) releaseAudio();
  });

  function applyMute(video, shouldMute) {
    if (State.manualMuteActive) return holdManualMute(video);
    reconcileAudio();
    if (audio && audio.video !== video) releaseAudio();
    if (!shouldMute) return releaseAudio(State.enabled);
    if (Date.now() < State.manualOverrideUntil && !State.manualMuteActive) return;
    const hard = S.useTrueMute || State.manualMuteActive;
    if (audio?.frame) {
      audio.expectedMute = true;
      video.muted = true;
      audio.expected = audio.volume;
      cancelAnimationFrame(audio.frame);
      video.volume = audio.volume;
      audio.frame = 0;
      audio.expectedMute = true;
      audio.expected = video.volume;
    }
    if (audio && audio.hard !== hard) releaseAudio();
    if (audio || video.muted || (!hard && video.volume <= 0.01)) return;
    audio = { video, hard, volume: video.volume, expected: video.volume, expectedMute: hard };
    if (hard) video.muted = true;
    else video.volume = audio.expected = 0.01;
  }


  function setMuted(video,shouldMute,info,sample){
    if(!video)return;

    if(State.manualMuteActive){
      shouldMute = true;
    } else if(!State.enabled){
      shouldMute=false;
    }

    const changed=(State.lastMuteState!==shouldMute);


    // Track the requested state separately from native mute.
    State.lastMuteState=shouldMute;
    const wasOurs = ownsMute(video);
    const wasAudible = !video.muted && (video.volume > 0 || !!audio?.frame);
    applyMute(video, shouldMute);
    trackCutout(video, sample, wasOurs, wasAudible, info.reason);
    updateFeedbackButtons();

    if(changed){
      const lockMsLeft=Math.max(0,liveDetector().adLockUntil-Date.now());
      pushEventLog(shouldMute?'MUTED':'UNMUTED', {
        reason:info.reason,match:info.match,ccSnippet:info.ccSnippet,url:location.href,
        noCcMs:info.noCcMs,lock:lockMsLeft,pv:liveDetector().programVotes,quorum:liveDetector().programQuorumCount
      });
      // Passive log transition
      if (S.passiveLogging) {
        passiveTransition(
          shouldMute ? 'mute' : 'unmute',
          State.currentConfidence,
          { shouldMute, reason: info.reason },
          info.signals || State.lastSignals || [],
          info.ccSnippet || ''
        );
        schedulePassiveFlush();
      }
      if(S.hudAutoOnMute) scheduleHudVisibility(shouldMute);
      else if(S.showHUD) hudFadeTo(true);
    }


    let statusPrefix = State.manualMuteActive ? '[MANUAL MUTE] ' : (State.enabled?'':'[PAUSED] ');
    if (State.tuningActive) {
      const remaining = Math.max(0, State.tuningEndMs - Date.now());
      const min = Math.floor(remaining / 60000);
      const sec = Math.floor((remaining % 60000) / 1000);
      statusPrefix = '[RECORDING ' + min + ':' + String(sec).padStart(2, '0') + '] ' + statusPrefix;
    }
    // Truncate CC snippet for HUD display stability (max 60 chars)
    const hudCcSnippet = truncate(info.ccSnippet, 60);
    updateHUDText(
      statusPrefix+`${shouldMute?'MUTED':'UNMUTED'}\n`+
      `Reason: ${info.reason}\n`+
      (info.match?`Match: "${truncate(info.match, 30)}"\n`:'' )+
      (hudCcSnippet?`CC: "${hudCcSnippet}"`:'' ),
      info.confidence || State.currentConfidence,
      info.signals,
      shouldMute
    );
  }

  /* ---------- DOM / LOOP ---------- */
  let _cachedVideo = null, _cachedCaptionWindow = null, _cacheValidUntil = 0;
  function detectNodes(){
    const now = Date.now();
    if (now < _cacheValidUntil && _cachedVideo?.isConnected && _cachedCaptionWindow?.isConnected) {
      return { video: _cachedVideo, captionWindow: _cachedCaptionWindow };
    }
    const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
    const root = video?.closest('.html5-video-player') || document;
    const captionWindow = root.querySelector('div.caption-window') ||
      root.querySelector('.ytp-caption-window-container') || root.querySelector('.ytp-caption-window');
    _cachedVideo = video;
    _cachedCaptionWindow = captionWindow;
    // Only cache when both nodes found; retry faster when missing
    _cacheValidUntil = (video && captionWindow) ? now + 2000 : 0;
    return { video, captionWindow };
  }
  /* ---------- VIDEO WATCHDOG ---------- */
  // Detect external unmutes (DAI, YTTV JS) and re-assert mute during adLock
  const captionStyle = document.createElement('style');
  captionStyle.textContent = '.yttp-hidden-cc { opacity:0!important; visibility:hidden!important; pointer-events:none!important }';
  document.documentElement.appendChild(captionStyle);
  let observedCaption = null, restorePending = true;
  function bindPlayer(video, captionWindow) {
    if (observedCaption !== captionWindow) {
      observedCaption?.classList.remove('yttp-hidden-cc');
      NS.ccObserver?.disconnect();
      observedCaption = captionWindow;
      State.lastCaptionVisibility = null;
      if (captionWindow) {
        NS.ccObserver = new MutationObserver(scheduleImmediateCheck);
        NS.ccObserver.observe(captionWindow, {subtree:true,childList:true,characterData:true});
      }
    }
    if (video === State.videoRef) return;
    hybrid = null;
    guardedState.explicitUntil = 0;
    clearGuardCues(guardedState);
    markPlayerReset('player');
    State.videoRef?.removeEventListener('seeking',onCutoutSeek);
    nativeIntentUntil = 0;
    State.videoRef?.removeEventListener('volumechange', onVolumeChange);
    if (audio && audio.video !== video) {
      if (State.manualMuteActive) holdManualMute(audio.video);
      else releaseAudio();
    }
    State.videoRef = video;
    if (!video) return;
    if (!State.manualMuteActive) restoreHeldMedia(video);
    video.addEventListener('seeking',onCutoutSeek);
    video.addEventListener('volumechange', onVolumeChange);
    if (restorePending) {
      restorePending = false;
      try {
        const prior = JSON.parse(sessionStorage.getItem(MUTE_PERSIST_KEY));
        sessionStorage.removeItem(MUTE_PERSIST_KEY);
        if (prior?.url === location.href && Date.now() - prior.t < 300000) {
          State.adLockUntil = Date.now() + Math.min(30000, S.minAdLockMs);
          baseline.adLockUntil = State.adLockUntil;
          baseline.baseMuted = true;
          if (S.tntConservative || S.guardedPlayback) {
            refreshChannel(true);
            if (liveMode !== 'hold15') {
              candidates[1].adLockUntil = State.adLockUntil;
              candidates[1].baseMuted = true;
              liveDetector().adLockUntil = State.adLockUntil;
              liveDetector().baseMuted = true;
              if (liveMode==='hybrid') guardedState.explicitUntil = State.adLockUntil;
            }
          }
          State.autoMuted = State.baseMuted = true;
        }
      } catch {}
    }
    if (State.manualMuteActive || (State.enabled && State.autoMuted)) applyMute(video, true);
  }
  function onPlaybackStart(event) {
    if (event.target.nodeName === 'VIDEO') {
      _cacheValidUntil = 0;
      tick();
    }
  }
  document.addEventListener('play', onPlaybackStart, true);
  document.addEventListener('playing', onPlaybackStart, true);

  function scheduleImmediateCheck(){
    if(!S.fastRecheckRAF || document.hidden) return tick();
    if(State.rafScheduled) return; State.rafScheduled=true; requestAnimationFrame(()=>{State.rafScheduled=false;tick();});
  }

  // Share observations, but score the previous release using its own lock and program history.
  function scoreFrame(ccText, inputs, detector, t) {
    const env = {...inputs, detector};
    const {captionsExist} = env;
    // Collect signals from latest line
    const signalsLatest = SignalCollector.collectAll(ccText || '', env);
    // Only explicit v5 corrections, never inferred boundaries or older manual-mute flags.
    if (S.learnCorrections && ccText.length >= 32 && ccText.length <= 200) {
      const key = ccText.toLowerCase().replace(/\s+/g,' ');
      const example = _feedbackLog.slice(-200).reverse().find(e => e.correctedCaption === key);
      if (example) signalsLatest.push({source:'correction', weight:example.wasMuted ? -20 : 20,
        label:'Prior correction', match:ccText});
    }
    // A generic teaser must not cancel a current break cue.
    if (signalsLatest.some(s => ['breakCue','hardPhrase'].includes(s.source))) {
      const i = signalsLatest.findIndex(s => s.source === 'programAllow');
      if (i >= 0) signalsLatest.splice(i, 1);
    }
    const confLatest = calculateConfidence(signalsLatest, detector);

    // Also run detection on the full caption window for broader context
    let signals = signalsLatest, confidence = confLatest;
    if (captionsExist && State.captionWindow.length >= 2 &&
        !signalsLatest.some(s => ['correction','breakCue','returnFromBreak','hardPhrase','programAllow','anchorName','speakerMarker'].includes(s.source))) {
      const windowText = State.captionWindow.join(' ');
      const winFeatures = TextAnalyzer.analyze(windowText);
      const envWindow = { ...env, textFeatures: winFeatures, imperativeScore: TextAnalyzer.imperativeScore(windowText), conversationalScore: TextAnalyzer.conversationalScore(windowText) };
      const signalsWindow = SignalCollector.collectAll(windowText, envWindow)
        .filter(s => !['breakCue','hardPhrase','returnFromBreak','programAllow','anchorName','speakerMarker','caseShift'].includes(s.source));
      const confWindow = calculateConfidence(signalsWindow, detector);
      // Use whichever has higher absolute deviation from neutral (50)
      if (Math.abs(confWindow - 50) > Math.abs(confLatest - 50)) {
        signals = signalsWindow;
        confidence = confWindow;
      }
    }

    // Unified caseShift(program) dampening — tiers based on captionLoss, corroboration, ad signals
    const csIdx = signals.findIndex(s => s.source === 'caseShift' && s.weight < 0);
    if (csIdx !== -1) {
      const hasAdSignal = signals.some(s => s.source === 'adContext' || s.source === 'ctaDetected');
      const hasCorroboration = signals.some(s => s.source === 'speakerMarker' || s.source === 'anchorName');
      const postCaptionLoss = State.lastCaptionLossEndMs > 0 && (t - State.lastCaptionLossEndMs < 15000);

      let newWeight = signals[csIdx].weight; // starts at -28
      let reason = '';

      if (postCaptionLoss && !hasCorroboration) {
        newWeight = 0;
        reason = 'suppressed (post-captionLoss)';
      } else if (!postCaptionLoss && !hasCorroboration && hasAdSignal) {
        newWeight = Math.round(WEIGHT.CASE_SHIFT_PROGRAM / 4); // -7
        reason = 'dampened (no corroboration + ad signal)';
      } else if (!postCaptionLoss && hasAdSignal) {
        newWeight = Math.round(WEIGHT.CASE_SHIFT_PROGRAM / 2); // -14
        reason = 'dampened (ad signal)';
      } else if (!postCaptionLoss && !hasCorroboration) {
        newWeight = Math.round(WEIGHT.CASE_SHIFT_PROGRAM / 2); // -14
        reason = 'dampened (no corroboration)';
      }
      // else: full weight (postCaptionLoss + corroboration, or !postCaptionLoss + corroboration + !adSignal)

      if (newWeight !== signals[csIdx].weight) {
        signals[csIdx] = { ...signals[csIdx], weight: newWeight, label: signals[csIdx].label + ' (' + reason + ')' };
        confidence = calculateConfidence(signals, detector);
      }
    }

    // Mild signal gate: prevent mild-only signals from crossing threshold
    const MILD_SOURCES = new Set(['captionBottomed', 'shortPunchyLines', 'captionGapReturn']);
    const positiveSignals = signals.filter(s => s.weight > 0);
    const allMild = positiveSignals.length > 0 && positiveSignals.every(s =>
      MILD_SOURCES.has(s.source) || (s.source === 'textFeatures' && s.weight <= 10)
    );
    if (allMild && confidence >= S.confidenceThreshold && !(t < detector.adLockUntil)) {
      confidence = S.confidenceThreshold - 1;
      signals.push({ source: 'mildGate', weight: 0, label: 'Mild gate active', match: null });
    }

    return {signals, confidence, allMild};
  }

  function evaluate(video, ccText, captionsExist, captionsBottomed, fresh, newLine, captionWindow) {
    const t = Date.now();
    const gap = State.lastCcSeenMs ? t - State.lastCcSeenMs : 0;
    const unavailable = (!captionsExist && (!State.lastCcSeenMs || gap >= 15000)) ||
      (captionsExist && t - State.lastChange >= 15000);
    // Count observations once, before either scoring pass.
    if (captionsExist) {
      if (State.noCcConsec && gap >= 1000 && gap < 15000) {
        State.captionReturnBoostUntil = t + 2000;
        State.lastCaptionGapMs = gap;
      }
      if (State.noCcConsec >= S.noCcHitsToMute && gap >= S.muteOnNoCCDelayMs && gap < 15000)
        State.lastCaptionLossEndMs = t;
      State.lastCcSeenMs = t;
      State.noCcConsec = 0;
    } else if (t >= State.bootGraceUntil && !unavailable) State.noCcConsec++;
    State.bottomConsec = captionsExist && captionsBottomed ? State.bottomConsec + 1 : 0;
    const noCcMs = captionsExist ? 0 : gap;

    // Pre-compute features for signals
    const textFeatures = TextAnalyzer.analyze(ccText);
    const imperativeScore = ccText ? TextAnalyzer.imperativeScore(ccText) : 0;
    const conversationalScore = ccText ? TextAnalyzer.conversationalScore(ccText) : 0;

    // Guest intro detection (pre-pass so brandDetected can suppress)
    let guestIntroDetected = false, guestIntroMatch = null;
    if (ccText && PhraseIndex.match('brand', ccText)) {
      const introRe = /(?:joining us|joins us|let's bring in|with us from|our guest from|from)\s+/i;
      const titleRe = /(?:ceo|cfo|coo|president|chairman|chief|analyst|strategist|manager|economist|director)\b/i;
      if (introRe.test(ccText) || titleRe.test(ccText)) {
        guestIntroDetected = true;
        guestIntroMatch = ccText;
      }
    }

    const domAdShowing = !!video.closest('.html5-video-player.ad-showing');
    const env = { unavailable, captionsExist, captionsBottomed, noCcMs, textFeatures, imperativeScore, conversationalScore, guestIntroDetected, guestIntroMatch, domAdShowing };

    const {signals, confidence, allMild} = scoreFrame(ccText, env, State, t);
    const sameHistory = baseline.adLockUntil === State.adLockUntil &&
      baseline.programQuorumCount === State.programQuorumCount &&
      baseline.lastStrongProgramMs === State.lastStrongProgramMs;
    const oldFrame = S.shadowMode && !sameHistory ? scoreFrame(ccText, env, baseline, t) : undefined;

    // Clear stale window on break cue to prevent lingering program phrases
    if (signals.some(s => s.source === 'breakCue')) {
      State.captionWindow = [];
    }

    // Decide mute state
    // Keep the release delay out of the detector's lock, votes and next decision.
    const seed = gapSeed(env,signals,t);
    const base = decide(confidence, signals, fresh, newLine, unavailable);
    const record = modeRecord(base,confidence,S.confidenceThreshold,State,0,t);
    // A short mute can start before the first scheduled channel refresh.
    // Resolve the player label now so the click does not discover it too late.
    refreshChannel(channel === 'Unknown' && base.shouldMute && !State.autoMuted);
    const hold15 = breakHold('hold15',record,signals,newLine,t);
    // Select live audio before optional shadow sampling. The live decision must
    // work offline, with shadows disabled and if a diagnostic ever fails.
    const conservative = liveMode !== 'hold15' ?
      candidateDecision(1,confidence,signals,fresh,newLine,unavailable,allMild,t) : null;
    const guarded = usesGuarded();
    const primary = channel==='TNT' && conservative ? conservative.row : hold15;
    let start = primary;
    if (liveMode==='breakStart' || guarded || S.shadowMode) {
      try { start = breakStart(primary,ccText,signals,fresh,unavailable,t); }
      catch (error) { opening = null; log('Break Start skipped',error); }
    }
    let guardedResult, sportsRow;
    if (guarded) {
      const elapsed = t-guardedState.at;
      try { sportsRow = sportsSample(t,guardedState.at!=null && elapsed>=0 && elapsed<=2500); }
      catch (error) { sports = null; log('Sports cues unavailable',error); }
      guardedState.lastCaptionLossEndMs = State.lastCaptionLossEndMs;
      guardedResult = guardedDecision(guardedState,conservative.row.score,liveThreshold(),
        signals,fresh,newLine,unavailable,playByPlay.test(ccText),sportsRow?.score || 0,
        opening?.playerMarker, start.reason==='START_REPEAT' ? opening.until-t : 0,t,channel==='TNT');
    }
    const guardedMute = guardedResult?.row.mute;
    if (liveMode==='hybrid') guardedResult = hybridDecision(guardedResult,video,captionWindow,t,signals,fresh,env);
    const production = guarded ? guardedResult.row : liveMode==='breakStart' ? start : primary;
    State.currentConfidence = production.score;
    State.autoMuted = production.mute;
    if (guarded) State.phase = guardedResult.choice.phase;
    else if (production!==primary) State.phase = 'commercial';
    else if (conservative) State.phase = conservative.choice.phase;
    else if (production.mute && !base.shouldMute) State.phase = 'suspected return';
    const automatic = guarded ? guardedResult.choice : production!==primary ? {shouldMute:true,reason:production.reason,phase:State.phase} :
      conservative?.choice || (production === record ? base :
      {shouldMute:production.mute, reason:production.reason, phase:State.phase});
    let sample;
    try {
      sample = shadowSample(ccText, signals, confidence, fresh, newLine, unavailable, base, domAdShowing, allMild, oldFrame, hold15, t, env, seed, conservative?.row, start, guardedResult?.row, sportsRow);
    } catch (error) { log('Shadow sample skipped',error); }
    passiveBoundaryCheck(production.score, automatic, signals);
    if (fresh && automatic.reason === 'PROGRAM_CONFIRMED') State.correctionMuteUntil=0;
    const reason = State.manualMuteActive ? 'MANUAL_MUTE' : !State.enabled ? 'DISABLED' :
      t < State.manualOverrideUntil ? 'MANUAL_OVERRIDE' :
      t < State.correctionMuteUntil ? 'FLAG_MUTE' : null;
    const decision = reason ? {shouldMute: State.manualMuteActive || reason === 'FLAG_MUTE', reason, virtualReason: automatic.reason} : automatic;
    try { captureReplay(sample,ccText,fresh,newLine,env,allMild,decision,guardedMute); }
    catch (error) { endReplay(); log('Replay frame skipped',error); }

    // Store last signals for feedback system
    State.lastSignals = signals;

    // Apply mute
    setMuted(video, decision.shouldMute, {
      reason: decision.reason,
      match: signals.find(s => s.match)?.match || null,
      ccSnippet: truncate(ccText),
      noCcMs,
      confidence:production.score,
      signals,
    }, sample);

    // Tuning session snapshot collection
    if (State.tuningActive) {
      const elapsed = t - State.tuningStartMs;
      const lastSnap = State.tuningSnapshots[State.tuningSnapshots.length - 1];
      if (!lastSnap || lastSnap.autoMuted !== State.autoMuted || elapsed - lastSnap.elapsed >= 5000) {
        State.tuningSnapshots.push({
          elapsed, ts: nowStr(), liveMode, confidence:production.score, muted: decision.shouldMute, autoMuted: State.autoMuted, phase: State.phase,
          reason: decision.reason, autoReason: automatic.reason, manualHold: State.manualMuteActive,
          signals: signals.map(s => ({source:s.source, weight:s.weight, match:s.match})),
          caption: truncate(ccText, 200),
          adLock: t < liveDetector().adLockUntil,
        });
      }
    }

    // Passive log snapshot collection
    if (S.passiveLogging && (t - State.passiveLastSnapshotMs >= S.passiveLogIntervalMs)) {
      State.passiveLastSnapshotMs = t;
      passiveSnapshot(production.score, decision, signals, ccText);
      schedulePassiveFlush();
    }
  }

  function tick(){
    if (NS._lastUrl !== location.href) NS.onRouteChange();
    if (State.tuningActive && Date.now() >= State.tuningEndMs) endTuningSession();
    const {video,captionWindow}=detectNodes();
    bindPlayer(video, captionWindow);
    if (!video) {
      markPlayerReset('player');
      previous = null;
      if (holds.hold15.last !== null) resetHolds();
      updateHUDText('Waiting for player…',0,[],false);
      return;
    }
    if (State.manualMuteActive) holdManualMute(video);
    else reconcileAudio();
    if (video.paused || video.seeking || video.readyState < 2) {
      endReplay();
      if (video.paused && !(muteRun?.reset === 'player' && video.readyState < 2)) blockCutout('paused');
      else markPlayerReset(video.seeking ? 'seek' : 'buffer');
      previous = null;
      if (holds.hold15.last !== null) resetHolds();
      State.lastCcSeenMs = State.noCcConsec = 0;
      State.lastChange = Date.now();
      setMuted(video, State.manualMuteActive || (State.enabled && State.autoMuted && Date.now() >= State.manualOverrideUntil),
        {reason:'WAITING', ccSnippet:'', signals:[]});
      return;
    }

    // Detect fresh boot or tab wake-up — suppress captionLoss to prevent chatter
    const _now = Date.now();
    if (State.lastTickMs === 0 || (_now - State.lastTickMs) > 30000) {
      State.bootGraceUntil = _now + 15000;
      State.lastCcSeenMs = State.noCcConsec = 0;
      if (State.lastTickMs > 0) log('Tab wake detected — captionLoss suppressed for 15s');
    }
    State.lastTickMs = _now;

    let ccText='',captionsExist=false,captionsBottomed=false;
    if(captionWindow){
      captionWindow.classList.toggle('yttp-hidden-cc', S.hideCaptions);

      ccText=(captionWindow.textContent||'').trim();
      captionsExist=ccText.length>0;
      const b=captionWindow.style && captionWindow.style.bottom;
      captionsBottomed=!!(b && b!=='auto' && b!=='');
    }

    const fresh = !!ccText && ccText !== State.lastCaptionLine;
    const newLine = fresh && (!State.lastCaptionLine || !ccText.startsWith(State.lastCaptionLine));
    if (fresh) {
      State.lastChange = _now;
      if (!newLine) State.captionWindow.pop();
      State.lastCaptionLine=ccText;
      pushCaption(ccText);
      // Sliding caption window
      State.captionWindow.push(ccText);
      if(State.captionWindow.length > S.captionWindowSize) State.captionWindow.shift();
      // Compute capsRatio for case shift detection — push AFTER evaluate()
      // so the current line doesn't contaminate its own history check.
      // Only push on substantial text changes — CNBC builds captions char by char,
      // which floods the buffer and makes case transitions invisible.
      const _prevCapsText = State._lastCapsText || '';
      const _capsSubstantial = !_prevCapsText || ccText.length < _prevCapsText.length * 0.7
        || !ccText.startsWith(_prevCapsText.slice(0, Math.min(20, _prevCapsText.length)));
      if (_capsSubstantial) State._pendingCapsRatio = TextAnalyzer.analyze(ccText).capsRatio;
    }

    evaluate(video,ccText,captionsExist,captionsBottomed,fresh,newLine,captionWindow);

    // Push capsRatio after evaluate so caseShift compares current vs prior history
    if (State._pendingCapsRatio !== undefined) {
      State.recentCapsRatios.push(State._pendingCapsRatio);
      if (State.recentCapsRatios.length > 12) State.recentCapsRatios.shift();
      State._lastCapsText = State.lastCaptionLine;
      delete State._pendingCapsRatio;
    }
  }

  function startLoop(){
    if(NS.intervalId)clearInterval(NS.intervalId);
    NS.intervalId=setInterval(tick,S.intervalMs);
    log('Loop started. INTERVAL_MS:',S.intervalMs,'URL:',location.href);
    ensureHUD();
    ensureSettingsButton();
    if(S.showHUD){hudFadeTo(true);updateHUDText('Initializing…',0,[],false);}
    else {hudFadeTo(false);}
    ensureControlButtons();
    refreshControls();
  }

  /* ---------- OBSERVERS ---------- */

  function watchRouteChanges() {
    function onRouteChange() {
      if (NS._lastUrl === location.href) return;
      endPrediction('watchChanged');
      const watchKey = url => url.pathname + '?' + (url.searchParams.get('v') || '');
      if (NS._lastUrl && watchKey(new URL(NS._lastUrl)) !== watchKey(new URL(location.href))) {
        unblockAt = Date.now()+5000;
        blockedChannel = channelOverride ? '' : channel;
        lastTnt = null;
        channelOverride = '';
        setChannel('Unknown');
        nextChannelCheck = 0;
      }
      NS._lastUrl = location.href;
      log('Route change →', NS._lastUrl);
      if (!State.manualMuteActive) bindPlayer(null, null);
      else State.videoRef?.removeEventListener('volumechange', onVolumeChange);
      _cacheValidUntil = 0;
      State.reset(true);
      resetShadow();
      if (State.manualMuteActive) bindPlayer(detectNodes().video, null);
      if (NS.hudTimer) { clearTimeout(NS.hudTimer); NS.hudTimer = null; }
      if (NS.hudAnimTimer) { clearTimeout(NS.hudAnimTimer); NS.hudAnimTimer = null; }
      startLoop();
    }
    NS.onRouteChange = onRouteChange;
    const origPush = history.pushState;
    history.pushState = function() { origPush.apply(this, arguments); onRouteChange(); };
    const origReplace = history.replaceState;
    history.replaceState = function() { origReplace.apply(this, arguments); onRouteChange(); };
    window.addEventListener('popstate', onRouteChange);
  }
  watchRouteChanges();

  /* ---------- FEEDBACK CONTROLS ---------- */
  function feedbackMuted() {
    // Manual holds and paused automation must never be released by a correction.
    return State.manualMuteActive || !State.enabled ? State.autoMuted : State.lastMuteState === true;
  }

  function updateFeedbackButtons() {
    if (!NS.flagBtn) return;
    updateCutoutButton();
    const muted = feedbackMuted();
    const protectedAudio = State.manualMuteActive || !State.enabled ||
      (State.videoRef?.muted && !audio);
    const label = protectedAudio ? (muted ? 'Mark show' : 'Mark ad') :
      (muted ? 'Unmute show' : 'Mute ad');
    if (NS.flagBtn.textContent !== label) {
      NS.flagBtn.textContent = label;
      NS.flagBtn.style.background = muted ? '#147456' : '#b33632';
      NS.flagBtn.title = protectedAudio ? 'Correct detection and keep your audio setting' :
        'Correct detection and change playback (Ctrl+Shift+F)';
      const menu = NS.panelEl?.querySelector('#flagState span');
      if (menu) menu.textContent = label;
    }
    const hint = State.autoMuted ? 'Flag a show mistaken for an ad' : 'Flag a missed ad';
    if (NS.softFlagBtn.title !== hint) NS.softFlagBtn.title = hint;
  }

  function updateCutoutButton() {
    const now = Date.now();
    if (!cutoutAvailable(now)) recentCutout = null;
    if (!NS.cutoutBtn) return;
    const ready = !!recentCutout;
    const hidden = !ready && !State.tuningActive && now >= activeUntil;
    const menu = NS.cutoutMenu;
    if (NS.cutoutBtn.hidden !== hidden) NS.cutoutBtn.hidden = hidden;
    const display = hidden ? 'none' : 'flex';
    if (menu && menu.style.display !== display) menu.style.display = display;
    let label = 'Missed cutout';
    let title = !S.shadowMode ? 'Enable shadow mode in Tuning to flag a missed cutout.' :
      'Available for 60 seconds after an unreported automatic mute ends.';
    if (ready) {
      const seconds = recentCutout.durationMs < 100 ? '<0.1' : (recentCutout.durationMs/1000).toFixed(1);
      label += ' · '+seconds+'s';
      title = 'Flag the end of the mute that finished '+Math.floor((now-recentCutout.endedAt)/1000)+
        's ago as show audio. Playback stays unchanged.';
    }
    for (const btn of [NS.cutoutBtn, menu]) {
      if (!btn) continue;
      if (!btn.title || btn.disabled !== !ready) {
        btn.disabled = !ready;
        btn.style.background = ready ? '#ff982f' : '#4b4d50';
        btn.style.color = ready ? '#241506' : '#e1e2e4';
        btn.style.cursor = ready ? 'pointer' : 'not-allowed';
      }
      const text = btn === menu ? btn.firstElementChild : btn;
      if (text.textContent !== label) text.textContent = label;
      if (btn.title !== title) btn.title = title;
    }
  }

  function flagMissedCutout() {
    refreshChannel(true);
    updateCutoutButton();
    const video = State.videoRef;
    const at = Date.now();
    if (!recentCutout || at-recentCutout.endedAt > cutoutWindowMs || !video?.isConnected ||
        video.paused || video.seeking || video.readyState < 2 || NS._lastUrl !== location.href) {
      recentCutout = null;
      updateCutoutButton();
      confirmFeedback('No recent automatic mute to flag');
      return;
    }
    // The origin is local button state. Keep the existing snapshot format.
    const {playerReturn,openingMatch,...snapshot} = recentCutout;
    if (openingMatch) {
      openings = openings.filter(o=>o!==openingMatch);
      kvSet(openingKey,openings);
    }
    snapshot.at = at;
    recentCutout = null;
    setReview(true);
    // No correction, fingerprint training or new detector evidence from the current scene.
    recordSnapshot(snapshot);
    const entry = {
      snapshot:{...snapshot,channel}, timestamp:new Date(at).toISOString(),
      action:'FALSE_POSITIVE', wasMuted:true, softFlag:true,
      confidence:snapshot.modes.production.score,
      signals:snapshot.signals.map(([source,weight])=>({source,weight}))
    };
    _feedbackLog.push(entry);
    if (State.tuningActive) State.tuningFlags.push(entry);
    if (S.passiveLogging) {
      passiveEvent('flag',{type:'false_positive',softFlag:true,endedAt:snapshot.endedAt,
        durationMs:snapshot.durationMs,conf:entry.confidence,muted:true});
      schedulePassiveFlush();
    }
    kvSet(FEEDBACK_KEY, _feedbackLog);
    showFlagSnapshots();
    confirmFeedback('Cutout flagged · playback unchanged');
  }

  function confirmFeedback(message) {
    clearTimeout(NS.feedbackTimer);
    NS.feedbackNote.textContent = message;
    NS.feedbackNote.style.display = 'block';
    NS.feedbackTimer = setTimeout(()=>{ NS.feedbackNote.style.display='none'; },1400);
  }

  function ensureControlButtons(){
    if(NS.btnContainer)return;

    // Create outer container (column layout for two rows)
    const container=document.createElement('div');
    container.style.cssText=[
      'position:fixed','left:12px','top:12px','z-index:2147483647',
      'display:flex','flex-direction:column','gap:8px','pointer-events:none'
    ].join(';');
    NS.btnContainer=container;
    document.documentElement.appendChild(container);

    // Row 1: main buttons
    const row1=document.createElement('div');
    row1.style.cssText='display:flex;flex-wrap:wrap;gap:8px;max-width:calc(100vw - 200px)';
    container.appendChild(row1);

    // Row 2: tuning-only buttons (hidden by default)
    const row2=document.createElement('div');
    row2.style.cssText='display:none;flex-direction:row;gap:8px';
    container.appendChild(row2);
    NS.tuningRow=row2;

    // Common button style
    const btnStyle=[
      'background:#1f6feb','color:#fff','border:none','border-radius:8px',
      'padding:8px 10px','font:12px/1.3 system-ui,sans-serif',
      'box-shadow:0 6px 18px rgba(0,0,0,.3)','cursor:pointer','pointer-events:auto',
      'min-width:76px','text-align:center'
    ].join(';');

    function button(row,label,handler) {
      const btn=document.createElement('button');
      btn.type='button';
      btn.textContent=label;
      btn.style.cssText=btnStyle+';background:#29313e;font-weight:600';
      btn.addEventListener('click',handler);
      row.appendChild(btn);
      return btn;
    }
    NS.flagBtn=button(row1,'',flagIncorrectState);
    NS.flagBtn.style.minWidth='110px';
    NS.softFlagBtn=button(row1,'Flag only',flagTuningOnly);
    NS.reviewBtn=button(row1,'',()=>setReview(Date.now() >= activeUntil));
    NS.reviewBtn.style.cssText+=';font-variant-numeric:tabular-nums;min-width:112px';
    NS.cutoutBtn=button(row1,'Missed cutout',flagMissedCutout);
    NS.cutoutBtn.style.minWidth='155px';
    NS.channelBtn=button(row1,'Use TNT',()=>chooseChannel(channelOverride==='TNT' ? '' : 'TNT'));
    NS.channelBtn.hidden=true;
    setInterval(updateReview,1000);
    NS.tuningBtn=button(row2,'Stop recording',stopTuningSession);
    NS.feedbackNote=document.createElement('div');
    NS.feedbackNote.setAttribute('role','status');
    NS.feedbackNote.style.cssText='display:none;align-self:flex-start;background:#131922ed;color:white;border-radius:6px;padding:5px 8px;font:12px system-ui';
    container.appendChild(NS.feedbackNote);
    updateFeedbackButtons();

    // Add 1 Minute button (row 2, visible only during tuning)
    const addMinBtn=document.createElement('button');
    addMinBtn.textContent='+1 Min';
    addMinBtn.style.cssText=btnStyle.replace('#1f6feb','#6e40c9');
    addMinBtn.addEventListener('click',addTuningMinute);
    row2.appendChild(addMinBtn);
    NS.addMinBtn=addMinBtn;
  }

  function flagIncorrectState(){
    const {captionWindow,video}=detectNodes();
    const cc=(captionWindow?.textContent||'').trim();
    if (!video) return;
    const wasMuted=feedbackMuted();
    const snapshot = shadowFlag(cc,wasMuted);

    const entry = {
      snapshot,
      timestamp: new Date().toISOString(),
      action: wasMuted ? 'FALSE_POSITIVE' : 'FALSE_NEGATIVE',
      correctedCaption: cc.length >= 32 && cc.length <= 200 ? cc.toLowerCase().replace(/\s+/g,' ') : null,
      wasMuted,
      captionText: truncate(cc, 200),
      lastNLines: [...State.captionWindow],
      confidence: State.currentConfidence,
      signals: (State.lastSignals || []).map(s => ({
        source: s.source, weight: s.weight, match: s.match
      })),
      adLockActive: Date.now() < liveDetector().adLockUntil,
      url: location.href,
      programQuorum: liveDetector().programQuorumCount,
    };

    _feedbackLog.push(entry);
    if (State.tuningActive) State.tuningFlags.push(entry);
    if (S.passiveLogging) {
      passiveEvent('flag', {
        type: entry.action === 'FALSE_POSITIVE' ? 'false_positive' : 'false_negative',
        conf: entry.confidence,
        muted: wasMuted,
        signals: entry.signals.map(s => ({ s: s.source, w: s.weight, m: s.match || undefined })),
        caption: entry.captionText,
        adLock: entry.adLockActive,
        quorum: entry.programQuorum,
      });
      schedulePassiveFlush();
    }
    kvSet(FEEDBACK_KEY, _feedbackLog);
    showFlagSnapshots();

    pushEventLog('FLAG_INCORRECT_STATE',{
      reason:entry.action,
      ccSnippet:entry.captionText,
      url:entry.url,
      noCcMs:Date.now()-State.lastCcSeenMs,
      lock:Math.max(0,liveDetector().adLockUntil-Date.now()),
      pv:liveDetector().programVotes,
      quorum:liveDetector().programQuorumCount
    });

    if(video){
      resetHolds();
      clearGuardCues(guardedState);
      hybrid = null;
      guardedState.explicitUntil = 0;
      State.autoMuted = !wasMuted;
      if(wasMuted){
        State.correctionMuteUntil=0;
        for (const detector of [State,...candidates,baseline,guardedState]) {
          detector.baseMuted = false;
          detector.adLockUntil = detector.graceUntil = detector.returnVote = 0;
          detector.programQuorumCount = S.programQuorumLines;
        }
        State.manualOverrideUntil=Date.now()+S.manualOverrideMs;
        setMuted(video,false,{reason:'FLAG_UNMUTE',match:null,ccSnippet:truncate(cc),noCcMs:Date.now()-State.lastCcSeenMs,confidence:State.currentConfidence,signals:[]});
      }else{
        State.correctionMuteUntil=Date.now()+S.manualOverrideMs;
        State.manualOverrideUntil=0;
        const now = Date.now();
        for (const detector of [State,...candidates,guardedState]) {
          detector.adLockUntil = now + Math.max(90000,S.minAdLockMs);
          detector.graceUntil = detector.adLockUntil + 15000;
          detector.baseMuted = true;
          detector.programVotes = detector.programQuorumCount = detector.returnVote = 0;
        }
        baseline.baseMuted = true;
        if (liveMode==='hybrid') guardedState.explicitUntil = guardedState.adLockUntil;
        baseline.adLockUntil = now + S.minAdLockMs;
        baseline.programVotes = baseline.programQuorumCount = 0;

        setMuted(video,true,{reason:'FLAG_MUTE',match:null,ccSnippet:truncate(cc),noCcMs:Date.now()-State.lastCcSeenMs,confidence:State.currentConfidence,signals:[]});
      }
    }

    confirmFeedback(wasMuted ? 'Show correction saved' : 'Ad correction saved');
    log('Feedback logged:', entry.action, 'confidence:', entry.confidence, 'signals:', entry.signals.length);
  }

  function flagTuningOnly() {
    const {captionWindow,video}=detectNodes();
    if (!video) return;
    const cc=(captionWindow?.textContent||'').trim();
    const wasMuted=State.autoMuted;
    const snapshot = shadowFlag(cc,wasMuted,true);

    const entry = {
      snapshot,
      timestamp: new Date().toISOString(),
      action: wasMuted ? 'FALSE_POSITIVE' : 'FALSE_NEGATIVE',
      softFlag: true,
      wasMuted,
      captionText: truncate(cc, 200),
      lastNLines: [...State.captionWindow],
      confidence: State.currentConfidence,
      signals: (State.lastSignals || []).map(s => ({
        source: s.source, weight: s.weight, match: s.match
      })),
      adLockActive: Date.now() < liveDetector().adLockUntil,
      url: location.href,
      programQuorum: liveDetector().programQuorumCount,
    };

    _feedbackLog.push(entry);
    if (State.tuningActive) State.tuningFlags.push(entry);
    if (S.passiveLogging) {
      passiveEvent('flag', {
        type: entry.action === 'FALSE_POSITIVE' ? 'false_positive' : 'false_negative',
        softFlag: true,
        conf: entry.confidence,
        muted: wasMuted,
        signals: entry.signals.map(s => ({ s: s.source, w: s.weight, m: s.match || undefined })),
        caption: entry.captionText,
        adLock: entry.adLockActive,
        quorum: entry.programQuorum,
      });
      schedulePassiveFlush();
    }
    kvSet(FEEDBACK_KEY, _feedbackLog);
    showFlagSnapshots();
    log('Soft flag logged:', entry.action, 'confidence:', entry.confidence, '(no state change)');

    confirmFeedback(wasMuted ? 'Flagged a show muted by mistake' : 'Flagged a missed ad');
  }

  function addTuningMinute() {
    if (!State.tuningActive) return;
    State.tuningEndMs += 60000;
    log('Tuning session extended +1 min (ends at ' + new Date(State.tuningEndMs).toLocaleTimeString() + ')');
    if (NS.addMinBtn) {
      NS.addMinBtn.textContent = '+1 min added!';
      setTimeout(() => { if (NS.addMinBtn) NS.addMinBtn.textContent = '+1 Min'; }, 800);
    }
  }

  /* ---------- TUNING SESSION ---------- */
  function startTuningSession() {
    if (document.getElementById('yttp-tuning-dl')) return;
    setReview(true);
    State.tuningActive = true;
    refreshControls();
    State.tuningStartMs = Date.now();
    State.tuningEndMs = Date.now() + S.tuningDurationMs;
    State.tuningSnapshots = [];
    State.tuningFlags = [];
    State.tuningCaptions = [];
    log('Tuning session started (' + (S.tuningDurationMs / 60000) + ' min)');
    if (NS.tuningBtn) {
      NS.tuningBtn.textContent = 'Stop recording';
      NS.tuningBtn.style.background = '#e5534b';
    }
    if (NS.tuningRow) NS.tuningRow.style.display = 'flex';
  }

  function stopTuningSession() {
    if (!State.tuningActive) return;
    State.tuningActive = false;
    State.tuningStopped = Date.now();
    refreshControls();
    log('Tuning session ended');
    if (NS.tuningRow) NS.tuningRow.style.display = 'none';
    showTuningDialog();
  }

  function endTuningSession() { stopTuningSession(); }

  function showTuningDialog() {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center';
    const dialog = document.createElement('div');
    dialog.style.cssText = 'background:#111;color:#fff;border:1px solid #333;border-radius:10px;padding:20px;max-width:480px;width:90vw;font:13px/1.5 system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.5)';
    const snaps = State.tuningSnapshots;
    const flags = State.tuningFlags;
    const mutedCount = snaps.filter(s => s.autoMuted).length;
    const mutePercent = snaps.length ? Math.round((mutedCount / snaps.length) * 100) : 0;
    const avgConf = snaps.length ? Math.round(snaps.reduce((a, s) => a + s.confidence, 0) / snaps.length) : 0;
    const durationSec = Math.round((Date.now() - State.tuningStartMs) / 1000);
    const fpCount = flags.filter(f => f.action === 'FALSE_POSITIVE').length;
    const fnCount = flags.filter(f => f.action === 'FALSE_NEGATIVE').length;
    const dlgBtn = 'background:#1f6feb;border:none;color:#fff;padding:8px 14px;border-radius:7px;cursor:pointer;font:13px system-ui,sans-serif';
    dialog.innerHTML = _html(
      '<div style="font-weight:700;font-size:16px;margin-bottom:12px;">Tuning Session Complete</div>' +
      '<div style="background:#0d1117;border-radius:8px;padding:10px;margin-bottom:14px;font-size:12px;line-height:1.8;">' +
        '<div>Duration: <b>' + Math.floor(durationSec / 60) + 'm ' + (durationSec % 60) + 's</b></div>' +
        '<div>Snapshots: <b>' + snaps.length + '</b> | Predicted ad: <b>' + mutePercent + '%</b> | Avg confidence: <b>' + avgConf + '</b></div>' +
        '<div>Flags: <b>' + flags.length + '</b> (FP: ' + fpCount + ', FN: ' + fnCount + ')</div>' +
      '</div>' +
      '<details style="margin-bottom:10px"><summary style="cursor:pointer">Optional feedback</summary><div>' +
        '<div style="font-weight:600;margin-bottom:6px;">Were there commercial breaks during this session?</div>' +
        '<label style="margin-right:12px;"><input type="radio" name="yttp-had-ads" value="yes"> Yes</label>' +
        '<label style="margin-right:12px;"><input type="radio" name="yttp-had-ads" value="no"> No</label>' +
        '<label><input type="radio" name="yttp-had-ads" value="unsure" checked> Unsure</label>' +
      '</div>' +
      '<div style="margin-bottom:10px;">' +
        '<div style="font-weight:600;margin-bottom:6px;">Where were most incorrect states?</div>' +
        '<label style="display:block;margin:3px 0;"><input type="radio" name="yttp-error-loc" value="show_muted"> Show muted as ad (false positives)</label>' +
        '<label style="display:block;margin:3px 0;"><input type="radio" name="yttp-error-loc" value="ad_not_muted"> Ads not muted (false negatives)</label>' +
        '<label style="display:block;margin:3px 0;"><input type="radio" name="yttp-error-loc" value="both"> Both</label>' +
        '<label style="display:block;margin:3px 0;"><input type="radio" name="yttp-error-loc" value="none" checked> None noticed / worked well</label>' +
      '</div>' +
      '<div style="margin-bottom:14px;">' +
        '<div style="font-weight:600;margin-bottom:6px;">Notes (optional)</div>' +
        '<textarea id="yttp-tuning-notes" rows="3" style="width:100%;box-sizing:border-box;background:#000;color:#fff;border:1px solid #333;border-radius:7px;padding:6px;font:12px system-ui,sans-serif;" placeholder="Any observations about what went wrong..."></textarea>' +
      '</div></details>' +
      '<div style="display:flex;gap:8px;">' +
        '<button id="yttp-tuning-dl" style="' + dlgBtn + '">Download Report</button>' +
        '<button id="yttp-tuning-close" style="' + dlgBtn + ';background:#444">Close</button>' +
      '</div>');
    overlay.appendChild(dialog);
    document.documentElement.appendChild(overlay);
    const dlBtn = dialog.querySelector('#yttp-tuning-dl');
    dlBtn.onclick = () => {
      const hadAds = (dialog.querySelector('input[name="yttp-had-ads"]:checked') || {}).value || 'unsure';
      const errorLoc = (dialog.querySelector('input[name="yttp-error-loc"]:checked') || {}).value || 'none';
      const notes = (dialog.querySelector('#yttp-tuning-notes') || {}).value || '';
      downloadTuningReport(hadAds, errorLoc, notes);
      dlBtn.textContent = 'Downloaded!';
      dlBtn.style.background = '#238636';
      setTimeout(() => overlay.remove(), 1500);
    };
    dialog.querySelector('#yttp-tuning-close').onclick = () => overlay.remove();
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  }

  function downloadTuningReport(hadAds, errorLoc, notes) {
    const captions = State.tuningCaptions;
    const snaps = State.tuningSnapshots;
    const flags = State.tuningFlags;
    const mutedCount = snaps.filter(s => s.autoMuted).length;
    const report = {
      version: '5.9.1',
      reportType: 'tuning_session',
      sessionId: 'tuning-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19),
      startTime: new Date(State.tuningStartMs).toISOString(),
      endTime: new Date(State.tuningStopped).toISOString(),
      durationMs: State.tuningStopped - State.tuningStartMs,
      url: location.href,
      settings: {
        confidenceThreshold: S.confidenceThreshold,
        minAdLockMs: S.minAdLockMs,
        muteOnNoCCDelayMs: S.muteOnNoCCDelayMs,
        programVotesNeeded: S.programVotesNeeded,
        programQuorumLines: S.programQuorumLines,
        captionWindowSize: S.captionWindowSize,
      },
      userFeedback: { hadCommercials: hadAds, incorrectStateLocation: errorLoc, notes },
      stats: {
        totalSnapshots: snaps.length,
        manualHoldSnapshots: snaps.filter(s => s.manualHold).length,
        mutedSnapshots: mutedCount,
        mutePercent: snaps.length ? Math.round((mutedCount / snaps.length) * 100) : 0,
        avgConfidence: snaps.length ? Math.round(snaps.reduce((a, s) => a + s.confidence, 0) / snaps.length) : 0,
        totalFlags: flags.length,
        falsePositives: flags.filter(f => f.action === 'FALSE_POSITIVE').length,
        falseNegatives: flags.filter(f => f.action === 'FALSE_NEGATIVE').length,
      },
      flags,
      snapshots: snaps,
      captions,
    };
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const name = 'yttp_tuning_' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
    downloadText(name, JSON.stringify(report, null, 2));
  }

  /* ---------- SETTINGS PANEL ---------- */
  function clampInt(v,min,max,fb){const n=Math.round(parseInt(v,10));return Number.isNaN(n)?fb:Math.min(max,Math.max(min,n));}

  const SETTING_FIELDS = [
    // General tab
    { id:'startMuted', tab:'general', type:'checkbox', label:'Start muted on page load (speaker resumes auto)' },
    { id:'hideCaptions', tab:'general', type:'checkbox', label:'Hide captions while detecting ads' },
    { id:'useTrueMute', tab:'general', type:'checkbox', label:'Mute ads completely (off uses 1% volume)' },
    { id:'tntConservative', tab:'general', type:'checkbox', label:'Use Conservative on TNT (+5 threshold, no 15s hold)' },
    { id:'cnbcHybrid', tab:'general', type:'checkbox', label:'CNBC Hybrid · faster returns with Guarded (off uses Guarded alone)' },
    { id:'guardedPlayback', tab:'general', type:'checkbox', label:'Guard against short mutes on CNBC and TNT' },
    { id:'tntBreakStart', tab:'general', type:'checkbox', label:'Add Break Start to Conservative on TNT' },
    { id:'shadowMode', tab:'actions', type:'checkbox', label:'Compare shadow decisions and learn fingerprints locally' },
    { id:'replayLogging', tab:'actions', type:'checkbox', label:'Send numeric signals and timing for offline backtesting when paired' },
    { id:'learnCorrections', tab:'actions', type:'checkbox', label:'Use exact caption matches from my corrections' },
    { id:'keepCaptions', tab:'actions', type:'checkbox', label:'Save caption history locally' },
    { id:'showTuningUI', tab:'actions', type:'checkbox', label:'Show correction and flag buttons over video' },
    { id:'passiveLogging', tab:'actions', type:'checkbox', label:'Record diagnostics and export every 15 minutes' },
    { id:'debug', tab:'actions', type:'checkbox', label:'Debug console' },
    // HUD tab
    { id: 'showHUD', tab: 'hud', type: 'checkbox', label: 'Show HUD always' },
    { id: 'hudAutoOnMute', tab: 'hud', type: 'checkbox', label: 'Auto HUD on mute' },
    { id: 'showConfidenceMeter', tab: 'hud', type: 'checkbox', label: 'Show confidence meter', section: 'Confidence Meter' },
    { id: 'showHudSlider', tab: 'hud', type: 'checkbox', label: 'Show threshold slider on HUD' },
    { id: 'confidenceMeterStyle', tab: 'hud', type: 'select', label: 'Meter style', options: [['bar','Bar'],['numeric','Numeric'],['both','Both']] },
    { id: 'confidenceThreshold', tab: 'hud', type: 'range', min: 0, max: 100, label: 'Mute confidence threshold' },
    { id: 'hudAutoDelayMs', tab: 'hud', type: 'number', min: 0, max: 60000, label: 'Auto delay (ms)', section: 'Animation' },
    { id: 'hudFadeMs', tab: 'hud', type: 'number', min: 0, max: 2000, label: 'Fade (ms)' },
    { id: 'hudSlidePx', tab: 'hud', type: 'number', min: 0, max: 50, label: 'Slide (px)' },
    // Timing tab
    { id: 'intervalMs', tab: 'timing', type: 'number', min: 50, max: 2000, label: 'Poll interval (ms)' },
    { id: 'muteOnNoCCDelayMs', tab: 'timing', type: 'number', min: 0, max: 5000, label: 'Mute on CC loss (ms)' },
    { id: 'noCcHitsToMute', tab: 'timing', type: 'number', min: 1, max: 6, label: 'No-CC hits to mute' },
    { id: 'unmuteDebounceMs', tab: 'timing', type: 'number', min: 0, max: 5000, label: 'Unmute debounce (ms)' },
    { id: 'minAdLockMs', tab: 'timing', type: 'number', min: 0, max: 120000, label: 'Ad lock (ms)', section: 'Ad Lock' },
    { id: 'programVotesNeeded', tab: 'timing', type: 'number', min: 1, max: 6, label: 'Program votes needed' },
    { id: 'programQuorumLines', tab: 'timing', type: 'number', min: 1, max: 10, label: 'Quorum lines' },
    { id: 'manualOverrideMs', tab: 'timing', type: 'number', min: 0, max: 60000, label: 'Manual override (ms)' },
    { id: 'captionWindowSize', tab: 'timing', type: 'number', min: 1, max: 20, label: 'Caption window size (lines)', section: 'Caption Window' },
    { id: 'volumeRampMs', tab: 'timing', type: 'number', min: 0, max: 5000, label: 'Volume ramp on unmute (ms)' },
    { id: 'tuningDurationMs', tab: 'timing', type: 'number', min: 60000, max: 600000, label: 'Tuning session (ms)', section: 'Tuning' },
    // Phrases tab
    { id: 'hardPhrases', tab: 'phrases', type: 'textarea', rows: 7, label: 'Hard Ad Phrases' },
    { id: 'brandTerms', tab: 'phrases', type: 'textarea', rows: 6, label: 'Brand Terms' },
    { id: 'adContext', tab: 'phrases', type: 'textarea', rows: 6, label: 'Ad Context' },
    { id: 'ctaTerms', tab: 'phrases', type: 'textarea', rows: 5, label: 'CTA Terms' },
    { id: 'offerTerms', tab: 'phrases', type: 'textarea', rows: 5, label: 'Offer Terms' },
    { id: 'allowPhrases', tab: 'phrases', type: 'textarea', rows: 6, label: 'Allow Phrases (program cues)' },
    { id: 'breakPhrases', tab: 'phrases', type: 'textarea', rows: 5, label: 'Break Phrases' },
    { id: 'anchorNames', tab: 'phrases', type: 'textarea', rows: 5, label: 'CNBC Anchor Names' },
    { id: 'segmentNames', tab: 'phrases', type: 'textarea', rows: 5, label: 'Segment Names' },
    { id: 'returnFromBreakPhrases', tab: 'phrases', type: 'textarea', rows: 5, label: 'Return-from-Break Phrases' },
  ];

  function populatePanel(panel, settings) {
    for (const f of SETTING_FIELDS) {
      const el = panel.querySelector('#' + f.id);
      if (!el) continue;
      const val = settings[f.id];
      if (f.type === 'checkbox') el.checked = !!val;
      else if (f.type === 'textarea') el.value = Array.isArray(val) ? val.join('\n') : (val || '');
      else el.value = val;
    }
    const thrVal = panel.querySelector('#confidenceThresholdValue');
    if (thrVal) thrVal.textContent = settings.confidenceThreshold + '%';
  }

  function readPanel(panel) {
    const out = {};
    for (const f of SETTING_FIELDS) {
      const el = panel.querySelector('#' + f.id);
      if (!el) continue;
      if (f.type === 'checkbox') out[f.id] = el.checked;
      else if (f.type === 'number' || f.type === 'range') out[f.id] = clampInt(el.value, f.min, f.max, DEFAULTS[f.id]);
      else if (f.type === 'textarea') {
        const lines = el.value.split('\n').map(s => s.trim()).filter(Boolean);
        out[f.id] = Array.isArray(DEFAULTS[f.id]) ? lines : el.value;
      }
      else out[f.id] = el.value;
    }
    return out;
  }

  function importSettings(raw) {
    if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw Error('Invalid settings');
    const next = {...DEFAULTS};
    for (const f of [...SETTING_FIELDS, {id:'captionLogLimit', min:200, max:50000}]) {
      if (!Object.hasOwn(raw, f.id)) continue;
      const value = raw[f.id];
      if (Array.isArray(DEFAULTS[f.id])) {
        if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) throw Error(f.id);
      } else if (typeof value !== typeof DEFAULTS[f.id] ||
        (f.options && !f.options.some(([key]) => key === value)) ||
        (typeof value === 'number' && (!Number.isInteger(value) || value < f.min || value > f.max))) {
        throw Error(f.id);
      }
      next[f.id] = value;
    }
    return next;
  }
  function buildPanel(){
    if(NS.panelEl)return NS.panelEl;
    const panel=document.createElement('div'); NS.panelEl=panel;
    panel.style.cssText='position:fixed;right:16px;top:16px;z-index:2147483647;width:560px;max-width:95vw;max-height:85vh;background:#111;color:#fff;border:1px solid #333;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.5);font:13px/1.4 system-ui,sans-serif;display:none;flex-direction:column';
    const btnS='background:#1f6feb;border:none;color:#fff;padding:6px 10px;border-radius:7px;cursor:pointer';
    const inputS='width:100%;box-sizing:border-box;background:#000;color:#fff;border:1px solid #333;border-radius:7px;padding:6px';
    const tabS='background:transparent;border:none;color:#888;padding:8px 12px;cursor:pointer;border-bottom:2px solid transparent;font:13px system-ui,sans-serif';
    const activeTabS='color:#fff;border-bottom-color:#1f6feb';
    const tabNames = ['general','hud','timing','phrases','actions'];

    // Build tab content from SETTING_FIELDS
    const tabContent = {};
    for (const tn of tabNames) tabContent[tn] = '';
    const openSection = {};  // track which tabs have an open section div
    for (const f of SETTING_FIELDS) {
      if (f.section) {
        // Close previous section if one is open for this tab
        if (openSection[f.tab]) tabContent[f.tab] += `</div>`;
        openSection[f.tab] = true;
        tabContent[f.tab] += `<div style="display:grid;gap:8px;border-top:1px solid #333;padding-top:8px;"><div style="font-weight:600;font-size:13px;">${f.section}</div>`;
      }
      if (f.type === 'checkbox') {
        tabContent[f.tab] += `<label><input type="checkbox" id="${f.id}"> ${f.label}</label>`;
      } else if (f.type === 'number') {
        tabContent[f.tab] += `<label>${f.label} <input id="${f.id}" type="number" min="${f.min}" max="${f.max}" style="${inputS}"></label>`;
      } else if (f.type === 'range') {
        tabContent[f.tab] += `<label>${f.label}<div style="display:flex;align-items:center;gap:8px;"><input id="${f.id}" type="range" min="${f.min}" max="${f.max}" style="flex:1;height:20px;"><span id="${f.id}Value" style="min-width:40px;text-align:right;"></span></div></label>`;
      } else if (f.type === 'select') {
        const opts = f.options.map(([v,l]) => `<option value="${v}">${l}</option>`).join('');
        tabContent[f.tab] += `<label>${f.label} <select id="${f.id}" style="${inputS}">${opts}</select></label>`;
      } else if (f.type === 'textarea') {
        tabContent[f.tab] += `<div><div style="margin:6px 0 4px;font-weight:600;">${f.label} (one per line)</div><textarea id="${f.id}" rows="${f.rows}" style="${inputS};font-family:ui-monospace,Menlo,Consolas,monospace;max-height:200px;resize:vertical;"></textarea></div>`;
      }
    }
    // Close any remaining open section divs
    for (const tn of tabNames) { if (openSection[tn]) tabContent[tn] += `</div>`; }

    // Actions tab (static)
    const kbdS='background:#222;border:1px solid #444;border-radius:4px;padding:1px 6px;font:11px ui-monospace,Menlo,Consolas,monospace;color:#aaa;white-space:nowrap';
    const menuBtn=(id,label,shortcut,bg)=>`<button id="${id}" style="${btnS}${bg?';background:'+bg:''};display:flex;justify-content:space-between;align-items:center;width:100%;"><span>${label}</span>${shortcut?'<kbd style="'+kbdS+'">'+shortcut+'</kbd>':''}</button>`;
    tabContent.general += menuBtn('toggleEnabled','Pause automation','Ctrl+M') +
      menuBtn('flagState','Correct detection','Ctrl+Shift+F','#444') +
      menuBtn('flagOnly','Flag only','Alt+Shift+F','#444') +
      menuBtn('missedCutout','Missed cutout','');
    tabContent.actions = `
      <div style="display:grid;gap:8px;">
        ${menuBtn('startTuning','Start diagnostic recording','Ctrl+Shift+T','#238636')}
        ${tabContent.actions}
      </div>
      <details><summary style="cursor:pointer" id="flagTitle">Recent flags · score / threshold</summary>
        <pre id="flagSnapshots" style="white-space:pre-wrap;line-height:1.6;overflow-wrap:anywhere"></pre>
      </details>
      <details><summary style="cursor:pointer" id="shadowTitle">Shadow results and overnight reports</summary>
        <label>Channel for this watch
          <select id="reportChannel"><option value="">Auto</option></select>
        </label>
        <pre id="shadowStats" style="white-space:pre-wrap;line-height:1.6"></pre>
        <div style="display:grid;gap:8px">
          ${menuBtn('pairServer','Pair or disconnect overnight reports','')}
          ${menuBtn('syncServer','Send summary now','')}
          ${menuBtn('forgetAds','Forget fingerprints','','#444')}
        </div>
      </details>
      <details><summary style="cursor:pointer">Logs and downloads</summary>
      <div style="display:grid;gap:8px;border-top:1px solid #333;padding-top:8px;">
        <div style="font-weight:600;font-size:13px;">Logs</div>
        ${menuBtn('dl','Download Captions','Ctrl+D')}
        ${menuBtn('dlFeedback','Download Feedback Log (JSON)','')}
        ${menuBtn('dlPassive','Download Passive Log (JSON)','')}
        ${menuBtn('clearlog','Clear Caption Log','','#8b0000')}
        ${menuBtn('clearFeedback','Clear Feedback Log','','#8b0000')}
        ${menuBtn('clearPassive','Clear Passive Log','','#8b0000')}
      </div>
      <div style="display:grid;gap:8px;border-top:1px solid #333;padding-top:8px;">
        <div style="font-weight:600;font-size:13px;">Caption Logging</div>
        <label>Caption log limit (lines) <input id="captionLogLimit" type="number" min="200" max="50000" style="${inputS}"></label>
      </div>
      </details><details><summary style="cursor:pointer">Import, export and reset</summary>
      <div style="display:grid;gap:8px;padding-top:8px;">
        ${menuBtn('export','Export Settings to File','')}
        <label style="${btnS};display:flex;justify-content:center;align-items:center;position:relative;overflow:hidden;">Import Settings<input id="import" type="file" accept="application/json" style="opacity:0;position:absolute;left:0;top:0;width:100%;height:100%;cursor:pointer;"></label>
        ${menuBtn('refreshDetection','Refresh Detection Settings','','#238636')}
        <div style="font-size:11px;color:#888;margin-top:-4px;">Resets phrases, timing, and thresholds to latest defaults. Keeps your UI preferences (HUD, hide CC, debug, etc.).</div>
        ${menuBtn('reset','Reset All to Defaults','','#444')}
        ${menuBtn('clearCache','Clear All Cache (Remove Stale Data)','','#8b0000')}
        <div style="font-size:11px;color:#888;margin-top:-4px;">Removes all stored data (settings, logs, feedback) including stale entries from old versions. Script will reload with fresh defaults.</div>
      </div></details>`;

    const tabBar = tabNames.map((tn,i) =>
      `<button class="yttp-tab" data-tab="${tn}" style="${tabS}${i===0?';'+activeTabS:''}">${tn==='actions'?'Tuning':tn==='hud'?'Display':tn[0].toUpperCase()+tn.slice(1)}</button>`
    ).join('');

    const tabPanels = tabNames.map((tn,i) =>
      `<div class="yttp-tab-content" data-tab="${tn}" style="padding:12px;display:${i===0?'grid':'none'};gap:12px;">${tabContent[tn]}</div>`
    ).join('');

    panel.innerHTML = _html(`
      <div style="display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #333;">
        <div style="font-weight:600;font-size:14px;">YTTV Auto-Mute v5.9.1 — Settings</div>
        <div style="margin-left:auto;display:flex;gap:8px;">
          <button id="yttp-save" style="${btnS}">Save & Apply</button>
          <button id="yttp-close" style="${btnS};background:#444">Close</button>
        </div>
      </div>
      <div style="display:flex;overflow-x:auto;border-bottom:1px solid #333;background:#0d1117;">${tabBar}</div>
      <div style="overflow:auto;flex:1;">${tabPanels}</div>`);
    document.documentElement.appendChild(panel);

    // Tab switching
    const tabs = panel.querySelectorAll('.yttp-tab');
    const tabContents = panel.querySelectorAll('.yttp-tab-content');
    tabs.forEach(tb => {
      tb.addEventListener('click', () => {
        const target = tb.getAttribute('data-tab');
        tabs.forEach(t => { t.style.color = t.getAttribute('data-tab') === target ? '#fff' : '#888'; t.style.borderBottomColor = t.getAttribute('data-tab') === target ? '#1f6feb' : 'transparent'; });
        tabContents.forEach(tc => { tc.style.display = tc.getAttribute('data-tab') === target ? 'grid' : 'none'; });
      });
    });

    // Populate fields
    populatePanel(panel, S);
    panel.querySelector('#captionLogLimit').value = S.captionLogLimit;

    // Range slider live update
    const thrSlider = panel.querySelector('#confidenceThreshold');
    if (thrSlider) thrSlider.addEventListener('input', (e) => {
      const v = panel.querySelector('#confidenceThresholdValue');
      if (v) v.textContent = e.target.value + '%';
    });

    panel.querySelector('#flagTitle').onclick = showFlagSnapshots;
    const picker = panel.querySelector('#reportChannel');
    for (const name of networks) picker.add(new Option(name,name));
    picker.value = channelOverride;
    picker.onchange = () => chooseChannel(picker.value);
    panel.querySelector('#shadowTitle').onclick = () => { refreshChannel(true); updateSummary(); };
    panel.querySelector('#pairServer').onclick = pairServer;
    panel.querySelector('#syncServer').onclick = () => pair ? syncShadow(true) : pairServer();
    panel.querySelector('#forgetAds').onclick = () => {
      if (!confirm('Forget all local commercial fingerprints?')) return;
      openings = [];
      kvSet(openingKey,[]);
      library.clear(); dirty = true; saveLibrary(); resetShadow(true); updateSummary();
    };
    // Action buttons
    panel.querySelector('#yttp-close').onclick = () => togglePanel();
    panel.querySelector('#toggleEnabled').onclick = toggleAutomation;
    panel.querySelector('#flagOnly').onclick = () => { flagTuningOnly(); togglePanel(); };
    NS.cutoutMenu = panel.querySelector('#missedCutout');
    NS.cutoutMenu.onclick = () => { flagMissedCutout(); togglePanel(); };
    panel.querySelector('#flagState').onclick = () => { flagIncorrectState(); togglePanel(); };
    panel.querySelector('#dl').onclick = downloadCaptionsNow;
    panel.querySelector('#clearlog').onclick = () => { window._captions_log = []; kvSet(CAPLOG_KEY, window._captions_log); alert('Caption log cleared.'); };
    panel.querySelector('#dlFeedback').onclick = () => downloadText('yttp_feedback.json', JSON.stringify(_feedbackLog, null, 2));
    panel.querySelector('#clearFeedback').onclick = () => { _feedbackLog = []; showFlagSnapshots(); kvSet(FEEDBACK_KEY, _feedbackLog); alert('Feedback log cleared.'); };
    panel.querySelector('#dlPassive').onclick = () => { if (State.passiveLog.length === 0) { alert('No passive log data.'); return; } passiveAutoSave(); };
    panel.querySelector('#clearPassive').onclick = () => { if (confirm('Clear passive log? This cannot be undone.')) { State.passiveLog = []; State.passiveSessionStart = Date.now(); State.passiveBoundaryState = 'program'; kvSet(PASSIVE_LOG_KEY, []); log('Passive log cleared'); alert('Passive log cleared.'); } };
    panel.querySelector('#export').onclick = () => {
      const url = 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(S, null, 2));
      const a = document.createElement('a'); a.href = url; a.download = 'yttp_settings.json'; a.click();
    };
    panel.querySelector('#import').onchange = (e) => {
      const f = e.target.files?.[0]; if (!f) return;
      const r = new FileReader();
      r.onload = () => { try { const next = importSettings(JSON.parse(r.result)); PhraseIndex.rebuild(next); S = next; saveSettings(S); applySettings(true); alert('Imported.'); NS.panelEl.remove(); NS.panelEl = null; togglePanel(); } catch { alert('Invalid file.'); } };
      r.readAsText(f);
    };
    panel.querySelector('#refreshDetection').onclick = () => {
      const USER_PREFS = ['startMuted','tntConservative','tntBreakStart','guardedPlayback','cnbcHybrid','shadowMode','replayLogging','learnCorrections','keepCaptions','useTrueMute','debug','showTuningUI','hideCaptions','showHUD','hudAutoOnMute','showConfidenceMeter','showHudSlider','confidenceMeterStyle','confidenceThreshold','hudAutoDelayMs','hudFadeMs','hudSlidePx','captionLogLimit','volumeRampMs','passiveLogging'];
      const preserved = {};
      USER_PREFS.forEach(k => { if (k in S) preserved[k] = S[k]; });
      S = { ...DEFAULTS, ...preserved };
      PhraseIndex.rebuild(S); saveSettings(S); applySettings(true);
      NS.panelEl.remove(); NS.panelEl = null; togglePanel();
      alert('Detection settings refreshed. Your UI preferences were kept.');
    };
    panel.querySelector('#reset').onclick = () => { if (!confirm('Reset to defaults?')) return; S = { ...DEFAULTS }; PhraseIndex.rebuild(S); saveSettings(S); applySettings(true); NS.panelEl.remove(); NS.panelEl = null; togglePanel(); };
    panel.querySelector('#clearCache').onclick = () => { if (!confirm('Clear ALL cached data? This removes settings, logs, feedback, and stale entries from old versions. The page will reload with fresh defaults.')) return; clearing = true; stopPassiveSaveTimer(); clearTimeout(_logFlushTimer);
      try { sessionStorage.removeItem(MUTE_PERSIST_KEY); sessionStorage.removeItem(manualKey); } catch {}
      const n = kvClearAll(); window._captions_log = []; _feedbackLog = []; log(`Cleared ${n} storage entries`); location.reload(); };
    const _tuneBtn = panel.querySelector('#startTuning');
    if (_tuneBtn) {
      const _tuneLbl = _tuneBtn.querySelector('span');
      if (State.tuningActive && _tuneLbl) { _tuneLbl.textContent = 'Stop recording'; _tuneBtn.style.background = '#e5534b'; }
      _tuneBtn.onclick = () => { if (State.tuningActive) stopTuningSession(); else { startTuningSession(); togglePanel(); } };
    }
    panel.querySelector('#yttp-save').onclick = () => {
      sealMetrics();
      Object.assign(S, readPanel(panel));
      S.captionLogLimit = clampInt(panel.querySelector('#captionLogLimit').value, 200, 50000, DEFAULTS.captionLogLimit);
      PhraseIndex.rebuild(S);
      saveSettings(S);
      applySettings(true);
      refreshControls();
      togglePanel();
    };
    return panel;
  }
  function refreshControls() {
    updateSummary();
    updateReview();
    updateFeedbackButtons();
    const action = NS.panelEl?.querySelector('#flagState span');
    if (action && NS.flagBtn) action.textContent = NS.flagBtn.textContent;
    const tune = NS.panelEl?.querySelector('#startTuning span');
    if (tune) tune.textContent = State.tuningActive ? 'Stop recording' : 'Start recording';
    const toggle = NS.panelEl?.querySelector('#toggleEnabled span');
    if (toggle) toggle.textContent = State.enabled ? 'Pause automation' : 'Resume automation';
  }
  function togglePanel(){
    if(!NS.panelEl)buildPanel();
    refreshControls();
    NS.panelEl.style.display=NS.panelEl.style.display==='none'?'flex':'none';
  }
  function toggleAutomation() {
    blockCutout('automationOff');
    State.enabled = !State.enabled;
    if (!State.enabled && !State.manualMuteActive) releaseAudio();
    refreshControls();
    tick();
  }
  function applySettings(restart=false) {
    if (NS.hudEl) NS.hudEl.style.transition=`opacity ${S.hudFadeMs|0}ms ease, transform ${S.hudFadeMs|0}ms ease`;
    if (restart) {
      if (!recordingReplay()) discardReplay();
      const priorMode = liveMode;
      setChannel(channel);
      resetShadow(true);
      startLoop();
      startPassiveSaveTimer();
      if (priorMode !== liveMode) tick();
    }
  }

  /* ---------- HOTKEYS ---------- */
  window.addEventListener('keydown',(e)=>{
    if(e.repeat || e.target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
    if(e.ctrlKey && e.key.toLowerCase()==='m' && !e.repeat){toggleAutomation();e.preventDefault();}
    if(e.ctrlKey && (e.key==='d'||e.key==='D')){downloadCaptionsNow();e.preventDefault();}
    if(e.ctrlKey && e.shiftKey && (e.key==='s'||e.key==='S')){togglePanel();e.preventDefault();}
    if(e.altKey && !e.ctrlKey && e.shiftKey && e.key.toLowerCase()==='f'){flagTuningOnly();e.preventDefault();}
    if(e.ctrlKey && e.shiftKey && (e.key==='f'||e.key==='F')){flagIncorrectState();e.preventDefault();}
    if(e.ctrlKey && e.shiftKey && (e.key==='t'||e.key==='T')){if(State.tuningActive)stopTuningSession();else startTuningSession();e.preventDefault();}
  },true);

  /* ---------- BOOT ---------- */
  applySettings(false);

  // Restore mute state across page reloads — prevents unmuted ads on restart
  const manualKey = 'yttv_manual_hold';
  State.manualMuteActive = S.startMuted;
  try { State.manualMuteActive ||= sessionStorage.getItem(manualKey) === '1'; } catch {}
  State.reset(false);
  syncManualHold();
  startLoop();

  // Passive logging session start
  if (S.passiveLogging) {
    const lastEntry = State.passiveLog[State.passiveLog.length - 1];
    const gap = lastEntry ? Date.now() - (lastEntry.t || 0) : Infinity;
    if (gap > 1800000) {
      State.passiveSessionStart = Date.now();
      State.passiveLog = [];
    }
    passiveEvent('session_start', { version: '5.9.1', url: location.href });
    schedulePassiveFlush();
  }
  startPassiveSaveTimer();
  tick();

  window.addEventListener('beforeunload', () => {
    if (clearing) return;
    try {
      if (State.enabled && (liveMode==='hybrid' ? State.autoMuted : liveDetector().baseMuted) && Date.now() >= State.manualOverrideUntil)
        sessionStorage.setItem(MUTE_PERSIST_KEY, JSON.stringify({url:location.href, t:Date.now()}));
      else sessionStorage.removeItem(MUTE_PERSIST_KEY);
    } catch {}
    if (_logDirty) { kvSet(CAPLOG_KEY, window._captions_log); _logDirty = false; }
    if (S.passiveLogging) {
      passiveEvent('session_end');
      kvSet(PASSIVE_LOG_KEY, State.passiveLog);
      kvSet(PASSIVE_META_KEY, { sessionStart: State.passiveSessionStart, version: '5.9.1' });
      passiveAutoSave();
    }
  });
  log('Booted v5.9.1',{signals:SignalCollector.signals.length,phraseCategories:Object.keys(PhraseIndex.lists).length,confidenceThreshold:S.confidenceThreshold,hideCaptions:S.hideCaptions,confidenceMeter:S.showConfidenceMeter,hudSlider:S.showHudSlider});

  // Pinned detector from 1b86f5297fc36b14e88926275d96fc09a1b9b369. No audio, timers, storage or network.
// YTTV Auto-Mute 4.5.2, passive decision path only.
function make452(Date){
  const DEFAULTS={
    useTrueMute:true,
    intervalMs:150,
    debug:true,

    // Review / tuning
    showTuningUI:true,

    // Caption visibility
    hideCaptions:true,

    // HUD
    showHUD:true,
    hudAutoOnMute:true,
    hudAutoDelayMs:1000,
    hudFadeMs:250,
    hudSlidePx:8,

    // Confidence Meter
    showConfidenceMeter:true,
    confidenceMeterStyle:'bar',  // 'bar', 'numeric', 'both'
    confidenceThreshold:65,      // Mute when confidence >= this value (0-100)
    showHudSlider:false,          // Show threshold slider on HUD (can disable to reduce HUD size)

    // Timing / CC loss
    muteOnNoCCDelayMs:2500,  // ms before muting on caption loss
    noCcHitsToMute:2,        // needs consecutive hits
    unmuteDebounceMs:350,    // reduced from 500 for faster unmute

    // Ad lock
    minAdLockMs:45000,       // 45s covers typical CNBC ad breaks

    // Program gating
    programVotesNeeded:2,
    programQuorumLines:3,    // reduced from 4 for faster unmute
    fastRecheckRAF:true,

    // Manual override window after FP flag (prevents immediate re-mute unless hard ad)
    manualOverrideMs:8000,

    captionWindowSize:5,     // Number of recent caption lines to keep
    volumeRampMs:3000,       // Volume ramp duration on unmute (0 = instant)
    tuningDurationMs:300000, // Tuning session length (5 min default)

    captionLogLimit:8000,

    // Passive logging
    passiveLogging:true,
    passiveLogIntervalMs:5000,
    passiveSaveIntervalMs:900000, // 15 min
    passiveLogCapacity:2500,

    // --- Phrase sets ---
    // Medicare / benefits: heavily weighted in hard/ad-context
    hardPhrases: [
      // classic Rx disclaimers
      "ask your doctor","talk to your doctor","call your doctor","side effects include",
      "do not take if you are allergic","risk of serious","use as directed","available by prescription",
      "eligible patients",
      // additional pharma disclaimers
      "tell your doctor about all the medicines you take","important safety information",
      "results may vary","individual results","injection site reactions","risk of thyroid tumors",
      // paid programming
      "paid programming","paid advertisement","the following is a paid","the preceding was a paid",

      // finance/offer
      "terms apply","limited time offer","0% apr","zero percent apr","get started today","apply today",
      "see store for details","not available in all states",
      "get your money right","policy for only","guaranteed buyback option","own your place in the future",

      // MEDICARE/BENEFITS — strong ad signals kept here
      "licensed agent","call the number","tty users","tty number","tty relay",
      "$0 premium","$0 copay","speak to a licensed agent","talk to a licensed agent",
      "before investing, carefully read","investment objectives, risks, charges","read the prospectus"
    ].join('\n'),

    brandTerms: [
      // Telecom
      "capital one","t-mobile","tmobile","verizon","at&t","comcast","comcast business","xfinity",
      // Insurance
      "liberty mutual","progressive","geico","state farm","allstate","nationwide","usaa","farmers","travelers",
      // Pharma
      "ozempic","mounjaro","trulicity","jardiance","humira","rinvoq","skyrizi",
      "dupixent","keytruda","eliquis","xarelto","otezla","cosentyx","entresto","farxiga","rybelsus","wegovy",
      // Medicare / health plan brands (moved from hardPhrases for context-aware scoring)
      "medicare","medicare advantage","part c","dual-eligible","special needs plan",
      "enrollment ends","annual election period","aep","open enrollment","enroll by",
      "humana","unitedhealthcare","anthem","aetna","cigna","centene","molina",
      "over-the-counter","otc","benefits card","allowance","prepaid card","supplemental benefits",
      "in-network","out-of-network","formulary","prescription drug coverage",
      // Financial (only brands that are primarily advertisers, not editorial subjects)
      "sofi","ally bank","chime",
      // Tech (only consumer product brands, not CNBC editorial staples)
      "iphone","samsung","google pixel",
      // Gold / precious metals
      "rosland capital","goldco","augusta precious metals","birch gold","noble gold",
      // Auto
      "toyota","ford","chevrolet","chevy","honda","hyundai","kia","nissan","bmw","mercedes","lexus",
      // Legal
      "if you or a loved one","class action","lawsuit","mesothelioma",
      // Other
      "aarp","whopper","subway","expedia","trivago","indeed","ziprecruiter",
      "invesco","coventry direct",
      "cdw","vrbo",
      "dexcom","fidelity trader",
      "shopify","e*trade","etrade",
      "godaddy","ameriprise","noom",
      "crowdstrike","servicenow","quo phone"
    ].join('\n'),

    adContext: [
      "sponsored by","brought to you by","presented by","paid for by","underwritten by",
      "offer ends","apply now","apply today","sign up","join now",
      "get started","start today","enroll","enrollment","speak to an agent","licensed agent",
      "call now","call today","call the number","free shipping","save today",
      "see details","member fdic","not fdic insured",
      "get a quote","free quote","quote today","quote now",
      "promo code","use code","discount code","limited supply","while supplies last",
      "satisfaction guaranteed","money-back guarantee","no obligation","risk-free",
      "available at","sold at","find it at","order yours","order now","shop now",
      "for more information","available now","now available","act now","don't wait",
      "official sponsor","proud sponsor","proud partner","as seen on",
      "prospectus","gps voice","rerouting",
      "life insurance","qualify"
    ].join('\n'),

    ctaTerms: ["apply","sign up","join now","call us","visit","learn more","enroll","enrollment","get started","download","claim","see details","speak to an agent","licensed agent"],
    offerTerms: ["policy for only","only $","per month","per mo","per year","limited time","guarantee","guaranteed","get a quote","$0 premium","$0 copay","allowance","benefits card","prepaid card","over-the-counter"],

    // Strong program cues — instant allow override (clear lock + unmute)
    allowPhrases: [
      "joining me now","joins us now","from washington","live in","live at",
      "earnings season","earnings beat","earnings miss","earnings surprise","reported earnings","earnings call",
      "guidance","conference call","analyst","beat estimates","raised guidance",
      "tariff","tariffs","supreme court","breaking news",
      "economic data","cpi data","cpi report","cpi number","consumer price","ppi data","ppi report","ppi number","producer price","jobs report","nonfarm payrolls",
      "market breadth","s&p","the nasdaq","nasdaq composite","nasdaq is","nasdaq was","the dow","dow jones","dow industrials","back to you","we're back","we are back","back with",
      "chief investment officer","portfolio manager","senior analyst","ceo","cfo","chair",
      "welcome to closing bell","overtime is back","welcome back",
      // CNBC show names
      "squawk box","squawk on the street","power lunch","fast money","mad money",
      "halftime report","money movers","last call","worldwide exchange","the exchange",
      "cnbc special report",
      // Welcome variants
      "welcome to squawk","welcome to power lunch","welcome to fast money",
      "welcome to the halftime report","welcome to mad money",
      // Conversational anchoring
      "let's get to","let's bring in","let's go to","i want to bring in",
      "thanks for being with us","thank you for joining us","good to have you",
      "appreciate your time","let's get a check on",
      // Market / macro terms
      "the ten-year","treasury yield","federal reserve","rate cut","rate hike","basis points",
      // Teaser / transition
      "take a look at this","straight ahead","still to come","coming up","up next on"
    ],

    // Explicit break cues — enter ad-lock quickly
    breakPhrases: [
      "back after this","we'll be right back","we will be right back",
      "stay with us","more after the break","right after this break",
      "the exchange is back after this",
      "don't go anywhere","stick around for","we'll stick around","after the break","when we come back",
      "we'll have more after this","quick break","take a quick break","much more ahead",
      "we'll be back in two minutes","we'll be back in just a moment"
    ],

    // CNBC anchor names — program signal
    anchorNames: [
      "sara eisen","scott wapner","jim cramer","carl quintanilla","david faber",
      "melissa lee","kelly evans","joe kernen","becky quick","andrew ross sorkin",
      "brian sullivan","tyler mathisen","rick santelli","steve liesman","mike santoli",
      "diana olick","robert frank","meg tirrell","dominic chu","leslie picker",
      "kate rooney","courtney reagan","deirdre bosa","julia boorstin","frank holland",
      "contessa brewer","seema mody","kristina partsinevelos","bertha coombs",
      "guy adami","karen finerman","tim seymour","dan nathan"
    ],

    // Named CNBC segments — program signal
    segmentNames: [
      "final trades","lightning round","stop trading","call of the day","stock draft",
      "investment committee","options action","cramer's game plan","cramer's lightning round",
      "off the charts","the bottom line","market zone","halftime overtime","unusual activity"
    ],

    // Return-from-break phrases — strong program signal
    returnFromBreakPhrases: [
      "and we are back","all right we are back","okay we are back",
      "welcome back everybody","welcome back to squawk","welcome back to closing bell",
      "welcome back to the halftime report","welcome back to power lunch",
      "welcome back to fast money","before the break we were","as we were discussing"
    ],
  };
const S={...DEFAULTS,debug:false}; const log=()=>{};
  const WEIGHT = Object.freeze({
    BASE: 50,
    HARD_PHRASE: 40,
    BREAK_CUE: 38,
    BRAND_DETECTED: 12,
    AD_CONTEXT: 10,
    CTA_DETECTED: 8,
    OFFER_DETECTED: 8,
    URL_PRESENT: 10,
    PHONE_PRESENT: 10,
    IMPERATIVE_VOICE: 8,
    SHORT_PUNCHY: 6,
    CAPS_HEAVY: 6,
    PUNCT_HEAVY: 4,
    PRICE_MENTION: 5,
    CAPTION_LOSS_MAX: 25,
    CAPTION_BOTTOMED: 10,
    PROGRAM_ALLOW: -45,
    RETURN_FROM_BREAK: -42,
    ANCHOR_NAME: -28,
    GUEST_INTRO: -22,
    SEGMENT_NAME: -18,
    CASE_SHIFT_AD: 28,
    CASE_SHIFT_PROGRAM: -28,
    SPEAKER_MARKER: -15,
    DOM_AD_SHOWING: 45,
    TESTIMONIAL_AD: 12,
    CONVERSATIONAL: -12,
    THIRD_PERSON: -8,
    LOCK_FLOOR: 65,
    QUORUM_REDUCTION_PER: 4,
  });
  const State = {
    enabled: true,
    videoRef: null,
    lastMuteState: null,
    lastCaptionLine: '',
    lastCcSeenMs: 0,
    lastProgramGoodMs: 0,
    lastStrongProgramMs: 0,
    rafScheduled: false,
    adLockUntil: 0,
    programVotes: 0,
    manualOverrideUntil: 0,
    noCcConsec: 0,
    bottomConsec: 0,
    programQuorumCount: 0,
    lastCaptionLossEndMs: 0,
    lastCaptionVisibility: null,
    currentConfidence: 0,
    manualMuteActive: false,
    lastTickMs: 0,
    bootGraceUntil: 0,
    captionReturnBoostUntil: 0,
    lastCaptionGapMs: 0,
    captionWindow: [],
    lastSignals: [],
    recentCapsRatios: [],  // last N capsRatios for case shift detection
    _lastCapsText: '',
    tuningActive: false,
    tuningStartMs: 0,
    tuningEndMs: 0,
    tuningSnapshots: [],
    tuningFlags: [],
    tuningLogStartIdx: 0,
    // Passive logging
    passiveLog: [],
    passiveSessionStart: 0,
    passiveLastSnapshotMs: 0,
    passiveSaveTimer: null,
    passiveBoundaryState: 'program', // 'program' or 'ad'
    passiveBoundaryLastChangeMs: 0,

    reset(full = false) {
      if (full) {
        this.lastMuteState = null;
        this.lastCaptionLine = '';
        this.videoRef = null;
      }
      this.lastCcSeenMs = Date.now();
      this.lastProgramGoodMs = 0;
      this.lastStrongProgramMs = 0;
      this.adLockUntil = 0;
      this.programVotes = 0;
      this.manualOverrideUntil = 0;
      this.noCcConsec = 0;
      this.bottomConsec = 0;
      this.programQuorumCount = 0;
      this.lastCaptionLossEndMs = 0;
      this.lastCaptionVisibility = null;
      this.currentConfidence = 0;
      this.captionWindow = [];
      this.recentCapsRatios = [];
      this._lastCapsText = '';
    }
  };

  const URL_RE=/\b[a-z0-9][a-z0-9-]{3,}(?:\.[a-z0-9-]+)*\.(?:com|org|net|edu|gov|io|co|us|biz|info|tv|me|app|dev)\b/i;
  const PHONE_RE=/\b(?:\d{3}[-\s.]?\d{3}[-\s.]?\d{4})\b/;

  /* ---------- PHRASE INDEX ---------- */
  const PhraseIndex = {
    _compiled: {},
    lists: {},

    rebuild(settings) {
      const norm = (val) => {
        const raw = Array.isArray(val) ? val.join('\n') : (val || '');
        return raw.split('\n').map(s => s.trim().toLowerCase()).filter(Boolean);
      };
      const compile = (phrases, wordBound) => {
        if (!phrases.length) return null;
        const escaped = phrases.map(p => {
          const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          // Only apply \b for short terms (<6 chars) — longer terms are specific enough
          // and CNBC captions concatenate words (e.g., "TOSHOPIFY") which breaks \b
          return (wordBound && p.length < 6) ? '\\b' + esc + '\\b' : esc;
        });
        return new RegExp('(' + escaped.join('|') + ')', 'i');
      };

      this.lists = {
        hard: norm(settings.hardPhrases),
        brand: norm(settings.brandTerms),
        adContext: norm(settings.adContext),
        cta: norm(settings.ctaTerms),
        offer: norm(settings.offerTerms),
        allow: norm(settings.allowPhrases),
        break_: norm(settings.breakPhrases),
        anchor: norm(settings.anchorNames || []),
        segment: norm(settings.segmentNames || []),
        returnBreak: norm(settings.returnFromBreakPhrases || []),
      };

      for (const [key, list] of Object.entries(this.lists)) {
        this._compiled[key] = compile(list, key === 'brand' || key === 'cta');
      }
    },

    match(category, text) {
      const re = this._compiled[category];
      if (!re) return null;
      const m = text.match(re);
      return m ? m[1] : null;
    },

  };
  PhraseIndex.rebuild(S);

  /* ---------- TEXT ANALYZER CONSTANTS ---------- */
  const _PRONOUNS = new Set(['you', 'your', "you're", 'yourself']);
  const _IMPERATIVES = new Set(['get', 'call', 'ask', 'switch', 'start', 'save', 'protect', 'discover', 'order', 'apply', 'enroll', 'join', 'claim']);
  const _THIRD_PERSON = new Set(['they', 'their', 'them', 'analysts', 'investors']);
  const _ANALYTICAL = new Set(['reported', 'expects', 'estimates', 'revenue', 'growth', 'decline', 'forecast', 'quarter', 'consensus', 'guidance',
    'earnings', 'economy', 'inflation', 'equities', 'market', 'stocks', 'rates', 'yields', 'fiscal', 'tariffs', 'monetary', 'cyclical', 'sector']);

  /* ---------- TEXT ANALYZER ---------- */
  const TextAnalyzer = {
    analyze(text) {
      if (!text) return { capsRatio: 0, punctDensity: 0, shortText: false, priceCount: 0, wordCount: 0 };
      let upper = 0, letter = 0, punct = 0, wordCount = 0, inWord = false;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c >= 65 && c <= 90) { upper++; letter++; }
        else if (c >= 97 && c <= 122) { letter++; }
        else if (c === 33 || c === 63) { punct++; }
        const isAlpha = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
        if (isAlpha && !inWord) { wordCount++; inWord = true; }
        else if (!isAlpha) { inWord = false; }
      }
      const priceCount = (text.match(/\$\d+|\d+\s?(?:dollars?|cents?)/gi) || []).length;
      return {
        capsRatio: letter > 0 ? upper / letter : 0,
        punctDensity: text.length > 0 ? punct / text.length : 0,
        shortText: text.length > 0 && text.length < 50,
        priceCount,
        wordCount,
      };
    },

    imperativeScore(text) {
      const words = text.toLowerCase().split(/\s+/);
      if (words.length < 3) return 0;
      let pronouns = 0, verbs = 0;
      for (const w of words) {
        if (_IMPERATIVES.has(w)) verbs++;
        else if (_PRONOUNS.has(w)) pronouns++;
      }
      // Require at least one imperative verb — pronouns alone
      // ("you know", "what do you mean") are normal in interviews
      if (verbs === 0) return 0;
      return (pronouns + verbs) / words.length;
    },

    conversationalScore(text) {
      const words = text.toLowerCase().split(/\s+/);
      if (words.length < 5) return 0;
      let count = 0;
      for (const w of words) {
        if (_THIRD_PERSON.has(w) || _ANALYTICAL.has(w)) count++;
      }
      return count / words.length;
    }
  };

  /* ---------- SIGNAL COLLECTOR ---------- */
  const SignalCollector = {
    signals: [],
    register(name, fn) { this.signals.push({ name, fn }); },
    collectAll(ccText, env) {
      const results = [];
      for (const s of this.signals) {
        const r = s.fn(ccText, env);
        if (r) results.push({ source: s.name, ...r });
      }
      return results;
    }
  };

  // --- Ad-leaning signals ---
  SignalCollector.register('domAdShowing', (text, env) => {
    if (!env.domAdShowing) return null;
    return { weight: WEIGHT.DOM_AD_SHOWING, label: 'DOM ad-showing', match: 'player class' };
  });

  SignalCollector.register('hardPhrase', (text) => {
    const match = PhraseIndex.match('hard', text);
    return match ? { weight: WEIGHT.HARD_PHRASE, label: 'Hard ad phrase', match } : null;
  });

  SignalCollector.register('breakCue', (text) => {
    const match = PhraseIndex.match('break_', text);
    return match ? { weight: WEIGHT.BREAK_CUE, label: 'Break cue', match } : null;
  });

  SignalCollector.register('brandDetected', (text, env) => {
    const match = PhraseIndex.match('brand', text);
    if (!match) return null;
    if (env.guestIntroDetected) return null;
    const w = (State.adLockUntil > Date.now()) ? WEIGHT.BRAND_DETECTED : Math.round(WEIGHT.BRAND_DETECTED * 0.3);
    return { weight: w, label: 'Brand detected', match };
  });

  SignalCollector.register('adContext', (text) => {
    const match = PhraseIndex.match('adContext', text);
    return match ? { weight: WEIGHT.AD_CONTEXT, label: 'Ad context', match } : null;
  });

  SignalCollector.register('ctaDetected', (text) => {
    const match = PhraseIndex.match('cta', text);
    return match ? { weight: WEIGHT.CTA_DETECTED, label: 'CTA', match } : null;
  });

  SignalCollector.register('offerDetected', (text) => {
    const match = PhraseIndex.match('offer', text);
    return match ? { weight: WEIGHT.OFFER_DETECTED, label: 'Offer', match } : null;
  });

  SignalCollector.register('urlOrPhone', (text) => {
    const hasUrl = URL_RE.test(text);
    const hasPhone = PHONE_RE.test(text);
    if (!hasUrl && !hasPhone) return null;
    const w = (hasUrl ? WEIGHT.URL_PRESENT : 0) + (hasPhone ? WEIGHT.PHONE_PRESENT : 0);
    return { weight: w, label: hasUrl && hasPhone ? 'URL+Phone' : hasUrl ? 'URL' : 'Phone', match: null };
  });

  SignalCollector.register('textFeatures', (text, env) => {
    const f = env.textFeatures;
    let w = 0, parts = [];
    const _hist = State.recentCapsRatios;
    const _avgCaps = _hist.length >= 3 ? _hist.reduce((s,v) => s+v, 0) / _hist.length : 0;
    if (f.capsRatio > 0.95 && !(_hist.length >= 3 && _avgCaps > 0.85)) { w += WEIGHT.CAPS_HEAVY; parts.push('caps'); }
    if (f.punctDensity > 0.05) { w += WEIGHT.PUNCT_HEAVY; parts.push('punct'); }
    // Suppress price signal on financial news — dollar amounts are normal on CNBC
    const recentProgram = State.lastStrongProgramMs && (Date.now() - State.lastStrongProgramMs < 90000);
    if (f.priceCount > 0) {
      if (!recentProgram) { w += f.priceCount * WEIGHT.PRICE_MENTION; parts.push('price'); }
    }
    // Cap total textFeatures weight during confirmed program content
    if ((recentProgram || State.programQuorumCount > 0) && w > 12) { w = 12; parts.push('dampened'); }
    return w > 0 ? { weight: w, label: 'Text features: ' + parts.join('+'), match: parts.join('+') } : null;
  });

  SignalCollector.register('caseShift', (text, env) => {
    if (!text || text.length < 10) return null;
    const currentCaps = env.textFeatures.capsRatio;
    const history = State.recentCapsRatios;
    // Need at least 3 prior samples to establish a baseline
    if (history.length < 3) return null;
    const avgCaps = history.reduce((s, v) => s + v, 0) / history.length;
    // Mixed case line after ALL CAPS program → strong ad signal
    if (currentCaps < 0.5 && avgCaps > 0.85) {
      return { weight: WEIGHT.CASE_SHIFT_AD, label: 'Case shift → ad', match: `caps=${currentCaps.toFixed(2)},avg=${avgCaps.toFixed(2)}` };
    }
    // ALL CAPS line after mixed case ads → strong program signal
    if (currentCaps > 0.85 && avgCaps < 0.5) {
      return { weight: WEIGHT.CASE_SHIFT_PROGRAM, label: 'Case shift → program', match: `caps=${currentCaps.toFixed(2)},avg=${avgCaps.toFixed(2)}` };
    }
    return null;
  });

  SignalCollector.register('imperativeVoice', (text, env) => {
    const score = env.imperativeScore;
    if (score <= 0.08) return null;
    const w = Math.min(WEIGHT.IMPERATIVE_VOICE, Math.round(score * 100));
    return { weight: w, label: 'Imperative voice', match: `ratio=${score.toFixed(2)}` };
  });

  SignalCollector.register('shortPunchyLines', () => {
    const win = State.captionWindow;
    if (win.length < 3) return null;
    const avgLen = win.reduce((s, l) => s + l.length, 0) / win.length;
    if (avgLen >= 50) return null;
    return { weight: WEIGHT.SHORT_PUNCHY, label: 'Short punchy lines', match: `avgLen=${Math.round(avgLen)}` };
  });

  SignalCollector.register('captionLoss', (text, env) => {
    if (env.captionsExist) { State.noCcConsec = 0; return null; }
    if (Date.now() < State.bootGraceUntil) return null; // Suppress during boot/tab-wake grace period
    State.noCcConsec++;
    if (env.noCcMs < S.muteOnNoCCDelayMs || State.noCcConsec < S.noCcHitsToMute) return null;
    const w = Math.min(WEIGHT.CAPTION_LOSS_MAX, Math.round(env.noCcMs / 400));
    return { weight: w, label: 'Caption loss', match: `noCcMs=${env.noCcMs}` };
  });

  // Caption gap return — boosts confidence when captions reappear after a 1s+ gap.
  // Fills the dead zone before captionLoss fires (2.5s gate), cutting mute latency by ~1-1.5s.
  SignalCollector.register('captionGapReturn', (text, env) => {
    if (!text) return null;
    const now = Date.now();
    if (now > State.captionReturnBoostUntil) return null;
    if (now < State.bootGraceUntil) return null;
    return { weight: 8, label: 'Caption gap return', match: `gap=${State.lastCaptionGapMs}ms` };
  });

  SignalCollector.register('captionBottomed', (text, env) => {
    if (!env.captionsBottomed) { State.bottomConsec = 0; return null; }
    State.bottomConsec++;
    return State.bottomConsec >= 2 ? { weight: WEIGHT.CAPTION_BOTTOMED, label: 'Bottom captions', match: null } : null;
  });

  SignalCollector.register('testimonialAd', (text, env) => {
    if (!env.captionsBottomed) return null;
    if (env.textFeatures.capsRatio >= 0.85) return null;
    if (!State.lastCaptionLossEndMs || Date.now() - State.lastCaptionLossEndMs > 60000) return null;
    const windowText = State.captionWindow.join(' ');
    if (windowText.includes('>>')) return null;
    if (PhraseIndex.match('anchor', windowText)) return null;
    return { weight: WEIGHT.TESTIMONIAL_AD, label: 'Testimonial ad pattern', match: null };
  });

  // --- Program-leaning signals ---
  SignalCollector.register('programAllow', (text) => {
    const match = PhraseIndex.match('allow', text);
    return match ? { weight: WEIGHT.PROGRAM_ALLOW, label: 'Program allow', match } : null;
  });

  SignalCollector.register('returnFromBreak', (text) => {
    const match = PhraseIndex.match('returnBreak', text);
    return match ? { weight: WEIGHT.RETURN_FROM_BREAK, label: 'Return from break', match } : null;
  });

  SignalCollector.register('anchorName', (text) => {
    const match = PhraseIndex.match('anchor', text);
    return match ? { weight: WEIGHT.ANCHOR_NAME, label: 'Anchor name', match } : null;
  });

  SignalCollector.register('guestIntro', (text, env) => {
    if (!env.guestIntroDetected) return null;
    return { weight: WEIGHT.GUEST_INTRO, label: 'Guest intro', match: env.guestIntroMatch };
  });

  SignalCollector.register('segmentName', (text) => {
    const match = PhraseIndex.match('segment', text);
    return match ? { weight: WEIGHT.SEGMENT_NAME, label: 'Segment name', match } : null;
  });

  SignalCollector.register('speakerMarker', (text) => {
    if (!text) return null;
    // CNBC live captions use >> for speaker changes; ads never have this
    if (text.includes('>>')) {
      return { weight: WEIGHT.SPEAKER_MARKER, label: 'Speaker marker >>', match: null };
    }
    return null;
  });

  SignalCollector.register('conversational', (text, env) => {
    const score = env.conversationalScore;
    const longLine = text.length > 80;
    if (score <= 0.05 && !longLine) return null;
    let w = 0;
    if (score > 0.05) w += Math.min(Math.abs(WEIGHT.CONVERSATIONAL), Math.round(score * 120));
    if (longLine) w += Math.abs(WEIGHT.THIRD_PERSON);
    return { weight: -w, label: 'Conversational', match: `score=${score.toFixed(2)},len=${text.length}` };
  });

  /* ---------- CONFIDENCE SCORER ---------- */
  function calculateConfidence(signalResults) {
    let score = WEIGHT.BASE;
    for (const signal of signalResults) {
      score += signal.weight;
    }
    if (State.adLockUntil > Date.now()) {
      const lockRemaining = State.adLockUntil - Date.now();
      const dynamicFloor = WEIGHT.BASE + (WEIGHT.LOCK_FLOOR - WEIGHT.BASE) * Math.min(1, lockRemaining / S.minAdLockMs);
      if (score < dynamicFloor) score = dynamicFloor;
    }
    score -= State.programQuorumCount * WEIGHT.QUORUM_REDUCTION_PER;
    return Math.max(0, Math.min(100, Math.round(score)));
  }

  /* ---------- DECISION ENGINE ---------- */
  function decide(confidence, signalResults) {
    const t = Date.now();

    if (!State.enabled) return { shouldMute: false, reason: 'DISABLED' };
    if (t < State.manualOverrideUntil) return { shouldMute: false, reason: 'MANUAL_OVERRIDE' };

    const meetsThreshold = confidence >= S.confidenceThreshold;
    const hasReturnFromBreak = signalResults.some(s => s.source === 'returnFromBreak');
    const hasProgramAllow = signalResults.some(s => s.source === 'programAllow');

    if (hasReturnFromBreak) {
      State.adLockUntil = 0;
      State.programVotes = S.programVotesNeeded;
      State.programQuorumCount = S.programQuorumLines;
      if (State.manualMuteActive) return { shouldMute: true, reason: 'MANUAL_MUTE', virtualReason: 'PROGRAM_CONFIRMED' };
      return { shouldMute: false, reason: 'PROGRAM_CONFIRMED' };
    }
    // Expanded programAllow suppression — prevents false unmute on ads with market terms
    let programAllowSuppressed = false;
    if (hasProgramAllow) {
      const hasBrand = signalResults.some(s => s.source === 'brandDetected');
      const hasBottomOrTestimonial = signalResults.some(s => s.source === 'captionBottomed' || s.source === 'testimonialAd');
      const hasCorroboration = signalResults.some(s => s.source === 'speakerMarker' || s.source === 'anchorName');
      const postCaptionLoss = State.lastCaptionLossEndMs > 0 && (t - State.lastCaptionLossEndMs < 30000);
      const suppress = hasBrand || hasBottomOrTestimonial || (postCaptionLoss && !hasCorroboration);

      if (!suppress) {
        State.adLockUntil = 0;
        State.programVotes = S.programVotesNeeded;
        State.programQuorumCount = S.programQuorumLines;
        if (State.manualMuteActive) return { shouldMute: true, reason: 'MANUAL_MUTE', virtualReason: 'PROGRAM_CONFIRMED' };
        return { shouldMute: false, reason: 'PROGRAM_CONFIRMED' };
      }
      programAllowSuppressed = true;
      const reason = hasBrand ? 'brand' : hasBottomOrTestimonial ? 'bottom/testimonial' : 'post-captionLoss';
      signalResults.push({ source: 'programAllowSuppressed', weight: 0, label: 'programAllow suppressed: ' + reason, match: null });
    }

    if (meetsThreshold && confidence >= 82) {
      State.adLockUntil = Math.max(State.adLockUntil, t + S.minAdLockMs);
      State.programVotes = 0;
      State.programQuorumCount = 0;
      State.lastProgramGoodMs = 0;
    }

    // Sustained captionLoss sets adLock — captionLoss IS an ad break indicator
    const hasSustainedCaptionLoss = signalResults.some(s => s.source === 'captionLoss' && s.weight >= 15);
    if (hasSustainedCaptionLoss) {
      State.adLockUntil = Math.max(State.adLockUntil, t + S.minAdLockMs);
    }

    // Soft adLock renewal: if lock is active and any ad signal fires, extend by 15s.
    // Bridges gaps where ad signals are intermittent (e.g. testimonial ads with sparse cues).
    if (t < State.adLockUntil) {
      const hasAdSignal = signalResults.some(s =>
        (s.source === 'adContext' || s.source === 'ctaDetected' || s.source === 'brandDetected' || s.source === 'urlOrPhone') && s.weight > 0
      );
      if (hasAdSignal) {
        State.adLockUntil = Math.max(State.adLockUntil, t + 15000);
      }
    }

    let lockActive = t < State.adLockUntil;

    // Strong program signal breaks adLock — speakerMarker/anchorName/caseShift(program)
    // are reliable program-only indicators; if confidence is below threshold, release the lock
    if (lockActive && !meetsThreshold) {
      const programBreak = signalResults.some(s =>
        s.source === 'speakerMarker' ||
        s.source === 'anchorName' ||
        (s.source === 'caseShift' && s.weight < 0)
      );
      if (programBreak) {
        State.adLockUntil = 0;
        State.programVotes = S.programVotesNeeded;
        State.programQuorumCount = S.programQuorumLines;
        lockActive = false;
        if (State.manualMuteActive) return { shouldMute: true, reason: 'MANUAL_MUTE', virtualReason: 'PROGRAM_CONFIRMED' };
        return { shouldMute: false, reason: 'PROGRAM_CONFIRMED' };
      }
    }

    // Strong program signal: anchor, allow, segment, guest intro (not conversational at -8)
    // Exclude suppressed programAllow from counting as strong program signal
    const strongProgramSignal = signalResults.some(s => s.weight <= -12 && !(programAllowSuppressed && s.source === 'programAllow'));
    if (strongProgramSignal) State.lastStrongProgramMs = t;

    // Quorum decay on staleness — if no strong program signal in 20s, erode quorum
    if (State.lastStrongProgramMs && (t - State.lastStrongProgramMs > 20000)) {
      State.programQuorumCount = Math.max(0, State.programQuorumCount - 1);
      State.programVotes = Math.max(0, State.programVotes - 1);
    }

    // Quorum decay on ad-like signals — erode quorum when ad signals appear
    // (catches back-to-back ad breaks where quorum carries over from prior program)
    // Threshold 15 so mild signals (imperativeVoice+shortPunchy=14) don't erode quorum
    const adSignalWeight = signalResults.filter(s => s.weight > 0).reduce((sum, s) => sum + s.weight, 0);
    if (adSignalWeight >= 15) {
      State.programQuorumCount = Math.max(0, State.programQuorumCount - 1);
      State.programVotes = Math.max(0, State.programVotes - 1);
    }

    // Caption loss resets stale quorum
    const hasCaptionLoss = signalResults.some(s => s.source === 'captionLoss');
    if (hasCaptionLoss) {
      State.programQuorumCount = 0;
      State.programVotes = 0;
      State.lastProgramGoodMs = 0;
    }

    if (strongProgramSignal && !lockActive) {
      State.programVotes = Math.min(S.programVotesNeeded, State.programVotes + 1);
      State.programQuorumCount = Math.min(S.programQuorumLines, State.programQuorumCount + 1);
      if (!State.lastProgramGoodMs) State.lastProgramGoodMs = t;
    } else if (meetsThreshold) {
      State.programQuorumCount = 0;
      State.programVotes = 0;
      State.lastProgramGoodMs = 0;
    }

    // Manual mute: state machine has fully updated above, now override the output.
    // Log the "virtual" reason so passive logs capture what would have happened.
    if (State.manualMuteActive) {
      let virtualReason = 'LOW_CONFIDENCE';
      if (lockActive && meetsThreshold) virtualReason = 'AD_LOCK';
      else if (lockActive) virtualReason = 'AD_LOCK_FADING';
      else if (meetsThreshold) virtualReason = 'CONFIDENCE_HIGH';
      else {
        const votesOK = State.programVotes >= S.programVotesNeeded;
        const quorumOK = State.programQuorumCount >= S.programQuorumLines;
        const timeOK = State.lastProgramGoodMs && (t - State.lastProgramGoodMs >= S.unmuteDebounceMs);
        const quorumFresh = State.lastStrongProgramMs && (t - State.lastStrongProgramMs < 15000);
        if (votesOK && quorumOK && timeOK && quorumFresh) virtualReason = 'PROGRAM_QUORUM_MET';
        else if (confidence >= S.confidenceThreshold - 10) virtualReason = 'BUILDING_QUORUM';
      }
      return { shouldMute: true, reason: 'MANUAL_MUTE', virtualReason };
    }

    if (lockActive && meetsThreshold) return { shouldMute: true, reason: 'AD_LOCK' };
    if (lockActive) return { shouldMute: State.lastMuteState === true, reason: 'AD_LOCK_FADING' };

    if (meetsThreshold) return { shouldMute: true, reason: 'CONFIDENCE_HIGH' };

    const votesOK = State.programVotes >= S.programVotesNeeded;
    const quorumOK = State.programQuorumCount >= S.programQuorumLines;
    const timeOK = State.lastProgramGoodMs && (t - State.lastProgramGoodMs >= S.unmuteDebounceMs);
    const quorumFresh = State.lastStrongProgramMs && (t - State.lastStrongProgramMs < 15000);
    if (votesOK && quorumOK && timeOK && quorumFresh) return { shouldMute: false, reason: 'PROGRAM_QUORUM_MET' };

    if (confidence < S.confidenceThreshold - 10) return { shouldMute: false, reason: 'LOW_CONFIDENCE' };
    return { shouldMute: State.lastMuteState === true, reason: 'BUILDING_QUORUM' };
  }
const reasons452='PROGRAM_CONFIRMED AD_LOCK AD_LOCK_FADING CONFIDENCE_HIGH PROGRAM_QUORUM_MET LOW_CONFIDENCE BUILDING_QUORUM'.split(' ');
  function evaluate(video, ccText, captionsExist, captionsBottomed) {
    const t = Date.now();

    // Caption gap transition — detect when captions return after a meaningful gap (>=1s).
    // Sets a 2s boost window so the first ad captions get +8 confidence,
    // filling the dead zone before captionLoss fires at 2.5s.
    const captionGapMs = (captionsExist && State.lastCcSeenMs > 0) ? (t - State.lastCcSeenMs) : 0;
    if (captionGapMs >= 1000) {
      State.captionReturnBoostUntil = t + 2000;
      State.lastCaptionGapMs = captionGapMs;
    }

    if (captionsExist) State.lastCcSeenMs = t;
    const noCcMs = t - State.lastCcSeenMs;

    // Note: capsRatio history no longer cleared on caption loss —
    // CAPS_HEAVY suppression uses avg check, and clearing prevented
    // CASE_SHIFT_PROGRAM from ever firing after ad breaks.

    // Pre-compute features for signals
    const textFeatures = TextAnalyzer.analyze(ccText);
    const imperativeScore = ccText ? TextAnalyzer.imperativeScore(ccText) : 0;
    const conversationalScore = ccText ? TextAnalyzer.conversationalScore(ccText) : 0;

    // Guest intro detection (pre-pass so brandDetected can suppress)
    let guestIntroDetected = false, guestIntroMatch = null;
    if (ccText && PhraseIndex.match('brand', ccText)) {
      const introRe = /(?:joining us|joins us|let's bring in|with us from|our guest from|from)\s+/i;
      const titleRe = /(?:ceo|cfo|coo|president|chairman|chief|analyst|strategist|manager|economist|director)\b/i;
      if (introRe.test(ccText) || titleRe.test(ccText)) {
        guestIntroDetected = true;
        guestIntroMatch = ccText;
      }
    }

    // DOM probe: check if player has ad-showing class (works on youtube.com, may work on tv.youtube.com)
    const domAdShowing = !!document.querySelector('.html5-video-player.ad-showing');

    // Track when captions return after a captionLoss period (for testimonialAd signal)
    // Must happen BEFORE collectAll() because captionLoss handler resets noCcConsec
    if (captionsExist && State.noCcConsec >= S.noCcHitsToMute) State.lastCaptionLossEndMs = Date.now();

    const env = { captionsExist, captionsBottomed, noCcMs, textFeatures, imperativeScore, conversationalScore, guestIntroDetected, guestIntroMatch, domAdShowing };

    // Collect signals from latest line
    const signalsLatest = SignalCollector.collectAll(ccText || '', env);
    const confLatest = calculateConfidence(signalsLatest);

    // Also run detection on the full caption window for broader context
    let signals = signalsLatest, confidence = confLatest;
    if (State.captionWindow.length >= 2 && noCcMs < S.muteOnNoCCDelayMs) {
      const windowText = State.captionWindow.join(' ');
      const winFeatures = TextAnalyzer.analyze(windowText);
      const envWindow = { ...env, textFeatures: winFeatures, imperativeScore: TextAnalyzer.imperativeScore(windowText), conversationalScore: TextAnalyzer.conversationalScore(windowText) };
      const signalsWindow = SignalCollector.collectAll(windowText, envWindow);
      const confWindow = calculateConfidence(signalsWindow);
      // Use whichever has higher absolute deviation from neutral (50)
      if (Math.abs(confWindow - 50) > Math.abs(confLatest - 50)) {
        signals = signalsWindow;
        confidence = confWindow;
      }
    }

    // Unified caseShift(program) dampening — tiers based on captionLoss, corroboration, ad signals
    const csIdx = signals.findIndex(s => s.source === 'caseShift' && s.weight < 0);
    if (csIdx !== -1) {
      const hasAdSignal = signals.some(s => s.source === 'adContext' || s.source === 'ctaDetected');
      const hasCorroboration = signals.some(s => s.source === 'speakerMarker' || s.source === 'anchorName');
      const postCaptionLoss = State.lastCaptionLossEndMs > 0 && (t - State.lastCaptionLossEndMs < 15000);

      let newWeight = signals[csIdx].weight; // starts at -28
      let reason = '';

      if (postCaptionLoss && !hasCorroboration) {
        newWeight = 0;
        reason = 'suppressed (post-captionLoss)';
      } else if (!postCaptionLoss && !hasCorroboration && hasAdSignal) {
        newWeight = Math.round(WEIGHT.CASE_SHIFT_PROGRAM / 4); // -7
        reason = 'dampened (no corroboration + ad signal)';
      } else if (!postCaptionLoss && hasAdSignal) {
        newWeight = Math.round(WEIGHT.CASE_SHIFT_PROGRAM / 2); // -14
        reason = 'dampened (ad signal)';
      } else if (!postCaptionLoss && !hasCorroboration) {
        newWeight = Math.round(WEIGHT.CASE_SHIFT_PROGRAM / 2); // -14
        reason = 'dampened (no corroboration)';
      }
      // else: full weight (postCaptionLoss + corroboration, or !postCaptionLoss + corroboration + !adSignal)

      if (newWeight !== signals[csIdx].weight) {
        signals[csIdx] = { ...signals[csIdx], weight: newWeight, label: signals[csIdx].label + ' (' + reason + ')' };
        confidence = calculateConfidence(signals);
      }
    }

    // Mild signal gate: prevent mild-only signals from crossing threshold
    const MILD_SOURCES = new Set(['captionBottomed', 'shortPunchyLines']);
    const positiveSignals = signals.filter(s => s.weight > 0);
    const allMild = positiveSignals.length > 0 && positiveSignals.every(s =>
      MILD_SOURCES.has(s.source) || (s.source === 'textFeatures' && s.weight <= 10)
    );
    if (allMild && confidence >= S.confidenceThreshold && !(t < State.adLockUntil)) {
      confidence = S.confidenceThreshold - 1;
      signals.push({ source: 'mildGate', weight: 0, label: 'Mild gate active', match: null });
    }

    // Clear stale window on break cue to prevent lingering program phrases
    if (signals.some(s => s.source === 'breakCue')) {
      State.captionWindow = [];
    }

    State.currentConfidence = confidence;

    // Decide mute state
    const decision = decide(confidence, signals);
State.lastMuteState=decision.shouldMute;
const reason=reasons452.indexOf(decision.reason);
if(reason<0)throw new Error('unexpected baseline reason');
return [Number(decision.shouldMute),confidence,reason];}
State.reset(true);return function sample(video,captionWindow){
    // Detect fresh boot or tab wake-up — suppress captionLoss to prevent chatter
    const _now = Date.now();
    if (State.lastTickMs === 0 || (_now - State.lastTickMs) > 30000) {
      State.bootGraceUntil = _now + 15000;
      if (State.lastTickMs > 0) log('Tab wake detected — captionLoss suppressed for 15s');
    }
    State.lastTickMs = _now;

    let ccText='',captionsExist=false,captionsBottomed=false;
    if(captionWindow){
      ccText=(captionWindow.textContent||'').trim();
      captionsExist=ccText.length>0;
      const b=captionWindow.style && captionWindow.style.bottom;
      captionsBottomed=!!(b && b!=='auto' && b!=='');
    }

    if(ccText && ccText!==State.lastCaptionLine){
      State.lastCaptionLine=ccText;
      // Sliding caption window
      State.captionWindow.push(ccText);
      if(State.captionWindow.length > S.captionWindowSize) State.captionWindow.shift();
      // Compute capsRatio for case shift detection — push AFTER evaluate()
      // so the current line doesn't contaminate its own history check.
      // Only push on substantial text changes — CNBC builds captions char by char,
      // which floods the buffer and makes case transitions invisible.
      const _prevCapsText = State._lastCapsText || '';
      const _capsSubstantial = !_prevCapsText || ccText.length < _prevCapsText.length * 0.7
        || !ccText.startsWith(_prevCapsText.slice(0, Math.min(20, _prevCapsText.length)));
      if (_capsSubstantial) State._pendingCapsRatio = TextAnalyzer.analyze(ccText).capsRatio;
    }
const result=evaluate(video,ccText,captionsExist,captionsBottomed);
    // Push capsRatio after evaluate so caseShift compares current vs prior history
    if (State._pendingCapsRatio !== undefined) {
      State.recentCapsRatios.push(State._pendingCapsRatio);
      if (State.recentCapsRatios.length > 12) State.recentCapsRatios.shift();
      State._lastCapsText = State.lastCaptionLine;
      delete State._pendingCapsRatio;
    }
return result;};}
})();
