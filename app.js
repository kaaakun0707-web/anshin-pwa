'use strict';

/* ════════════════════════════════════════════
   DEFAULTS & STORAGE
════════════════════════════════════════════ */
const STORAGE_KEY = 'anshin_v1';

const DEFAULT_CONTACTS = Array.from({length:5}, (_,i) => ({id:String(i),name:'',phone:''}));
const DEFAULT_PATTERN  = [{ci:0,sec:4},{ci:1,sec:4}];
const DEFAULT_PERSON   = {
  name:'',kana:'',birth:'',gender:'',
  address:'',room:'',tel:'',
  family:'',emergency:'',
  doctor:'',hospital:'',
  history:'',meds:'',allergy:'',blood:'',notes:'',
  smsNote:''
};
const DEFAULT_BTN1 = {label:'救急ネット',url:'https://www.qq.pref.gifu.lg.jp/'};
const DEFAULT_BTN2 = {label:'家族に連絡',phone:''};
const DEFAULTS = {
  contacts:DEFAULT_CONTACTS, pattern:DEFAULT_PATTERN, afterLast:'loop',
  btn1:DEFAULT_BTN1, btn2:DEFAULT_BTN2,
  method:'tap3', holdSec:2, pin:'0000', person:DEFAULT_PERSON,
};

function loadData() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return deepClone(DEFAULTS);
    return mergeDeep(deepClone(DEFAULTS), JSON.parse(raw));
  } catch { return deepClone(DEFAULTS); }
}
function saveData() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}
function deepClone(o) { return JSON.parse(JSON.stringify(o)); }
function mergeDeep(target, source) {
  for (const k of Object.keys(source)) {
    if (source[k] && typeof source[k] === 'object' && !Array.isArray(source[k])) {
      mergeDeep(target[k], source[k]);
    } else {
      target[k] = source[k];
    }
  }
  return target;
}

/* ════════════════════════════════════════════
   SMS
════════════════════════════════════════════ */
function buildSmsBody(p) {
  const mapUrl = p.address
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.address+(p.room?' '+p.room:''))}`
    : '';
  return [
    '【緊急通報】',
    p.smsNote||null,
    '',
    `■ 氏名：${p.name||'—'}（${p.kana||'—'}）`,
    `■ 生年月日：${p.birth||'—'} / 性別：${p.gender||'—'}`,
    '',
    `■ 住所：${p.address||'—'}${p.room?' '+p.room:''}`,
    mapUrl?`■ 地図：${mapUrl}`:null,
    `■ 電話：${p.tel||'—'}`,
    '',
    `■ 家族構成：${p.family||'—'}`,
    `■ 緊急連絡先：${p.emergency||'—'}`,
    '',
    `■ かかりつけ医：${p.doctor||'—'}`,
    `■ 搬送希望病院：${p.hospital||'—'}`,
    '',
    `■ 既往歴・持病：${p.history||'—'}`,
    `■ 服用薬：${p.meds||'—'}`,
    `■ アレルギー：${p.allergy||'—'}`,
    `■ 血液型：${p.blood||'—'}`,
    p.notes?`■ 特記事項：${p.notes}`:null,
  ].filter(l=>l!==null).join('\n');
}

function openSms(phones, body) {
  if (!phones.length) return;
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const nums = phones.join(',');
  const sep = isIOS ? '&' : '?';
  window.location.href = `sms:${nums}${sep}body=${encodeURIComponent(body)}`;
}

/* ════════════════════════════════════════════
   STATE
════════════════════════════════════════════ */
const state = loadData();

// ランタイム状態（保存しない）
let phase = 'idle';       // 'idle' | 'calling'
let tapCount = 0;
let tapTimer = null;
let noAnswerInterval = null;
let stepStartTime = null;
let stepMaxMs = null;
let holdRaf = null;
let holdStartTime = null;
let holdProgress = 0;
let currentStep = 0;
let currentLoop = 0;
let wakeLock = null;

// 設定画面状態
let settingsUnlocked = false;
let editState = null;

const TAP_WINDOW = 2200;

/* ════════════════════════════════════════════
   WAKE LOCK
════════════════════════════════════════════ */
async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch(e) {}
  }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(()=>{}); wakeLock = null; }
}

/* ════════════════════════════════════════════
   VISIBILITY CHANGE（iOS バックグラウンド復帰）
════════════════════════════════════════════ */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;

  // ウェイクロック再取得
  if (phase === 'calling' && !wakeLock) requestWakeLock();

  // タイムアウト確認（バックグラウンド中に時間が過ぎていた場合）
  if (phase === 'calling' && stepStartTime && stepMaxMs) {
    const elapsed = Date.now() - stepStartTime;
    if (elapsed >= stepMaxMs) {
      clearInterval(noAnswerInterval);
      startCallSequence(currentStep + 1, currentLoop);
    }
  }
});

/* ════════════════════════════════════════════
   TAB NAVIGATION
════════════════════════════════════════════ */
function showTab(tabName) {
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.add('hidden'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`tab-${tabName}`).classList.remove('hidden');
  document.querySelector(`.tab-btn[data-tab="${tabName}"]`).classList.add('active');

  if (tabName === 'settings') {
    if (!settingsUnlocked) {
      renderPinVerify();
    } else {
      renderSettings();
    }
  } else if (tabName === 'home') {
    renderHome();
  }
}

/* ════════════════════════════════════════════
   HOME SCREEN
════════════════════════════════════════════ */
function renderHome() {
  const method = state.method;
  const required = method==='tap1'?1:method==='tap2'?2:3;

  // ヒントテキスト
  let hint;
  if (tapCount > 0 && method !== 'hold') {
    hint = `あと ${required - tapCount} 回`;
  } else if (method === 'hold') {
    hint = `${state.holdSec}秒長押しで通報する`;
  } else if (method === 'tap1') {
    hint = '１回タップで通報する';
  } else if (method === 'tap2') {
    hint = '２回タップで通報する';
  } else {
    hint = '３回タップで通報する';
  }
  const hintEl = document.getElementById('btn-hint');
  if (hintEl) hintEl.textContent = hint;

  // タップドット
  const dotsWrap = document.getElementById('tap-dots');
  if (dotsWrap) {
    if (method === 'tap2' || method === 'tap3') {
      dotsWrap.innerHTML = '';
      for (let i = 0; i < required; i++) {
        const d = document.createElement('div');
        d.className = 'tap-dot' + (i < tapCount ? ' lit' : '');
        dotsWrap.appendChild(d);
      }
      dotsWrap.classList.remove('hidden');
    } else {
      dotsWrap.classList.add('hidden');
    }
  }

  // クイックボタンラベル
  const lbl1 = document.getElementById('quick-label1');
  const lbl2 = document.getElementById('quick-label2');
  if (lbl1) lbl1.textContent = state.btn1.label || '救急ネット';
  if (lbl2) lbl2.textContent = state.btn2.label || '家族に連絡';

  updateHoldRing();
}

function updateHoldRing() {
  const ring = document.getElementById('hold-ring');
  if (!ring) return;
  if (state.method === 'hold' && holdProgress > 0) {
    ring.style.setProperty('--p', holdProgress);
    ring.classList.remove('hidden');
  } else {
    ring.classList.add('hidden');
  }
}

/* ════════════════════════════════════════════
   CALLING SCREEN
════════════════════════════════════════════ */
function renderCalling() {
  document.getElementById('home-idle').classList.add('hidden');
  const el = document.getElementById('home-calling');
  el.classList.remove('hidden');

  const pattern = state.pattern;
  const step = pattern[currentStep] || {};

  el.innerHTML = `
    <div class="calling-bg">
      ${currentLoop > 0 ? `<div class="loop-badge">🔄 ${currentLoop+1}周目</div>` : ''}
      <div class="calling-step-info">STEP ${currentStep+1} / ${pattern.length}</div>
      <div class="calling-avatar">📞</div>
      <div class="calling-title">発信中</div>
      <div class="calling-sub">接続しています…</div>

      <div class="no-answer-bar">
        <div class="no-answer-label">応答なしで次へ切替</div>
        <div class="no-answer-track">
          <div class="no-answer-fill" id="no-answer-fill" style="width:100%"></div>
        </div>
        <div class="no-answer-num" id="no-answer-num">${step.sec}</div>
      </div>

      <div id="sms-hint-area"></div>

      <div class="call-actions">
        <button class="connected-btn" id="connected-btn">✅ 繋がった</button>
        <button class="stop-btn" id="stop-btn">⏹ 中止</button>
      </div>

      <div class="queue-wrap">
        <div class="queue-title">発信パターン</div>
        ${pattern.map((p,i) => `
          <div class="queue-item${i===currentStep?' active':''}${i<currentStep?' done':''}">
            <div class="queue-n${i===currentStep?' n-active':''}">${i+1}</div>
            <span class="queue-label">通報先 ${p.ci+1}</span>
            <span class="queue-sec">${p.sec}秒</span>
            ${i===currentStep?'<span class="tag-calling">発信中</span>':''}
            ${i<currentStep?'<span class="tag-done">済</span>':''}
          </div>`).join('')}
      </div>
    </div>`;

  document.getElementById('connected-btn').addEventListener('click', handleConnected);
  document.getElementById('stop-btn').addEventListener('click', handleStop);
}

function updateCallingCountdown(remaining, maxSec) {
  const fillEl = document.getElementById('no-answer-fill');
  const numEl  = document.getElementById('no-answer-num');
  if (fillEl) fillEl.style.width = maxSec > 0 ? `${(remaining/maxSec)*100}%` : '100%';
  if (numEl)  numEl.textContent = remaining;
}

/* ════════════════════════════════════════════
   CALL LOGIC
════════════════════════════════════════════ */
function handlePress() {
  if (phase !== 'idle') return;
  const method = state.method;
  if (method === 'hold') return;

  const required = method==='tap1'?1:method==='tap2'?2:3;
  clearTimeout(tapTimer);
  tapCount++;
  renderHome();

  if (tapCount >= required) {
    setTimeout(triggerCall, 60);
    tapCount = 0;
  } else {
    tapTimer = setTimeout(() => { tapCount = 0; renderHome(); }, TAP_WINDOW);
  }
}

function handlePressIn() {
  if (phase !== 'idle') return;
  if (state.method !== 'hold') return;
  holdStartTime = Date.now();
  holdProgress = 0;
  const tick = () => {
    const elapsed = Date.now() - holdStartTime;
    holdProgress = Math.min(elapsed / (state.holdSec * 1000), 1);
    updateHoldRing();
    if (holdProgress < 1) { holdRaf = requestAnimationFrame(tick); }
    else { triggerCall(); }
  };
  holdRaf = requestAnimationFrame(tick);
}

function handlePressOut() {
  if (state.method !== 'hold') return;
  cancelAnimationFrame(holdRaf); holdRaf = null;
  holdStartTime = null; holdProgress = 0;
  updateHoldRing();
}

function triggerCall() {
  cancelAnimationFrame(holdRaf); holdRaf = null;
  holdProgress = 0; tapCount = 0;
  clearTimeout(tapTimer);
  startCallSequence(0, 0);
}

async function startCallSequence(sIdx, loop) {
  const {pattern, afterLast, contacts, person} = state;

  if (sIdx >= pattern.length) {
    if (afterLast === 'loop') {
      startCallSequence(0, loop + 1);
    } else {
      alert('通報終了\n全員に繋がりませんでした。');
      resetToIdle();
    }
    return;
  }

  const step    = pattern[sIdx];
  const contact = contacts[step.ci];
  if (!contact || !contact.phone) {
    startCallSequence(sIdx + 1, loop);
    return;
  }

  phase = 'calling';
  currentStep = sIdx;
  currentLoop = loop;

  await requestWakeLock();
  if (navigator.vibrate) navigator.vibrate([300,200,300]);

  renderCalling();

  // SMS送信ボタン（最初の発信のみ表示）
  if (sIdx === 0 && loop === 0) {
    const body = buildSmsBody(person);
    const allPhones = [...new Set(
      pattern.map(p => contacts[p.ci]?.phone?.replace(/[^\d+]/g,'')).filter(Boolean)
    )];
    const smsArea = document.getElementById('sms-hint-area');
    if (smsArea && allPhones.length > 0) {
      smsArea.innerHTML = `<div class="sms-hint">
        <a class="sms-link" id="sms-send-link">📩 SMS一斉送信</a>
        <span>（タップして送信）</span>
      </div>`;
      document.getElementById('sms-send-link').addEventListener('click', (e) => {
        e.preventDefault();
        openSms(allPhones, body);
      });
    }
  }

  // 電話発信
  const phone = contact.phone.replace(/[^\d+]/g,'');
  setTimeout(() => { window.location.href = `tel:${phone}`; }, 100);

  // カウントダウン（壁時計ベース）
  const maxMs    = step.sec * 1000;
  const stepStart = Date.now();
  stepStartTime = stepStart;
  stepMaxMs     = maxMs;

  clearInterval(noAnswerInterval);
  noAnswerInterval = setInterval(() => {
    const elapsed   = Date.now() - stepStart;
    const remaining = Math.max(0, Math.ceil((maxMs - elapsed) / 1000));
    updateCallingCountdown(remaining, step.sec);
    if (elapsed >= maxMs) {
      clearInterval(noAnswerInterval);
      startCallSequence(sIdx + 1, loop);
    }
  }, 500);
}

function handleConnected() {
  clearInterval(noAnswerInterval);
  releaseWakeLock();
  alert('通報完了\n通報先に繋がりました。');
  resetToIdle();
}

function handleStop() {
  if (confirm('通報を中止しますか？')) {
    clearInterval(noAnswerInterval);
    releaseWakeLock();
    resetToIdle();
  }
}

function resetToIdle() {
  clearInterval(noAnswerInterval);
  clearTimeout(tapTimer);
  cancelAnimationFrame(holdRaf);
  holdRaf = null; holdStartTime = null; holdProgress = 0;
  tapCount = 0; currentStep = 0; currentLoop = 0;
  stepStartTime = null; stepMaxMs = null;
  phase = 'idle';
  releaseWakeLock();
  document.getElementById('home-idle').classList.remove('hidden');
  document.getElementById('home-calling').classList.add('hidden');
  renderHome();
}

/* ════════════════════════════════════════════
   PIN VERIFY（設定タブ）
════════════════════════════════════════════ */
function renderPinVerify() {
  const el = document.getElementById('tab-settings');
  el.innerHTML = `
    <div class="pin-screen">
      <div class="pin-screen-icon">🔐</div>
      <div class="pin-screen-title">設定ロック</div>
      <div class="pin-screen-sub">4桁のPINを入力してください</div>
      <div class="pin-dots" id="verify-dots">
        <div class="dot"></div><div class="dot"></div>
        <div class="dot"></div><div class="dot"></div>
      </div>
      <div class="pin-error" id="verify-error"></div>
      <div class="pin-pad" id="verify-pad"></div>
    </div>`;
  buildPinPad('verify-pad', handleVerifyInput, handleVerifyDel);
  verifyBuf = '';
}

let verifyBuf = '';
function handleVerifyInput(d) {
  if (verifyBuf.length >= 4) return;
  verifyBuf += d;
  updateDots('verify-dots', verifyBuf.length);
  if (verifyBuf.length === 4) {
    setTimeout(() => {
      if (verifyBuf === state.pin) {
        settingsUnlocked = true;
        editState = deepClone(state);
        renderSettings();
      } else {
        shakeEl('verify-dots');
        document.getElementById('verify-error').textContent = 'PINが違います';
        setTimeout(() => {
          verifyBuf = '';
          updateDots('verify-dots', 0);
          document.getElementById('verify-error').textContent = '';
        }, 800);
      }
    }, 100);
  }
}
function handleVerifyDel() {
  verifyBuf = verifyBuf.slice(0,-1);
  updateDots('verify-dots', verifyBuf.length);
}

/* ════════════════════════════════════════════
   PIN CHANGE MODAL
════════════════════════════════════════════ */
let modalPinStep = 'new'; // 'new' | 'confirm'
let modalNewPin = '';
let modalBuf = '';

function openPinModal() {
  modalPinStep = 'new'; modalNewPin = ''; modalBuf = '';
  document.getElementById('modal-pin-title').textContent = '新しいPINを入力';
  document.getElementById('modal-pin-sub').textContent = '4桁の数字を設定してください';
  document.getElementById('modal-pin-error').textContent = '';
  updateDots('modal-dots', 0);
  buildPinPad('modal-pin-pad', handleModalInput, handleModalDel);
  document.getElementById('pin-modal').classList.remove('hidden');
}
function closePinModal() {
  document.getElementById('pin-modal').classList.add('hidden');
}
function handleModalInput(d) {
  if (modalBuf.length >= 4) return;
  modalBuf += d;
  updateDots('modal-dots', modalBuf.length);
  if (modalBuf.length === 4) {
    setTimeout(() => {
      if (modalPinStep === 'new') {
        modalNewPin = modalBuf; modalBuf = '';
        modalPinStep = 'confirm';
        document.getElementById('modal-pin-title').textContent = 'もう一度入力（確認）';
        document.getElementById('modal-pin-sub').textContent = '確認のため同じPINを入力してください';
        document.getElementById('modal-pin-error').textContent = '';
        updateDots('modal-dots', 0);
      } else {
        if (modalBuf === modalNewPin) {
          state.pin = modalBuf;
          editState.pin = modalBuf;
          saveData();
          closePinModal();
          alert('✅ PINを変更しました');
        } else {
          document.getElementById('modal-pin-error').textContent = '一致しません。最初からやり直します。';
          setTimeout(() => {
            modalPinStep = 'new'; modalBuf = ''; modalNewPin = '';
            document.getElementById('modal-pin-title').textContent = '新しいPINを入力';
            document.getElementById('modal-pin-sub').textContent = '4桁の数字を設定してください';
            document.getElementById('modal-pin-error').textContent = '';
            updateDots('modal-dots', 0);
          }, 900);
        }
      }
    }, 100);
  }
}
function handleModalDel() {
  modalBuf = modalBuf.slice(0,-1);
  updateDots('modal-dots', modalBuf.length);
}

/* ════════════════════════════════════════════
   PIN UTILITIES
════════════════════════════════════════════ */
function buildPinPad(containerId, onInput, onDel) {
  const pad = document.getElementById(containerId);
  if (!pad) return;
  pad.innerHTML = '';
  ['1','2','3','4','5','6','7','8','9','','0','⌫'].forEach(k => {
    if (k === '') {
      const el = document.createElement('div');
      el.className = 'pin-key-empty';
      pad.appendChild(el);
    } else if (k === '⌫') {
      const btn = document.createElement('button');
      btn.className = 'pin-key del';
      btn.textContent = '⌫';
      btn.addEventListener('click', onDel);
      pad.appendChild(btn);
    } else {
      const btn = document.createElement('button');
      btn.className = 'pin-key';
      btn.textContent = k;
      btn.addEventListener('click', () => onInput(k));
      pad.appendChild(btn);
    }
  });
}
function updateDots(dotsId, filled) {
  const dots = document.getElementById(dotsId);
  if (!dots) return;
  dots.querySelectorAll('.dot').forEach((d,i) => {
    d.classList.toggle('filled', i < filled);
  });
}
function shakeEl(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.transform = 'translateX(10px)';
  setTimeout(()=>{ el.style.transform='translateX(-10px)'; },60);
  setTimeout(()=>{ el.style.transform='translateX(6px)'; },120);
  setTimeout(()=>{ el.style.transform='translateX(0)'; },180);
}

/* ════════════════════════════════════════════
   SETTINGS SCREEN
════════════════════════════════════════════ */
function escHtml(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function mkField(label, key, value, placeholder, multi=false, inputType='text') {
  const val = escHtml(value||'');
  const ph  = escHtml(placeholder);
  if (multi) {
    return `<div class="field-wrap">
      <label class="f-label">${label}</label>
      <textarea class="input multi" data-field="${key}" placeholder="${ph}">${val}</textarea>
    </div>`;
  }
  return `<div class="field-wrap">
    <label class="f-label">${label}</label>
    <input class="input" type="${inputType}" data-field="${key}" value="${val}" placeholder="${ph}">
  </div>`;
}
function buildPatternHTML(d) {
  return d.pattern.map((step, i) => {
    const cName = escHtml(d.contacts[step.ci]?.name || `通報先${step.ci+1}`);
    return `<div class="step-card">
      <div class="step-order">
        <span class="step-num">${i+1}</span>
        <button class="step-arrow" data-move="-1" data-si="${i}">▲</button>
        <button class="step-arrow" data-move="1"  data-si="${i}">▼</button>
      </div>
      <div style="flex:1;display:flex;flex-direction:column;gap:8px">
        <div class="sf-label">発信先</div>
        <div class="picker">
          <button class="picker-arrow" data-ci="-1" data-si="${i}">‹</button>
          <span class="picker-val">${cName}</span>
          <button class="picker-arrow" data-ci="1"  data-si="${i}">›</button>
        </div>
        <div class="sf-label">応答なし → 次へ（秒）</div>
        <div class="sec-ctrl">
          <button class="sec-arrow" data-sec="-1" data-si="${i}">－</button>
          <div class="sec-num" data-sec-val="${i}">${step.sec}</div>
          <button class="sec-arrow" data-sec="1" data-si="${i}">＋</button>
        </div>
      </div>
      <button class="remove-step" data-si="${i}">✕</button>
    </div>`;
  }).join('');
}

function renderSettings() {
  const d = editState;
  const el = document.getElementById('tab-settings');
  const MLABEL = {tap1:'👆 １回タップ',tap2:'✌️ ２回タップ',tap3:'🖖 ３回タップ',hold:'⏱️ 長押し'};

  el.innerHTML = `<div class="settings-wrap">

    <!-- 通報方法 -->
    <div class="sec">
      <div class="sec-title">通報方法</div>
      <div class="method-grid">
        ${['tap1','tap2','tap3','hold'].map(m=>`
          <button class="method-opt${d.method===m?' active':''}" data-method="${m}">${MLABEL[m]}</button>`).join('')}
      </div>
      <div id="hold-sec-row" class="${d.method!=='hold'?'hidden':''}">
        <div class="hold-row">
          <div style="flex:1">
            <div class="hold-label">長押し時間（秒）</div>
            <div class="hold-sub">何秒押したら通報するか</div>
          </div>
          <div class="sec-ctrl">
            <button class="sec-arrow" id="hold-minus">－</button>
            <div class="sec-num" id="hold-val">${d.holdSec}</div>
            <button class="sec-arrow" id="hold-plus">＋</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 本人情報 -->
    <div class="sec">
      <div class="sec-title">本人情報（通報時にSMSで自動送信）</div>
      <div class="sec-note">通報先に自動送信されます。正確に入力してください。</div>
      <div class="card">
        ${mkField('📨 SMSに追加するメッセージ（任意）','person.smsNote',d.person.smsNote,'例：助けてください！玄関は開いています。',true)}
      </div>
      <div class="card">
        ${mkField('氏名（フルネーム）','person.name',d.person.name,'田中 花子')}
        ${mkField('読み仮名','person.kana',d.person.kana,'タナカ ハナコ')}
        ${mkField('生年月日 / 年齢','person.birth',d.person.birth,'昭和40年5月3日 / 60歳')}
        ${mkField('性別','person.gender',d.person.gender,'女性')}
      </div>
      <div class="card">
        ${mkField('住所（番地まで）','person.address',d.person.address,'岐阜県○○市○○町1-2-3')}
        ${mkField('部屋番号・建物名','person.room',d.person.room,'○○マンション 203号室')}
        ${mkField('電話番号','person.tel',d.person.tel,'090-0000-0000','tel')}
      </div>
      <div class="card">
        ${mkField('家族構成','person.family',d.person.family,'夫（田中太郎・70歳）',true)}
        ${mkField('緊急連絡先（氏名・続柄・電話番号）','person.emergency',d.person.emergency,'長男 田中一郎 090-1111-2222',true)}
      </div>
      <div class="card">
        ${mkField('かかりつけ医（病院名・電話）','person.doctor',d.person.doctor,'○○クリニック 058-000-0000',true)}
        ${mkField('搬送希望病院','person.hospital',d.person.hospital,'第1：○○市民病院',true)}
      </div>
      <div class="card">
        ${mkField('既往歴・持病','person.history',d.person.history,'高血圧、糖尿病',true)}
        ${mkField('服用中の薬','person.meds',d.person.meds,'ワーファリン',true)}
        ${mkField('アレルギー','person.allergy',d.person.allergy,'ペニシリン系')}
        ${mkField('血液型','person.blood',d.person.blood,'A型 Rh+')}
        ${mkField('特記事項','person.notes',d.person.notes,'ペースメーカー装着',true)}
      </div>
    </div>

    <!-- 通報先 -->
    <div class="sec">
      <div class="sec-title">通報先（最大５人）</div>
      <div class="sec-note">発信中は名前・番号は画面に表示されません</div>
      ${d.contacts.map((c,i)=>`
        <div class="contact-card">
          <div class="badge">${i+1}</div>
          <div style="flex:1;display:flex;flex-direction:column;gap:6px">
            <input class="input" type="text" data-field="contacts.${i}.name"
              value="${escHtml(c.name)}" placeholder="名前 ${i+1}">
            <input class="input" type="tel" data-field="contacts.${i}.phone"
              value="${escHtml(c.phone)}" placeholder="電話番号">
          </div>
        </div>`).join('')}
    </div>

    <!-- 発信パターン -->
    <div class="sec">
      <div class="sec-title">発信パターン</div>
      <div class="sec-note">同じ人を何度でも並べられます（例：1→2→1→2）</div>
      <div class="preset-row">
        <span class="preset-label">プリセット：</span>
        <button class="pill" data-preset="1">1のみ</button>
        <button class="pill" data-preset="123">1→2→3</button>
        <button class="pill" data-preset="1212">1→2→1→2</button>
      </div>
      <div id="pattern-list">${buildPatternHTML(d)}</div>
      <button id="add-step-btn" class="add-step-btn">＋ ステップを追加</button>
    </div>

    <!-- 最後の動作 -->
    <div class="sec">
      <div class="sec-title">全員に繋がらなかった場合</div>
      <div class="toggle-row">
        <button class="toggle-opt${d.afterLast==='loop'?' active':''}" data-after="loop">🔄 最初から繰り返す</button>
        <button class="toggle-opt${d.afterLast==='stop'?' active':''}" data-after="stop">⏹ 終了する</button>
      </div>
    </div>

    <!-- ボタン設定 -->
    <div class="sec">
      <div class="sec-title">ボタン設定</div>
      <div class="card">
        ${mkField('左ボタン ラベル','btn1.label',d.btn1.label,'救急ネット')}
        ${mkField('左ボタン URL','btn1.url',d.btn1.url,'https://...','url')}
      </div>
      <div class="card">
        ${mkField('右ボタン ラベル','btn2.label',d.btn2.label,'家族に連絡')}
        ${mkField('右ボタン 電話番号','btn2.phone',d.btn2.phone,'090-0000-0000','tel')}
      </div>
    </div>

    <!-- PINロック -->
    <div class="sec">
      <div class="sec-title">設定ロック（PIN）</div>
      <div class="pin-settings-row">
        <div style="flex:1">
          <div class="pin-settings-label">🔐 PINを変更する</div>
          <div class="pin-settings-sub">現在のPIN：●●●●</div>
        </div>
        <button id="change-pin-btn" class="pin-change-btn">変更</button>
      </div>
    </div>

    <button id="save-btn" class="save-btn">保存する</button>
    <div class="save-indicator" id="save-indicator"></div>
    <div class="foot-note">生命の危険がある場合は\n119番・110番へ直接電話してください</div>
    <div style="height:20px"></div>
  </div>`;

  attachSettingsEvents();
}

function attachSettingsEvents() {
  const el = document.getElementById('tab-settings');

  // フィールド変更
  el.addEventListener('input', e => {
    const field = e.target.dataset.field;
    if (!field) return;
    const parts = field.split('.');
    let obj = editState;
    for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
    obj[parts[parts.length-1]] = e.target.value;
  });

  // 通報方法
  el.querySelectorAll('[data-method]').forEach(btn => {
    btn.addEventListener('click', () => {
      editState.method = btn.dataset.method;
      btn.closest('.method-grid').querySelectorAll('.method-opt').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const holdRow = document.getElementById('hold-sec-row');
      if (holdRow) holdRow.classList.toggle('hidden', editState.method !== 'hold');
    });
  });

  // 長押し時間
  document.getElementById('hold-minus')?.addEventListener('click', () => {
    editState.holdSec = Math.max(1, editState.holdSec - 1);
    document.getElementById('hold-val').textContent = editState.holdSec;
  });
  document.getElementById('hold-plus')?.addEventListener('click', () => {
    editState.holdSec = Math.min(10, editState.holdSec + 1);
    document.getElementById('hold-val').textContent = editState.holdSec;
  });

  // 最後の動作
  el.querySelectorAll('[data-after]').forEach(btn => {
    btn.addEventListener('click', () => {
      editState.afterLast = btn.dataset.after;
      el.querySelectorAll('.toggle-opt').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });

  // プリセット
  el.querySelectorAll('[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.preset;
      if (p==='1')    editState.pattern=[{ci:0,sec:4}];
      if (p==='123')  editState.pattern=[{ci:0,sec:4},{ci:1,sec:4},{ci:2,sec:4}];
      if (p==='1212') editState.pattern=[{ci:0,sec:4},{ci:1,sec:4},{ci:0,sec:4},{ci:1,sec:4}];
      refreshPatternList();
    });
  });

  // パターン操作（委譲）
  document.getElementById('pattern-list')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-move],[data-ci],[data-sec],[data-si].remove-step,[class~=remove-step]');
    if (!btn) return;
    const si = parseInt(btn.dataset.si ?? btn.closest('[data-si]')?.dataset.si);
    if (isNaN(si)) return;

    if ('data-move' in btn.dataset) {
      const j = si + parseInt(btn.dataset.move);
      if (j < 0 || j >= editState.pattern.length) return;
      [editState.pattern[si], editState.pattern[j]] = [editState.pattern[j], editState.pattern[si]];
      refreshPatternList();
    } else if ('data-ci' in btn.dataset) {
      editState.pattern[si].ci = Math.max(0, Math.min(4, editState.pattern[si].ci + parseInt(btn.dataset.ci)));
      refreshPatternList();
    } else if ('data-sec' in btn.dataset) {
      editState.pattern[si].sec = Math.max(1, Math.min(999, editState.pattern[si].sec + parseInt(btn.dataset.sec)));
      refreshPatternList();
    } else if (btn.classList.contains('remove-step')) {
      if (editState.pattern.length <= 1) { alert('最低1ステップ必要です'); return; }
      editState.pattern.splice(si, 1);
      refreshPatternList();
    }
  });

  // ステップ追加
  document.getElementById('add-step-btn')?.addEventListener('click', () => {
    editState.pattern.push({ci:0,sec:4});
    refreshPatternList();
  });

  // PIN変更
  document.getElementById('change-pin-btn')?.addEventListener('click', openPinModal);

  // 保存
  document.getElementById('save-btn')?.addEventListener('click', () => {
    Object.assign(state, deepClone(editState));
    saveData();
    renderHome();
    const ind = document.getElementById('save-indicator');
    const btn = document.getElementById('save-btn');
    if (btn) { btn.textContent = '✅ 保存しました'; btn.classList.add('done'); }
    if (ind) ind.textContent = '';
    setTimeout(() => {
      if (btn) { btn.textContent = '保存する'; btn.classList.remove('done'); }
    }, 2200);
  });
}

function refreshPatternList() {
  const el = document.getElementById('pattern-list');
  if (el) el.innerHTML = buildPatternHTML(editState);
}

/* ════════════════════════════════════════════
   INIT
════════════════════════════════════════════ */
function init() {
  // Service Worker 登録
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(()=>{});
  }

  // タブバー
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => showTab(btn.dataset.tab));
  });

  // SOSボタン
  const sosBtn = document.getElementById('sos-btn');
  if (sosBtn) {
    sosBtn.addEventListener('click', handlePress);
    sosBtn.addEventListener('touchstart', e => { e.preventDefault(); handlePressIn(); }, {passive:false});
    sosBtn.addEventListener('touchend',   e => { e.preventDefault(); handlePressOut(); handlePress(); }, {passive:false});
    sosBtn.addEventListener('mousedown',  () => handlePressIn());
    sosBtn.addEventListener('mouseup',    () => handlePressOut());
    sosBtn.addEventListener('mouseleave', () => handlePressOut());
  }

  // クイックボタン
  document.getElementById('quick-btn1')?.addEventListener('click', () => {
    if (state.btn1.url) window.open(state.btn1.url, '_blank');
  });
  document.getElementById('quick-btn2')?.addEventListener('click', () => {
    if (!state.btn2.phone) return;
    const body = buildSmsBody(state.person);
    openSms([state.btn2.phone.replace(/[^\d+]/g,'')], body);
  });

  // PIN変更モーダル キャンセル
  document.getElementById('modal-cancel-btn')?.addEventListener('click', closePinModal);

  // 設定タブを閉じたらロック解除状態をリセット
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab !== 'settings') {
        settingsUnlocked = false;
        editState = null;
      }
    });
  });

  renderHome();
}

init();
