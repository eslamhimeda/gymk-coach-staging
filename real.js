/* ============================================================================
   GYMK Coach — real backend layer (Supabase)
   Master (Eslam) approves every coach account and every extra coach
   device. New coaches sign up with a one-time master invite code plus
   username+password; their real email is stored for confirmation/contact/
   recovery only and no email is sent, so email rate limits cannot block
   signup. Coach login is username+password, with the existing master/
   existing-coach email magic link and email+password as fallback. A new
   coach stays pending (no coach data) until master approval, with one
   approved device by default. Master may also work as a coach.
   Trainee login: username+password ONLY. Trainee accounts are issued by the
   coach (Edge Function coach-trainee-admin) with a temporary password the
   trainee must change on first login; there is no trainee self-signup and
   no trainee magic link. Internally a username maps to
   username@trainee.gymkcoach.local for signInWithPassword — that internal
   email is never shown in the UI. Each browser keeps a persistent device
   UUID (localStorage gymk_device_id) sent as the x-device-id header; a
   trainee's data loads only from a coach-approved device. WhatsApp is
   profile contact data for wa.me buttons only — never a login credential.
   ============================================================================ */
(function(){
'use strict';
const cfg = window.GYMK_CONFIG || {};
const configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY &&
  cfg.SUPABASE_URL.indexOf('PASTE_') !== 0 && cfg.SUPABASE_ANON_KEY.indexOf('PASTE_') !== 0);
const REAL = {
  configured, sb:null, user:null, profile:null, coach:null,
  inviteToken: parseInviteToken(), needsProfile:false, needsInvite:false,
  authRole: null, authMode:'magic', authDraft:{}, passwordMsg:'', passwordError:'',
  busy:false, loadingFor:null, inviteConflict:false,
  programmeIdByTrainee:{}, versionByTrainee:{}, persistTimers:{}, customSignedUrls:{}, customDraft:null,
  deviceId: getDeviceId(), deviceLabel: deviceLabel(), deviceStatus:null,
  gate:null, gateMsg:'', passwordChangedPendingComplete:false,
  devicesByTrainee:{}, pendingDevices:[], devicesError:'',
  credDraft:{}, credSuccess:null, credError:'', adminBusy:'', adminError:'',
  resetFor:null, resetDraft:{},
  masterCoaches:[], masterError:'', masterResetFor:null, masterResetDraft:{},
  masterLimitDraft:{}, masterCredSuccess:null,
  masterInviteDraft:{name:'', whatsapp:''}, masterInviteError:'',
  masterInviteCode:null, masterInviteBusy:false
};
REAL.authRole = REAL.inviteToken ? 'trainee' : 'coach';

/* ---------- in-page confirmation modal ---------- */
/* Native browser dialogs are intentionally not used: this Arabic RTL modal
   works the same on phones and in embedded/automated browsers. Identical
   pending requests share one promise, so a double tap cannot run an action
   twice. Distinct requests queue and are shown one at a time. */
const confirmQueue = [];
const confirmPendingByKey = new Map();
let confirmModalOpen = false;
let confirmModalSeq = 0;
function askConfirm(message, options){
  const opts = options || {};
  const text = String(message || '');
  const confirmLabel = String(opts.confirmLabel || 'تأكيد');
  const cancelLabel = String(opts.cancelLabel || 'إلغاء');
  const danger = !!opts.danger;
  const key = [text, confirmLabel, cancelLabel, danger ? 'danger' : 'normal'].join('\u0000');
  if(confirmPendingByKey.has(key)) return confirmPendingByKey.get(key);
  const promise = new Promise(resolve => {
    confirmQueue.push({message:text, title:String(opts.title || 'تأكد قبل ما تكمل'),
      confirmLabel, cancelLabel, danger, resolve});
    showNextConfirmModal();
  });
  confirmPendingByKey.set(key, promise);
  promise.then(() => {
    if(confirmPendingByKey.get(key) === promise) confirmPendingByKey.delete(key);
  });
  return promise;
}
function showNextConfirmModal(){
  if(confirmModalOpen || !confirmQueue.length) return;
  confirmModalOpen = true;
  const req = confirmQueue.shift();
  const seq = ++confirmModalSeq;
  const previousFocus = document.activeElement;
  const previousOverflow = document.body.style.overflow;

  const backdrop = document.createElement('div');
  backdrop.className = 'gymkConfirmBackdrop';
  const dialog = document.createElement('section');
  dialog.className = 'gymkConfirmDialog' + (req.danger ? ' danger' : '');
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'gymkConfirmTitle-' + seq);
  dialog.setAttribute('aria-describedby', 'gymkConfirmMessage-' + seq);
  dialog.setAttribute('dir', 'rtl');
  dialog.setAttribute('lang', 'ar');

  const icon = document.createElement('div');
  icon.className = 'gymkConfirmIcon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '!';
  const title = document.createElement('h2');
  title.className = 'gymkConfirmTitle';
  title.id = 'gymkConfirmTitle-' + seq;
  title.textContent = req.title;
  const message = document.createElement('p');
  message.className = 'gymkConfirmMessage';
  message.id = 'gymkConfirmMessage-' + seq;
  message.textContent = req.message;

  const actions = document.createElement('div');
  actions.className = 'gymkConfirmActions';
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn ' + (req.danger ? 'dangerAction' : 'pri');
  confirmBtn.textContent = req.confirmLabel;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn ghost';
  cancelBtn.textContent = req.cancelLabel;
  actions.appendChild(confirmBtn);
  actions.appendChild(cancelBtn);
  dialog.appendChild(icon);
  dialog.appendChild(title);
  dialog.appendChild(message);
  dialog.appendChild(actions);
  backdrop.appendChild(dialog);

  let settled = false;
  function finish(value){
    if(settled) return;
    settled = true;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    document.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
    document.body.classList.remove('gymkConfirmOpen');
    document.body.style.overflow = previousOverflow;
    confirmModalOpen = false;
    if(previousFocus && document.body.contains(previousFocus) &&
       typeof previousFocus.focus === 'function'){
      try{ previousFocus.focus({preventScroll:true}); }catch(e){ previousFocus.focus(); }
    }
    req.resolve(!!value);
    showNextConfirmModal();
  }
  function onKeyDown(event){
    if(event.key === 'Escape'){
      event.preventDefault();
      event.stopPropagation();
      finish(false);
      return;
    }
    if(event.key !== 'Tab') return;
    const focusable = [confirmBtn, cancelBtn].filter(btn => !btn.disabled);
    if(!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if(event.shiftKey && document.activeElement === first){
      event.preventDefault(); last.focus();
    }else if(!event.shiftKey && document.activeElement === last){
      event.preventDefault(); first.focus();
    }else if(focusable.indexOf(document.activeElement) < 0){
      event.preventDefault(); (req.danger ? cancelBtn : confirmBtn).focus();
    }
  }
  confirmBtn.addEventListener('click', () => finish(true));
  cancelBtn.addEventListener('click', () => finish(false));
  backdrop.addEventListener('pointerdown', event => {
    if(event.target === backdrop) finish(false);
  });
  document.addEventListener('keydown', onKeyDown, true);
  document.body.classList.add('gymkConfirmOpen');
  document.body.style.overflow = 'hidden';
  document.body.appendChild(backdrop);
  const initialFocus = req.danger ? cancelBtn : confirmBtn;
  if(typeof requestAnimationFrame === 'function') requestAnimationFrame(() => initialFocus.focus());
  else setTimeout(() => initialFocus.focus(), 0);
}
/* ---------- end in-page confirmation modal ---------- */

/* ---------- device identity (persistent per browser) ---------- */
function newUuid(){
  try{ if(window.crypto && crypto.randomUUID) return crypto.randomUUID(); }catch(e){}
  const b = new Uint8Array(16);
  try{ crypto.getRandomValues(b); }
  catch(e){ for(let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); }
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return h.slice(0,8) + '-' + h.slice(8,12) + '-' + h.slice(12,16) + '-' + h.slice(16,20) + '-' + h.slice(20);
}
function getDeviceId(){
  let id = null;
  try{ id = localStorage.getItem('gymk_device_id'); }catch(e){}
  if(!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)){
    id = newUuid();
    try{ localStorage.setItem('gymk_device_id', id); }catch(e){}
  }
  return id;
}
function deviceLabel(){
  const ua = String(navigator.userAgent || '');
  let os = '';
  if(/android/i.test(ua)) os = 'Android';
  else if(/iphone/i.test(ua)) os = 'iPhone';
  else if(/ipad/i.test(ua)) os = 'iPad';
  else if(/windows/i.test(ua)) os = 'Windows';
  else if(/macintosh|mac os/i.test(ua)) os = 'Mac';
  else if(/linux/i.test(ua)) os = 'Linux';
  let br = '';
  if(/samsungbrowser/i.test(ua)) br = 'Samsung Internet';
  else if(/edg\//i.test(ua)) br = 'Edge';
  else if(/firefox/i.test(ua)) br = 'Firefox';
  else if(/chrome|crios/i.test(ua)) br = 'Chrome';
  else if(/safari/i.test(ua)) br = 'Safari';
  const kind = /ipad/i.test(ua) ? 'تابلت'
    : /android|iphone|mobile/i.test(ua) ? 'موبايل'
    : /windows|macintosh|mac os|linux/i.test(ua) ? 'لاب/كمبيوتر' : 'جهاز';
  const label = [kind, [os, br].filter(Boolean).join(' — ')].filter(Boolean).join(' — ');
  return label || String(navigator.platform || 'جهاز').slice(0, 40);
}
/* ---------- trainee username ---------- */
function normalizeUsername(raw){ return String(raw || '').trim().toLowerCase(); }
function usernameError(raw){
  const u = normalizeUsername(raw);
  if(!u) return 'اكتب اسم المستخدم الأول.';
  if(u.length < 3 || u.length > 32 || !/^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$/.test(u))
    return 'اسم المستخدم لازم يبقى من 3 لـ 32 حرف، وحروف إنجليزي صغيرة وأرقام و . أو _ أو - بس، من غير مسافات.';
  return '';
}
function internalEmail(username){ return normalizeUsername(username) + '@trainee.gymkcoach.local'; }
function isInternalEmail(email){ return /@(trainee|coach)\.gymkcoach\.local$/i.test(String(email || '')); }
/* ---------- coach invite code + username login ---------- */
function normalizeCoachInviteCode(raw){
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}
function coachInviteCodeError(raw){
  const code = normalizeCoachInviteCode(raw);
  if(!code) return 'اكتب كود الدعوة اللي الماستر بعته لك الأول.';
  if(!/^GYMK-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/.test(code))
    return 'كود الدعوة مش بصيغة صح — انسخه زي ما وصلك بالظبط: GYMK-XXXX-XXXX-XXXX.';
  return '';
}
function coachLoginIdentifier(raw){
  const v = String(raw || '').trim();
  if(v.indexOf('@') >= 0) return {kind:'email', value:v.toLowerCase()};
  return {kind:'username', value:normalizeUsername(v)};
}
/* ---------- temporary password + strength ---------- */
function generateTempPassword(){
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*?-_'];
  const all = sets.join('');
  const rnd = n => {
    const b = new Uint32Array(1);
    try{ crypto.getRandomValues(b); return b[0] % n; }
    catch(e){ return Math.floor(Math.random() * n); }
  };
  const chars = sets.map(set => set[rnd(set.length)]);
  while(chars.length < 14) chars.push(all[rnd(all.length)]);
  for(let i = chars.length - 1; i > 0; i--){ const j = rnd(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}
function passwordStrength(pw){
  const v = String(pw || '');
  let score = 0;
  if(v.length >= 8) score++;
  if(v.length >= 12) score++;
  if(/[a-z]/.test(v) && /[A-Z]/.test(v)) score++;
  if(/[0-9]/.test(v)) score++;
  if(/[^A-Za-z0-9]/.test(v)) score++;
  const label = !v ? '' : score <= 2 ? 'ضعيفة' : score <= 3 ? 'متوسطة' : 'قوية';
  return {score, pct: Math.min(100, score * 20), label};
}
function deviceGateState(status){
  const st = String(status || '').toLowerCase();
  if(st === 'approved') return 'approved';
  if(st === 'pending') return 'pending';
  if(st === 'rejected') return 'rejected';
  if(st === 'revoked') return 'revoked';
  return 'unknown';
}
function isMasterProfile(profile){ return !!(profile && profile.role === 'master'); }
function isCoachLikeProfile(profile){ return !!(profile && (profile.role === 'coach' || profile.role === 'master')); }
function roleLabelAr(role){ return role === 'master' ? 'ماستر' : role === 'coach' ? 'مدرب' : 'متدرب'; }
function coachGateState(profile, gate){
  if(!profile) return 'deviceError';
  if(profile.access_disabled || profile.coach_status === 'disabled')
    return profile.role === 'coach' ? 'coachDisabled' : 'disabled';
  if(profile.role === 'coach' && profile.coach_status === 'pending') return 'coachPending';
  if(profile.role === 'coach' && profile.coach_status === 'rejected') return 'coachRejected';
  if(profile.must_change_password) return 'mustChange';
  const g = String(gate || '').toLowerCase();
  if(g === 'approved') return 'approved';
  if(profile.role === 'coach' && g === 'pending') return 'coachDevicePending';
  if(profile.role === 'coach' && g === 'rejected') return 'coachDeviceRejected';
  if(profile.role === 'coach' && g === 'revoked') return 'coachDeviceRevoked';
  return deviceGateState(g);
}
function masterPendingCounts(coaches){
  const list = Array.isArray(coaches) ? coaches : [];
  return {
    pendingCoaches: list.filter(c => c.role === 'coach' && c.coach_status === 'pending').length,
    pendingDevices: list.reduce((n,c) => n + ((c.devices || []).filter(d => d.status === 'pending').length), 0),
    coaches: list.filter(c => c.role === 'coach').length
  };
}
function credMessage(opts){
  const o = opts || {};
  const lines = ['أهلًا ' + (o.name || '') + '، ده حسابك على GYMK Coach:', o.link || appBase()];
  if(o.username){ lines.push('اسم المستخدم:', o.username); }
  lines.push(o.reset ? 'كلمة السر المؤقتة الجديدة:' : 'كلمة السر المؤقتة:', o.tempPassword || '');
  lines.push('ادخل من «دخول المتدرب» باسم المستخدم وكلمة السر المؤقتة، وأول مرة هتغيّر كلمة السر لواحدة من اختيارك.');
  lines.push('لو دخلت من موبايل جديد، استنى موافقة المدرب على الجهاز قبل ما برنامجك يظهر.');
  if(!o.username) lines.push('الحساب ده قديم ومن غير اسم مستخدم — كلّم مدربك يأكد لك هتدخل بإيه بالظبط.');
  return lines.join('\n');
}

function isValidInviteToken(token){
  // create_invite() issues gymk_ + 16 random bytes as hex (32 hex chars).
  // Anything else (fake/test/typo tokens) must never be persisted as a
  // pending invite, or it traps the browser in trainee-locked state.
  return /^gymk_[0-9a-f]{32}$/i.test(String(token || '').trim());
}
function parseInviteToken(){
  try{
    const q = new URLSearchParams(location.search).get('invite');
    if(q) return isValidInviteToken(q) ? q.trim() : null;
    const h = location.hash.replace(/^#/, '');
    const hp = new URLSearchParams(h.indexOf('=') >= 0 ? h : '');
    const t = (hp.get('invite') || '').trim();
    return isValidInviteToken(t) ? t : null;
  }catch(e){ return null; }
}
function urlHadInvalidInvite(){
  try{
    const q = new URLSearchParams(location.search).get('invite');
    if(q) return !isValidInviteToken(q);
    const h = location.hash.replace(/^#/, '');
    const hp = new URLSearchParams(h.indexOf('=') >= 0 ? h : '');
    const t = (hp.get('invite') || '').trim();
    return !!t && !isValidInviteToken(t);
  }catch(e){ return false; }
}
function extractInviteToken(value){
  const v = String(value || '').trim();
  if(!v) return null;
  // Whole WhatsApp message pasted: token may appear in the link and/or alone
  // on its own line. Prefer the gymk_ token anywhere in the text.
  const gymk = v.match(/gymk_[A-Za-z0-9_-]+/);
  if(gymk) return isValidInviteToken(gymk[0]) ? gymk[0] : null;
  try{
    const u = new URL(v);
    const q = u.searchParams.get('invite');
    if(q) return isValidInviteToken(q) ? q.trim() : null;
    const hp = new URLSearchParams(u.hash.replace(/^#/, ''));
    if(hp.get('invite')){ const t = hp.get('invite').trim(); return isValidInviteToken(t) ? t : null; }
  }catch(e){}
  const m = v.match(/[?&#]invite=([A-Za-z0-9_-]+)/);
  if(m) return isValidInviteToken(m[1]) ? m[1] : null;
  // Single pasted code only; never send a whole message as a token.
  if(!/\s/.test(v)){ const t = v.replace(/^[<("']+|[>)"'.,;:!?]+$/g, ''); return isValidInviteToken(t) ? t : null; }
  return null;
}
function appBase(){
  if(cfg.APP_BASE_URL) return cfg.APP_BASE_URL;
  return location.origin + location.pathname;
}
function inviteLink(token){
  const base = appBase();
  return base + (base.indexOf('?') >= 0 ? '&' : '?') + 'invite=' + encodeURIComponent(token);
}
const PENDING_INVITE_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // matches invite validity
function pendingInvite(){
  let saved = null;
  try{ saved = JSON.parse(localStorage.getItem('gymk_pending_invite') || sessionStorage.getItem('gymk_pending_invite') || 'null'); }catch(e){ saved = null; }
  if(!saved || !isValidInviteToken(saved.token) ||
     !saved.savedAt || (Date.now() - saved.savedAt) > PENDING_INVITE_MAX_AGE){
    if(saved) clearPendingInvite(); // fake/stale pending invite must not trap the browser
    return null;
  }
  return saved;
}
function savePendingInvite(patch){
  const cur = pendingInvite() || {};
  const next = Object.assign({}, cur, patch || {});
  if(!isValidInviteToken(next.token)){ clearPendingInvite(); return; }
  // Preserve the original savedAt for the same token so reloads cannot
  // extend a pending invite forever.
  next.savedAt = (cur.token === next.token && cur.savedAt) ? cur.savedAt : Date.now();
  try{ localStorage.setItem('gymk_pending_invite', JSON.stringify(next)); }catch(e){}
  try{ sessionStorage.setItem('gymk_pending_invite', JSON.stringify(next)); }catch(e){}
}
function clearPendingInvite(){
  try{ localStorage.removeItem('gymk_pending_invite'); }catch(e){}
  try{ sessionStorage.removeItem('gymk_pending_invite'); }catch(e){}
}
REAL.inviteFromStorage = false;
REAL.inviteInvalid = urlHadInvalidInvite();
(function restorePendingInvite(){
  const saved = pendingInvite();
  if(REAL.inviteToken) savePendingInvite({token: REAL.inviteToken, role:'trainee'});
  else if(saved && saved.token){ REAL.inviteToken = saved.token; REAL.inviteFromStorage = true; }
  // A legacy invite link lands on the trainee tab with a notice; it never
  // creates an account by itself anymore.
  if(REAL.inviteToken) REAL.authRole = 'trainee';
})();
function syncAuthRole(){
  if(REAL.authRole !== 'coach' && REAL.authRole !== 'trainee')
    REAL.authRole = REAL.inviteToken ? 'trainee' : 'coach';
  return REAL.authRole;
}
function cancelPendingInvite(){
  REAL.inviteToken = null; REAL.inviteFromStorage = false; REAL.inviteInvalid = false;
  REAL.inviteConflict = false; REAL.needsInvite = false;
  clearPendingInvite();
  const p = pendingProfile();
  if(p) savePending(Object.assign({}, p, {role:'coach', invite:null}));
  REAL.authRole = 'coach'; S.mode = 'coach'; S.authError = '';
  REAL.authMsg = 'اتشال لينك الدعوة القديم من الجهاز ده ✓ تقدر تدخل كمدرب من هنا، والمتدرب بيدخل باسم المستخدم وكلمة السر اللي مدربه عملهاله.';
  try{ history.replaceState(null, '', appBase()); }catch(e){}
  render();
}
function waE164(raw){
  const d = waNum(raw || '');
  return d ? '+' + d : null;
}
function errAr(err, ctx){
  const code = String((err && err.code) || '');
  const m = code + ' ' + String((err && (err.message || err.code)) || err || '');
  if(/COACH_PENDING_APPROVAL|coachPending/i.test(m)) return 'حساب المدرب لسه مستني موافقة الماستر — أول ما يوافق على حسابك وجهازك هتقدر تدخل لوحتك.';
  if(/COACH_REJECTED|coachRejected/i.test(m)) return 'طلب حساب المدرب اترفض من الماستر — كلّم إدارة GYMK Coach لو ده غلط.';
  if(/COACH_NOT_APPROVED/i.test(m)) return 'حساب المدرب لسه مش معتمد من الماستر، فالعملية دي مش متاحة دلوقتي.';
  if(/MASTER_ONLY/i.test(m)) return 'العملية دي للماستر بس — المدرب ما يقدرش يوافق على حسابه أو جهاز إضافي بنفسه.';
  if(/profiles_coach_whatsapp_unique|coach_whatsapp.*unique/i.test(m)) return 'رقم الواتساب ده مستخدم في حساب مدرب تاني — كل مدرب له حساب واحد. ادخل بحسابك الأصلي أو كلّم الماستر.';
  if(/COACH_INVITE_NOT_FOUND/i.test(m)) return 'كود الدعوة ده مش موجود — راجعه زي ما وصلك، أو اطلب من الماستر كود جديد.';
  if(/COACH_INVITE_USED/i.test(m)) return 'كود الدعوة ده اتستخدم خلاص — كل كود بيشتغل مرة واحدة. اطلب من الماستر كود جديد.';
  if(/COACH_INVITE_EXPIRED/i.test(m)) return 'كود الدعوة ده صلاحيته خلصت — اطلب من الماستر كود جديد.';
  if(/COACH_INVITE_REVOKED/i.test(m)) return 'كود الدعوة ده اتلغى من الماستر — اطلب منه كود جديد.';
  if(/COACH_INVITE_WHATSAPP_MISMATCH/i.test(m)) return 'كود الدعوة ده مربوط برقم واتساب تاني — سجل بنفس الرقم اللي الدعوة اتبعتت عليه، أو اطلب من الماستر دعوة جديدة.';
  if(/COACH_INVITE_INVALID/i.test(m)) return 'كود الدعوة مش بصيغة صح — انسخه زي ما وصلك بالظبط: GYMK-XXXX-XXXX-XXXX.';
  if(/COACH_INVITE_CLAIMED/i.test(m)) return 'الكود ده بيتم استخدامه دلوقتي — استنى دقيقة وجرب تاني، أو اطلب من الماستر كود جديد.';
  if(/EMAIL_TAKEN/i.test(m)) return 'الإيميل ده له حساب بالفعل — ادخل باسم المستخدم أو الإيميل وكلمة السر، أو كلّم الماستر.';
  if(/WHATSAPP_TAKEN/i.test(m)) return 'رقم الواتساب ده مستخدم في حساب مدرب تاني — كل مدرب له حساب واحد. ادخل بحسابك الأصلي أو كلّم الماستر.';
  if(/USERNAME_RESERVED/i.test(m)) return 'اسم المستخدم ده محجوز — اختار اسم تاني.';
  if(/USERNAME_TAKEN|username.*(taken|exists|already)/i.test(m))
    return ctx === 'coach'
      ? 'اسم المستخدم ده مستخدم قبل كده — اختار اسم مستخدم تاني.'
      : 'اسم المستخدم ده مستخدم قبل كده — اختار اسم مستخدم تاني للمتدرب.';
  if(/USERNAME_INVALID|INVALID_USERNAME/i.test(m)) return 'اسم المستخدم مش مظبوط — لازم يبقى من 3 لـ 32 حرف، حروف إنجليزي صغيرة وأرقام و . أو _ أو - بس.';
  if(/ACCESS_DISABLED|ACCOUNT_DISABLED|access_disabled/i.test(m))
    return ctx === 'coach'
      ? 'حساب المدرب ده موقوف من الماستر — كلّم إدارة GYMK Coach عشان يفعّله تاني.'
      : 'حساب المتدرب ده موقوف من المدرب — كلّم مدربك عشان يفعّله تاني.';
  if(/DEVICE_PENDING/i.test(m)) return 'الجهاز ده لسه مستني موافقة المدرب — أول ما يوافق هتقدر تدخل وتشوف برنامجك.';
  if(/DEVICE_REJECTED/i.test(m)) return 'المدرب رفض الجهاز ده — كلّمه لو ده موبايلك فعلًا عشان يوافق عليه.';
  if(/DEVICE_REVOKED/i.test(m)) return 'موافقة الجهاز ده اتلغت من المدرب — كلّمه عشان يوافق على جهازك تاني.';
  if(/DEVICE_NOT_APPROVED|device.*not approved/i.test(m))
    return ctx === 'coach'
      ? 'الجهاز ده مش معتمد لسه — كل مدرب له جهاز واحد، وأي جهاز إضافي لازم موافقة الماستر.'
      : 'الجهاز ده مش معتمد لسه — استنى موافقة المدرب أو كلّمه يوافق عليه.';
  if(/MUST_CHANGE_PASSWORD/i.test(m)) return 'لازم تغيّر كلمة السر المؤقتة الأول قبل ما تكمل.';
  if(/TRAINEE_NOT_FOUND/i.test(m)) return 'المتدرب ده مش موجود أو مش مرتبط بيك — حدّث الصفحة وجرب تاني.';
  if(/NOT_COACH|COACH_REQUIRED|FORBIDDEN/i.test(m)) return 'العملية دي للمدرب بس، وحسابك الحالي مش مسجل كمدرب على المتدرب ده.';
  if(/DEVICE_NOT_FOUND/i.test(m)) return 'الجهاز ده مش موجود في الطلبات — حدّث الصفحة، ممكن يكون اتوافق عليه أو اترفض خلاص.';
  if(m.indexOf('INVITE_NOT_FOUND') >= 0) return 'لينك الدعوة مش صح أو اتكتب غلط — اطلب من مدربك يبعتلك اللينك من جديد.';
  if(m.indexOf('INVITE_USED') >= 0) return 'الدعوة دي اتفعّلت قبل كده بحساب تاني — اطلب من مدربك دعوة جديدة.';
  if(m.indexOf('INVITE_EXPIRED') >= 0) return 'الدعوة دي صلاحيتها خلصت — اطلب من مدربك لينك دعوة جديد.';
  if(m.indexOf('INVITE_REVOKED') >= 0) return 'الدعوة دي اتلغت من المدرب — كلمه يبعتلك واحدة جديدة.';
  if(m.indexOf('ALREADY_LINKED') >= 0) return 'حسابك مرتبط بمدرب تاني بالفعل — كلم مدربك الحالي أو الدعم قبل ما تربط حسابك بمدرب جديد.';
  if(m.indexOf('COACH_ONLY') >= 0) return 'الدعوات بيعملها حساب المدرب بس.';
  if(m.indexOf('TRAINEE_ONLY') >= 0) return 'انت داخل دلوقتي بحساب مدرب. عشان تفعّل دعوة متدرب سجل خروج وادخل بإيميل المتدرب، أو افتح لينك الدعوة في متصفح خاص/موبايل تاني.';
  if(m.indexOf('WHATSAPP_INVALID') >= 0) return 'رقم الواتساب مش مظبوط — اكتبه بصيغة 0100…';
  if(/invalid login credentials|invalid.*credentials|wrong password/i.test(m))
    return ctx === 'trainee'
      ? 'اسم المستخدم أو كلمة السر مش صح — راجعهم زي ما المدرب بعتهم لك بالظبط وجرب تاني. لو نسيت كلمة السر، كلّم مدربك يعملك كلمة سر مؤقتة جديدة.'
      : 'الإيميل أو كلمة السر مش صح — راجعهم وجرب تاني. لو لسه ما عملتش كلمة سر لحسابك، ادخل بلينك الإيميل الأول وبعدين اعمل كلمة سر من إعدادات حسابك.';
  if(/email not confirmed|confirm your email|not confirmed/i.test(m)) return 'الإيميل لسه ما اتأكدش — افتح إيميل التأكيد اللي وصلك ودوس اللينك، وبعدين ارجع ادخل بكلمة السر أو بلينك الدخول.';
  if(/user already registered|already registered|already exists/i.test(m)) return 'الإيميل ده له حساب بالفعل — ادخل بكلمة السر لو كنت عملتها، أو اطلب لينك دخول على الإيميل. نفس الإيميل ما ينفعش يبقى مدرب ومتدرب في نفس الوقت.';
  if(/weak password|password.*(short|weak|least|characters)|should be at least/i.test(m)) return 'كلمة السر ضعيفة أو قصيرة — اعمل كلمة سر 8 حروف على الأقل وفيها حروف وأرقام.';
  if(/same password|different from.*old|new password.*different/i.test(m)) return 'كلمة السر الجديدة لازم تبقى مختلفة عن كلمة السر الحالية.';
  if(/signups? not allowed|signup.*disabled|sign ups are disabled/i.test(m)) return 'إنشاء حسابات جديدة مقفول من إعدادات المشروع دلوقتي — ادخل بلينك الإيميل أو كلم مسؤول التطبيق يفعّل إنشاء الحسابات.';
  if(/auth session missing|session.*missing|not authenticated|jwt.*expired/i.test(m))
    return ctx === 'trainee'
      ? 'جلسة الدخول خلصت — سجل دخولك تاني باسم المستخدم وكلمة السر.'
      : 'جلسة الدخول خلصت — سجل دخولك تاني بالإيميل وكلمة السر أو بلينك الإيميل.';
  if(/rate limit|too many|email rate/i.test(m)) return 'طلبات إيميلات الدخول وصلت لحد الإرسال المجاني مؤقتًا — لو عامل كلمة سر لحسابك ادخل بيها دلوقتي، أو استنى شوية واطلب لينك جديد.';
  if(/invalid.*email|email.*invalid/i.test(m)) return 'الإيميل مش مظبوط — راجعه واكتبه صح.';
  if(/token.*expired|otp.*expired|expired/i.test(m)) return 'كود/لينك الدخول صلاحيته خلصت — اطلب واحد جديد.';
  if(/failed to fetch|network/i.test(m)) return 'مفيش اتصال بالسيرفر — اتأكد من النت وجرب تاني.';
  return 'حصلت مشكلة: ' + m;
}
function pendingProfile(){
  try{ return JSON.parse(localStorage.getItem('gymk_pending_profile') || 'null'); }catch(e){ return null; }
}
function savePending(p){
  try{ localStorage.setItem('gymk_pending_profile', JSON.stringify(p)); }catch(e){}
}
function clearPending(){ try{ localStorage.removeItem('gymk_pending_profile'); }catch(e){} }

/* ---------- email + password helpers ---------- */
function captureAuthDraft(){
  const d = Object.assign({}, REAL.authDraft || {});
  const map = {realName:'name', realWhats:'whatsapp', realEmail:'email', traineeUsername:'username',
    coachInviteCode:'inviteCode', coachUsername:'coachUsername', realLoginId:'loginId'};
  Object.keys(map).forEach(id => {
    const el = document.getElementById(id);
    if(el) d[map[id]] = el.value;
  });
  REAL.authDraft = d;
  return d;
}
function authDraftValue(key, fallback){
  const d = REAL.authDraft || {};
  return d[key] != null && d[key] !== '' ? d[key] : (fallback || '');
}
function passwordField(id, label, autocomplete, half, withStrength){
  return '<div class="field' + (half ? ' half' : '') + '"><label class="f" for="' + id + '">' + label + '</label>' +
    '<div class="passWrap"><input class="inp" id="' + id + '" type="password" dir="ltr" placeholder="••••••••" value="" autocomplete="' + autocomplete + '"' +
    (withStrength ? AIn('realStrength', id) : '') + '>' +
    '<button type="button" class="btn sm ghost passToggle" aria-label="إظهار أو إخفاء كلمة السر" ' + A('realTogglePassword', id) + '>إظهار</button></div>' +
    (withStrength ? '<div class="strength" id="' + id + 'Strength" aria-live="polite"></div>' : '') + '</div>';
}
function strengthHtml(pw){
  const st = passwordStrength(pw);
  if(!pw) return '';
  const cls = st.score <= 2 ? 'weak' : st.score <= 3 ? 'mid' : 'strong';
  return '<div class="strengthBar"><i class="' + cls + '" style="width:' + st.pct + '%"></i></div>' +
    '<span class="small">قوة كلمة السر: <b>' + st.label + '</b></span>';
}
function validateNewPassword(password, confirm){
  if(!password) return 'اكتب كلمة السر الأول.';
  if(password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password))
    return 'كلمة السر لازم تبقى 8 حروف على الأقل وفيها حروف وأرقام. مثال للشكل بس: Gymk2026 — ما تستخدمش المثال نفسه.';
  if(confirm != null && password !== confirm) return 'كلمة السر وتأكيدها مش زي بعض — اكتبهم تاني بنفس الشكل.';
  return '';
}
function collectAuthForm(mode){
  // Legacy coach email form (magic link / email+password fallback for the
  // master and existing coaches). New-coach signup is code-first and uses
  // collectCoachCodeSignup(); trainee accounts are issued by the coach.
  captureAuthDraft();
  const email = fieldVal('realEmail').toLowerCase();
  const name = fieldVal('realName'), whats = fieldVal('realWhats');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || isInternalEmail(email)){
    S.authError = 'اكتب إيميلك الصح كمدرب عشان تقدر تدخل حسابك.'; render(); return null;
  }
  if(mode === 'signup' && name.length < 2){ S.authError = 'اكتب اسمك الأول عشان ملف المدرب يتعمل صح.'; render(); return null; }
  if(mode === 'signup' && !waE164(whats)){ S.authError = 'اكتب رقم واتسابك الصح — كل مدرب له حساب واحد، والماستر بيراجع الطلب برقم الواتساب.'; render(); return null; }
  if(whats && !waE164(whats)){ S.authError = 'رقم الواتساب مش مظبوط — اكتبه بصيغة 0100… أو سيبه فاضي دلوقتي وضيفه في ملفك بعد الدخول.'; render(); return null; }
  const pending = {role:'coach', name, whatsapp: whats, email, invite: null};
  savePending(pending);
  REAL.authDraft = Object.assign({}, REAL.authDraft, {name, whatsapp: whats, email});
  return {email, name, whats, pending};
}

function clearPasswordInputs(){
  ['realPassword','realPassword2','setPassword','setPassword2','traineePassword','forcePassword','forcePassword2'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = '';
  });
}

/* ---------- banner / journey ---------- */
const _journeyHtml = journeyHtml;
journeyHtml = function(){ return ''; };
pilotBanner = function(){
  if(!REAL.configured)
    return '<div class="noteBox" style="margin-bottom:12px"><b>لسه محتاج إعداد قاعدة البيانات</b> — النسخة دي مش هتشتغل كحسابات حقيقية غير لما يتحط رابط مشروع Supabase والمفتاح العام في config.js وتتظبط إعدادات الدخول. مفيش مزامنة شغالة دلوقتي.</div>';
  if(REAL.profile && REAL.inviteConflict && REAL.inviteToken)
    return '<div class="errBox" style="margin-bottom:12px"><b>انت داخل دلوقتي بحساب مدرب، وفتحت لينك دعوة قديم.</b> لينكات الدعوة القديمة ما بقتش تعمل حساب متدرب؛ حساب المتدرب بيتعمل من لوحة المدرب باسم مستخدم وكلمة سر مؤقتة، والمتدرب يدخل بيهم من «دخول المتدرب».' +
      '<div class="row" style="margin-top:10px"><button class="btn sm gold" ' + A('realLogoutInvite') + '>تسجيل خروج ودخول المتدرب</button>' +
      '<button class="btn sm" ' + A('realCopyInviteLink') + '>انسخ لينك الدعوة القديم</button>' +
      '<button class="btn sm ghost" ' + A('realDismissInvite') + '>تجاهل اللينك ده</button></div></div>';
  if(REAL.profile && S.account)
    return '<div class="okBox" style="margin-bottom:12px"><div class="row"><span style="flex:1;min-width:0"><b>حساب حقيقي متزامن ✓</b> ' +
      esc(REAL.profile.display_name) + ' (' + roleLabelAr(REAL.profile.role) + ')' +
      (isCoachLikeProfile(REAL.profile) && REAL.user && REAL.user.email && !isInternalEmail(REAL.user.email)
        ? ' • <span dir="ltr">' + esc(REAL.user.email) + '</span>' : '') +
      (REAL.profile.username
        ? ' • اسم المستخدم: <span dir="ltr">' + esc(REAL.profile.username) + '</span>' : '') +
      '</span>' +
      '<button class="btn sm" ' + A('realRefresh') + '>تحديث البيانات</button>' +
      '<button class="btn sm ghost" ' + A('realLogout') + '>تسجيل خروج</button></div></div>';
  return '<div class="noteBox" style="margin-bottom:12px"><b>GYMK Coach</b> — المدرب الجديد يسجل بكود دعوة من الماستر ويدخل باسم المستخدم وكلمة السر بعد موافقة الماستر على حسابه وجهازه، والمتدرب يدخل باسم المستخدم وكلمة السر اللي مدربه عملهاله. الإيميل للتأكيد واستعادة الحساب بس.</div>';
};

/* ---------- auth UI ---------- */
function authTabBtn(tab, label, desc){
  const on = REAL.authRole === tab;
  return '<button type="button" role="tab" aria-selected="' + (on ? 'true' : 'false') +
    '" class="card selCard ' + (on ? 'on' : '') + '" style="text-align:right;width:100%" ' + A('realRole', tab) + '>' +
    '<span class="checkDot">✓</span><h3 style="margin:4px 0 2px">' + label + '</h3><span class="small">' + desc + '</span></button>';
}
function gateScreenHtml(){
  const name = REAL.profile ? esc(String(REAL.profile.display_name || '').split(' ')[0]) : '';
  const head = '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>';
  const foot = '</section></div>';
  const actions = '<div class="row" style="justify-content:center;margin-top:16px">' +
    '<button class="btn pri" ' + (REAL.busy ? 'disabled ' : '') + A('realGateRefresh') + '>حدّث وحاول تاني</button>' +
    '<button class="btn ghost" ' + A('realLogout') + '>تسجيل خروج</button></div>';
  if(REAL.gate === 'mustChange'){
    return head + '<h1>غيّر كلمة السر المؤقتة</h1>' +
      '<p class="sub" style="max-width:560px;margin:0 auto">أهلًا يا ' + name + ' — لازم تعمل كلمة سر جديدة من اختيارك قبل ما تكمل. كلمة السر المؤقتة اللي اتبعتت لك مش هتفضل شغالة بعد التغيير.</p></section>' +
      '<section class="card authForm" style="margin-top:14px">' +
      (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
      (REAL.authMsg ? '<div class="okBox" style="margin-bottom:12px">' + esc(REAL.authMsg) + '</div>' : '') +
      '<div class="row">' + passwordField('forcePassword', 'كلمة السر الجديدة', 'new-password', 1, true) +
      passwordField('forcePassword2', 'أكد كلمة السر الجديدة', 'new-password', 1) + '</div>' +
      '<p class="small" style="margin:0 0 10px">8 حروف على الأقل وفيها حروف وأرقام، وما تستخدمهاش في حسابات تانية. احفظها في مكان آمن — لو نسيتها، ' + (REAL.profile && REAL.profile.role === 'coach' ? 'الماستر هو اللي يعملك كلمة سر مؤقتة جديدة' : 'مدربك هو اللي يعملك كلمة سر مؤقتة جديدة') + '.</p>' +
      '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realForcePassword') + '>احفظ كلمة السر الجديدة وكمّل</button>' +
      '<button class="btn ghost" style="width:100%;margin-top:8px" ' + A('realLogout') + '>تسجيل خروج</button>' +
      '</section></div>';
  }
  const map = {
    coachPending: ['حسابك مستني موافقة الماستر', 'طلب حساب المدرب وصل ✓ وجهازك الحالي (' + esc(REAL.deviceLabel) + ') اتسجل مع الطلب. لوحة المدرب والمتدربين والبرامج مش هتظهر غير لما الماستر يوافق على حسابك وجهازك الأول. كل مدرب له حساب واحد وجهاز واحد افتراضيًا.'],
    coachRejected: ['طلب حساب المدرب اترفض', 'الماستر رفض طلب حساب المدرب ده، فلوحة المدرب مش متاحة. لو ده غلط أو عندك حساب مدرب تاني، كلّم إدارة GYMK Coach وادخل بحسابك الأصلي.'],
    coachDisabled: ['حساب المدرب موقوف', 'الماستر وقّف دخول حساب المدرب ده. بياناتك ومتدربينك محفوظة، بس اللوحة مش هتفتح غير لما الماستر يفعّل حسابك تاني.'],
    coachDevicePending: ['الجهاز ده مستني موافقة الماستر', 'دخلت بحساب المدرب صح ✓ بس الجهاز ده (' + esc(REAL.deviceLabel) + ') مش هو الجهاز المعتمد. كل مدرب له جهاز واحد افتراضيًا، ولو عايز تفتح من لاب أو موبايل تاني لازم الماستر يوافق — يا إما كبديل للجهاز القديم أو كجهاز إضافي. لحد الموافقة، بيانات المدرب مش هتظهر من الجهاز ده.'],
    coachDeviceRejected: ['الماستر رفض الجهاز ده', 'طلب الجهاز ده (' + esc(REAL.deviceLabel) + ') اترفض من الماستر. ادخل من جهازك المعتمد، أو كلّم الماستر لو غيرت جهازك فعلًا.'],
    coachDeviceRevoked: ['موافقة الجهاز ده اتلغت', 'الماستر لغى موافقة الجهاز ده (' + esc(REAL.deviceLabel) + ')، فلوحة المدرب مش هتظهر منه. ادخل من جهازك المعتمد أو اطلب موافقة الماستر على الجهاز الجديد.'],
    disabled: ['حسابك موقوف مؤقتًا', 'المدرب وقّف دخول الحساب ده. برنامجك وتسجيلاتك محفوظة، بس مش هتقدر تدخل غير لما المدرب يفعّل حسابك تاني — كلّمه واتساب أو تليفون.'],
    pending: ['الجهاز ده مستني موافقة المدرب', 'دخلت باسم المستخدم وكلمة السر صح ✓ بس الجهاز ده (' + esc(REAL.deviceLabel) + ') لسه مش معتمد. أول ما مدربك يوافق على الجهاز من لوحته، دوس «حدّث وحاول تاني» وبرنامجك هيظهر على طول.'],
    rejected: ['الجهاز ده اترفض', 'المدرب رفض طلب الجهاز ده (' + esc(REAL.deviceLabel) + '). لو ده موبايلك فعلًا، كلّم مدربك يراجع الطلب ويوافق على جهازك، وبعدها دوس «حدّث وحاول تاني».'],
    revoked: ['موافقة الجهاز ده اتلغت', 'المدرب لغى موافقة الجهاز ده (' + esc(REAL.deviceLabel) + ')، فبرنامجك مش هيظهر منه. كلّم مدربك يوافق على جهازك تاني، وبعدها دوس «حدّث وحاول تاني».'],
    deviceError: ['ما قدرناش نتأكد من الجهاز', (REAL.gateMsg || 'حصلت مشكلة واحنا بنسجل جهازك.') + ' اتأكد من النت ودوس «حدّث وحاول تاني»، ولو فضلت كده كلّم مدربك.']
  };
  const g = map[REAL.gate] || map.deviceError;
  return head + '<h1>' + g[0] + '</h1><p class="sub" style="max-width:560px;margin:0 auto">' + g[1] + '</p></section>' +
    '<section class="card authForm" style="margin-top:14px;text-align:center">' +
    (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
    '<p class="sub">حسابك: <b>' + esc(REAL.profile ? REAL.profile.display_name : '') + '</b>' +
    (REAL.profile && REAL.profile.username ? ' • اسم المستخدم: <span dir="ltr">' + esc(REAL.profile.username) + '</span>' : '') +
    (REAL.profile && REAL.profile.role === 'coach' ? ' • حد الأجهزة المعتمدة: ' + esc(REAL.profile.allowed_device_limit || 1) : '') + '</p>' +
    actions + foot;
}
vAuth = function(){
  syncAuthRole();
  const p = pendingProfile() || {};
  if(!REAL.configured){
    return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
      '<h1>GYMK Coach</h1><p class="sub">النسخة الحقيقية جاهزة في الكود، ولسه محتاجة ربط قاعدة البيانات عشان الحسابات تشتغل بين الموبايلات.</p></section>' +
      '<section class="card authForm"><h2>إعداد مطلوب قبل التشغيل</h2>' +
      '<p class="sub">1) إنشاء مشروع Supabase منفصل. 2) تشغيل ملفات supabase SQL ونشر Edge Function إنشاء حسابات المتدربين. 3) تفعيل الدخول بالإيميل للمدرب وضبط Site URL وRedirect URLs على لينك التطبيق. 4) نسخ Project URL وanon key في config.js.</p>' +
      (REAL.inviteToken ? '<div class="okBox" style="margin-top:12px">فتحت لينك دعوة قديم — حساب المتدرب بيتعمل من مدربه باسم مستخدم وكلمة سر مؤقتة، والمتدرب بيدخل بيهم من «دخول المتدرب».</div>' : '') +
      '<p class="small" style="margin-top:12px">لحد ما الإعداد يخلص، مفيش حسابات حقيقية هنا.</p></section></div>';
  }
  if(REAL.gate && REAL.profile) return gateScreenHtml();
  if(REAL.needsProfile){
    const internal = REAL.user && isInternalEmail(REAL.user.email);
    if(internal){
      // A trainee login without a profile: never auto-create one here.
      return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
        '<h1>حسابك لسه مش مكتمل</h1><p class="sub" style="max-width:560px;margin:0 auto">دخلت باسم المستخدم وكلمة السر، بس ملف المتدرب بتاعك لسه مش مربوط بمدرب. حساب المتدرب بيتعمل ويتربط من لوحة المدرب — كلّم مدربك يكمل إعداد حسابك، وبعدها سجل خروج وادخل تاني بنفس اسم المستخدم وكلمة السر.</p></section>' +
        '<section class="card authForm" style="margin-top:14px">' +
        (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
        '<button class="btn pri" style="width:100%;padding:15px" ' + A('realGateRefresh') + '>حدّث وحاول تاني</button>' +
        '<button class="btn ghost" style="width:100%;margin-top:8px" ' + A('realLogout') + '>تسجيل خروج</button>' +
        '</section></div>';
    }
    return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
      '<h1>كمّل طلب حساب المدرب</h1><p class="sub">دخلت بالإيميل ✓ فاضل اسمك ورقم الواتساب بتاعك. بعد الحفظ حسابك وجهازك الحالي هيستنوا موافقة الماستر قبل ما لوحة المدرب تفتح.</p></section>' +
      '<section class="card authForm">' +
      (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
      '<p class="sub">حسابك هيبقى: <b>مدرب مستني موافقة الماستر</b> — كل مدرب له حساب واحد وجهاز واحد افتراضيًا، وبعد الموافقة هتعمل من لوحتك حساب لكل متدرب باسم مستخدم وكلمة سر مؤقتة.</p>' +
      '<div class="row">' + authField('realName', 'اسمك كمدرب', 'مثال: كابتن إسلام', 'text', p.name || '', 1) +
      authField('realWhats', 'رقم الواتساب (للتواصل)', '0100…', 'tel', p.whatsapp || '', 1) + '</div>' +
      '<p class="small" style="margin:10px 0">رقم الواتساب مش وسيلة دخول ومش بيظهر غير للمتدربين المرتبطين بيك. الإيميل للتأكيد واستعادة الحساب بس، والدخول باسم المستخدم وكلمة السر.</p>' +
      '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + A('realSaveProfile') + '>ابعت طلب حساب المدرب للماستر</button>' +
      '<button class="btn ghost" style="width:100%;margin-top:8px" ' + A('realLogout') + '>تسجيل خروج</button>' +
      '</section></div>';
  }
  const inviteNotice = REAL.inviteToken
    ? '<section class="card" style="margin-top:14px;border-color:rgba(251,191,36,.5)"><h2>فتحت لينك دعوة قديم</h2>' +
      '<p class="sub">لينكات الدعوة القديمة ما بقتش تعمل حساب متدرب. حساب المتدرب بيتعمل من مدربه باسم مستخدم وكلمة سر مؤقتة، والمتدرب بيدخل بيهم من تبويب <b>«دخول المتدرب»</b> تحت، وأول مرة بيغيّر كلمة السر. لو مدربك لسه ما بعتلكش اسم المستخدم وكلمة السر المؤقتة، كلّمه يبعتهم لك.</p>' +
      '<div class="row" style="margin-top:10px"><button class="btn gold" ' + A('realRole','trainee') + '>روح لدخول المتدرب</button>' +
      '<button class="btn ghost" ' + A('realCancelInvite') + '>تجاهل اللينك ده</button></div></section>'
    : (REAL.inviteInvalid
      ? '<section class="card" style="margin-top:14px;border-color:rgba(251,191,36,.5)"><h2>اللينك ده مش بصيغة صح</h2>' +
        '<p class="sub">الكود اللي في اللينك مش كود دعوة حقيقي. المدرب يدخل بالإيميل من تبويب «دخول المدرب»، والمتدرب يدخل باسم المستخدم وكلمة السر اللي مدربه عملهاله من تبويب «دخول المتدرب».</p>' +
        '<button class="btn gold" style="width:100%;margin-top:10px" ' + A('realCancelInvite') + '>تجاهل اللينك ده</button></section>'
      : '');
  const coachModeTabs =
    '<div class="authModes" role="tablist" aria-label="طريقة دخول المدرب">' +
      '<button type="button" class="btn ' + (REAL.authMode === 'signup' ? 'pri' : 'ghost') + '" ' + A('realAuthMode','signup') + '>حساب مدرب جديد</button>' +
      '<button type="button" class="btn ' + (REAL.authMode === 'password' ? 'pri' : 'ghost') + '" ' + A('realAuthMode','password') + '>الدخول بكلمة سر</button>' +
      '<button type="button" class="btn ' + (REAL.authMode === 'magic' ? 'pri' : 'ghost') + '" ' + A('realAuthMode','magic') + '>لينك الإيميل</button>' +
    '</div>';
  const coachNameWhats =
    '<div class="row">' +
      authField('realName', 'اسمك كمدرب', 'مثال: كابتن إسلام', 'text', authDraftValue('name', p.name || ''), 1) +
      authField('realWhats', 'رقم الواتساب', '0100…', 'tel', authDraftValue('whatsapp', p.whatsapp || ''), 1) +
    '</div>';
  const coachForm = coachModeTabs + (REAL.authMode === 'signup'
    ? '<p class="small" style="margin:0 0 10px">التسجيل بكود دعوة من الماستر بس، ومفيش إيميل تأكيد هيتبعت ولا حد إرسال هيوقفك. <b>الإيميل للتأكيد واستعادة الحساب بس، الدخول باسم المستخدم وكلمة السر.</b> بعد التسجيل حسابك وجهازك الأول هيستنوا موافقة الماستر.</p>' +
      '<div class="row"><div class="field half"><label class="f" for="coachInviteCode">كود الدعوة من الماستر</label>' +
      '<input class="inp" id="coachInviteCode" type="text" dir="ltr" style="text-align:left" placeholder="GYMK-XXXX-XXXX-XXXX" value="' +
      esc(authDraftValue('inviteCode', '')) + '" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false"></div>' +
      '<div class="field half"><label class="f" for="coachUsername">اسم المستخدم (للدخول)</label>' +
      '<input class="inp" id="coachUsername" type="text" dir="ltr" style="text-align:left" placeholder="coach.name" value="' +
      esc(authDraftValue('coachUsername', '')) + '" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false">' +
      '<span class="small">3 لـ 32 حرف: حروف إنجليزي صغيرة وأرقام و . أو _ أو - بس.</span></div></div>' +
      coachNameWhats +
      '<div class="row">' +
        authField('realEmail', 'إيميلك (للتأكيد واستعادة الحساب بس)', 'you@example.com', 'email', authDraftValue('email', p.email || ''), 1) +
      '</div>' +
      '<div class="row">' + passwordField('realPassword', 'اعمل كلمة سر للمدرب', 'new-password', 1, true) +
        passwordField('realPassword2', 'أكد كلمة السر', 'new-password', 1) + '</div>' +
      '<p class="small" style="margin:0 0 10px">كلمة السر 8 حروف على الأقل وفيها حروف وأرقام، وما تستخدمهاش في حسابات تانية. الكود بيشتغل مرة واحدة وصلاحيته 7 أيام، ولو مربوط برقم واتساب لازم تسجل بنفس الرقم.</p>' +
      '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realPasswordSignup') + '>اعمل حسابي بكود الدعوة</button>'
    : REAL.authMode === 'password'
    ? '<div class="row"><div class="field half"><label class="f" for="realLoginId">اسم المستخدم أو الإيميل</label>' +
      '<input class="inp" id="realLoginId" type="text" dir="ltr" style="text-align:left" placeholder="username أو you@example.com" value="' +
      esc(authDraftValue('loginId', authDraftValue('coachUsername', p.email || ''))) + '" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false">' +
      '<span class="small">المدرب الجديد يدخل باسم المستخدم. الإيميل بديل للماستر والحسابات القديمة.</span></div>' +
      passwordField('realPassword', 'كلمة سر المدرب', 'current-password', 1) + '</div>' +
      '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realPasswordLogin') + '>ادخل لوحة المدرب</button>' +
      '<p class="small" style="margin:12px 0 6px">لسه ما عندكش حساب؟ اطلب كود دعوة من الماستر وسجل من <b>«حساب مدرب جديد»</b> — من غير إيميل تأكيد.</p>'
    : coachNameWhats +
      '<div class="row">' +
        authField('realEmail', 'إيميل المدرب', 'you@example.com', 'email', authDraftValue('email', p.email || ''), 1) +
      '</div>' +
      '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realSendEmail') + '>ابعت لي لينك دخول المدرب على الإيميل</button>' +
      '<p class="small" style="margin:12px 0 6px">لينك الإيميل بديل للماستر والحسابات القديمة بس. المدرب الجديد يسجل بكود دعوة من <b>«حساب مدرب جديد»</b> ويدخل باسم المستخدم وكلمة السر من غير ما يستنى إيميل.</p>');
  const traineeForm =
    '<div class="row"><div class="field half"><label class="f" for="traineeUsername">اسم المستخدم</label>' +
    '<input class="inp" id="traineeUsername" type="text" dir="ltr" style="text-align:left" placeholder="username" value="' +
    esc(authDraftValue('username', '')) + '" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false"></div>' +
    passwordField('traineePassword', 'كلمة السر', 'current-password', 1) + '</div>' +
    '<button class="btn gold" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realTraineeLogin') + '>ادخل حسابي كمتدرب</button>' +
    '<p class="small" style="margin:12px 0 6px">حساب المتدرب بيتعمل من مدربه — مفيش تسجيل حساب جديد ولا لينك إيميل للمتدرب. ادخل باسم المستخدم وكلمة السر اللي مدربك بعتهم لك، وأول مرة هتغيّر كلمة السر المؤقتة. لو دخلت من موبايل جديد، هتستنى موافقة المدرب على الجهاز. نسيت كلمة السر؟ كلّم مدربك يعملك كلمة سر مؤقتة جديدة.</p>';
  return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
    '<h1>GYMK Coach</h1><p class="sub" style="max-width:640px;margin:0 auto">منظومة واحدة بحسابين: المدرب يدير متدربينه ويعمل لكل متدرب حسابه ويبعت برنامجه، والمتدرب يستلم برنامجه ويسجل تمرينه من موبايله.</p></section>' +
    inviteNotice +
    '<section class="card authForm" style="margin-top:14px">' +
    (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
    (REAL.authMsg ? '<div class="okBox" style="margin-bottom:12px">' + esc(REAL.authMsg) + '</div>' : '') +
    '<div class="grid two authTabs" role="tablist" aria-label="دخول المدرب أو المتدرب" style="margin-bottom:14px">' +
      authTabBtn('coach', 'دخول المدرب', 'باسم المستخدم وكلمة السر بعد موافقة الماستر، والتسجيل الجديد بكود دعوة منه.') +
      authTabBtn('trainee', 'دخول المتدرب', 'باسم المستخدم وكلمة السر اللي مدربك عملهم لك بس.') +
    '</div>' +
    (REAL.authRole === 'trainee' ? traineeForm : coachForm) +
    '</section></div>';
};


async function signInEmail(){
  const form = collectAuthForm('magic');
  if(!form) return;
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري إرسال لينك الدخول…'; render();
  const {error} = await REAL.sb.auth.signInWithOtp({email: form.email, options:{emailRedirectTo: appBase(), shouldCreateUser:true}});
  REAL.busy = false;
  if(error){ S.authError = errAr(error); REAL.authMsg = ''; }
  else REAL.authMsg = 'اتبعت لينك دخول المدرب لإيميلك ✓ افتح الإيميل من نفس الجهاز والمتصفح ودوس اللينك. لو ده حساب مدرب جديد أو جهاز جديد، هتستنى موافقة الماستر قبل ما اللوحة تفتح. بص في الـ Spam لو ما وصلش في دقيقة.';
  render();
}
async function invokeFunction(name, body){
  const {data, error} = await REAL.sb.functions.invoke(name,
    {body, headers: {'x-device-id': REAL.deviceId}});
  if(error){
    let payload = null;
    try{ if(error.context && error.context.clone) payload = await error.context.clone().json(); }catch(e){}
    if(!payload){ try{ if(error.context && error.context.json) payload = await error.context.json(); }catch(e){} }
    const err = (payload && (payload.error || payload)) || {};
    throw {code: err.code || error.code || '',
      message: err.message || error.message || 'الخدمة ما ردتش — اتأكد من النت وجرب تاني.'};
  }
  if(data && (data.error || data.ok === false)){
    const err = data.error || data;
    throw {code: err.code || '', message: err.message || 'العملية ما كملتش — جرب تاني.'};
  }
  return data || {};
}
async function signInPassword(){
  captureAuthDraft();
  const ident = coachLoginIdentifier(fieldVal('realLoginId'));
  const passwordEl = document.getElementById('realPassword');
  const password = passwordEl ? passwordEl.value : '';
  if(!ident.value){ S.authError = 'اكتب اسم المستخدم أو الإيميل عشان تدخل.'; render(); return; }
  if(!password){ S.authError = 'اكتب كلمة السر عشان تدخل.'; render(); return; }
  let email = ident.value;
  if(ident.kind === 'email'){
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || isInternalEmail(email)){
      S.authError = 'الإيميل مش مظبوط — راجعه، أو ادخل باسم المستخدم بتاعك.'; render(); return;
    }
  }else{
    const uErr = usernameError(ident.value);
    if(uErr){ S.authError = uErr; render(); return; }
  }
  REAL.authDraft = Object.assign({}, REAL.authDraft,
    {loginId: ident.value, coachUsername: ident.kind === 'username' ? ident.value : REAL.authDraft.coachUsername});
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري الدخول…'; render();
  try{
    if(ident.kind === 'username'){
      const {data: resolved, error: resolveError} =
        await REAL.sb.rpc('resolve_coach_login_email', {p_username: ident.value});
      if(resolveError) throw resolveError;
      if(!resolved) throw {code:'INVALID_CREDENTIALS', message:'invalid login credentials'};
      email = String(resolved).toLowerCase();
    }
    const {data, error} = await REAL.sb.auth.signInWithPassword({email, password});
    if(error) throw error;
    REAL.busy = false;
    clearPasswordInputs();
    REAL.user = data && data.user ? data.user : REAL.user;
    REAL.authMsg = '';
    await loadAccount(true);
  }catch(err){
    REAL.busy = false;
    clearPasswordInputs();
    S.authError = /invalid login credentials/i.test(String((err && err.message) || err))
      ? 'اسم المستخدم أو الإيميل أو كلمة السر مش صح — راجعهم وجرب تاني. لو نسيت كلمة السر، كلّم الماستر يعملك كلمة سر مؤقتة جديدة.'
      : errAr(err, 'coach');
    REAL.authMsg = '';
    render();
  }
}
function collectCoachCodeSignup(){
  captureAuthDraft();
  const code = normalizeCoachInviteCode(fieldVal('coachInviteCode'));
  const name = fieldVal('realName');
  const whats = fieldVal('realWhats');
  const email = fieldVal('realEmail').toLowerCase();
  const username = normalizeUsername(fieldVal('coachUsername'));
  const codeErr = coachInviteCodeError(code);
  if(codeErr){ S.authError = codeErr; render(); return null; }
  if(name.length < 2){ S.authError = 'اكتب اسمك كمدرب الأول.'; render(); return null; }
  if(!waE164(whats)){ S.authError = 'اكتب رقم واتسابك الصح بصيغة 0100… — كل مدرب له حساب واحد والماستر بيراجع الطلب بالرقم ده.'; render(); return null; }
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || isInternalEmail(email)){
    S.authError = 'اكتب إيميلك الصح — الإيميل للتأكيد واستعادة الحساب بس، والدخول باسم المستخدم وكلمة السر.';
    render(); return null;
  }
  const uErr = usernameError(username);
  if(uErr){ S.authError = uErr; render(); return null; }
  REAL.authDraft = Object.assign({}, REAL.authDraft,
    {inviteCode: code, name, whatsapp: whats, email, coachUsername: username, loginId: username});
  savePending({role:'coach', name, whatsapp: whats, email, invite: null});
  return {code, name, whats, email, username};
}
async function signUpPassword(){
  // Code-first coach signup: no confirmation/magic email is sent, so the
  // Supabase free email rate limit cannot block a new coach.
  const form = collectCoachCodeSignup();
  if(!form) return;
  const passwordEl = document.getElementById('realPassword');
  const confirmEl = document.getElementById('realPassword2');
  const password = passwordEl ? passwordEl.value : '';
  const confirm = confirmEl ? confirmEl.value : '';
  const invalid = validateNewPassword(password, confirm);
  if(invalid){ S.authError = invalid; render(); return; }
  REAL.busy = true; S.authError = '';
  REAL.authMsg = 'جاري إنشاء حساب المدرب بكود الدعوة…'; render();
  try{
    await invokeFunction('coach-invite-redeem', {
      code: form.code, name: form.name, whatsapp: waE164(form.whats),
      email: form.email, username: form.username, password
    });
  }catch(err){
    REAL.busy = false;
    clearPasswordInputs();
    S.authError = errAr(err, 'coach');
    REAL.authMsg = '';
    render();
    return;
  }
  // Account exists and is pending master approval. Sign in immediately so
  // the first device registers with the approval request.
  const {data, error} = await REAL.sb.auth.signInWithPassword(
    {email: form.email, password});
  REAL.busy = false;
  clearPasswordInputs();
  if(error){
    REAL.authMode = 'password';
    REAL.authMsg = 'اتعمل حساب المدرب ✓ ادخل دلوقتي باسم المستخدم وكلمة السر، وحسابك وجهازك الأول هيستنوا موافقة الماستر. مفيش إيميل تأكيد مطلوب.';
    S.authError = '';
    render();
    return;
  }
  REAL.user = data && data.user ? data.user : REAL.user;
  REAL.authMsg = '';
  await loadAccount(true);
}
async function signInTrainee(){
  captureAuthDraft();
  const username = normalizeUsername(fieldVal('traineeUsername'));
  const uErr = usernameError(username);
  if(uErr){ S.authError = uErr; render(); return; }
  const passwordEl = document.getElementById('traineePassword');
  const password = passwordEl ? passwordEl.value : '';
  if(!password){ S.authError = 'اكتب كلمة السر اللي مدربك بعتها لك عشان تدخل.'; render(); return; }
  REAL.authDraft = Object.assign({}, REAL.authDraft, {username});
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري الدخول باسم المستخدم…'; render();
  const {data, error} = await REAL.sb.auth.signInWithPassword({email: internalEmail(username), password});
  REAL.busy = false;
  clearPasswordInputs();
  if(error){ S.authError = errAr(error, 'trainee'); REAL.authMsg = ''; render(); return; }
  REAL.user = data && data.user ? data.user : REAL.user;
  REAL.authMsg = '';
  await loadAccount(true);
}
async function submitForcedPassword(){
  if(!REAL.user || !REAL.profile){ toast('سجل دخولك الأول'); return; }
  const passwordEl = document.getElementById('forcePassword');
  const confirmEl = document.getElementById('forcePassword2');
  const password = passwordEl ? passwordEl.value : '';
  const confirm = confirmEl ? confirmEl.value : '';
  if(!REAL.passwordChangedPendingComplete){
    const invalid = validateNewPassword(password, confirm);
    if(invalid){ S.authError = invalid; render(); return; }
  }
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري حفظ كلمة السر الجديدة…'; render();
  try{
    if(!REAL.passwordChangedPendingComplete){
      const {error} = await REAL.sb.auth.updateUser({password});
      if(error) throw error;
      REAL.passwordChangedPendingComplete = true;
    }
    const {error: rpcError} = await REAL.sb.rpc('complete_password_change');
    if(rpcError) throw rpcError;
    REAL.passwordChangedPendingComplete = false;
    if(REAL.profile) REAL.profile.must_change_password = false;
    REAL.gate = null; REAL.authMsg = ''; REAL.busy = false;
    clearPasswordInputs();
    toast(REAL.profile && REAL.profile.role === 'coach'
      ? 'اتغيّرت كلمة السر ✓ كمّل دخول المدرب بكلمة السر الجديدة'
      : 'اتغيّرت كلمة السر ✓ من دلوقتي ادخل باسم المستخدم وكلمة السر الجديدة');
    await loadAccount(true);
  }catch(err){
    REAL.busy = false;
    S.authError = REAL.passwordChangedPendingComplete
      ? 'كلمة السر اتغيّرت، بس تأكيد التغيير ما كملش: ' + errAr(err, 'trainee') + ' دوس «احفظ كلمة السر الجديدة وكمّل» تاني عشان نكمل التأكيد من غير ما تغيّرها من جديد.'
      : errAr(err, REAL.profile && REAL.profile.role === 'coach' ? 'coach' : 'trainee');
    REAL.authMsg = '';
    render();
  }
}
async function setAccountPassword(){
  if(!REAL.user || !REAL.profile){ toast('سجل دخولك الأول عشان تعمل كلمة سر لحسابك'); return; }
  const passwordEl = document.getElementById('setPassword');
  const confirmEl = document.getElementById('setPassword2');
  const password = passwordEl ? passwordEl.value : '';
  const confirm = confirmEl ? confirmEl.value : '';
  const invalid = validateNewPassword(password, confirm);
  REAL.passwordMsg = ''; REAL.passwordError = invalid;
  if(invalid){ render(); return; }
  REAL.busy = true; render();
  const {error} = await REAL.sb.auth.updateUser({password});
  REAL.busy = false;
  clearPasswordInputs();
  if(error){ REAL.passwordError = errAr(error); render(); return; }
  REAL.passwordError = '';
  REAL.passwordMsg = REAL.profile.role === 'trainee'
    ? 'اتحفظت كلمة سر حسابك ✓ من المرة الجاية ادخل باسم المستخدم وكلمة السر الجديدة على طول.'
    : 'اتحفظت كلمة سر حسابك ✓ من المرة الجاية تقدر تسجل خروج وتدخل باسم المستخدم أو الإيميل وكلمة السر على طول، من غير لينك إيميل.';
  render();
  toast('اتحفظت كلمة السر ✓ تقدر تدخل بيها من المرة الجاية');
}
async function saveProfile(preset){
  // Coach profile only. Trainee profiles are created by the coach through
  // the coach-trainee-admin Edge Function; this path must never create one.
  if(REAL.user && isInternalEmail(REAL.user.email)){
    S.authError = 'حساب المتدرب بيتعمل ويتربط من لوحة المدرب — كلّم مدربك يكمل إعداد حسابك.';
    REAL.needsProfile = true; render(); return false;
  }
  const p = preset || pendingProfile() || {};
  const name = (preset ? p.name : fieldVal('realName') || p.name || '').trim();
  const whatsRaw = preset ? p.whatsapp : fieldVal('realWhats') || p.whatsapp || '';
  if(name.length < 2){ S.authError = 'اكتب اسمك كمدرب الأول.'; REAL.needsProfile = true; render(); return false; }
  if(!waE164(whatsRaw)){ S.authError = 'اكتب رقم واتسابك الصح بصيغة 0100… — كل مدرب له حساب واحد والماستر بيراجع الطلب بالرقم ده.'; REAL.needsProfile = true; render(); return false; }
  const row = {id: REAL.user.id, role:'coach', display_name: name, whatsapp_e164: waE164(whatsRaw),
    email: REAL.user.email && !isInternalEmail(REAL.user.email) ? String(REAL.user.email).toLowerCase() : null};
  const {data, error} = await REAL.sb.from('profiles').insert(row).select().single();
  if(error){
    if(String(error.code) === '23505'){
      const got = await REAL.sb.from('profiles').select('*').eq('id', REAL.user.id).maybeSingle();
      if(got.data){ REAL.profile = got.data; REAL.needsProfile = false; return true; }
      S.authError = 'رقم الواتساب ده مستخدم في حساب مدرب تاني — كل مدرب له حساب واحد. ادخل بحسابك الأصلي أو كلّم الماستر.';
      REAL.needsProfile = true; render(); return false;
    }
    S.authError = errAr(error); REAL.needsProfile = true; render(); return false;
  }
  REAL.profile = data; REAL.needsProfile = false; clearPending();
  return true;
}

async function redeemInvite(token){
  const {data, error} = await REAL.sb.rpc('redeem_invite', {p_token: token});
  if(error){
    S.authError = errAr(error); REAL.needsInvite = true;
    const msg = String(error.message || '');
    if(msg.indexOf('TRAINEE_ONLY') >= 0){ REAL.inviteConflict = true; savePendingInvite({token, role:'trainee'}); }
    else if(/INVITE_USED|INVITE_EXPIRED|INVITE_REVOKED|INVITE_NOT_FOUND|ALREADY_LINKED/.test(msg)){
      REAL.inviteToken = null; REAL.inviteFromStorage = false; REAL.inviteConflict = false;
      clearPendingInvite();
      const pp = pendingProfile();
      if(pp) savePending(Object.assign({}, pp, {invite:null}));
      try{ history.replaceState(null, '', appBase()); }catch(e){}
    } else savePendingInvite({token, role:'trainee'});
    return false;
  }
  const row = Array.isArray(data) ? data[0] : data;
  if(row) REAL.coach = {id: row.coach_id, display_name: row.coach_name, whatsapp_e164: row.coach_whatsapp};
  REAL.inviteToken = null; REAL.needsInvite = false; REAL.inviteConflict = false; S.authError = ''; clearPendingInvite(); clearPending();
  try{ history.replaceState(null, '', appBase()); }catch(e){}
  toast('اتربطت بمدربك ' + ((row && row.coach_name) || '') + ' ✓ برنامجك هيظهر هنا أول ما يبعته');
  return true;
}

/* ---------- data mapping ---------- */
function defaultAi(goal){
  return {sex:'ذكر', age:28, height:175, weight:80, bf:'', goal: goal || 'بناء عضل',
    targetW:80, weeks:12, job:'مكتبي', steps:6000, trainDays:3, exp:'مبتدئ',
    equip:'جيم كامل', sleep:7, prefs:'', budget:'متوسطة', allergies:'لا يوجد',
    dislikes:'', flags:[], medNotes:''};
}
function pendingAssessments(){
  try{ return JSON.parse(localStorage.getItem('gymk_pending_assessments') || '[]'); }catch(e){ return []; }
}
function fmtDay(iso){
  try{ return new Date(iso + 'T12:00:00').toLocaleDateString('ar-EG', {weekday:'long', day:'numeric', month:'long'}); }
  catch(e){ return iso; }
}
function mapTrainee(profile, progRow, logs, nutritionRow, notes, checkins){
  const programme = progRow ? clone(progRow.programme) : mkProg('لسه مفيش برنامج', 'هيتحدد مع المدرب', 6, [{name:'يوم 1', items:[]}]);
  if(!programme.days || !programme.days.length) programme.days = [{name:'يوم 1', items:[]}];
  programme.days.forEach((d, di) => { d.items = d.items || []; d.items.forEach((it, ii) => { if(!it.uid) it.uid = 'd' + di + 'i' + ii; if(it.customSnapshot) registerCustomSnapshot(it.customSnapshot); }); });
  const exLogs = (logs || []).filter(l => l.exercise_key.indexOf('__day__') !== 0);
  const recent = exLogs.filter(l => (Date.now() - new Date(l.log_date).getTime()) < 28 * 864e5);
  const adherence = recent.length ? Math.round(100 * recent.filter(l => l.completed).length / recent.length) : 0;
  const weekDone = [0,0,0,0,0,0,0];
  const now = new Date(); const satOffset = (now.getDay() + 1) % 7;
  const weekStart = new Date(now); weekStart.setDate(now.getDate() - satOffset); weekStart.setHours(0,0,0,0);
  (logs || []).forEach(l => {
    if(l.exercise_key.indexOf('__day__') !== 0 || !l.completed) return;
    const d = new Date(l.log_date + 'T12:00:00');
    if(d >= weekStart){ const idx = (d.getDay() + 1) % 7; weekDone[idx] = 1; }
  });
  const vol = [0,0,0,0,0,0];
  exLogs.forEach(l => {
    const weeksAgo = Math.floor((Date.now() - new Date(l.log_date).getTime()) / (7 * 864e5));
    if(weeksAgo >= 0 && weeksAgo < 6 && Array.isArray(l.sets))
      vol[5 - weeksAgo] += l.sets.filter(s => s && s.done).length;
  });
  const assess = pendingAssessments().find(a => a.name && profile.display_name &&
    a.name.trim() === profile.display_name.trim());
  const patterns = {1:[0],2:[0,3],3:[0,2,4],4:[0,1,3,4],5:[0,1,2,3,4],6:[0,1,2,3,4,5]};
  const daysCount = progRow ? programme.days.length : (assess ? assess.days : 3);
  const t = {
    id: profile.id, name: profile.display_name, whatsapp: profile.whatsapp_e164 || '',
    username: profile.username || '', mustChangePassword: !!profile.must_change_password,
    accessDisabled: !!profile.access_disabled, claimedAt: profile.claimed_at || null,
    lastLoginAt: profile.last_login_at || null,
    goal: (progRow && progRow.goal) || programme.goal || (assess && assess.goal) || 'لسه هيتحدد مع المدرب',
    level: (assess && assess.level) || 'هيتحدد مع المدرب',
    days: daysCount,
    constraint: (assess && assess.constraint) || (progRow ? 'برنامج منشور — تابع تسجيلاته' : 'جديد — مستني تقييم وجدول المدرب'),
    adherence, last: logs && logs.length ? fmtDay(logs[0].log_date) : 'لسه ما بدأش',
    sub: 'نشط', due: '—', program: programme, programSent: !!progRow,
    briefMeta: progRow ? (progRow.brief || {}) : null,
    weekDone, trainDays: patterns[Math.min(6, Math.max(1, daysCount))] || [0,2,4],
    logs: (logs || []).slice(0, 30).map(l => ({d: fmtDay(l.log_date),
      txt: l.exercise_key.indexOf('__day__') === 0
        ? 'أنهى اليوم ✓' + (Array.isArray(l.sets) && l.sets[0] && l.sets[0].note ? ' — ' + l.sets[0].note : '')
        : (l.completed ? 'أكمل ' : 'سجل ') + (l.exercise_name || 'تمرين')})),
    feedback: (notes || []).map(n => n.note),
    vol, prs: ['لسه مفيش PR مسجل'],
    ai: assess ? clone(assess.ai) : defaultAi(progRow && progRow.goal),
    aiEdit: null,
    nutrition: nutritionRow ? Object.assign({}, nutritionRow.plan, {sent:true, approved:true}) : null,
    nutriAdh: checkins && checkins.length && checkins[0].nutrition_adherence != null ? checkins[0].nutrition_adherence : 0,
    weightLog: (checkins || []).filter(c => c.weight_kg).map(c => Number(c.weight_kg))
  };
  if(progRow){ REAL.programmeIdByTrainee[t.id] = progRow.id; REAL.versionByTrainee[t.id] = progRow.version || 1; }
  return t;
}
function hydrateTodayLogs(tid, logs){
  const today = new Date().toISOString().slice(0, 10);
  S.traineeLogs[tid] = S.traineeLogs[tid] || {};
  (logs || []).filter(l => l.log_date === today).forEach(l => {
    if(l.exercise_key.indexOf('__day__') === 0){ if(l.completed) S.dayCompleted[tid] = true; return; }
    const uid = l.exercise_key.split('|').slice(1).join('|');
    if(uid) S.traineeLogs[tid][uid] = {done: !!l.completed, sets: Array.isArray(l.sets) ? l.sets : []};
  });
}
async function loadCoachData(){
  const me = REAL.profile.id;
  const links = await REAL.sb.from('coach_clients').select('*').eq('coach_id', me).eq('status', 'active');
  if(links.error) throw links.error;
  const ids = (links.data || []).map(l => l.trainee_id);
  let profiles = [], programmes = [], logs = [], nutrition = [], notes = [], checkins = [];
  if(ids.length){
    const [pr, pg, lg, nu, nt, ck] = await Promise.all([
      REAL.sb.from('profiles').select('*').in('id', ids),
      REAL.sb.from('programmes').select('*').eq('coach_id', me).eq('status', 'published').order('published_at', {ascending:false}),
      REAL.sb.from('workout_logs').select('*').eq('coach_id', me).order('log_date', {ascending:false}).limit(500),
      REAL.sb.from('nutrition_plans').select('*').eq('coach_id', me).eq('status', 'published').order('published_at', {ascending:false}),
      REAL.sb.from('coach_notes').select('*').eq('coach_id', me).order('created_at', {ascending:false}),
      REAL.sb.from('check_ins').select('*').eq('coach_id', me).order('created_at', {ascending:false}).limit(200)
    ]);
    [pr, pg, lg, nu, nt, ck].forEach(r => { if(r.error) throw r.error; });
    profiles = pr.data || []; programmes = pg.data || []; logs = lg.data || [];
    nutrition = nu.data || []; notes = nt.data || []; checkins = ck.data || [];
  }
  REAL.devicesByTrainee = {}; REAL.pendingDevices = []; REAL.devicesError = '';
  if(ids.length){
    try{
      const dev = await REAL.sb.from('account_devices').select('*')
        .in('user_id', ids).order('created_at', {ascending:false});
      if(dev.error) throw dev.error;
      (dev.data || []).forEach(d => {
        (REAL.devicesByTrainee[d.user_id] = REAL.devicesByTrainee[d.user_id] || []).push(d);
        if(d.status === 'pending') REAL.pendingDevices.push(d);
      });
    }catch(err){
      // Devices table/RLS not live yet must not blank the whole coach board.
      REAL.devicesError = errAr(err);
    }
  }
  await loadCustomExercises();
  trainees = profiles.map(p => mapTrainee(p,
    programmes.find(x => x.trainee_id === p.id),
    logs.filter(x => x.trainee_id === p.id),
    nutrition.find(x => x.trainee_id === p.id),
    notes.filter(x => x.trainee_id === p.id),
    checkins.filter(x => x.trainee_id === p.id)));
  trainees.forEach(t => hydrateTodayLogs(t.id, logs.filter(x => x.trainee_id === t.id)));
  const today = new Date().toISOString().slice(0, 10);
  S.checkins = new Set(logs.filter(l => l.log_date === today).map(l => l.trainee_id)).size;
  S.coachProfile = {name: REAL.profile.display_name, contact: REAL.profile.whatsapp_e164 || '', whatsapp: REAL.profile.whatsapp_e164 || ''};
  S.account = {role:'coach', profileRole: REAL.profile.role, isMaster: isMasterProfile(REAL.profile),
    name: REAL.profile.display_name, contact: REAL.profile.whatsapp_e164 || ''};
  if(isMasterProfile(REAL.profile)) await loadMasterCoaches();
  S.mode = 'coach'; if(S.screen === 'trainee' && !S.selTrainee) S.screen = 'dash';
  if(!S.selTrainee || !trainees.find(t => t.id === S.selTrainee)) S.selTrainee = trainees.length ? trainees[0].id : null;
  S.aiTrainee = S.selTrainee;
}
async function loadTraineeData(){
  const me = REAL.profile.id;
  const links = await REAL.sb.from('coach_clients').select('*').eq('trainee_id', me).eq('status', 'active');
  if(links.error) throw links.error;
  const link = (links.data || [])[0] || null;
  REAL.needsInvite = !link;
  let coach = REAL.coach;
  if(link && (!coach || coach.id !== link.coach_id)){
    const cp = await REAL.sb.from('profiles').select('*').eq('id', link.coach_id).maybeSingle();
    if(cp.error) throw cp.error;
    coach = cp.data; REAL.coach = coach;
  }
  const [pg, lg, nu, ck] = await Promise.all([
    REAL.sb.from('programmes').select('*').eq('trainee_id', me).eq('status', 'published').order('published_at', {ascending:false}).limit(1),
    REAL.sb.from('workout_logs').select('*').eq('trainee_id', me).order('log_date', {ascending:false}).limit(300),
    REAL.sb.from('nutrition_plans').select('*').eq('trainee_id', me).eq('status', 'published').order('published_at', {ascending:false}).limit(1),
    REAL.sb.from('check_ins').select('*').eq('trainee_id', me).order('created_at', {ascending:false}).limit(50)
  ]);
  [pg, lg, nu, ck].forEach(r => { if(r.error) throw r.error; });
  await loadCustomExercises();
  const self = mapTrainee(REAL.profile, (pg.data || [])[0], lg.data || [], (nu.data || [])[0], [], ck.data || []);
  trainees = [self];
  hydrateTodayLogs(me, lg.data || []);
  S.coachProfile = coach
    ? {name: coach.display_name, contact: coach.whatsapp_e164 || '', whatsapp: coach.whatsapp_e164 || ''}
    : {name: 'لسه ما ارتبطتش بمدرب', contact:'', whatsapp:''};
  S.account = {role:'trainee', traineeId: me, name: REAL.profile.display_name};
  S.mode = 'trainee'; S.screen = 'trainee'; S.selTrainee = me; S.trialTraineeId = me;
}
async function registerDeviceGate(){
  // Returns 'approved' when account data may load; otherwise sets REAL.gate
  // and returns the gate state. Fails closed: unknown/error never loads data.
  // Coach pending/rejected/disabled and extra-device states come from the
  // master-approval RPC gate; trainee states keep the coach-approval model.
  try{
    const {data, error} = await REAL.sb.rpc('register_current_device', {
      p_device_id: REAL.deviceId, p_label: REAL.deviceLabel,
      p_user_agent: String(navigator.userAgent || '').slice(0, 500)
    });
    if(error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    const status = row && (row.status || (row.device && row.device.status) ||
      (typeof row === 'string' ? row : ''));
    REAL.deviceStatus = status || null;
    if(row && typeof row === 'object'){
      if(row.coach_status !== undefined && REAL.profile) REAL.profile.coach_status = row.coach_status;
      if(row.allowed_device_limit !== undefined && REAL.profile)
        REAL.profile.allowed_device_limit = row.allowed_device_limit;
      if(row.access_disabled !== undefined && REAL.profile)
        REAL.profile.access_disabled = row.access_disabled;
      if(row.must_change_password !== undefined && REAL.profile)
        REAL.profile.must_change_password = row.must_change_password;
    }
    const rawGate = row && typeof row === 'object' ? (row.gate || status) : status;
    const state = REAL.profile && REAL.profile.role === 'coach'
      ? coachGateState(REAL.profile, rawGate)
      : (rawGate === 'mustChange' ? 'mustChange'
        : rawGate === 'disabled' ? 'disabled'
        : deviceGateState(status));
    if(state === 'approved'){
      try{ await REAL.sb.rpc('touch_last_login', {p_device_id: REAL.deviceId}); }catch(e){}
      REAL.gate = null; REAL.gateMsg = '';
      return 'approved';
    }
    if(state === 'unknown'){
      REAL.gate = 'deviceError';
      REAL.gateMsg = 'السيرفر رجّع حالة جهاز مش مفهومة، فوقفنا تحميل بياناتك احتياطيًا.';
      return REAL.gate;
    }
    REAL.gate = state; REAL.gateMsg = '';
    return state;
  }catch(err){
    REAL.gate = 'deviceError';
    REAL.gateMsg = errAr(err, REAL.profile && REAL.profile.role === 'coach' ? 'coach' : 'trainee');
    return REAL.gate;
  }
}
async function loadAccount(force){
  if(!REAL.user) return;
  if(!force && REAL.loadingFor === REAL.user.id) return;
  REAL.loadingFor = REAL.user.id;
  try{
    const {data, error} = await REAL.sb.from('profiles').select('*').eq('id', REAL.user.id).maybeSingle();
    if(error) throw error;
    REAL.profile = data || null;
    if(!REAL.profile){
      REAL.gate = null;
      const internal = isInternalEmail(REAL.user.email);
      const p = pendingProfile() || {};
      if(!internal && p.role === 'coach' && p.name && p.name.trim().length >= 2){
        if(await saveProfile(p)){ REAL.loadingFor = null; return loadAccount(true); }
      }
      REAL.needsProfile = true; S.account = null; render(); return;
    }
    REAL.needsProfile = false;
    if(REAL.profile.role === 'trainee'){
      S.account = null;
      if(REAL.profile.access_disabled){
        REAL.gate = 'disabled'; REAL.gateMsg = ''; render(); return;
      }
      if(REAL.profile.must_change_password){
        REAL.gate = 'mustChange'; render(); return;
      }
      const state = await registerDeviceGate();
      if(state !== 'approved'){ render(); return; }
      // Legacy invite link opened by an already-issued trainee account:
      // redeeming only links this existing account, it creates nothing.
      if(REAL.inviteToken) await redeemInvite(REAL.inviteToken);
      await loadTraineeData();
      render();
      return;
    }
    S.account = null;
    const coachState = await registerDeviceGate();
    if(coachState !== 'approved'){ render(); return; }
    if(REAL.inviteToken){
      REAL.inviteConflict = true;
      savePendingInvite({token: REAL.inviteToken, role:'trainee'});
    }
    await loadCoachData();
    render();
  }catch(err){
    S.authError = errAr(err, REAL.profile && REAL.profile.role === 'trainee' ? 'trainee' : 'coach');
    if(REAL.profile && isCoachLikeProfile(REAL.profile) && !S.account) REAL.gate = REAL.gate || 'deviceError';
    if(!REAL.profile || REAL.gate){ S.account = null; }
    render(); toast(S.authError);
  }finally{ REAL.loadingFor = null; }
}

async function logout(){
  const keepInvite = isValidInviteToken(REAL.inviteToken) ? REAL.inviteToken : null;
  const prevRole = REAL.profile && REAL.profile.role;
  try{ if(REAL.sb) await REAL.sb.auth.signOut(); }catch(e){}
  REAL.user = null; REAL.profile = null; REAL.coach = null; REAL.needsProfile = false; REAL.needsInvite = false;
  REAL.gate = null; REAL.gateMsg = ''; REAL.deviceStatus = null; REAL.passwordChangedPendingComplete = false;
  REAL.devicesByTrainee = {}; REAL.pendingDevices = []; REAL.devicesError = '';
  REAL.credSuccess = null; REAL.credDraft = {}; REAL.credError = ''; REAL.adminError = '';
  REAL.resetFor = null; REAL.resetDraft = {};
  REAL.masterCoaches = []; REAL.masterError = ''; REAL.masterResetFor = null;
  REAL.masterResetDraft = {}; REAL.masterLimitDraft = {}; REAL.masterCredSuccess = null;
  S.customExercises = []; S.customSetupNeeded = false; S.customLoadError = ''; REAL.customSignedUrls = {}; REAL.customDraft = null;
  REAL.inviteConflict = false; REAL.passwordMsg = ''; REAL.passwordError = '';
  REAL.authDraft = {username: (REAL.authDraft && REAL.authDraft.username) || ''};
  S.account = null; trainees = []; S.screen = 'dash'; S.mode = 'coach'; S.railSection = null;
  REAL.authRole = keepInvite ? 'trainee' : (prevRole === 'trainee' ? 'trainee' : 'coach');
  clearPending();
  if(keepInvite){
    REAL.inviteToken = keepInvite; REAL.authRole = 'trainee';
    savePendingInvite({token: keepInvite, role:'trainee'});
    S.authError = '';
    REAL.authMsg = 'سجلت خروج من حساب المدرب ✓ المتدرب يدخل من «دخول المتدرب» باسم المستخدم وكلمة السر اللي المدرب عملهاله — لينك الدعوة القديم ما بيعملش حساب.';
  }
  render(); window.scrollTo({top:0});
}

switchAccount = function(){ logout(); };

/* ---------- invite / publish / logs ---------- */
createInvite = async function(){
  const name = fieldVal('inviteName'), phone = fieldVal('invitePhone');
  if(!name){ toast('اكتب اسم العميل الأول عشان الدعوة تبقى خاصة بيه'); const el = document.getElementById('inviteName'); if(el) el.focus(); return; }
  if(phone && !waE164(phone)){ toast('رقم واتساب العميل مش مظبوط — اكتبه بصيغة 0100… أو سيبه فاضي'); return; }
  const {data, error} = await REAL.sb.rpc('create_invite', {
    p_trainee_name: name, p_trainee_whatsapp: waE164(phone), p_expires_days: 7});
  if(error){ toast(errAr(error)); return; }
  const row = Array.isArray(data) ? data[0] : data;
  const link = inviteLink(row.token);
  S.pendingInvite = {code: row.token, link, name, phone, traineeId: null,
    coachName: REAL.profile.display_name,
    status: 'مستنية التفعيل — اللينك صالح لحد ' + new Date(row.expires_at).toLocaleDateString('ar-EG')};
  S.inviteCode = link; S.authCode = row.token;
  render();
  setTimeout(() => jumpTo(S.screen === 'assign' ? 'as-new' : 'dash-invite'), 70);
  toast('اتعمل لينك دعوة قديم خاص بـ ' + name + ' للنسخ بس — حساب المتدرب نفسه بيتعمل من «اعمل حساب متدرب» باسم مستخدم وكلمة سر مؤقتة');
};
inviteText = function(){
  const inv = S.pendingInvite;
  if(!inv) return S.inviteCode;
  const coach = String(inv.coachName || '').replace(/^كابتن\s+/, '');
  return 'أهلًا ' + inv.name + '، أنا كابتن ' + coach + '.\n' +
    'ده لينك برنامجك على GYMK Coach:\n' + inv.link + '\n' +
    'افتح اللينك وسجل بإيميلك، وضيف رقم الواتساب في ملفك.\n' +
    'ولو طلب كود الدعوة، انسخ الكود ده:\n' + inv.code;
};
function copyInvitePart(text, doneMsg, failMsg){
  const done = () => toast(doneMsg);
  const fail = () => toast(failMsg);
  if(navigator.clipboard && navigator.clipboard.writeText)
    navigator.clipboard.writeText(text).then(done).catch(() => copyFallback(text, done, fail));
  else copyFallback(text, done, fail);
}
copyInviteCode = function(){
  const code = S.pendingInvite ? S.pendingInvite.code : S.authCode;
  copyInvitePart(code, 'اتنسخ كود الدعوة ✓ الصقه زي ما هو', 'النسخ ما اشتغلش — انسخ الكود يدويًا من الكارت');
};
copyInviteLink = function(){
  const link = S.pendingInvite ? S.pendingInvite.link : S.inviteCode;
  copyInvitePart(link, 'اتنسخ لينك الدعوة ✓ ابعته للمتدرب', 'النسخ ما اشتغلش — انسخ اللينك يدويًا من الكارت');
};
copyInvite = function(){ copyInviteLink(); };
copyInviteText = function(){
  copyInvitePart(inviteText(), 'اتنسخت رسالة الدعوة ✓ الصقها في واتساب وابعتها للمتدرب',
    'النسخ ما اشتغلش — انسخ الكود أو اللينك من الكارت يدويًا');
};
tryInviteAsTrainee = function(){
  toast('حساب المتدرب بيتعمل من «اعمل حساب متدرب» باسم مستخدم وكلمة سر مؤقتة — ابعتهاله واتساب وهو يدخل بيهم');
  copyInviteLink();
};
const _confirmAssign = confirmAssign;
confirmAssign = async function(){
  const total = progTotal(S.builder);
  const emptyDay = S.builder.days.find(d => !d.items.length);
  if(!S.assignSel.length || total === 0 || emptyDay){ _confirmAssign(); return; }
  const rows = S.assignSel.map(id => {
    const t = trainees.find(x => x.id === id);
    const programme = clone(S.builder); programme.weeks = S.assignWeeks; programme.days.forEach(d => d.items.forEach(it => { const snap = customSnapshot(exById(it.exId)); if(snap) it.customSnapshot = snap; }));
    return {coach_id: REAL.profile.id, trainee_id: id, title: S.builder.name, goal: S.builder.goal,
      brief: {start: S.assignDate, weeks: S.assignWeeks, msg: S.assignMsg,
              text: briefText(S.builder, t, {start: S.assignDate, weeks: S.assignWeeks, msg: S.assignMsg})},
      programme, status: 'published', version: (REAL.versionByTrainee[id] || 0) + 1,
      published_at: new Date().toISOString()};
  });
  const {data, error} = await REAL.sb.from('programmes').insert(rows).select('id,trainee_id,version');
  if(error){ toast('ما اتبعتش — ' + errAr(error)); return; }
  (data || []).forEach(r => { REAL.programmeIdByTrainee[r.trainee_id] = r.id; REAL.versionByTrainee[r.trainee_id] = r.version; });
  _confirmAssign();
  setTimeout(() => toast('اتنشر البرنامج واتحفظ ✓ هيظهر عند المتدرب على موبايله أول ما يفتح حسابه'), 400);
};
function persistLog(tid, it, day){
  if(!REAL.profile || REAL.profile.role !== 'trainee' || tid !== REAL.profile.id) return;
  const programmeId = REAL.programmeIdByTrainee[tid];
  if(!programmeId || !REAL.coach) return;
  const st = tState(tid, it);
  const row = {trainee_id: tid, coach_id: REAL.coach.id, programme_id: programmeId,
    log_date: new Date().toISOString().slice(0, 10),
    day_key: day ? day.name : '', exercise_key: (day ? day.name : '') + '|' + it.uid,
    exercise_name: exById(it.exId).name, sets: clone(st.sets), completed: !!st.done};
  REAL.sb.from('workout_logs').upsert(row, {onConflict: 'trainee_id,programme_id,log_date,exercise_key'})
    .then(({error}) => { if(error) toast('التسجيل ما اتحفظش على السيرفر — ' + errAr(error)); });
}
const _logSet = logSet, _toggleSet = toggleSet, _toggleExerciseDone = toggleExerciseDone, _completeDay = completeDay;
logSet = function(tid, uid, j, k, v){
  _logSet(tid, uid, j, k, v);
  clearTimeout(REAL.persistTimers[uid]);
  REAL.persistTimers[uid] = setTimeout(() => { const f = findItem(tid, uid); if(f.it) persistLog(tid, f.it, f.day); }, 800);
};
toggleSet = function(tid, uid, j){ _toggleSet(tid, uid, j); const f = findItem(tid, uid); if(f.it) persistLog(tid, f.it, f.day); };
toggleExerciseDone = function(tid, uid){ _toggleExerciseDone(tid, uid); const f = findItem(tid, uid); if(f.it) persistLog(tid, f.it, f.day); };
completeDay = async function(tid){
  const session = clone(S.session);
  const t = trainees.find(x => x.id === tid);
  const day = t && t.program.days[0];
  _completeDay(tid);
  if(!REAL.profile || REAL.profile.role !== 'trainee' || tid !== REAL.profile.id || !day) return;
  day.items.forEach(it => persistLog(tid, it, day));
  const programmeId = REAL.programmeIdByTrainee[tid];
  if(programmeId && REAL.coach){
    const {error} = await REAL.sb.from('workout_logs').upsert({
      trainee_id: tid, coach_id: REAL.coach.id, programme_id: programmeId,
      log_date: new Date().toISOString().slice(0, 10), day_key: day.name,
      exercise_key: '__day__|' + day.name, exercise_name: 'إنهاء اليوم — ' + day.name,
      sets: [{rpe: session.rpe, note: session.note, pain: session.pain}], completed: true
    }, {onConflict: 'trainee_id,programme_id,log_date,exercise_key'});
    if(error) toast('إنهاء اليوم ما وصلش للمدرب — ' + errAr(error));
    else toast('وصل للمدرب ✓ تسجيلك محفوظ وهيشوفه في ملفك عنده');
  }
};
const _sendNutrition = sendNutrition;
sendNutrition = async function(){
  const t = trainees.find(x => x.id === S.aiTrainee);
  if(!t || !t.nutrition || !t.nutrition.approved){ _sendNutrition(); return; }
  const {error} = await REAL.sb.from('nutrition_plans').insert({
    coach_id: REAL.profile.id, trainee_id: t.id, title: 'خطة تغذية',
    plan: Object.assign({}, t.nutrition, {sent:true}), status: 'published',
    published_at: new Date().toISOString()});
  if(error){ toast('خطة التغذية ما اتبعتتش — ' + errAr(error)); return; }
  _sendNutrition();
};
const _nutriCheck = nutriCheck, _logWeight = logWeight, _addCoachNote = addCoachNote;
nutriCheck = async function(tid, label, delta){
  if(!REAL.profile || REAL.profile.role !== 'trainee' || tid !== REAL.profile.id){
    toast('دي معاينة من حساب المدرب — المتدرب نفسه هو اللي يسجل التزامه من حسابه'); return;
  }
  _nutriCheck(tid, label, delta);
  if(REAL.coach){
    const t = trainees.find(x => x.id === tid);
    const {error} = await REAL.sb.from('check_ins').insert({
      trainee_id: tid, coach_id: REAL.coach.id, nutrition_adherence: t ? t.nutriAdh : null, notes: label});
    if(error) toast('التشيك-إن ما اتحفظش — ' + errAr(error));
  }
};
logWeight = async function(tid){
  if(!REAL.profile || REAL.profile.role !== 'trainee' || tid !== REAL.profile.id){
    toast('دي معاينة من حساب المدرب — المتدرب نفسه هو اللي يسجل وزنه من حسابه'); return;
  }
  const v = parseFloat(document.getElementById('wLog').value);
  _logWeight(tid);
  if(v && REAL.coach){
    const {error} = await REAL.sb.from('check_ins').insert({trainee_id: tid, coach_id: REAL.coach.id, weight_kg: v});
    if(error) toast('الوزن ما اتحفظش على السيرفر — ' + errAr(error));
  }
};
addCoachNote = async function(id){
  const inp = $('#coachNote'); const v = inp ? inp.value.trim() : '';
  if(!v){ toast('اكتب الملحوظة الأول'); return; }
  const {error} = await REAL.sb.from('coach_notes').insert({coach_id: REAL.profile.id, trainee_id: id, note: v});
  if(error){ toast('الملحوظة ما اتحفظتش — ' + errAr(error)); return; }
  _addCoachNote(id);
};
assessAdd = function(){
  const a = assessCalc();
  if(!a){ toast('دخّل وزن وطول وعمر منطقيين الأول'); return; }
  const p = S.assess, name = (p.name || '').trim() || 'عميل جديد';
  const list = pendingAssessments().filter(x => x.name !== name);
  list.push({name, goal: a.goal, level: p.exp, days: +p.trainDays || 3,
    constraint: p.medNotes || (p.flags.length ? p.flags.join('، ') : 'عميل جديد — أول أسبوع تقييم'),
    ai: clone(a.t.ai)});
  try{ localStorage.setItem('gymk_pending_assessments', JSON.stringify(list)); }catch(e){}
  REAL.credDraft = Object.assign({}, REAL.credDraft, {name});
  go('dash');
  setTimeout(() => {
    jumpTo('dash-invite');
    const el = document.getElementById('credUsername');
    if(el) el.focus();
  }, 90);
  toast('اتحفظ تقييم ' + name + ' على جهازك — اعمل له حساب متدرب دلوقتي باسم مستخدم وكلمة سر مؤقتة، والتقييم هيتطبق على ملفه');
};

const _vAI = vAI, _vTrainee = vTrainee;
vAI = function(){
  if(!trainees.length)
    return '<h1>مساعد المدرب الذكي</h1><section class="card waitCard"><h2>لسه مفيش متدربين مرتبطين بيك</h2>' +
      '<p class="sub">اعمل حساب لعميلك من الرئيسية باسم مستخدم وكلمة سر مؤقتة وابعتها له واتساب، وهيظهر هنا على طول وتقدر تقيّمه وتقترح له خطته.</p>' +
      '<div class="row" style="justify-content:center;margin-top:14px"><button class="btn pri" ' + A('go','dash') + '>اعمل حساب متدرب من الرئيسية</button>' +
      '<button class="btn" ' + A('go','assess') + '>قيّم عميل جديد الأول</button></div></section>';
  if(!trainees.find(t => t.id === S.aiTrainee)) S.aiTrainee = trainees[0].id;
  return _vAI();
};
vTrainee = function(){
  if(REAL.profile && REAL.profile.role === 'trainee' && REAL.needsInvite){
    return '<h1>حسابك يا ' + esc(REAL.profile.display_name.split(' ')[0]) + '</h1>' +
      '<section class="card waitCard"><span class="bigIco">' + railIcon('mail', 32) + '</span>' +
      '<h2>حسابك موجود — لسه ما ارتبطتش بمدرب</h2>' +
      '<p class="sub" style="max-width:540px;margin:0 auto">انت داخل باسم المستخدم وكلمة السر صح، بس حسابك لسه مش مربوط بمدرب، فبرنامجك لسه ما ظهرش. الربط بيتم من لوحة المدرب لما يعمل حسابك عنده — كلّم مدربك يكمل ربط حسابك، وبعدها دوس تحديث البيانات. لو معاك لينك دعوة قديم من مدربك، الصقه هنا وهيتربط حسابك الحالي بيه من غير ما يتعمل حساب جديد.</p>' +
      (S.authError ? '<div class="errBox" style="margin-top:12px">' + esc(S.authError) + '</div>' : '') +
      '<div class="row" style="margin-top:16px"><div class="field" style="flex:1;min-width:200px">' +
      '<label class="f" for="realInviteCode2">لينك الدعوة القديم أو الكود (اختياري)</label>' +
      '<input class="inp" id="realInviteCode2" placeholder="الصق رسالة الدعوة أو اللينك أو الكود gymk_…"></div>' +
      '<button class="btn gold" style="margin-top:18px" ' + A('realRedeemManual') + '>اربط حسابي بالدعوة</button></div>' +
      '<div class="row" style="justify-content:center;margin-top:14px">' +
      '<button class="btn pri" ' + A('realRefresh') + '>تحديث البيانات</button>' +
      '<button class="btn" ' + A('go','lib') + '>اتفرج على مكتبة التمارين</button>' +
      '<button class="btn ghost" ' + A('realLogout') + '>تسجيل خروج</button></div></section>';
  }

  if(!trainees.length)
    return '<section class="card waitCard"><h2>لسه مفيش متدربين مرتبطين بيك</h2>' +
      '<p class="sub">اعمل حساب متدرب من الرئيسية باسم مستخدم وكلمة سر مؤقتة وابعتها له واتساب.</p>' +
      '<button class="btn pri" style="margin-top:14px" ' + A('go','dash') + '>روح للرئيسية واعمل حساب متدرب</button></section>';
  return _vTrainee();
};



/* ---------- coach-issued trainee credentials + devices ---------- */
function fmtDateTime(iso){
  if(!iso) return '';
  try{ return new Date(iso).toLocaleString('ar-EG', {day:'numeric', month:'long', hour:'numeric', minute:'2-digit'}); }
  catch(e){ return String(iso); }
}
function copyText(text, doneMsg){
  copyInvitePart(text, doneMsg, 'النسخ ما اشتغلش — انسخها يدويًا من الكارت');
}
function captureCredDraft(){
  const map = {credName:'name', credWhats:'whatsapp', credUsername:'username', credTempPass:'tempPassword'};
  const d = Object.assign({}, REAL.credDraft || {});
  Object.keys(map).forEach(id => { const el = document.getElementById(id); if(el) d[map[id]] = el.value; });
  REAL.credDraft = d;
  return d;
}
function captureMasterInviteDraft(){
  const d = Object.assign({name:'', whatsapp:''}, REAL.masterInviteDraft || {});
  const nameEl = document.getElementById('masterInviteName');
  const whatsEl = document.getElementById('masterInviteWhats');
  if(nameEl) d.name = nameEl.value;
  if(whatsEl) d.whatsapp = whatsEl.value;
  REAL.masterInviteDraft = d;
  return d;
}
function captureResetDraft(id){
  const el = document.getElementById('resetPass-' + id);
  if(el) REAL.resetDraft[id] = el.value;
}
function captureAllDrafts(){
  captureCredDraft();
  captureMasterInviteDraft();
  if(REAL.resetFor) captureResetDraft(REAL.resetFor);
  if(REAL.masterResetFor){
    const el = document.getElementById('masterResetPass-' + REAL.masterResetFor);
    if(el) REAL.masterResetDraft[REAL.masterResetFor] = el.value;
  }
  (REAL.masterCoaches || []).forEach(c => {
    const el = document.getElementById('masterLimit-' + c.id);
    if(el) REAL.masterLimitDraft[c.id] = el.value;
  });
}
async function invokeAdmin(body){
  const {data, error} = await REAL.sb.functions.invoke('coach-trainee-admin',
    {body, headers: {'x-device-id': REAL.deviceId}});
  if(error){
    let payload = null;
    try{ if(error.context && error.context.clone) payload = await error.context.clone().json(); }catch(e){}
    if(!payload){ try{ if(error.context && error.context.json) payload = await error.context.json(); }catch(e){} }
    const err = (payload && (payload.error || payload)) || {};
    throw {code: err.code || error.code || '', message: err.message || error.message || 'خدمة إدارة حسابات المتدربين ما ردتش — جرب تاني.'};
  }
  if(data && (data.error || data.ok === false)){
    const err = data.error || data;
    throw {code: err.code || '', message: err.message || 'العملية ما كملتش — جرب تاني.'};
  }
  return data || {};
}
async function adminAction(key, fn, successMsg, after){
  captureAllDrafts();
  REAL.adminBusy = key; REAL.adminError = ''; REAL.credError = ''; render();
  try{
    const data = await fn();
    REAL.adminBusy = '';
    if(successMsg) toast(successMsg);
    await loadAccount(true);
    if(after) after(data);
    return data;
  }catch(err){
    REAL.adminBusy = '';
    REAL.adminError = errAr(err);
    REAL.credError = REAL.adminError;
    render(); toast(REAL.adminError);
    return null;
  }
}
async function createTraineeAccount(){
  const d = captureCredDraft();
  const name = String(d.name || '').trim();
  const whats = String(d.whatsapp || '').trim();
  const username = normalizeUsername(d.username);
  const temp = String(d.tempPassword || '');
  if(name.length < 2){ REAL.credError = 'اكتب اسم المتدرب الأول.'; render(); return; }
  if(whats && !waE164(whats)){ REAL.credError = 'رقم واتساب المتدرب مش مظبوط — اكتبه بصيغة 0100… أو سيبه فاضي.'; render(); return; }
  const uErr = usernameError(username);
  if(uErr){ REAL.credError = uErr; render(); return; }
  const pErr = validateNewPassword(temp, null);
  if(pErr){ REAL.credError = 'كلمة السر المؤقتة: ' + pErr + ' أو دوس «ولّد كلمة سر قوية».'; render(); return; }
  await adminAction('create', async () => {
    const data = await invokeAdmin({action:'create_trainee', name, whatsapp: waE164(whats), username, temp_password: temp});
    const traineeId = data.trainee_id || data.id || (data.profile && data.profile.id) ||
      (data.trainee && data.trainee.id) || null;
    // Temp password lives only in this in-memory panel until dismissed.
    REAL.credSuccess = {kind:'create', name, username, tempPassword: temp, whatsapp: whats, traineeId};
    REAL.credDraft = {};
    return data;
  }, 'اتعمل حساب ' + name + ' ✓ ابعت له اسم المستخدم وكلمة السر المؤقتة من الكارت اللي تحت',
  () => setTimeout(() => jumpTo(S.screen === 'assign' ? 'as-new' : 'dash-invite'), 80));
}
async function resetTraineePassword(id){
  captureResetDraft(id);
  const t = trainees.find(x => x.id === id);
  if(!t) return;
  const temp = String(REAL.resetDraft[id] || '');
  const pErr = validateNewPassword(temp, null);
  if(pErr){ REAL.adminError = 'كلمة السر المؤقتة الجديدة: ' + pErr + ' أو دوس «ولّد كلمة سر قوية».'; render(); return; }
  if(!(await askConfirm('تعمل كلمة سر مؤقتة جديدة لـ ' + t.name + '؟ كلمة السر الحالية هتقف، وأول دخول بالجديدة هيطلب منه يغيّرها.', {confirmLabel:'اعمل كلمة سر جديدة', danger:true}))) return;
  await adminAction('reset-' + id, async () => {
    const data = await invokeAdmin({action:'reset_trainee_password', trainee_id: id, temp_password: temp});
    REAL.credSuccess = {kind:'reset', name: t.name, username: t.username || '', tempPassword: temp,
      whatsapp: t.whatsapp || '', traineeId: id};
    REAL.resetFor = null; delete REAL.resetDraft[id];
    return data;
  }, 'اتعملت كلمة سر مؤقتة جديدة لـ ' + t.name + ' ✓ ابعتها له من كارت النسخ',
  () => setTimeout(() => jumpTo(S.screen === 'tdetail' ? 'td-account' : 'dash-invite'), 80));
}
async function setTraineeAccess(id, disabled){
  const t = trainees.find(x => x.id === id);
  if(!t) return;
  if(disabled && !(await askConfirm('توقف دخول ' + t.name + '؟ مش هيقدر يدخل حسابه ولا يشوف برنامجه لحد ما تفعّله تاني. بياناته وتسجيلاته هتفضل محفوظة.', {confirmLabel:'وقف الدخول', danger:true}))) return;
  await adminAction('access-' + id,
    () => invokeAdmin({action:'set_trainee_access', trainee_id: id, disabled: !!disabled}),
    disabled ? 'اتوقف دخول ' + t.name + ' — تقدر تفعّله تاني من كارت حسابه'
             : 'اتفعّل دخول ' + t.name + ' ✓ يقدر يدخل باسم المستخدم وكلمة السر');
}
async function deviceAction(action, rowId, traineeId){
  const t = trainees.find(x => x.id === traineeId);
  const who = t ? t.name : 'المتدرب';
  if(action === 'reject_device' && !(await askConfirm('ترفض جهاز ' + who + ' ده؟ مش هيقدر يدخل منه، ولو ده موبايله فعلًا هيحتاج يوافق عليه من جديد.', {confirmLabel:'ارفض الجهاز', danger:true}))) return;
  if(action === 'revoke_device' && !(await askConfirm('تلغي موافقة جهاز ' + who + ' ده؟ هيتوقف دخوله من الجهاز ده لحد ما توافق عليه تاني.', {confirmLabel:'الغي الموافقة', danger:true}))) return;
  const msgs = {approve_device:'اتوافق على جهاز ' + who + ' ✓ يقدر يدخل ويشوف برنامجه',
    reject_device:'اترفض جهاز ' + who, revoke_device:'اتلغت موافقة جهاز ' + who};
  await adminAction(action + '-' + rowId,
    () => invokeAdmin({action, device_row_id: rowId}), msgs[action]);
}
function credSuccessHtml(){
  const c = REAL.credSuccess;
  if(!c) return '';
  const msg = credMessage({name: c.name, username: c.username, tempPassword: c.tempPassword,
    link: appBase(), reset: c.kind === 'reset'});
  return '<div class="okBox credSuccess" style="margin-bottom:14px">' +
    '<h3 style="margin:0 0 6px">' + (c.kind === 'reset' ? 'كلمة سر مؤقتة جديدة لـ ' : 'اتعمل حساب ') + esc(c.name) + ' ✓</h3>' +
    '<p class="small" style="color:#d1fae5;margin:0 0 10px">ابعت البيانات دي للمتدرب دلوقتي — كلمة السر المؤقتة ظاهرة هنا بس ومش بتتخزن على الجهاز، وهتختفي لما تدوس «خلاص، بعتها». أول دخول هيغيّرها، ولو دخل من موبايل جديد هتوصلك طلب موافقة على الجهاز.</p>' +
    (c.username
      ? '<span class="small" style="display:block">اسم المستخدم لوحده:</span>' +
        '<div class="row" style="margin:4px 0 10px"><span class="tag c inviteCodeBig" dir="ltr">' + esc(c.username) + '</span>' +
        '<button class="btn sm" ' + A('realCopyCred','username') + '>انسخ اسم المستخدم</button></div>'
      : '<div class="noteBox" style="margin-bottom:10px">الحساب ده قديم ومن غير اسم مستخدم — أكد للمتدرب هيدخل بإيه بالظبط قبل ما تبعت كلمة السر.</div>') +
    '<span class="small" style="display:block">كلمة السر المؤقتة لوحدها:</span>' +
    '<div class="row" style="margin:4px 0 10px"><span class="tag c inviteCodeBig" dir="ltr">' + esc(c.tempPassword) + '</span>' +
    '<button class="btn sm" ' + A('realCopyCred','temp') + '>انسخ كلمة السر المؤقتة</button></div>' +
    '<div class="row">' +
    (waNum(c.whatsapp) ? waBtn(c.whatsapp, msg, 'ابعت البيانات واتساب لـ ' + esc(c.name.split(' ')[0]), 'sm')
      : '<span class="small">مفيش رقم واتساب متسجل له — انسخ الرسالة وابعتها له بنفسك.</span>') +
    '<button class="btn sm" ' + A('realCopyCred','message') + '>انسخ رسالة الواتساب كاملة</button>' +
    '<button class="btn sm ghost" ' + A('realDismissCred') + '>خلاص، بعتها — اخفي كلمة السر</button>' +
    '</div></div>';
}
function legacyInviteHtml(){
  const inv = S.pendingInvite;
  if(!inv) return '';
  return '<details class="legacyInvite" style="margin-top:14px"><summary>لينك دعوة قديم محفوظ لـ ' + esc(inv.name) + ' (للنسخ بس)</summary>' +
    '<p class="small" style="margin:8px 0">الحالة: ' + esc(inv.status) + '. اللينك القديم ما بيعملش حساب جديد؛ الحساب بيتعمل من فوق باسم مستخدم وكلمة سر مؤقتة. الكود واللينك هنا للنسخ لو احتجتهم لحساب موجود أصلًا.</p>' +
    '<span class="small" style="display:block">لينك الدعوة القديم:</span><span class="tag c inviteCodeBig" dir="ltr">' + esc(inv.link || S.inviteCode) + '</span>' +
    '<span class="small" style="display:block;margin-top:8px">كود الدعوة:</span><span class="tag c inviteCodeBig" dir="ltr">' + esc(inv.code) + '</span>' +
    '<div class="row" style="margin-top:11px">' +
    '<button class="btn sm" ' + A('copyInviteCode') + '>انسخ الكود</button>' +
    '<button class="btn sm" ' + A('copyInviteLink') + '>انسخ اللينك</button>' +
    '<button class="btn sm" ' + A('copyInviteText') + '>انسخ رسالة الدعوة</button></div></details>';
}
function createTraineeHtml(){
  const d = REAL.credDraft || {};
  const busy = REAL.adminBusy === 'create';
  return credSuccessHtml() +
    (REAL.credError ? '<div class="errBox">' + esc(REAL.credError) + '</div>' : '') +
    '<h3 style="font-size:17px">اعمل حساب متدرب</h3>' +
    '<p class="sub" style="margin-bottom:11px">انت اللي بتعمل حساب عميلك: اكتب اسمه ورقم واتسابه واسم مستخدم وكلمة سر مؤقتة، وابعتها له واتساب. هو يدخل من «دخول المتدرب» باسم المستخدم وكلمة السر المؤقتة، وأول مرة يغيّرها، وجهازه الجديد بيحتاج موافقتك قبل ما برنامجه يظهر.</p>' +
    '<div class="row">' +
    '<div class="field" style="flex:2;min-width:160px"><label class="f" for="credName">اسم المتدرب</label>' +
    '<input class="inp" id="credName" placeholder="مثال: محمد علي" value="' + esc(d.name || '') + '" autocomplete="off"></div>' +
    '<div class="field" style="min-width:140px"><label class="f" for="credWhats">رقم واتساب المتدرب</label>' +
    '<input class="inp" id="credWhats" type="tel" placeholder="0100…" value="' + esc(d.whatsapp || '') + '" autocomplete="off"></div></div>' +
    '<div class="row" style="margin-top:8px">' +
    '<div class="field" style="min-width:160px"><label class="f" for="credUsername">اسم المستخدم (للدخول)</label>' +
    '<input class="inp" id="credUsername" type="text" dir="ltr" style="text-align:left" placeholder="mohamed.ali" value="' +
    esc(d.username || '') + '" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">' +
    '<span class="small">3 لـ 32 حرف: حروف إنجليزي صغيرة وأرقام و . أو _ أو - بس.</span></div>' +
    '<div class="field" style="min-width:180px"><label class="f" for="credTempPass">كلمة السر المؤقتة</label>' +
    '<div class="passWrap"><input class="inp" id="credTempPass" type="password" dir="ltr" placeholder="••••••••" value="' +
    esc(d.tempPassword || '') + '" autocomplete="new-password">' +
    '<button type="button" class="btn sm ghost passToggle" aria-label="إظهار أو إخفاء كلمة السر المؤقتة" ' + A('realTogglePassword','credTempPass') + '>إظهار</button></div>' +
    '<span class="small">المتدرب هيغيّرها أول دخول. مش بتتخزن على جهازك.</span></div></div>' +
    '<div class="row" style="margin-top:12px">' +
    '<button class="btn pri" style="padding:13px 22px" ' + (busy ? 'disabled ' : '') + A('realCreateTrainee') + '>' +
    (busy ? 'جاري إنشاء الحساب…' : 'اعمل حساب المتدرب') + '</button>' +
    '<button class="btn gold" ' + A('realGenTemp') + '>ولّد كلمة سر قوية</button></div>' +
    legacyInviteHtml();
}
inviteHtml = function(){ return createTraineeHtml(); };
inviteText = function(){
  const inv = S.pendingInvite;
  if(!inv) return S.inviteCode;
  const coach = String(inv.coachName || '').replace(/^كابتن\s+/, '');
  return 'أهلًا ' + inv.name + '، أنا كابتن ' + coach + '.\n' +
    'حسابك على GYMK Coach بيتعمل من عندي باسم مستخدم وكلمة سر مؤقتة، وهبعتها لك هنا.\n' +
    'لينك التطبيق:\n' + (inv.link || appBase()) + '\n' +
    'ادخل من «دخول المتدرب» باسم المستخدم وكلمة السر المؤقتة، وأول مرة هتغيّر كلمة السر.';
};
const DEVICE_STATUS_AR = {approved:'معتمد ✓', pending:'مستني موافقتك', rejected:'اترفض', revoked:'اتلغت موافقته'};
function deviceRowHtml(d, t){
  const busy = !!REAL.adminBusy;
  const tagCls = d.status === 'approved' ? 'g' : d.status === 'pending' ? 'y' : 'r';
  const when = d.status === 'pending'
    ? 'طلب الدخول: ' + fmtDateTime(d.created_at)
    : (d.last_seen_at ? 'آخر ظهور: ' + fmtDateTime(d.last_seen_at)
      : d.approved_at ? 'اتعتمد: ' + fmtDateTime(d.approved_at) : 'اتسجل: ' + fmtDateTime(d.created_at));
  let acts = '';
  if(d.status === 'pending')
    acts = '<button class="btn sm pri" ' + (busy ? 'disabled ' : '') + A('realDeviceAction','approve_device',d.id,t.id) + '>وافق على الجهاز</button>' +
      '<button class="btn sm danger" ' + (busy ? 'disabled ' : '') + A('realDeviceAction','reject_device',d.id,t.id) + '>ارفض</button>';
  else if(d.status === 'approved')
    acts = '<button class="btn sm danger" ' + (busy ? 'disabled ' : '') + A('realDeviceAction','revoke_device',d.id,t.id) + '>الغي موافقة الجهاز</button>';
  else
    acts = '<button class="btn sm" ' + (busy ? 'disabled ' : '') + A('realDeviceAction','approve_device',d.id,t.id) + '>وافق على الجهاز تاني</button>';
  return '<div class="deviceRow"><div style="flex:1;min-width:150px">' +
    '<b>' + esc(d.label || 'جهاز من غير اسم') + '</b> <span class="tag ' + tagCls + '">' + (DEVICE_STATUS_AR[d.status] || esc(d.status)) + '</span>' +
    '<span class="small" style="display:block">' + esc(when) +
    (d.device_id ? ' • <span dir="ltr">…' + esc(String(d.device_id).slice(-6)) + '</span>' : '') + '</span></div>' +
    '<div class="row">' + acts + '</div></div>';
}
function traineeAccountHtml(t, anchor){
  const devices = REAL.devicesByTrainee[t.id] || [];
  const claimed = !!(t.claimedAt || t.lastLoginAt);
  const busy = !!REAL.adminBusy;
  let h = '<div class="credStatus"' + (anchor ? ' id="td-account"' : '') + '>' +
    '<div class="row" style="margin:10px 0 4px">' +
    (t.username
      ? '<span class="tag c">اسم المستخدم: <span dir="ltr">' + esc(t.username) + '</span></span>'
      : '<span class="tag y">حساب قديم — من غير اسم مستخدم</span>') +
    '<span class="tag ' + (claimed ? 'g' : 'y') + '">' + (claimed ? 'فعّل حسابه ودخل ✓' : 'لسه ما دخلش أول مرة') + '</span>' +
    '<span class="tag ' + (t.accessDisabled ? 'r' : 'g') + '">' + (t.accessDisabled ? 'الدخول موقوف' : 'الدخول مفعّل') + '</span>' +
    (t.mustChangePassword ? '<span class="tag y">لسه ما غيّرش كلمة السر المؤقتة</span>' : '') +
    '</div>' +
    '<div class="kv"><span>آخر دخول</span><b>' + (t.lastLoginAt ? esc(fmtDateTime(t.lastLoginAt)) : 'لسه ما سجلش دخول') + '</b></div>' +
    '<div class="kv"><span>أجهزة المتدرب</span><b>' +
    (devices.length ? devices.filter(x => x.status === 'approved').length + ' معتمد من ' + devices.length
                    : 'لسه مفيش جهاز مسجل') + '</b></div>';
  if(REAL.devicesError)
    h += '<div class="noteBox" style="margin-top:8px">ما قدرناش نحمل أجهزة المتدربين دلوقتي: ' + esc(REAL.devicesError) + '</div>';
  else if(devices.length)
    h += '<div class="deviceList">' + devices.map(d => deviceRowHtml(d, t)).join('') + '</div>';
  else
    h += '<p class="small" style="margin-top:6px">أول ما يدخل من موبايله هيظهر هنا طلب موافقة على جهازه.</p>';
  h += '<div class="row" style="margin-top:10px">' +
    '<button class="btn sm gold" ' + (busy ? 'disabled ' : '') + A('realResetToggle', t.id) + '>' +
    (REAL.resetFor === t.id ? 'اقفل إعادة كلمة السر' : 'اعمل كلمة سر مؤقتة جديدة') + '</button>' +
    (t.accessDisabled
      ? '<button class="btn sm pri" ' + (busy ? 'disabled ' : '') + A('realSetAccess', t.id, false) + '>فعّل دخوله تاني</button>'
      : '<button class="btn sm danger" ' + (busy ? 'disabled ' : '') + A('realSetAccess', t.id, true) + '>اوقف دخوله</button>') +
    '</div>';
  if(REAL.resetFor === t.id){
    h += '<div class="resetBox"><label class="f" for="resetPass-' + t.id + '">كلمة السر المؤقتة الجديدة لـ ' + esc(t.name) + '</label>' +
      '<div class="passWrap"><input class="inp" id="resetPass-' + t.id + '" type="password" dir="ltr" placeholder="••••••••" value="' +
      esc(REAL.resetDraft[t.id] || '') + '" autocomplete="new-password">' +
      '<button type="button" class="btn sm ghost passToggle" aria-label="إظهار أو إخفاء كلمة السر المؤقتة" ' + A('realTogglePassword','resetPass-' + t.id) + '>إظهار</button></div>' +
      '<p class="small" style="margin:6px 0">كلمة السر الحالية هتقف، وأول دخول بالجديدة هيطلب منه يغيّرها. كلمة السر المؤقتة مش بتتخزن على جهازك.</p>' +
      '<div class="row"><button class="btn sm gold" ' + A('realGenResetTemp', t.id) + '>ولّد كلمة سر قوية</button>' +
      '<button class="btn sm pri" ' + (busy ? 'disabled ' : '') + A('realResetPassword', t.id) + '>اعتمد كلمة السر المؤقتة الجديدة</button></div></div>';
  }
  return h + '</div>';
}
function pendingDevicesHtml(){
  if(!REAL.pendingDevices.length) return '';
  return '<section class="card" style="margin-bottom:12px;border-color:rgba(251,191,36,.55)">' +
    '<h2>طلبات موافقة على أجهزة (' + REAL.pendingDevices.length + ')</h2>' +
    '<p class="sub" style="margin-bottom:10px">متدربين دخلوا من أجهزة جديدة ومستنيين موافقتك قبل ما برنامجهم يظهر. وافق بس على الجهاز اللي متأكد إنه بتاع المتدرب نفسه.</p>' +
    REAL.pendingDevices.map(d => {
      const t = trainees.find(x => x.id === d.user_id) || {id: d.user_id, name: 'متدرب'};
      return '<div class="deviceRow"><div style="flex:1;min-width:150px"><b>' + esc(t.name) + '</b>' +
        (t.username ? ' <span class="small" dir="ltr">' + esc(t.username) + '</span>' : '') +
        '<span class="small" style="display:block">' + esc(d.label || 'جهاز من غير اسم') +
        ' • طلب الدخول: ' + esc(fmtDateTime(d.created_at)) + '</span></div>' +
        '<div class="row"><button class="btn sm pri" ' + (REAL.adminBusy ? 'disabled ' : '') +
        A('realDeviceAction','approve_device',d.id,t.id) + '>وافق على الجهاز</button>' +
        '<button class="btn sm danger" ' + (REAL.adminBusy ? 'disabled ' : '') +
        A('realDeviceAction','reject_device',d.id,t.id) + '>ارفض</button></div></div>';
    }).join('') + '</section>';
}
tCard = function(t){
  return '<article class="card tCard"><div class="row"><div class="avatar">' + initials(t.name) + '</div>' +
    '<div style="flex:1;min-width:140px"><h3 style="margin:0">' + esc(t.name) + '</h3><span class="small">' +
    esc(t.goal) + ' • ' + esc(t.level) + ' • ' + t.days + ' أيام/أسبوع</span></div>' +
    (t.programSent === false ? '<span class="tag y">مستني البرنامج</span>' : adhTag(t.adherence)) + '</div>' +
    '<div style="margin:12px 0 4px" class="row"><span class="small" style="font-weight:800">الالتزام ' + t.adherence + '٪</span><span class="spacer"></span><span class="small">آخر تمرين: ' + esc(t.last) + '</span></div>' +
    '<div class="bar"><i style="width:' + t.adherence + '%"></i></div>' +
    '<div class="kv" style="margin-top:8px"><span>البرنامج الحالي</span><b>' +
    (t.programSent === false ? 'لسه ما اتعملش — مستني جدولك' : esc(t.program.name)) + '</b></div>' +
    '<div class="kv"><span>ملحوظة الحالة</span><b>' + esc(t.constraint) + '</b></div>' +
    traineeAccountHtml(t) +
    '<div class="row" style="margin-top:12px"><button class="btn pri sm" ' + A('openTDetail', t.id) + '>متابعة وتفاصيل</button>' +
    '<button class="btn sm" ' + A('previewAs', t.id) + '>شوف شاشته</button>' +
    '<button class="btn sm" ' + A('buildFor', t.id) + '>' + (t.programSent === false ? 'اعمل له جدول بنفسك' : 'عدّل برنامجه') + '</button></div></article>';
};


/* ---------- master: coach approvals + coach devices ---------- */
async function loadMasterCoaches(){
  REAL.masterError = '';
  try{
    const data = await invokeAdmin({action:'list_coaches'});
    REAL.masterCoaches = Array.isArray(data.coaches) ? data.coaches : [];
  }catch(err){
    REAL.masterCoaches = [];
    REAL.masterError = errAr(err, 'coach');
  }
}
const COACH_STATUS_AR = {pending:'مستني موافقتك', approved:'معتمد ✓', rejected:'اترفض', disabled:'موقوف'};
function coachStatusTag(c){
  if(c.role === 'master') return '<span class="tag c">ماستر — انت</span>';
  const cls = c.coach_status === 'approved' ? 'g' : c.coach_status === 'pending' ? 'y' : 'r';
  return '<span class="tag ' + cls + '">' + (COACH_STATUS_AR[c.coach_status] || esc(c.coach_status || 'غير معروف')) + '</span>';
}
function masterDeviceHtml(c, d){
  const busy = !!REAL.adminBusy;
  const tagCls = d.status === 'approved' ? 'g' : d.status === 'pending' ? 'y' : 'r';
  let acts = '';
  if(c.role !== 'master'){
    if(d.status === 'pending')
      acts = '<button class="btn sm pri" ' + (busy ? 'disabled ' : '') +
          A('realMasterCoachDevice','approve_coach_device',d.id,'replacement') + '>وافق كبديل للجهاز القديم</button>' +
        '<button class="btn sm gold" ' + (busy ? 'disabled ' : '') +
          A('realMasterCoachDevice','approve_coach_device',d.id,'extra') + '>وافق كجهاز إضافي</button>' +
        '<button class="btn sm danger" ' + (busy ? 'disabled ' : '') +
          A('realMasterCoachDevice','reject_coach_device',d.id,'') + '>ارفض الجهاز</button>';
    else if(d.status === 'approved')
      acts = '<button class="btn sm danger" ' + (busy ? 'disabled ' : '') +
        A('realMasterCoachDevice','revoke_coach_device',d.id,'') + '>الغي موافقة الجهاز</button>';
    else
      acts = '<button class="btn sm" ' + (busy ? 'disabled ' : '') +
        A('realMasterCoachDevice','approve_coach_device',d.id,'replacement') + '>وافق عليه كبديل</button>' +
        '<button class="btn sm gold" ' + (busy ? 'disabled ' : '') +
        A('realMasterCoachDevice','approve_coach_device',d.id,'extra') + '>وافق كإضافي</button>';
  }
  return '<div class="deviceRow"><div style="flex:1;min-width:160px">' +
    '<b>' + esc(d.label || 'جهاز من غير اسم') + '</b> <span class="tag ' + tagCls + '">' +
    (DEVICE_STATUS_AR[d.status] || esc(d.status)) + '</span>' +
    '<span class="small" style="display:block">طلب/تسجيل: ' + esc(fmtDateTime(d.created_at)) +
    (d.last_seen_at ? ' • آخر ظهور: ' + esc(fmtDateTime(d.last_seen_at)) : '') +
    (d.device_id ? ' • <span dir="ltr">…' + esc(String(d.device_id).slice(-6)) + '</span>' : '') +
    '</span></div><div class="row">' + acts + '</div></div>';
}
function coachInviteLink(){
  return String(appBase() || '').split('#')[0];
}
function coachInviteMessage(name, code){
  const coachName = String(name || '').trim();
  return 'أهلًا كابتن' + (coachName ? ' ' + coachName : '') + '، بدعوك تجرب GYMK Coach لتنظيم برامج متدربينك وبعتها لهم ومتابعة تسجيلاتهم.\n' +
    'ده لينك التطبيق:\n' +
    coachInviteLink() + '\n' +
    'وكود الدعوة بتاعك:\n' +
    normalizeCoachInviteCode(code) + '\n' +
    'افتح اللينك واختار «دخول المدرب»، وبعدين «حساب مدرب جديد»، وحط الكود واسمك ورقم واتسابك وإيميلك واسم مستخدم وكلمة سر من اختيارك.\n' +
    'الإيميل للتأكيد واستعادة الحساب بس، والدخول باسم المستخدم وكلمة السر، ومفيش إيميل تأكيد هيتبعت. الكود بيشتغل مرة واحدة وصلاحيته 7 أيام.\n' +
    'حسابك وجهازك الأول هيستنوا موافقة الماستر، وبعد الموافقة تقدر تدخل لوحتك. كل مدرب له حساب واحد وجهاز واحد، وأي جهاز إضافي لازم موافقة الماستر.';
}
function egyptianWhatsApp(raw){
  const original = String(raw || '').trim();
  if(!original) return {ok:true, empty:true, digits:''};
  let d = original.replace(/[\s()-]/g, '');
  if(d.indexOf('+') === 0) d = d.slice(1);
  if(d.indexOf('00') === 0) d = d.slice(2);
  if(!/^\d+$/.test(d)) return {ok:false, empty:false, digits:''};
  if(/^0(10|11|12|15)\d{8}$/.test(d)) return {ok:true, empty:false, digits:'20' + d.slice(1)};
  if(/^20(10|11|12|15)\d{8}$/.test(d)) return {ok:true, empty:false, digits:d};
  if(/^(10|11|12|15)\d{8}$/.test(d)) return {ok:true, empty:false, digits:'20' + d};
  return {ok:false, empty:false, digits:''};
}
function masterCoachInviteHtml(){
  const d = REAL.masterInviteDraft || {};
  const link = coachInviteLink();
  const inv = REAL.masterInviteCode;
  const busy = !!REAL.masterInviteBusy;
  return '<section class="card hero masterInvite" style="margin-bottom:12px">' +
    '<h2 style="margin-bottom:6px">ابعت دعوة لمدرب</h2>' +
    '<p class="sub">اعمل كود دعوة مرة واحدة وابعت اللينك والكود واتساب. المدرب هيسجل بالكود واسم مستخدم وكلمة سر، والإيميل للتأكيد واستعادة الحساب بس ومفيش إيميل هيتبعت. لو كتبت رقم واتساب، الكود هيتربط بيه ولازم يسجل بنفس الرقم. الاسم والرقم اختياريين.</p>' +
    (REAL.masterInviteError ? '<div class="errBox" role="alert" style="margin:12px 0 0">' + esc(REAL.masterInviteError) + '</div>' : '') +
    '<div class="row" style="margin-top:14px;align-items:end">' +
      '<div class="field masterInviteField"><label class="f" for="masterInviteName">اسم المدرب (اختياري)</label>' +
      '<input class="inp" id="masterInviteName" type="text" placeholder="مثال: كابتن أحمد" value="' + esc(d.name || '') + '" autocomplete="name" ' + AIn('realMasterInviteInput','name') + '></div>' +
      '<div class="field masterInviteField"><label class="f" for="masterInviteWhats">رقم واتساب المدرب (اختياري — بيربط الكود بيه)</label>' +
      '<input class="inp" id="masterInviteWhats" type="tel" inputmode="tel" placeholder="0100…" value="' + esc(d.whatsapp || '') + '" autocomplete="tel" ' + AIn('realMasterInviteInput','whatsapp') + '></div>' +
    '</div>' +
    '<div class="row" style="margin-top:12px">' +
      '<button type="button" class="btn pri" ' + (busy ? 'disabled ' : '') + A('realMasterCreateInvite') + '>' +
      (busy ? 'جاري إنشاء الكود…' : 'اعمل كود دعوة') + '</button>' +
    '</div>' +
    (inv
      ? '<div class="okBox" style="margin-top:14px"><h3 style="margin:0 0 6px">كود الدعوة جاهز ✓</h3>' +
        '<p class="small" style="color:#d1fae5;margin:0 0 10px">بيشتغل مرة واحدة وصلاحيته لحد ' + esc(fmtDateTime(inv.expiresAt)) + '.' +
        (inv.whatsapp ? ' مربوط برقم الواتساب اللي كتبته، ولازم المدرب يسجل بنفس الرقم.' : ' مش مربوط برقم، فأي مدرب معاه الكود يقدر يستخدمه مرة واحدة.') +
        ' ابعته دلوقتي — الكود ظاهر هنا بس ومش هيظهر تاني.</p>' +
        '<span class="small" style="display:block">لينك التطبيق لوحده:</span>' +
        '<span class="tag c inviteCodeBig" dir="ltr" style="margin:4px 0 10px">' + esc(link) + '</span>' +
        '<span class="small" style="display:block">كود الدعوة لوحده:</span>' +
        '<span class="tag c inviteCodeBig" dir="ltr" style="margin:4px 0 10px">' + esc(inv.code) + '</span>' +
        '<div class="row">' +
          '<button type="button" class="btn wa" ' + A('realMasterInviteWhatsApp') + '>ابعت الدعوة واتساب</button>' +
          '<button type="button" class="btn" ' + A('realMasterInviteCopy','code') + '>انسخ الكود</button>' +
          '<button type="button" class="btn" ' + A('realMasterInviteCopy','link') + '>انسخ لينك التطبيق</button>' +
          '<button type="button" class="btn" ' + A('realMasterInviteCopy','message') + '>انسخ رسالة الدعوة</button>' +
          '<button type="button" class="btn ghost" ' + A('realMasterDismissInvite') + '>خلاص، بعتها — اخفي الكود</button>' +
        '</div></div>'
      : '<span class="small" style="display:block;margin-top:12px">لينك التطبيق لوحده:</span>' +
        '<span class="tag c inviteCodeBig" dir="ltr" style="margin-top:4px">' + esc(link) + '</span>' +
        '<div class="row" style="margin-top:12px">' +
          '<button type="button" class="btn" ' + A('realMasterInviteCopy','link') + '>انسخ لينك التطبيق</button>' +
        '</div>') +
    '</section>';
}
async function createMasterCoachInvite(){
  const d = captureMasterInviteDraft();
  const name = String(d.name || '').trim();
  const phone = egyptianWhatsApp(d.whatsapp);
  if(name && name.length < 2){
    REAL.masterInviteError = 'اسم المدرب قصير — اكتبه كامل أو سيبه فاضي.';
    render(); return;
  }
  if(!phone.ok){
    REAL.masterInviteError = 'رقم الواتساب ده مش رقم موبايل مصري صح — اكتبه بصيغة 0100… أو +20100… أو سيبه فاضي لو مش عايز تربط الكود برقم.';
    render();
    const inp = document.getElementById('masterInviteWhats');
    if(inp) inp.focus();
    return;
  }
  REAL.masterInviteBusy = true;
  REAL.masterInviteError = '';
  render();
  try{
    const {data, error} = await REAL.sb.rpc('create_coach_invite', {
      p_coach_name: name || null,
      p_whatsapp: phone.empty ? null : '+' + phone.digits
    });
    if(error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if(!row || !row.code) throw {code:'COACH_INVITE_FAILED', message:'الكود ما اتعملش — جرب تاني.'};
    REAL.masterInviteCode = {
      id: row.invite_id || null,
      code: normalizeCoachInviteCode(row.code),
      expiresAt: row.expires_at || '',
      name,
      whatsapp: phone.empty ? '' : '+' + phone.digits
    };
    REAL.masterInviteBusy = false;
    render();
    toast('اتعمل كود دعوة المدرب ✓ ابعته واتساب من الكارت اللي تحت');
  }catch(err){
    REAL.masterInviteBusy = false;
    REAL.masterInviteError = errAr(err, 'coach');
    render();
    toast(REAL.masterInviteError);
  }
}
function sendMasterCoachInviteWhatsApp(){
  const d = captureMasterInviteDraft();
  const inv = REAL.masterInviteCode;
  if(!inv){
    REAL.masterInviteError = 'اعمل كود دعوة الأول وبعدين ابعته واتساب.';
    render(); toast(REAL.masterInviteError); return;
  }
  const phone = egyptianWhatsApp(d.whatsapp || inv.whatsapp);
  if(phone.empty || !phone.ok){
    REAL.masterInviteError = phone.empty
      ? 'اكتب رقم واتساب المدرب الأول عشان تبعت الدعوة واتساب، أو انسخ الكود/الرسالة وابعتها بنفسك.'
      : 'رقم الواتساب ده مش رقم موبايل مصري صح — اكتبه بصيغة 0100… أو +20100… وبعدين ابعت الدعوة.';
    render();
    const inp = document.getElementById('masterInviteWhats');
    if(inp) inp.focus();
    toast(REAL.masterInviteError);
    return;
  }
  REAL.masterInviteError = '';
  const href = waHref(phone.digits, coachInviteMessage(d.name || inv.name, inv.code));
  const opened = window.open(href, '_blank', 'noopener');
  if(!opened) window.location.href = href;
  toast('فتحنا واتساب برسالة الدعوة والكود ✓ راجعها ودوس إرسال');
}
function masterCredSuccessHtml(){
  const c = REAL.masterCredSuccess;
  if(!c) return '';
  const msg = 'أهلًا كابتن ' + c.name + '، دي كلمة سر مؤقتة جديدة لحساب المدرب على GYMK Coach:\n' +
    appBase() + '\nكلمة السر المؤقتة:\n' + c.tempPassword +
    '\nادخل باسم المستخدم أو إيميلك وكلمة السر المؤقتة، وأول دخول هتغيّرها. حسابك وجهازك المعتمد زي ما هما.';
  return '<div class="okBox credSuccess" style="margin-bottom:14px">' +
    '<h3 style="margin:0 0 6px">كلمة سر مؤقتة جديدة للمدرب ' + esc(c.name) + ' ✓</h3>' +
    '<p class="small" style="color:#d1fae5;margin:0 0 10px">ابعتها للمدرب دلوقتي — ظاهرة هنا بس ومش بتتخزن على جهازك، وأول دخول بيها هيطلب منه يغيّرها.</p>' +
    '<span class="small" style="display:block">كلمة السر المؤقتة لوحدها:</span>' +
    '<div class="row" style="margin:4px 0 10px"><span class="tag c inviteCodeBig" dir="ltr">' + esc(c.tempPassword) + '</span>' +
    '<button class="btn sm" ' + A('realMasterCopyCred','temp') + '>انسخ كلمة السر</button></div>' +
    '<div class="row">' +
    (waNum(c.whatsapp) ? waBtn(c.whatsapp, msg, 'ابعتها واتساب للمدرب', 'sm')
      : '<span class="small">مفيش رقم واتساب متسجل له — انسخ الرسالة وابعتها بنفسك.</span>') +
    '<button class="btn sm" ' + A('realMasterCopyCred','message') + '>انسخ رسالة الواتساب</button>' +
    '<button class="btn sm ghost" ' + A('realMasterDismissCred') + '>خلاص، بعتها — اخفي كلمة السر</button>' +
    '</div></div>';
}
function masterCoachCardHtml(c){
  const busy = !!REAL.adminBusy;
  const devices = c.devices || [];
  const approvedCount = devices.filter(d => d.status === 'approved').length;
  const limitVal = REAL.masterLimitDraft[c.id] != null
    ? REAL.masterLimitDraft[c.id] : (c.allowed_device_limit || 1);
  let h = '<article class="card" style="margin-bottom:12px"><div class="row">' +
    '<div class="avatar">' + initials(c.display_name) + '</div>' +
    '<div style="flex:1;min-width:160px"><h3 style="margin:0">' + esc(c.display_name) + '</h3>' +
    '<span class="small">' + (c.username ? 'اسم المستخدم: <span dir="ltr">' + esc(c.username) + '</span> • ' : '') +
    (c.email ? '<span dir="ltr">' + esc(c.email) + '</span>' : 'الإيميل مش ظاهر') +
    (c.whatsapp_e164 ? ' • واتساب: <span dir="ltr">' + esc(c.whatsapp_e164) + '</span>' : ' • مفيش واتساب') +
    '</span></div>' + coachStatusTag(c) +
    (c.possible_duplicate_whatsapp ? '<span class="tag r">رقم واتساب مكرر — راجع الحسابين</span>' : '') +
    (c.must_change_password ? '<span class="tag y">لسه ما غيّرش كلمة السر المؤقتة</span>' : '') +
    '</div>' +
    '<div class="kv" style="margin-top:10px"><span>طلب الحساب</span><b>' + esc(fmtDateTime(c.created_at)) + '</b></div>' +
    '<div class="kv"><span>فعّل/دخل أول مرة</span><b>' + (c.claimed_at ? esc(fmtDateTime(c.claimed_at)) : 'لسه') + '</b></div>' +
    '<div class="kv"><span>آخر دخول</span><b>' + (c.last_login_at ? esc(fmtDateTime(c.last_login_at)) : 'لسه ما سجلش دخول') + '</b></div>' +
    '<div class="kv"><span>عدد المتدربين</span><b>' + esc(c.trainee_count || 0) + '</b></div>' +
    '<div class="kv"><span>الأجهزة المعتمدة</span><b>' + approvedCount + ' من حد ' + esc(c.allowed_device_limit || 1) + '</b></div>';
  if(devices.length)
    h += '<div class="deviceList">' + devices.map(d => masterDeviceHtml(c, d)).join('') + '</div>';
  else
    h += '<p class="small" style="margin-top:8px">لسه مفيش جهاز مسجل — أول ما يدخل هيظهر جهازه هنا لموافقتك.</p>';
  if(c.role !== 'master'){
    h += '<div class="row" style="margin-top:12px">';
    if(c.coach_status === 'pending' || c.coach_status === 'rejected')
      h += '<button class="btn pri sm" ' + (busy ? 'disabled ' : '') +
        A('realMasterApproveCoach', c.id) + '>وافق على الحساب والجهاز الأول</button>';
    if(c.coach_status === 'pending')
      h += '<button class="btn danger sm" ' + (busy ? 'disabled ' : '') +
        A('realMasterRejectCoach', c.id) + '>ارفض طلب الحساب</button>';
    if(c.coach_status === 'approved')
      h += '<button class="btn danger sm" ' + (busy ? 'disabled ' : '') +
        A('realMasterSetCoachAccess', c.id, true) + '>اوقف حساب المدرب</button>';
    if(c.coach_status === 'disabled')
      h += '<button class="btn pri sm" ' + (busy ? 'disabled ' : '') +
        A('realMasterSetCoachAccess', c.id, false) + '>فعّل حساب المدرب تاني</button>';
    if(waNum(c.whatsapp_e164))
      h += waBtn(c.whatsapp_e164, 'أهلًا كابتن ' + c.display_name + '، بخصوص حساب المدرب بتاعك على GYMK Coach:', 'كلمه واتساب', 'sm');
    h += '<button class="btn gold sm" ' + (busy ? 'disabled ' : '') +
      A('realMasterResetToggle', c.id) + '>' +
      (REAL.masterResetFor === c.id ? 'اقفل إعادة كلمة السر' : 'اعمل كلمة سر مؤقتة للمدرب') + '</button></div>';
    h += '<div class="row" style="margin-top:10px;align-items:end">' +
      '<div class="field" style="min-width:170px"><label class="f" for="masterLimit-' + c.id + '">حد الأجهزة المعتمدة</label>' +
      '<input class="inp" id="masterLimit-' + c.id + '" type="number" min="1" max="10" step="1" value="' + esc(limitVal) + '"></div>' +
      '<button class="btn sm" ' + (busy ? 'disabled ' : '') +
      A('realMasterSetLimit', c.id) + '>احفظ حد الأجهزة</button>' +
      '<span class="small">الافتراضي جهاز واحد. تزويده استثناء بموافقتك انت بس.</span></div>';
    if(REAL.masterResetFor === c.id){
      h += '<div class="resetBox"><label class="f" for="masterResetPass-' + c.id + '">كلمة السر المؤقتة الجديدة للمدرب ' + esc(c.display_name) + '</label>' +
        '<div class="passWrap"><input class="inp" id="masterResetPass-' + c.id + '" type="password" dir="ltr" placeholder="••••••••" value="' +
        esc(REAL.masterResetDraft[c.id] || '') + '" autocomplete="new-password">' +
        '<button type="button" class="btn sm ghost passToggle" aria-label="إظهار أو إخفاء كلمة السر المؤقتة" ' +
        A('realTogglePassword','masterResetPass-' + c.id) + '>إظهار</button></div>' +
        '<p class="small" style="margin:6px 0">كلمة السر الحالية هتقف وجلساته هتتلغي، وأول دخول بالمؤقتة هيطلب منه يغيّرها. الجهاز المعتمد يفضل زي ما هو.</p>' +
        '<div class="row"><button class="btn sm gold" ' + A('realMasterGenResetTemp', c.id) + '>ولّد كلمة سر قوية</button>' +
        '<button class="btn sm pri" ' + (busy ? 'disabled ' : '') +
        A('realMasterResetPassword', c.id) + '>اعتمد كلمة السر المؤقتة</button></div></div>';
    }
  }
  return h + '</article>';
}
function masterCoachesHtml(){
  const coaches = REAL.masterCoaches || [];
  const counts = masterPendingCounts(coaches);
  const pending = coaches.filter(c => c.role === 'coach' && c.coach_status === 'pending');
  const pendingDeviceCoaches = coaches.filter(c => c.role === 'coach' &&
    (c.devices || []).some(d => d.status === 'pending'));
  return '<section class="card hero" style="margin-bottom:12px"><h1>إدارة المدربين</h1>' +
    '<p class="sub" style="max-width:720px;margin:0 auto">انت الماستر: كل مدرب له حساب واحد وجهاز واحد افتراضيًا. حساب المدرب الجديد وجهازه الأول ما يشتغلوش غير بموافقتك، وأي لاب أو موبايل إضافي لازم يرجع لك — توافق عليه كبديل للجهاز القديم أو كجهاز إضافي بحد أجهزة تختاره.</p>' +
    '<div class="row" style="justify-content:center;margin-top:14px">' +
    '<span class="tag y">طلبات حسابات: ' + counts.pendingCoaches + '</span>' +
    '<span class="tag y">طلبات أجهزة مدربين: ' + counts.pendingDevices + '</span>' +
    '<span class="tag c">مدربين: ' + counts.coaches + '</span>' +
    '<button class="btn sm" ' + A('realRefresh') + '>تحديث القائمة</button></div></section>' +
    masterCoachInviteHtml() +
    masterCredSuccessHtml() +
    (REAL.masterError ? '<div class="errBox">' + esc(REAL.masterError) + '</div>' : '') +
    (REAL.adminError ? '<div class="errBox">' + esc(REAL.adminError) + '</div>' : '') +
    secHead(1, 'طلبات حسابات المدربين', 'وافق على الحساب والجهاز الأول مع بعض، أو ارفض الطلب. المدرب ما يقدرش يوافق على نفسه.', 'master-pending') +
    (pending.length ? pending.map(masterCoachCardHtml).join('')
      : '<section class="card"><p class="sub" style="margin:0">مفيش طلبات حسابات مدربين مستنية دلوقتي.</p></section>') +
    secHead(2, 'طلبات أجهزة المدربين', 'جهاز جديد من مدرب معتمد: وافق كبديل فيتلغي القديم، أو كإضافي فيزيد حد أجهزته بموافقتك.', 'master-devices') +
    (pendingDeviceCoaches.length ? pendingDeviceCoaches.map(masterCoachCardHtml).join('')
      : '<section class="card"><p class="sub" style="margin:0">مفيش طلبات أجهزة مدربين مستنية دلوقتي.</p></section>') +
    secHead(3, 'كل المدربين', 'الحالة والإيميل والواتساب وآخر دخول وعدد المتدربين والأجهزة وحد الأجهزة.', 'master-coaches') +
    (coaches.length ? coaches.map(masterCoachCardHtml).join('')
      : '<section class="card"><p class="sub" style="margin:0">لسه مفيش مدربين ظاهرين — حدّث القائمة بعد ما مدرب يعمل طلب حساب.</p></section>');
}
async function masterAction(key, body, successMsg, after){
  await adminAction(key, async () => {
    const data = await invokeAdmin(body);
    if(after) after(data);
    return data;
  }, successMsg, () => { S.screen = 'master'; render(); });
}
async function approveCoachAccount(id){
  const c = (REAL.masterCoaches || []).find(x => x.id === id);
  if(!(await askConfirm('توافق على حساب المدرب ' + (c ? c.display_name : '') + ' وجهازه الأول؟ بعدها يقدر يدخل لوحته من الجهاز ده ويعمل حسابات متدربين.', {confirmLabel:'وافق على الحساب والجهاز'}))) return;
  await masterAction('master-approve-' + id,
    {action:'approve_coach', coach_id:id, approve_first_device:true},
    'اتوافق على حساب المدرب وجهازه الأول ✓');
}
async function rejectCoachAccount(id){
  const c = (REAL.masterCoaches || []).find(x => x.id === id);
  if(!(await askConfirm('ترفض طلب حساب المدرب ' + (c ? c.display_name : '') + '؟ مش هيقدر يدخل لوحة المدرب.', {confirmLabel:'ارفض الطلب', danger:true}))) return;
  await masterAction('master-reject-' + id,
    {action:'reject_coach', coach_id:id}, 'اترفض طلب حساب المدرب');
}
async function setCoachAccessMaster(id, disabled){
  const c = (REAL.masterCoaches || []).find(x => x.id === id);
  if(disabled && !(await askConfirm('توقف حساب المدرب ' + (c ? c.display_name : '') + '؟ جلساته هتقف ومش هيقدر يدخل لوحته لحد ما تفعّله تاني. بياناته ومتدربينه محفوظة.', {confirmLabel:'وقف الحساب', danger:true}))) return;
  await masterAction('master-access-' + id,
    {action:'set_coach_access', coach_id:id, disabled:!!disabled},
    disabled ? 'اتوقف حساب المدرب' : 'اتفعّل حساب المدرب تاني ✓');
}
async function masterCoachDeviceAction(action, rowId, mode){
  let confirmMsg = '';
  if(action === 'approve_coach_device' && mode === 'replacement')
    confirmMsg = 'توافق على الجهاز ده كبديل؟ الجهاز المعتمد القديم هيتلغي وحد الأجهزة هيرجع جهاز واحد.';
  else if(action === 'approve_coach_device' && mode === 'extra')
    confirmMsg = 'توافق على الجهاز ده كجهاز إضافي؟ حد أجهزة المدرب هيزيد بموافقتك.';
  else if(action === 'reject_coach_device')
    confirmMsg = 'ترفض طلب جهاز المدرب ده؟ مش هيقدر يدخل منه.';
  else if(action === 'revoke_coach_device')
    confirmMsg = 'تلغي موافقة جهاز المدرب ده؟ هيتوقف دخوله منه لحد ما توافق عليه تاني.';
  const confirmOptions = action === 'approve_coach_device'
    ? {confirmLabel: mode === 'extra' ? 'وافق كجهاز إضافي' : 'وافق كجهاز بديل'}
    : action === 'reject_coach_device'
      ? {confirmLabel:'ارفض الجهاز', danger:true}
      : {confirmLabel:'الغي الموافقة', danger:true};
  if(confirmMsg && !(await askConfirm(confirmMsg, confirmOptions))) return;
  const msgs = {
    approve_coach_device: mode === 'extra'
      ? 'اتوافق على الجهاز الإضافي وزاد حد أجهزة المدرب ✓'
      : 'اتوافق على الجهاز البديل واتلغى الجهاز القديم ✓',
    reject_coach_device: 'اترفض جهاز المدرب',
    revoke_coach_device: 'اتلغت موافقة جهاز المدرب'
  };
  await masterAction(action + '-' + rowId,
    {action, device_row_id: rowId, mode: mode || undefined}, msgs[action]);
}
async function setCoachDeviceLimit(id){
  captureAllDrafts();
  const limit = Number(REAL.masterLimitDraft[id]);
  if(!Number.isInteger(limit) || limit < 1 || limit > 10){
    REAL.adminError = 'حد الأجهزة لازم يبقى رقم من 1 لـ 10.'; render(); return;
  }
  if(limit > 1 && !(await askConfirm('تخلي حد أجهزة المدرب ده ' + limit + '؟ ده استثناء بموافقتك انت بس.', {confirmLabel:'تأكيد حد الأجهزة'}))) return;
  await masterAction('master-limit-' + id,
    {action:'set_device_limit', coach_id:id, allowed_device_limit:limit},
    'اتحفظ حد أجهزة المدرب: ' + limit + ' ✓');
}
async function resetCoachPasswordMaster(id){
  captureAllDrafts();
  const c = (REAL.masterCoaches || []).find(x => x.id === id);
  if(!c) return;
  const temp = String(REAL.masterResetDraft[id] || '');
  const pErr = validateNewPassword(temp, null);
  if(pErr){ REAL.adminError = 'كلمة السر المؤقتة: ' + pErr + ' أو دوس «ولّد كلمة سر قوية».'; render(); return; }
  if(!(await askConfirm('تعمل كلمة سر مؤقتة جديدة للمدرب ' + c.display_name + '؟ كلمة السر الحالية وجلساته هيقفوا، وأول دخول بالجديدة هيطلب منه يغيّرها.', {confirmLabel:'اعمل كلمة سر جديدة', danger:true}))) return;
  await masterAction('master-reset-' + id,
    {action:'reset_coach_password', coach_id:id, temp_password:temp},
    'اتعملت كلمة سر مؤقتة جديدة للمدرب ✓ ابعتها له من كارت النسخ',
    () => {
      REAL.masterCredSuccess = {name:c.display_name, tempPassword:temp, whatsapp:c.whatsapp_e164 || ''};
      REAL.masterResetFor = null; delete REAL.masterResetDraft[id];
    });
}

/* ---------- account settings: set/change password ---------- */
function accountSettingsHtml(){
  if(!REAL.profile || !REAL.user) return '';
  const isCoach = isCoachLikeProfile(REAL.profile);
  let h = secHead(9, 'إعدادات حسابك',
      isCoach ? 'اعمل أو غيّر كلمة سر دخولك بالإيميل، من غير ما تستنى لينك دخول كل مرة.'
              : 'غيّر كلمة سر حسابك، وحدّث رقم الواتساب اللي مدربك يكلمك عليه.',
      'account-settings') +
    '<section class="card accountSettings"><h2>' + (isCoach ? 'كلمة سر دخول المدرب' : 'حسابك وكلمة السر') + '</h2>' +
    '<p class="sub">حسابك: <b>' + esc(REAL.profile.display_name) + '</b> (' + roleLabelAr(REAL.profile.role) + ')' +
    (isCoach && REAL.user.email && !isInternalEmail(REAL.user.email)
      ? ' • <span dir="ltr">' + esc(REAL.user.email) + '</span>' : '') +
    (!isCoach && REAL.profile.username
      ? ' • اسم المستخدم: <span dir="ltr">' + esc(REAL.profile.username) + '</span>' : '') +
    (!isCoach && !REAL.profile.username ? ' • حساب قديم من غير اسم مستخدم' : '') + '</p>';
  if(!isCoach){
    h += '<div class="kv" style="margin-top:8px"><span>جهازك الحالي</span><b>' + esc(REAL.deviceLabel) +
      (REAL.deviceStatus === 'approved' ? ' — معتمد ✓' : '') + '</b></div>' +
      '<div class="kv"><span>آخر دخول</span><b>' +
      (REAL.profile.last_login_at ? esc(fmtDateTime(REAL.profile.last_login_at)) : 'ده أول دخول') + '</b></div>' +
      '<div class="row" style="margin-top:12px"><div class="field" style="flex:1;min-width:200px">' +
      '<label class="f" for="traineeWaInp">رقم الواتساب للتواصل مع مدربك</label>' +
      '<input class="inp" id="traineeWaInp" type="tel" placeholder="0100…" value="' +
      esc(REAL.profile.whatsapp_e164 || '') + '" autocomplete="off"></div>' +
      '<button class="btn wa" style="margin-top:18px" ' + A('saveTraineeWa', REAL.profile.id) + '>احفظ رقم الواتساب</button></div>' +
      '<p class="small" style="margin:8px 0">رقم الواتساب للتواصل بس ومش هو وسيلة الدخول — دخولك دايمًا باسم المستخدم وكلمة السر.</p>';
  }else{
    h += '<p class="small" style="margin:8px 0">لو دخلت قبل كده بلينك الإيميل، اعمل كلمة سر هنا مرة واحدة. كلمة السر بتتحفظ عند Supabase بشكل آمن ومش بتظهر في التطبيق ولا بتتخزن على الجهاز.</p>';
  }
  h += (REAL.passwordError ? '<div class="errBox">' + esc(REAL.passwordError) + '</div>' : '') +
    (REAL.passwordMsg ? '<div class="okBox" style="margin-bottom:12px">' + esc(REAL.passwordMsg) + '</div>' : '') +
    '<div class="row">' + passwordField('setPassword', isCoach ? 'كلمة سر جديدة للمدرب' : 'كلمة سر جديدة', 'new-password', 1, true) +
    passwordField('setPassword2', 'أكد كلمة السر', 'new-password', 1) + '</div>' +
    '<p class="small" style="margin:0 0 10px">8 حروف على الأقل وفيها حروف وأرقام، وما تستخدمهاش في حسابات تانية.</p>' +
    '<div class="row"><button class="btn pri" ' + (REAL.busy ? 'disabled ' : '') + A('realSetPassword') + '>احفظ كلمة السر</button>' +
    '<button class="btn ghost" ' + A('realLogout') + '>تسجيل خروج</button></div></section>';
  return h;
}
const _vDashReal = vDash;
vDash = function(){
  if(!(REAL.profile && isCoachLikeProfile(REAL.profile))) return _vDashReal();
  return pendingDevicesHtml() +
    (REAL.adminError ? '<div class="errBox">' + esc(REAL.adminError) + '</div>' : '') +
    _vDashReal() + accountSettingsHtml();
};
const _vTraineeSettings = vTrainee;
vTrainee = function(){
  const html = _vTraineeSettings();
  return html + (REAL.profile && REAL.profile.role === 'trainee' ? accountSettingsHtml() : '');
};
const _vTDetailReal = vTDetail;
vTDetail = function(){
  const html = _vTDetailReal();
  if(!(REAL.profile && isCoachLikeProfile(REAL.profile))) return html;
  const t = trainees.find(x => x.id === S.detailTrainee) || trainees[0];
  if(!t) return html;
  return html + secHead(8, 'حساب المتدرب وجهازه',
      'اسم المستخدم وحالة الدخول والأجهزة المعتمدة، وإعادة كلمة السر المؤقتة أو إيقاف الدخول.',
      'td-account-head') +
    '<section class="card">' + credSuccessHtml() +
    (REAL.adminError ? '<div class="errBox">' + esc(REAL.adminError) + '</div>' : '') +
    traineeAccountHtml(t, true) + '</section>';
};


/* ---------- custom coach exercises (private) ---------- */
const CUSTOM_BUCKET = 'exercise-videos';
const CUSTOM_VIDEO_MAX = 50 * 1024 * 1024; // Effective cap: Supabase project global file-size limit is currently 50MB.
const CUSTOM_THUMB_MAX = 5 * 1024 * 1024;
function customErrText(err){
  return [err && err.code, err && err.status, err && err.message, err && err.details, err && err.hint, err && err.error]
    .filter(Boolean).join(' | ') || String(err || '');
}
function customSetupError(err){
  // Only a genuinely missing table/bucket or a stale Data API schema cache is
  // "not activated". A message merely naming custom_exercises (e.g. an RLS
  // violation on that table) must NOT be reported as missing SQL.
  const m = customErrText(err);
  return /PGRST205|42P01|relation .* does not exist|could not find the table|schema cache|bucket not found/i.test(m);
}
function customDiag(err){
  const raw = customErrText(err).replace(/\s+/g, ' ').trim().slice(0, 220);
  return raw ? ' (تشخيص: ' + raw + ')' : '';
}
function customErrAr(err, stage){
  const m = customErrText(err);
  const where = stage === 'upload' ? 'رفع الفيديو للتخزين الخاص'
    : stage === 'share' ? 'مشاركة التمرين مع المتدرب المختار'
    : stage === 'load' ? 'تحميل التمارين الخاصة'
    : stage === 'delete' ? 'حذف التمرين الخاص'
    : stage === 'signed-url' ? 'تشغيل الفيديو الخاص'
    : 'حفظ التمرين الخاص';
  let msg;
  if(/bucket not found/i.test(m))
    msg = 'مخزن الفيديوهات الخاص (exercise-videos) مش موجود في Supabase — ده جزء التفعيل الناقص، شغّل supabase/custom_exercises.sql وبعدها جرّب تاني.';
  else if(/PGRST205|42P01|relation .* does not exist|could not find the table|schema cache/i.test(m))
    msg = 'جدول التمارين الخاصة مش ظاهر لواجهة البيانات (Data API) — شغّل supabase/custom_exercises.sql تاني عشان الصلاحيات وتحديث كاش السكيما، وبعدها جرّب تاني.';
  else if(/permission denied for (table|schema|function)|42501/i.test(m) && !/row-level security/i.test(m))
    msg = 'صلاحيات قاعدة البيانات ناقصة لحساب المدرب المسجل (GRANT) أثناء ' + where + ' — شغّل supabase/custom_exercises.sql المحدث وبعدها جرّب تاني.';
  else if(/row-level security/i.test(m))
    msg = 'سياسة الخصوصية (RLS) رفضت ' + where + ' — اتأكد إنك داخل بحساب المدرب صاحب التمرين وإن ملفك مسجل كمدرب. لو انت المدرب فعلًا، شغّل supabase/custom_exercises.sql المحدث عشان سياسات الجدول والتخزين تتظبط.';
  else if(/23503|foreign key/i.test(m))
    msg = 'ملف المدرب مش مربوط بصف في جدول profiles، فحفظ التمرين اترفض — سجل خروج وادخل تاني وكمل ملف المدرب الأول.';
  else if(/23514|check constraint/i.test(m))
    msg = 'في قيمة في بيانات التمرين بره الحدود المسموحة (زي مستوى غير معروف أو حجم فيديو فوق 50 ميجا) — راجع الحقول وحاول تاني.';
  else if(/payload too large|file size|exceeded|413/i.test(m))
    msg = 'الفيديو أكبر من الحد المسموح (50 ميجا) — قصّه أو اضغطه لأقل من 50 ميجا وارفعه تاني.';
  else if(/mime|invalid.*type|415/i.test(m))
    msg = 'نوع الملف مش مدعوم في مخزن الفيديوهات — ارفع فيديو MP4 أو MOV أو WebM، والصورة المصغرة JPG أو PNG أو WebP.';
  else if(/already exists|duplicate|409/i.test(m))
    msg = 'في ملف أو تمرين بنفس المعرف موجود قبل كده — جرّب الحفظ تاني وهيتعمل معرف جديد للفيديو.';
  else if(/jwt|token.*expired|not authenticated|401/i.test(m))
    msg = 'جلسة الدخول انتهت — سجل خروج وادخل بحساب المدرب تاني وبعدين احفظ التمرين.';
  else if(/failed to fetch|network|load failed/i.test(m))
    msg = 'الاتصال قطع أثناء ' + where + ' — اتأكد من النت وحاول تاني، التمرين ما اتحفظش.';
  else
    msg = 'حصل خطأ أثناء ' + where + ' والتمرين ما اتحفظش بفيديو وهمي.';
  return msg + customDiag(err);
}
function mapCustomExercise(row, shares){
  const steps = String(row.instructions || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  return {
    id: 'custom:' + row.id, customId: row.id, coachId: row.coach_id,
    custom: true, mine: !!(REAL.profile && row.coach_id === REAL.profile.id),
    name: row.name, en: 'Custom exercise', muscle: row.muscle,
    sub: row.sub_muscle || 'عام', equip: row.equipment || '—', level: row.level || 'متوسط',
    target: row.target || 'تمرين خاص بالمدرب', steps: steps.length ? steps : [row.instructions],
    instructions: row.instructions, mistakes: row.mistakes || '', breath: row.breathing_tempo || '',
    easier: row.easier_alternative || '', harder: row.harder_alternative || '',
    safety: row.safety_note || '', videoPath: row.video_path || null,
    thumbnailPath: row.thumbnail_path || null, videoMime: row.video_mime || null,
    videoSize: row.video_size_bytes || null, visibility: 'private',
    sharedTraineeIds: (shares || []).filter(x => x.exercise_id === row.id).map(x => x.trainee_id)
  };
}
async function loadCustomExercises(){
  if(!REAL.sb || !REAL.profile) return;
  try{
    const {data, error} = await REAL.sb.from('custom_exercises').select('*').order('created_at', {ascending:false});
    if(error) throw error;
    let shares = [];
    if(isCoachLikeProfile(REAL.profile)){
      const sh = await REAL.sb.from('custom_exercise_shares').select('*').eq('coach_id', REAL.profile.id);
      if(sh.error) throw sh.error;
      shares = sh.data || [];
    }
    const mapped = (data || []).map(r => mapCustomExercise(r, shares));
    const snapshots = (S.customExercises || []).filter(e => e.custom && !mapped.find(x => x.id === e.id));
    S.customExercises = mapped.concat(snapshots);
    S.customSetupNeeded = false; S.customLoadError = '';
  }catch(err){
    S.customSetupNeeded = customSetupError(err);
    S.customLoadError = customErrAr(err, 'load');
    return;
  }
}
function fmtBytes(n){
  if(!n) return '';
  if(n < 1024 * 1024) return Math.round(n / 1024) + ' كيلوبايت';
  return (n / 1024 / 1024).toFixed(1) + ' ميجا';
}
function customField(id, label, inner, hint){
  return '<div class="field"><label class="f" for="' + id + '">' + label + '</label>' + inner +
    (hint ? '<span class="small">' + hint + '</span>' : '') + '</div>';
}
function openCustomExerciseForm(editId, returnTo){
  if(!REAL.profile || !isCoachLikeProfile(REAL.profile)){ toast('التمارين الخاصة بيعملها حساب المدرب المعتمد بس'); return; }
  const e = editId ? exById(editId) : null;
  if(editId && (!e || !e.custom || !e.mine)){ toast('التمرين الخاص ده مش بتاعك أو مش موجود'); return; }
  REAL.customDraft = {editId: e ? e.customId : null, returnTo: returnTo || 'lib',
    videoFile:null, thumbFile:null, videoUrl:null, thumbUrl:null,
    removeVideo:false, removeThumb:false, busy:false};
  const muscles = MUSCLES.slice(1);
  const subs = [...new Set(Object.values(SUBS).flat())];
  const equips = [...new Set(EXERCISES.map(x => x.equip))];
  const shared = e ? (e.sharedTraineeIds || []) : [];
  openSheet('<div class="row"><div style="flex:1;min-width:160px"><h2 style="margin:0">' +
    (e ? 'عدّل تمرينك الخاص' : 'اعمل تمرين من الصفر') + '</h2>' +
    '<p class="sub" style="margin:6px 0 0">تمرين فاضي تمامًا وانت تملاه: اسم وتعليمات وفيديو من عندك لو متاح.</p></div>' +
    '<button class="iconBtn" ' + A('closeSheet') + ' aria-label="إغلاق">✕</button></div>' +
    '<div class="okBox" style="margin:12px 0"><b>خصوصية التمرين:</b> تمرين خاص بيك، مش ظاهر لأي مدرب تاني، والمتدرب يشوفه بس لو حطيته في برنامجه أو شاركته معاه هو بالذات.</div>' +
    (S.customLoadError ? '<div class="errBox">' + esc(S.customLoadError) + '</div>' : '') +
    '<div class="customForm">' +
    customField('ceName','اسم التمرين *','<input class="inp" id="ceName" placeholder="اكتب اسم التمرين زي ما تحب المتدرب يشوفه" value="' + esc(e ? e.name : '') + '">') +
    '<div class="row">' +
    customField('ceMuscle','العضلة *','<select class="inp" id="ceMuscle">' + muscles.map(m => '<option ' + (e && e.muscle === m ? 'selected' : '') + '>' + m + '</option>').join('') + '</select>') +
    customField('ceSub','الجزء من العضلة','<input class="inp" id="ceSub" list="ceSubs" placeholder="مثال: علوي / بايسبس / جلوتس" value="' + esc(e ? e.sub : '') + '"><datalist id="ceSubs">' + subs.map(x => '<option value="' + esc(x) + '">').join('') + '</datalist>') +
    '</div><div class="row">' +
    customField('ceEquip','الأداة','<input class="inp" id="ceEquip" list="ceEquips" placeholder="مثال: دمبل / كابل / وزن الجسم" value="' + esc(e ? e.equip : '') + '"><datalist id="ceEquips">' + equips.map(x => '<option value="' + esc(x) + '">').join('') + '</datalist>') +
    customField('ceLevel','المستوى','<select class="inp" id="ceLevel">' + ['مبتدئ','متوسط','متقدم'].map(x => '<option ' + (e && e.level === x ? 'selected' : '') + '>' + x + '</option>').join('') + '</select>') +
    '</div>' +
    customField('ceTarget','بيستهدف إيه؟','<input class="inp" id="ceTarget" placeholder="مثال: صدر علوي مع ثبات كتف" value="' + esc(e ? e.target : '') + '">') +
    customField('ceInstructions','تعليمات الأداء *','<textarea class="inp" id="ceInstructions" rows="6" dir="rtl" placeholder="اكتب كل خطوة في سطر لوحدها…\nمثال:\nاقف ثابت وخد نفس\nانزل بتحكم\nاطلع واعصر العضلة">' + esc(e ? (e.instructions || (e.steps || []).join('\n')) : '') + '</textarea>','كل سطر هيظهر للمتدرب كخطوة مرقمة.') +
    '<div class="row">' +
    customField('ceMistakes','أخطاء شائعة','<textarea class="inp" id="ceMistakes" rows="3" dir="rtl" placeholder="إيه اللي المتدرب يخلي باله منه؟">' + esc(e ? e.mistakes : '') + '</textarea>') +
    customField('ceBreath','التنفس والتيمبو','<textarea class="inp" id="ceBreath" rows="3" dir="rtl" placeholder="مثال: زفير وانت طالع، نزول 3 ثواني">' + esc(e ? e.breath : '') + '</textarea>') +
    '</div><div class="row">' +
    customField('ceEasier','بديل أسهل','<input class="inp" id="ceEasier" value="' + esc(e ? e.easier : '') + '">') +
    customField('ceHarder','بديل أصعب','<input class="inp" id="ceHarder" value="' + esc(e ? e.harder : '') + '">') +
    '</div>' +
    customField('ceSafety','ملحوظة أمان','<textarea class="inp" id="ceSafety" rows="2" dir="rtl" placeholder="وقف لو في وجع مفصل…">' + esc(e ? e.safety : '') + '</textarea>') +
    '<section class="card" style="padding:14px"><h3 style="margin-top:0">فيديو الشرح بتاعك</h3>' +
    '<p class="sub">ارفع فيديو جاهز من موبايلك أو صوّر نفسك دلوقتي وارفعه مع التمرين. الحد الأقصى 50 ميجا؛ لو أكبر قصّه أو اضغطه لأقل من 50 ميجا الأول.</p>' +
    '<div class="filePick">' +
    '<label class="btn pri" for="ceVideoFile">ارفع فيديو من الموبايل</label>' +
    '<label class="btn gold" for="ceVideoRecord">صوّر نفسك دلوقتي</label>' +
    '<label class="btn" for="ceThumbFile">صورة مصغرة اختيارية</label></div>' +
    '<input id="ceVideoFile" type="file" accept="video/*" hidden ' + ACh('customFile','video') + '>' +
    '<input id="ceVideoRecord" type="file" accept="video/*" capture="environment" hidden ' + ACh('customFile','video') + '>' +
    '<input id="ceThumbFile" type="file" accept="image/*" hidden ' + ACh('customFile','thumb') + '>' +
    '<div id="ceMediaPreview" style="margin-top:12px">' +
    (e && e.videoPath ? '<div class="noteBox">في فيديو خاص مرفق بالتمرين ده. تقدر تستبدله أو تشيله.</div><div class="row" style="margin-top:9px"><button class="btn sm" ' + A('customPreviewExisting') + '>عاين الفيديو الحالي</button><button class="btn sm danger" ' + A('customRemoveMedia','video') + '>شيل الفيديو</button></div>' : '<p class="small">لسه مفيش فيديو مختار. التمرين يقدر يتحفظ بالتعليمات بس، وتضيف الفيديو بعدين.</p>') +
    '</div></section>' +
    '<section class="card" style="padding:14px"><h3 style="margin-top:0">مشاركة مباشرة مع متدرب معين (اختياري)</h3>' +
    '<p class="sub">اختار متدرب واحد أو أكتر بالاسم. مش هيتشارك تلقائيًا مع كل متدربينك، ومش هيظهر لأي مدرب تاني. ولو حطيته في برنامج متدرب، المتدرب ده هيشوفه حتى من غير مشاركة مباشرة.</p>' +
    (trainees.length ? '<div class="shareList">' + trainees.map(t =>
      '<label><input type="checkbox" class="ceShare" value="' + t.id + '" ' + (shared.includes(t.id) ? 'checked' : '') + '> شارك مع ' + esc(t.name) + ' بس</label>').join('') + '</div>'
      : '<p class="small">لسه مفيش متدربين مرتبطين بيك. احفظ التمرين خاص بيك، وبعدين حطه في برنامج المتدرب اللي تختاره.</p>') +
    '</section>' +
    '<div id="ceSaveMsg"></div>' +
    '<div class="row"><button class="btn pri" id="ceSaveBtn" style="flex:1;padding:15px" ' + A('saveCustomExercise') + '>' +
    (e ? 'احفظ تعديل التمرين الخاص' : 'احفظ التمرين الخاص بيا') + '</button>' +
    '<button class="btn ghost" ' + A('closeSheet') + '>إلغاء</button></div></div>');
}
function customMediaPreview(){
  const d = REAL.customDraft, box = document.getElementById('ceMediaPreview');
  if(!d || !box) return;
  const parts = [];
  if(d.videoFile) parts.push('<video class="customVideo" controls playsinline preload="metadata" src="' + d.videoUrl + '"></video>' +
    '<p class="small" style="margin-top:8px">الفيديو المختار: ' + esc(d.videoFile.name) + ' • ' + fmtBytes(d.videoFile.size) +
    '<span id="ceVideoDuration"></span></p><button class="btn sm danger" ' + A('customRemoveMedia','video') + '>شيل الفيديو المختار</button>');
  else if(d.removeVideo) parts.push('<div class="noteBox">الفيديو الحالي هيتشال لما تحفظ.</div>');
  if(d.thumbFile) parts.push('<img src="' + d.thumbUrl + '" alt="الصورة المصغرة المختارة" style="width:100%;max-height:220px;object-fit:contain;border-radius:16px;margin-top:10px">' +
    '<p class="small">الصورة: ' + esc(d.thumbFile.name) + ' • ' + fmtBytes(d.thumbFile.size) + '</p>' +
    '<button class="btn sm danger" ' + A('customRemoveMedia','thumb') + '>شيل الصورة</button>');
  box.innerHTML = parts.length ? parts.join('') : '<p class="small">لسه مفيش فيديو مختار.</p>';
  const v = box.querySelector('video');
  if(v) v.addEventListener('loadedmetadata', () => {
    const el = document.getElementById('ceVideoDuration');
    if(el && isFinite(v.duration)) el.textContent = ' • المدة ' + Math.round(v.duration) + ' ثانية';
  });
}
function customFileChosen(kind, input){
  const d = REAL.customDraft; if(!d || !input.files || !input.files[0]) return;
  const file = input.files[0];
  if(kind === 'video'){
    if(!/^video\//.test(file.type || '') && !/\.(mp4|mov|webm|m4v)$/i.test(file.name)){
      toast('اختار ملف فيديو MP4 أو MOV أو WebM'); input.value = ''; return;
    }
    if(file.size > CUSTOM_VIDEO_MAX){
      toast('الفيديو أكبر من 50 ميجا — قصّه أو اضغطه لأقل من 50 ميجا وارفعه تاني'); input.value = ''; return;
    }
    if(d.videoUrl) URL.revokeObjectURL(d.videoUrl);
    d.videoFile = file; d.videoUrl = URL.createObjectURL(file); d.removeVideo = false;
  }else{
    if(!/^image\//.test(file.type || '')){ toast('اختار صورة للصورة المصغرة'); input.value = ''; return; }
    if(file.size > CUSTOM_THUMB_MAX){ toast('الصورة أكبر من 5 ميجا — اختار صورة أصغر'); input.value = ''; return; }
    if(d.thumbUrl) URL.revokeObjectURL(d.thumbUrl);
    d.thumbFile = file; d.thumbUrl = URL.createObjectURL(file); d.removeThumb = false;
  }
  customMediaPreview();
}
function fileExt(file, fallback){
  const m = String(file.name || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return m ? m[1] : fallback;
}
async function uploadCustomObject(path, file){
  const {error} = await REAL.sb.storage.from(CUSTOM_BUCKET).upload(path, file, {
    cacheControl: '3600', upsert: false, contentType: file.type || undefined
  });
  if(error) throw error;
}
async function removeCustomObjects(paths){
  const clean = (paths || []).filter(Boolean);
  if(clean.length) await REAL.sb.storage.from(CUSTOM_BUCKET).remove(clean);
}
async function saveCustomExercise(){
  const d = REAL.customDraft;
  if(!d || d.busy) return;
  if(!REAL.profile || !isCoachLikeProfile(REAL.profile)){ toast('التمارين الخاصة بيعملها حساب المدرب المعتمد بس'); return; }
  const name = fieldVal('ceName'), muscle = fieldVal('ceMuscle'), instructions = fieldVal('ceInstructions');
  if(name.length < 2){ toast('اكتب اسم التمرين الأول'); document.getElementById('ceName').focus(); return; }
  if(!muscle){ toast('اختار العضلة'); return; }
  if(instructions.length < 2){ toast('اكتب تعليمات الأداء عشان المتدرب يعرف يعمل التمرين'); document.getElementById('ceInstructions').focus(); return; }
  const existing = d.editId ? exById('custom:' + d.editId) : null;
  const exerciseId = d.editId || (crypto.randomUUID ? crypto.randomUUID() :
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    }));
  const stamp = Date.now();
  const videoPath = d.videoFile ? REAL.profile.id + '/' + exerciseId + '/video-' + stamp + '.' + fileExt(d.videoFile, 'mp4') : null;
  const thumbPath = d.thumbFile ? REAL.profile.id + '/' + exerciseId + '/thumbnail-' + stamp + '.' + fileExt(d.thumbFile, 'jpg') : null;
  const btn = document.getElementById('ceSaveBtn'), msg = document.getElementById('ceSaveMsg');
  d.busy = true;
  if(btn){ btn.disabled = true; btn.textContent = d.videoFile ? 'جاري رفع الفيديو وحفظ التمرين…' : 'جاري حفظ التمرين الخاص…'; }
  if(msg) msg.innerHTML = '<div class="noteBox">بنحفظ التمرين خاص بيك' + (d.videoFile ? ' وبنرفع الفيديو لتخزين خاص' : '') + '… ما تقفلش الشاشة.</div>';
  const uploaded = []; let metadataSaved = false; let stage = 'save';
  try{
    stage = 'upload';
    if(videoPath){ await uploadCustomObject(videoPath, d.videoFile); uploaded.push(videoPath); }
    if(thumbPath){ await uploadCustomObject(thumbPath, d.thumbFile); uploaded.push(thumbPath); }
    const row = {
      id: exerciseId, coach_id: REAL.profile.id, name, muscle,
      sub_muscle: fieldVal('ceSub') || 'عام', equipment: fieldVal('ceEquip') || null,
      level: fieldVal('ceLevel') || 'متوسط', target: fieldVal('ceTarget') || null,
      instructions, mistakes: fieldVal('ceMistakes') || null,
      breathing_tempo: fieldVal('ceBreath') || null, safety_note: fieldVal('ceSafety') || null,
      easier_alternative: fieldVal('ceEasier') || null, harder_alternative: fieldVal('ceHarder') || null,
      alternatives: {easier: fieldVal('ceEasier') || '', harder: fieldVal('ceHarder') || ''},
      video_path: videoPath || (d.removeVideo ? null : (existing ? existing.videoPath : null)),
      video_mime: d.videoFile ? (d.videoFile.type || null) : (d.removeVideo ? null : (existing ? existing.videoMime : null)),
      video_size_bytes: d.videoFile ? d.videoFile.size : (d.removeVideo ? null : (existing ? existing.videoSize : null)),
      thumbnail_path: thumbPath || (d.removeThumb ? null : (existing ? existing.thumbnailPath : null)),
      visibility: 'private'
    };
    stage = 'save';
    // No .select() returning on insert/update: the SELECT policy is checked
    // against the returned row in the same statement, which is exactly what
    // failed live (42501) when the policy re-queried the table. Write first,
    // then fetch the committed row by id in a separate request.
    if(d.editId){
      const {error} = await REAL.sb.from('custom_exercises').update(row)
        .eq('id', exerciseId).eq('coach_id', REAL.profile.id);
      if(error) throw error;
    }else{
      const {error} = await REAL.sb.from('custom_exercises').insert(row);
      if(error) throw error;
    }
    metadataSaved = true;
    let saved = row;
    try{
      const fetched = await REAL.sb.from('custom_exercises').select('*')
        .eq('id', exerciseId).eq('coach_id', REAL.profile.id).maybeSingle();
      if(!fetched.error && fetched.data) saved = fetched.data;
    }catch(fetchErr){ /* metadata already saved; keep row, reload below */ }
    stage = 'share';
    const selected = [...document.querySelectorAll('.ceShare:checked')].map(x => x.value);
    const del = await REAL.sb.from('custom_exercise_shares').delete()
      .eq('exercise_id', exerciseId).eq('coach_id', REAL.profile.id);
    if(del.error) throw del.error;
    if(selected.length){
      const ins = await REAL.sb.from('custom_exercise_shares').insert(selected.map(tid => ({
        exercise_id: exerciseId, coach_id: REAL.profile.id, trainee_id: tid
      })));
      if(ins.error) throw ins.error;
    }
    const oldPaths = [];
    if(existing && videoPath && existing.videoPath && existing.videoPath !== videoPath) oldPaths.push(existing.videoPath);
    if(existing && d.removeVideo && existing.videoPath) oldPaths.push(existing.videoPath);
    if(existing && thumbPath && existing.thumbnailPath && existing.thumbnailPath !== thumbPath) oldPaths.push(existing.thumbnailPath);
    if(existing && d.removeThumb && existing.thumbnailPath) oldPaths.push(existing.thumbnailPath);
    await removeCustomObjects(oldPaths);
    await loadCustomExercises();
    let savedExercise = exById('custom:' + saved.id);
    if(!savedExercise){
      savedExercise = mapCustomExercise(saved, selected.map(tid => ({exercise_id: exerciseId, trainee_id: tid})));
      S.customExercises = [savedExercise].concat((S.customExercises || []).filter(x => x.id !== savedExercise.id));
    }
    const returnTo = d.returnTo;
    REAL.customDraft = null;
    toast('اتحفظ «' + name + '» كتمرين خاص بيك ✓ مش ظاهر لأي مدرب تاني');
    if(returnTo === 'picker' && savedExercise){
      if(pickReplace != null){
        const it = S.builder.days[S.bDay].items[pickReplace];
        it.exId = savedExercise.id; it.customSnapshot = customSnapshot(savedExercise);
        pickReplace = null; closeSheet(); render();
      }else{
        addExercise(savedExercise.id); closeSheet();
      }
    }else if(returnTo === 'builder' && savedExercise){
      closeSheet(); render();
    }else{
      render(); openExercise(savedExercise.id);
    }
  }catch(err){
    if(!metadataSaved) await removeCustomObjects(uploaded);
    const text = customErrAr(err, stage);
    if(msg) msg.innerHTML = '<div class="errBox">' + esc(text) + '</div>';
    toast(text);
  }finally{
    d.busy = false;
    if(btn && document.body.contains(btn)){ btn.disabled = false; btn.textContent = d.editId ? 'احفظ تعديل التمرين الخاص' : 'احفظ التمرين الخاص بيا'; }
  }
}
async function deleteCustomExercise(id){
  const e = exById(id);
  if(!e || !e.custom || !e.mine){ toast('تقدر تحذف تمارينك الخاصة بس'); return; }
  if(!(await askConfirm('تحذف «' + e.name + '» من تمارينك الخاصة؟ البرامج اللي اتبعتت قبل كده هتفضل محتفظة بنسخة التمرين، لكن الفيديو الخاص هيتشال.', {confirmLabel:'احذف التمرين', danger:true}))) return;
  const {error} = await REAL.sb.from('custom_exercises').delete()
    .eq('id', e.customId).eq('coach_id', REAL.profile.id);
  if(error){ toast(customErrAr(error, 'delete')); return; }
  await removeCustomObjects([e.videoPath, e.thumbnailPath]);
  S.customExercises = S.customExercises.filter(x => x.id !== id);
  closeSheet(); render(); toast('اتحذف التمرين الخاص من مكتبتك');
}
async function signedCustomUrl(path){
  if(!path) return null;
  const cached = REAL.customSignedUrls[path];
  if(cached && cached.expiresAt > Date.now() + 60000) return cached.url;
  const {data, error} = await REAL.sb.storage.from(CUSTOM_BUCKET).createSignedUrl(path, 600);
  if(error) throw error;
  REAL.customSignedUrls[path] = {url: data.signedUrl, expiresAt: Date.now() + 3600000};
  return data.signedUrl;
}
async function hydrateCustomVideo(e){
  const box = document.getElementById('customVideoBox');
  if(!box || !e || !e.videoPath) return;
  try{
    const [videoUrl, thumbUrl] = await Promise.all([
      signedCustomUrl(e.videoPath),
      e.thumbnailPath ? signedCustomUrl(e.thumbnailPath).catch(() => null) : Promise.resolve(null)
    ]);
    if(!document.body.contains(box)) return;
    box.innerHTML = '<video class="customVideo" controls playsinline preload="metadata" src="' + esc(videoUrl) + '"' +
      (thumbUrl ? ' poster="' + esc(thumbUrl) + '"' : '') + '></video>' +
      '<p class="small" style="margin-top:8px">فيديو المدرب الخاص — رابط التشغيل مؤقت وخاص بيك.</p>';
  }catch(err){
    if(document.body.contains(box))
      box.innerHTML = '<div class="errBox">الفيديو الخاص ما اشتغلش: ' + esc(customErrAr(err, 'signed-url')) + '</div>';
  }
}
const _openExercise = openExercise;
openExercise = function(id, addToDay){
  _openExercise(id, addToDay);
  const e = exById(id);
  if(e && e.custom && e.videoPath) hydrateCustomVideo(e);
};

/* ---------- actions ---------- */
Object.assign(ACTIONS, {
  openCustomExercise: (el, id, returnTo) => openCustomExerciseForm(id || null, returnTo || 'lib'),
  customFile: (el, kind) => customFileChosen(kind, el),
  customRemoveMedia: (el, kind) => {
    const d = REAL.customDraft; if(!d) return;
    if(kind === 'video'){ d.videoFile = null; d.removeVideo = true; if(d.videoUrl) URL.revokeObjectURL(d.videoUrl); d.videoUrl = null; }
    else { d.thumbFile = null; d.removeThumb = true; if(d.thumbUrl) URL.revokeObjectURL(d.thumbUrl); d.thumbUrl = null; }
    customMediaPreview();
  },
  customPreviewExisting: async () => {
    const d = REAL.customDraft; if(!d || !d.editId) return;
    const e = exById('custom:' + d.editId), box = document.getElementById('ceMediaPreview');
    if(!e || !box) return;
    box.innerHTML = '<div id="customVideoBox"><div class="noteBox">جاري تجهيز الفيديو الحالي…</div></div>';
    hydrateCustomVideo(e);
  },
  saveCustomExercise: () => saveCustomExercise(),
  deleteCustomExercise: (el, id) => deleteCustomExercise(id),
  realRole: (el, role) => { captureAuthDraft(); REAL.authRole = role === 'trainee' ? 'trainee' : 'coach'; S.authError = ''; render(); },
  realTraineeLogin: () => signInTrainee(),
  realForcePassword: () => submitForcedPassword(),
  realGateRefresh: () => loadAccount(true),
  realStrength: (el, id) => {
    const box = document.getElementById(id + 'Strength');
    if(box) box.innerHTML = strengthHtml(el.value);
  },
  realCreateTrainee: () => createTraineeAccount(),
  realGenTemp: () => {
    captureCredDraft();
    REAL.credDraft.tempPassword = generateTempPassword();
    REAL.credError = ''; render();
    const el = document.getElementById('credTempPass');
    if(el){ el.type = 'text'; el.focus(); }
    toast('اتولدت كلمة سر مؤقتة قوية ✓ راجعها وبعدين دوس «اعمل حساب المتدرب»');
  },
  realGenResetTemp: (el, id) => {
    captureAllDrafts();
    REAL.resetDraft[id] = generateTempPassword();
    REAL.adminError = ''; render();
    const inp = document.getElementById('resetPass-' + id);
    if(inp){ inp.type = 'text'; inp.focus(); }
    toast('اتولدت كلمة سر مؤقتة قوية ✓ راجعها وبعدين اعتمدها');
  },
  realResetToggle: (el, id) => {
    captureAllDrafts();
    REAL.resetFor = REAL.resetFor === id ? null : id;
    REAL.adminError = ''; render();
    if(REAL.resetFor === id){
      const inp = document.getElementById('resetPass-' + id);
      if(inp) inp.focus();
    }
  },
  realResetPassword: (el, id) => resetTraineePassword(id),
  realSetAccess: (el, id, disabled) => setTraineeAccess(id, disabled),
  realDeviceAction: (el, action, rowId, traineeId) => deviceAction(action, rowId, traineeId),
  realCopyCred: (el, part) => {
    const c = REAL.credSuccess;
    if(!c) return;
    if(part === 'username') copyText(c.username, 'اتنسخ اسم المستخدم ✓');
    else if(part === 'temp') copyText(c.tempPassword, 'اتنسخت كلمة السر المؤقتة ✓ ابعتها للمتدرب في رسالة لوحدها');
    else copyText(credMessage({name: c.name, username: c.username, tempPassword: c.tempPassword,
      link: appBase(), reset: c.kind === 'reset'}), 'اتنسخت رسالة الواتساب كاملة ✓ الصقها وابعتها للمتدرب');
  },
  realDismissCred: () => { REAL.credSuccess = null; render(); toast('اتخفت كلمة السر المؤقتة من الشاشة ✓'); },
  realMasterInviteInput: (el, field) => {
    const d = captureMasterInviteDraft();
    if(field === 'name' || field === 'whatsapp') d[field] = el.value;
    REAL.masterInviteDraft = d;
    if(field === 'whatsapp') REAL.masterInviteError = '';
  },
  realMasterCreateInvite: () => createMasterCoachInvite(),
  realMasterDismissInvite: () => { REAL.masterInviteCode = null; render(); toast('اتخفى كود الدعوة من الشاشة ✓'); },
  realMasterInviteWhatsApp: () => sendMasterCoachInviteWhatsApp(),
  realMasterInviteCopy: (el, part) => {
    const d = captureMasterInviteDraft();
    const inv = REAL.masterInviteCode;
    if(part === 'link') copyText(coachInviteLink(), 'اتنسخ لينك التطبيق ✓ ابعته للمدرب');
    else if(!inv) toast('اعمل كود دعوة الأول وبعدين انسخه');
    else if(part === 'code') copyText(inv.code, 'اتنسخ كود الدعوة ✓ ابعته للمدرب');
    else copyText(coachInviteMessage(d.name || inv.name, inv.code),
      'اتنسخت رسالة دعوة المدرب كاملة ✓ الصقها وابعتها له');
  },
  realMasterApproveCoach: (el, id) => approveCoachAccount(id),
  realMasterRejectCoach: (el, id) => rejectCoachAccount(id),
  realMasterSetCoachAccess: (el, id, disabled) => setCoachAccessMaster(id, disabled),
  realMasterCoachDevice: (el, action, rowId, mode) => masterCoachDeviceAction(action, rowId, mode),
  realMasterSetLimit: (el, id) => setCoachDeviceLimit(id),
  realMasterResetToggle: (el, id) => {
    captureAllDrafts();
    REAL.masterResetFor = REAL.masterResetFor === id ? null : id;
    REAL.adminError = ''; render();
    if(REAL.masterResetFor === id){
      const inp = document.getElementById('masterResetPass-' + id);
      if(inp) inp.focus();
    }
  },
  realMasterGenResetTemp: (el, id) => {
    captureAllDrafts();
    REAL.masterResetDraft[id] = generateTempPassword();
    REAL.adminError = ''; render();
    const inp = document.getElementById('masterResetPass-' + id);
    if(inp){ inp.type = 'text'; inp.focus(); }
    toast('اتولدت كلمة سر مؤقتة قوية للمدرب ✓ راجعها وبعدين اعتمدها');
  },
  realMasterResetPassword: (el, id) => resetCoachPasswordMaster(id),
  realMasterCopyCred: (el, part) => {
    const c = REAL.masterCredSuccess;
    if(!c) return;
    if(part === 'temp') copyText(c.tempPassword, 'اتنسخت كلمة السر المؤقتة للمدرب ✓');
    else copyText('أهلًا كابتن ' + c.name + '، دي كلمة سر مؤقتة جديدة لحساب المدرب على GYMK Coach:\n' +
      appBase() + '\nكلمة السر المؤقتة:\n' + c.tempPassword +
      '\nادخل باسم المستخدم أو إيميلك وكلمة السر المؤقتة، وأول دخول هتغيّرها.',
      'اتنسخت رسالة الواتساب للمدرب ✓');
  },
  realMasterDismissCred: () => { REAL.masterCredSuccess = null; render(); toast('اتخفت كلمة السر المؤقتة من الشاشة ✓'); },
  realLogoutInvite: () => logout(),
  realCopyInviteLink: () => {
    if(!REAL.inviteToken) return;
    const link = inviteLink(REAL.inviteToken);
    const done = () => toast('اتنسخ لينك الدعوة — افتحه في متصفح خاص أو ابعته للمتدرب');
    if(navigator.clipboard && navigator.clipboard.writeText)
      navigator.clipboard.writeText(link).then(done).catch(() => copyFallback(link, done, () => toast('النسخ ما اشتغلش — انسخ اللينك من شريط العنوان')));
    else copyFallback(link, done, () => toast('النسخ ما اشتغلش — انسخ اللينك من شريط العنوان'));
  },
  realCancelInvite: () => cancelPendingInvite(),
  realDismissInvite: () => cancelPendingInvite(),
  realSendEmail: () => signInEmail(),
  realAuthMode: (el, mode) => { captureAuthDraft(); REAL.authMode = mode; S.authError = ''; REAL.authMsg = ''; render(); },
  realPasswordLogin: () => signInPassword(),
  realPasswordSignup: () => signUpPassword(),
  realSetPassword: () => setAccountPassword(),
  realTogglePassword: (el, id) => {
    const input = document.getElementById(id);
    if(!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    el.textContent = show ? 'إخفاء' : 'إظهار';
    input.focus();
  },
  realSaveProfile: async () => { if(await saveProfile(null)) loadAccount(true); },
  realLogout: () => logout(),
  realRefresh: () => { captureAllDrafts(); return loadAccount(true); },
  realRedeemManual: async () => {
    const code = extractInviteToken(fieldVal('realInviteCode2'));
    if(!code){ toast('كود الدعوة مش بصيغة صح — الصق رسالة الدعوة أو اللينك كامل زي ما وصلك'); return; }
    REAL.inviteToken = code; savePendingInvite({token: code, role:'trainee'});
    if(await redeemInvite(code)) loadAccount(true); else render();
  },
  coachQuick: () => { captureAuthDraft(); REAL.authRole = 'coach'; render(); },
  coachReturn: () => { captureAuthDraft(); REAL.authRole = 'coach'; render(); },
  traineeQuick: () => { captureAuthDraft(); REAL.authRole = 'trainee'; render(); },
  traineeReturn: () => { captureAuthDraft(); REAL.authRole = 'trainee'; render(); },
  switchAccount: () => logout(),
  saveCoachWa: async () => {
    const v = fieldVal('coachWaInp');
    if(!waE164(v)){ toast('اكتب رقم واتساب مظبوط بصيغة 0100…'); return; }
    const {error} = await REAL.sb.from('profiles')
      .update({whatsapp_e164: waE164(v)}).eq('id', REAL.profile.id);
    if(error){ toast(errAr(error)); return; }
    REAL.profile.whatsapp_e164 = waE164(v);
    S.coachProfile.whatsapp = waE164(v); S.coachProfile.contact = waE164(v);
    render(); toast('اتحفظ رقمك ✓ المتدربين المرتبطين بيك يقدروا يكلموك واتساب من حساباتهم');
  },
  saveTraineeWa: async (el, id) => {
    if(REAL.profile && REAL.profile.role === 'trainee' && id === REAL.profile.id){
      const v = fieldVal('traineeWaInp');
      if(!waE164(v)){ toast('اكتب رقم واتساب مظبوط بصيغة 0100…'); return; }
      const {error} = await REAL.sb.from('profiles')
        .update({whatsapp_e164: waE164(v)}).eq('id', REAL.profile.id);
      if(error){ toast(errAr(error)); return; }
      REAL.profile.whatsapp_e164 = waE164(v);
      const t = trainees.find(x => x.id === id); if(t) t.whatsapp = waE164(v);
      render(); toast('اتحفظ رقم الواتساب بتاعك ✓ مدربك يقدر يكلمك عليه من حسابه');
      return;
    }
    toast('رقم واتساب المتدرب بيضيفه هو بنفسه في إعدادات حسابه — انت تقدر تبعتله على الرقم المسجل في كارت حسابه');
  }
});
document.addEventListener('keydown', function(e){
  if(e.key !== 'Enter') return;
  if(e.target && e.target.id === 'realEmail' && REAL.authMode === 'magic'){ e.preventDefault(); signInEmail(); }
  if(e.target && ['coachInviteCode','coachUsername','realLoginId'].includes(e.target.id)){
    e.preventDefault();
    if(REAL.authMode === 'signup') signUpPassword(); else signInPassword();
  }
  if(e.target && (e.target.id === 'realPassword' || e.target.id === 'realPassword2')){
    e.preventDefault();
    if(REAL.authMode === 'signup') signUpPassword(); else signInPassword();
  }
  if(e.target && (e.target.id === 'setPassword' || e.target.id === 'setPassword2')){ e.preventDefault(); setAccountPassword(); }
  if(e.target && (e.target.id === 'traineeUsername' || e.target.id === 'traineePassword')){ e.preventDefault(); signInTrainee(); }
  if(e.target && (e.target.id === 'forcePassword' || e.target.id === 'forcePassword2')){ e.preventDefault(); submitForcedPassword(); }
  if(e.target && ['credName','credWhats','credUsername','credTempPass'].includes(e.target.id)){ e.preventDefault(); createTraineeAccount(); }
  if(e.target && e.target.id && e.target.id.indexOf('resetPass-') === 0){ e.preventDefault(); resetTraineePassword(e.target.id.slice('resetPass-'.length)); }
  if(e.target && e.target.id === 'realInviteCode2'){ e.preventDefault(); ACTIONS.realRedeemManual(); }
});

/* ---------- master screen routing ---------- */
const _renderReal = render;
render = function(){
  if(S.account && S.account.isMaster && S.screen === 'master'){
    renderRail();
    const app = document.getElementById('app');
    app.innerHTML = pilotBanner() + masterCoachesHtml();
    return;
  }
  _renderReal();
};

/* ---------- init ---------- */
trainees = [];
S.account = null; S.selTrainee = null; S.aiTrainee = null;
S.coachProfile = {name:'', contact:'', whatsapp:''};
window.__GYMK_REAL_READY__ = true;
window.GYMK_CRED = {normalizeUsername, usernameError, internalEmail, isInternalEmail,
  normalizeCoachInviteCode, coachInviteCodeError, coachLoginIdentifier,
  coachInviteLink, coachInviteMessage, egyptianWhatsApp,
  generateTempPassword, passwordStrength, deviceGateState, coachGateState,
  isMasterProfile, isCoachLikeProfile, roleLabelAr, masterPendingCounts,
  credMessage, errAr, deviceId: REAL.deviceId, deviceLabel: REAL.deviceLabel};
if(!REAL.configured || !window.supabase){
  if(REAL.configured && !window.supabase)
    S.authError = 'مكتبة الاتصال بقاعدة البيانات ما حمّلتش — اتأكد من النت وحدّث الصفحة.';
  render();
} else {
  REAL.sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: {persistSession: true, autoRefreshToken: true, detectSessionInUrl: true},
    global: {headers: {'x-device-id': REAL.deviceId}}
  });
  REAL.sb.auth.onAuthStateChange(function(event, session){
    REAL.user = session ? session.user : null;
    if(REAL.user) setTimeout(() => loadAccount(false), 0);
    else if(event === 'SIGNED_OUT'){ REAL.profile = null; REAL.gate = null; REAL.credSuccess = null; S.account = null; trainees = []; render(); }
  });
  REAL.sb.auth.getSession().then(function(res){
    REAL.user = res.data && res.data.session ? res.data.session.user : null;
    if(REAL.user) loadAccount(false); else render();
  }).catch(function(){ render(); });
  render();
}
})();
