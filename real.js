/* ============================================================================
   GYMK Coach — real backend layer (Supabase)
   Login: free email magic link OR email+password. Password login avoids
   repeated magic-link emails (and free-tier email rate limits) when a coach
   and trainee switch accounts. WhatsApp is profile contact data for wa.me
   buttons only — it is NOT a login credential. No phone OTP is faked here.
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
  programmeIdByTrainee:{}, versionByTrainee:{}, persistTimers:{}, customSignedUrls:{}, customDraft:null
};
try{
  const pending = JSON.parse(localStorage.getItem('gymk_pending_profile') || 'null');
  REAL.authRole = REAL.inviteToken ? 'trainee' : (pending && pending.role) || 'coach';
}catch(e){ REAL.authRole = REAL.inviteToken ? 'trainee' : 'coach'; }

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
  // Role visual state must agree with the lock: a restored pending invite
  // means trainee is the selected role, never coach.
  if(REAL.inviteToken) REAL.authRole = 'trainee';
})();
function syncAuthRole(){
  if(REAL.inviteToken) REAL.authRole = 'trainee';
  else if(REAL.authRole !== 'coach' && REAL.authRole !== 'trainee') REAL.authRole = 'coach';
  return REAL.authRole;
}
function cancelPendingInvite(){
  REAL.inviteToken = null; REAL.inviteFromStorage = false; REAL.inviteInvalid = false;
  REAL.inviteConflict = false; REAL.needsInvite = false;
  clearPendingInvite();
  const p = pendingProfile();
  if(p) savePending(Object.assign({}, p, {role:'coach', invite:null}));
  REAL.authRole = 'coach'; S.mode = 'coach'; S.authError = '';
  REAL.authMsg = 'اتلغت الدعوة المحفوظة على الجهاز ده ✓ دلوقتي تقدر تدخل كمدرب، أو تفتح لينك دعوة جديد لو وصلك.';
  try{ history.replaceState(null, '', appBase()); }catch(e){}
  render();
}
function waE164(raw){
  const d = waNum(raw || '');
  return d ? '+' + d : null;
}
function errAr(err){
  const m = String((err && (err.message || err.code)) || err || '');
  if(m.indexOf('INVITE_NOT_FOUND') >= 0) return 'لينك الدعوة مش صح أو اتكتب غلط — اطلب من مدربك يبعتلك اللينك من جديد.';
  if(m.indexOf('INVITE_USED') >= 0) return 'الدعوة دي اتفعّلت قبل كده بحساب تاني — اطلب من مدربك دعوة جديدة.';
  if(m.indexOf('INVITE_EXPIRED') >= 0) return 'الدعوة دي صلاحيتها خلصت — اطلب من مدربك لينك دعوة جديد.';
  if(m.indexOf('INVITE_REVOKED') >= 0) return 'الدعوة دي اتلغت من المدرب — كلمه يبعتلك واحدة جديدة.';
  if(m.indexOf('ALREADY_LINKED') >= 0) return 'حسابك مرتبط بمدرب تاني بالفعل — كلم مدربك الحالي أو الدعم قبل ما تربط حسابك بمدرب جديد.';
  if(m.indexOf('COACH_ONLY') >= 0) return 'الدعوات بيعملها حساب المدرب بس.';
  if(m.indexOf('TRAINEE_ONLY') >= 0) return 'انت داخل دلوقتي بحساب مدرب. عشان تفعّل دعوة متدرب سجل خروج وادخل بإيميل المتدرب، أو افتح لينك الدعوة في متصفح خاص/موبايل تاني.';
  if(m.indexOf('WHATSAPP_INVALID') >= 0) return 'رقم الواتساب مش مظبوط — اكتبه بصيغة 0100…';
  if(/invalid login credentials|invalid.*credentials|wrong password/i.test(m)) return 'الإيميل أو كلمة السر مش صح — راجعهم وجرب تاني. لو لسه ما عملتش كلمة سر للحساب ده، ادخل بلينك الإيميل الأول وبعدين اعمل كلمة سر من إعدادات حسابك.';
  if(/email not confirmed|confirm your email|not confirmed/i.test(m)) return 'الإيميل لسه ما اتأكدش — افتح إيميل التأكيد اللي وصلك ودوس اللينك، وبعدين ارجع ادخل بكلمة السر أو بلينك الدخول.';
  if(/user already registered|already registered|already exists/i.test(m)) return 'الإيميل ده له حساب بالفعل — ادخل بكلمة السر لو كنت عملتها، أو اطلب لينك دخول على الإيميل. نفس الإيميل ما ينفعش يبقى مدرب ومتدرب في نفس الوقت.';
  if(/weak password|password.*(short|weak|least|characters)|should be at least/i.test(m)) return 'كلمة السر ضعيفة أو قصيرة — اعمل كلمة سر 8 حروف على الأقل وفيها حروف وأرقام.';
  if(/same password|different from.*old|new password.*different/i.test(m)) return 'كلمة السر الجديدة لازم تبقى مختلفة عن كلمة السر الحالية.';
  if(/signups? not allowed|signup.*disabled|sign ups are disabled/i.test(m)) return 'إنشاء حسابات جديدة مقفول من إعدادات المشروع دلوقتي — ادخل بلينك الإيميل أو كلم مسؤول التطبيق يفعّل إنشاء الحسابات.';
  if(/auth session missing|session.*missing|not authenticated|jwt.*expired/i.test(m)) return 'جلسة الدخول خلصت — سجل دخولك تاني بالإيميل وكلمة السر أو بلينك الإيميل.';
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
  const map = {realName:'name', realWhats:'whatsapp', realEmail:'email'};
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
function passwordField(id, label, autocomplete, half){
  return '<div class="field' + (half ? ' half' : '') + '"><label class="f" for="' + id + '">' + label + '</label>' +
    '<div class="passWrap"><input class="inp" id="' + id + '" type="password" dir="ltr" placeholder="••••••••" value="" autocomplete="' + autocomplete + '">' +
    '<button type="button" class="btn sm ghost passToggle" aria-label="إظهار أو إخفاء كلمة السر" ' + A('realTogglePassword', id) + '>إظهار</button></div></div>';
}
function validateNewPassword(password, confirm){
  if(!password) return 'اكتب كلمة السر الأول.';
  if(password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password))
    return 'كلمة السر لازم تبقى 8 حروف على الأقل وفيها حروف وأرقام. مثال للشكل بس: Gymk2026 — ما تستخدمش المثال نفسه.';
  if(confirm != null && password !== confirm) return 'كلمة السر وتأكيدها مش زي بعض — اكتبهم تاني بنفس الشكل.';
  return '';
}
function collectAuthForm(mode){
  captureAuthDraft();
  const email = fieldVal('realEmail').toLowerCase();
  const name = fieldVal('realName'), whats = fieldVal('realWhats');
  const manual = document.getElementById('realInviteCode');
  if(manual && manual.value.trim()){
    const extracted = extractInviteToken(manual.value);
    if(!extracted){ S.authError = 'كود الدعوة اللي لصقته مش بصيغة صح — الصق رسالة الدعوة أو اللينك كامل زي ما وصلك من مدربك، أو سيب الخانة فاضية.'; render(); return null; }
    REAL.inviteToken = extracted; REAL.inviteFromStorage = false; REAL.inviteInvalid = false;
  }
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ S.authError = 'اكتب إيميل صح عشان تقدر تدخل حسابك.'; render(); return null; }
  if(REAL.inviteToken) REAL.authRole = 'trainee';
  const needsName = mode === 'signup' || REAL.inviteToken || REAL.authRole === 'trainee';
  if(needsName && name.length < 2){ S.authError = 'اكتب اسمك الأول عشان ملفك يتعمل صح بعد الدخول.'; render(); return null; }
  if(REAL.inviteToken && !waE164(whats)){ S.authError = 'اكتب رقم الواتساب بتاعك بصيغة 0100… عشان مدربك يقدر يكلمك من جوه التطبيق.'; render(); return null; }
  if(whats && !waE164(whats)){ S.authError = 'رقم الواتساب مش مظبوط — اكتبه بصيغة 0100… أو سيبه فاضي دلوقتي وضيفه في ملفك بعد الدخول.'; render(); return null; }
  const pending = {role: REAL.inviteToken ? 'trainee' : REAL.authRole, name, whatsapp: whats, email,
               invite: REAL.inviteToken || null};
  savePending(pending);
  if(REAL.inviteToken) savePendingInvite({token: REAL.inviteToken, role:'trainee', name, whatsapp: whats, email});
  REAL.authDraft = {name, whatsapp: whats, email};
  return {email, name, whats, pending};
}
function clearPasswordInputs(){
  ['realPassword','realPassword2','setPassword','setPassword2'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = '';
  });
}

/* ---------- banner / journey ---------- */
const _journeyHtml = journeyHtml;
journeyHtml = function(){ return ''; };
pilotBanner = function(){
  if(!REAL.configured)
    return '<div class="noteBox" style="margin-bottom:12px"><b>لسه محتاج إعداد قاعدة البيانات</b> — النسخة دي مش هتشتغل كحسابات حقيقية غير لما يتحط رابط مشروع Supabase والمفتاح العام في config.js وتتظبط إعدادات الدخول بالإيميل. مفيش مزامنة شغالة دلوقتي.</div>';
  if(REAL.profile && REAL.inviteConflict && REAL.inviteToken)
    return '<div class="errBox" style="margin-bottom:12px"><b>انت داخل دلوقتي بحساب مدرب.</b> عشان تفعّل دعوة متدرب سجل خروج وادخل بإيميل المتدرب، أو افتح لينك الدعوة في متصفح خاص/موبايل تاني.' +
      '<div class="row" style="margin-top:10px"><button class="btn sm gold" ' + A('realLogoutInvite') + '>تسجيل خروج وتفعيل الدعوة</button>' +
      '<button class="btn sm" ' + A('realCopyInviteLink') + '>انسخ لينك الدعوة</button>' +
      '<button class="btn sm ghost" ' + A('realDismissInvite') + '>تجاهل الدعوة دي</button></div></div>' +
      '<div class="okBox" style="margin-bottom:12px"><div class="row"><span style="flex:1;min-width:0"><b>حساب حقيقي متزامن ✓</b> ' +
      esc(REAL.profile.display_name) + ' (' + (REAL.profile.role === 'coach' ? 'مدرب' : 'متدرب') + ')' +
      (REAL.user && REAL.user.email ? ' • <span dir="ltr">' + esc(REAL.user.email) + '</span>' : '') + '</span>' +
      '<button class="btn sm" ' + A('realRefresh') + '>تحديث البيانات</button>' +
      '<button class="btn sm ghost" ' + A('realLogout') + '>تسجيل خروج</button></div></div>';
  return '<div class="noteBox" style="margin-bottom:12px"><b>GYMK Coach</b> — الدخول بلينك الإيميل أو بكلمة سر، ورقم الواتساب بيتحط في ملفك للتواصل بس ومش هو وسيلة الدخول.</div>';
};

/* ---------- auth UI ---------- */
function roleBtn(role, label, desc, disabled){
  const on = REAL.authRole === role;
  return '<button class="card selCard ' + (on ? 'on' : '') + '" style="text-align:right;width:100%" aria-pressed="' + (on ? 'true' : 'false') + '" ' +
    (disabled ? 'disabled aria-disabled="true"' : A('realRole', role)) + '>' +
    '<span class="checkDot">✓</span><h3 style="margin:0">' + label + '</h3><span class="small">' + desc + '</span></button>';
}
vAuth = function(){
  syncAuthRole();
  const p = Object.assign({}, pendingInvite() || {}, pendingProfile() || {});
  if(!REAL.configured){
    return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
      '<h1>GYMK Coach</h1><p class="sub">النسخة الحقيقية جاهزة في الكود، ولسه محتاجة ربط قاعدة البيانات عشان الحسابات والدعوات تشتغل بين الموبايلات.</p></section>' +
      '<section class="card authForm"><h2>إعداد مطلوب قبل التشغيل</h2>' +
      '<p class="sub">1) إنشاء مشروع Supabase منفصل. 2) تشغيل ملف supabase/schema.sql. 3) تفعيل الدخول بالإيميل وضبط Site URL وRedirect URLs على لينك التطبيق. 4) نسخ Project URL وanon key في config.js.</p>' +
      (REAL.inviteToken ? '<div class="okBox" style="margin-top:12px">وصلك لينك دعوة ✓ الكود محفوظ في اللينك، وأول ما قاعدة البيانات تتربط هتفتح نفس اللينك وتسجل بإيميلك وتضيف رقم الواتساب بتاعك في ملفك، والدعوة هتربطك بمدربك على طول.</div>' : '') +
      '<p class="small" style="margin-top:12px">لحد ما الإعداد يخلص، النسخة التجريبية اللايف زي ما هي ومفيش حسابات حقيقية هنا.</p></section></div>';
  }
  if(REAL.needsProfile){
    const role = REAL.inviteToken ? 'trainee' : (p.role || REAL.authRole || 'coach');
    return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
      '<h1>كمّل ملفك</h1><p class="sub">دخلت بالإيميل ✓ فاضل اسمك ورقم الواتساب بتاعك عشان الطرف التاني يقدر يكلمك من جوه التطبيق.</p></section>' +
      '<section class="card authForm">' +
      (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
      '<p class="sub">حسابك هيبقى: <b>' + (role === 'coach' ? 'مدرب' : 'متدرب') + '</b>' +
      (REAL.inviteToken ? ' — وبعد حفظ الملف، الدعوة هتربطك بمدربك على طول.' : '') + '</p>' +
      '<div class="row">' + authField('realName', 'اسمك', role === 'coach' ? 'مثال: كابتن إسلام' : 'اسمك اللي المدرب هيشوفه', 'text', p.name || '', 1) +
      authField('realWhats', 'رقم الواتساب (للتواصل)', '0100…', 'tel', p.whatsapp || '', 1) + '</div>' +
      '<p class="small" style="margin:10px 0">رقم الواتساب مش وسيلة دخول ومش بيظهر غير للمدرب/المتدرب المرتبط بيك بس. الدخول دايمًا بالإيميل.</p>' +
      '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + A('realSaveProfile') + '>احفظ ملفي وادخل</button>' +
      (REAL.inviteToken ? '<button class="btn gold" style="width:100%;margin-top:8px" ' + A('realCancelInvite') + '>إلغاء الدعوة دي والدخول كمدرب</button>' : '') +
      '<button class="btn ghost" style="width:100%;margin-top:8px" ' + A('realLogout') + '>تسجيل خروج</button>' +
      '</section></div>';
  }
  return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
    '<h1>GYMK Coach</h1><p class="sub" style="max-width:640px;margin:0 auto">منظومة واحدة بحسابين: المدرب يدير متدربينه ويبعت برامجهم، والمتدرب يستلم برنامجه ويسجل تمرينه من موبايله. ادخل بلينك الإيميل أو بكلمة سر، ورقم الواتساب بيتحط في الملف للتواصل بس.</p></section>' +
    (REAL.inviteToken
      ? '<section class="card" style="margin-top:14px;border-color:rgba(251,191,36,.5)"><h2>' +
        (REAL.inviteFromStorage ? 'في دعوة محفوظة على الجهاز ده' : 'وصلك لينك دعوة من مدربك ✓') + '</h2>' +
        '<p class="sub">الدعوة دي بتفعّل حساب <b>متدرب</b> بس، واختيار الدور مقفول على المتدرب طول ما هي محفوظة. سجّل أو ادخل بإيميلك انت — لازم يكون إيميل مختلف عن إيميل المدرب — وضيف اسمك ورقم الواتساب بتاعك في ملفك، وبعدها الدعوة هتربطك بمدربك على طول ويظهر برنامجك هنا أول ما يبعته. رقم الواتساب للتواصل مع مدربك بس ومش هو وسيلة الدخول.</p>' +
        '<button class="btn gold" style="width:100%;margin-top:10px" ' + A('realCancelInvite') + '>إلغاء الدعوة دي والدخول كمدرب</button>' +
        '<p class="small" style="margin-top:8px">لو اللينك ده مش بتاعك أو فتحته بالغلط، دوس إلغاء وهتقدر تختار مدرب وتسجل من نفس اللينك الأساسي.</p></section>'
      : (REAL.inviteInvalid
        ? '<section class="card" style="margin-top:14px;border-color:rgba(251,191,36,.5)"><h2>لينك الدعوة ده مش بصيغة صح</h2>' +
          '<p class="sub">الكود اللي في اللينك مش كود دعوة حقيقي، فمش هيتحفظ ومش هيقفل اختيار الدور. تقدر تدخل كمدرب عادي، أو تطلب من مدربك يبعت لينك الدعوة الصح.</p>' +
          '<button class="btn gold" style="width:100%;margin-top:10px" ' + A('realCancelInvite') + '>إلغاء الدعوة دي والدخول كمدرب</button></section>'
        : '')) +
    '<section class="card authForm" style="margin-top:14px">' +
    (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
    (REAL.authMsg ? '<div class="okBox" style="margin-bottom:12px">' + esc(REAL.authMsg) + '</div>' : '') +
    '<div class="grid two" style="margin-bottom:14px">' +
      (REAL.inviteToken
        ? roleBtn('trainee', 'أنا متدرب ✓', 'اختيار مقفول على المتدرب لأنك فاتح لينك دعوة. استخدم إيميلك انت، مش إيميل المدرب.') +
          roleBtn('coach', 'أنا مدرب', 'مش متاح وانت مفعّل دعوة متدرب. لو عايز تدخل كمدرب، دوس «إلغاء الدعوة دي والدخول كمدرب» فوق.', true)
        : roleBtn('coach', 'أنا مدرب', 'لوحة متدربينك، دعوات بلينك واتساب، منشئ برامج، ومساعد بيقترح وانت تقرر.') +
          roleBtn('trainee', 'أنا متدرب', 'برنامجك وبريفه وشرح التمارين وتسجيل أوزانك، مرتبط بمدربك بلينك الدعوة.')) +
    '</div>' +
    '<div class="authModes" role="tablist" aria-label="طريقة الدخول">' +
      '<button type="button" class="btn ' + (REAL.authMode === 'magic' ? 'pri' : 'ghost') + '" ' + A('realAuthMode','magic') + '>لينك الإيميل</button>' +
      '<button type="button" class="btn ' + (REAL.authMode === 'password' ? 'pri' : 'ghost') + '" ' + A('realAuthMode','password') + '>الدخول بكلمة سر</button>' +
      '<button type="button" class="btn ' + (REAL.authMode === 'signup' ? 'pri' : 'ghost') + '" ' + A('realAuthMode','signup') + '>حساب جديد بكلمة سر</button>' +
    '</div><div class="row">' +
      authField('realName', 'اسمك', REAL.authRole === 'coach' ? 'مثال: كابتن إسلام' : 'اسمك اللي المدرب هيشوفه', 'text', authDraftValue('name', p.name || ''), 1) +
      authField('realWhats', 'رقم الواتساب (للتواصل)', '0100…', 'tel', authDraftValue('whatsapp', p.whatsapp || ''), 1) +
    '</div><div class="row">' +
      authField('realEmail', 'الإيميل (وسيلة الدخول)', 'you@example.com', 'email', authDraftValue('email', p.email || ''), 1) +
    '</div>' +
    (REAL.authMode === 'password'
      ? '<div class="row">' + passwordField('realPassword', 'كلمة السر', 'current-password', 1) + '</div>' +
        '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realPasswordLogin') + '>ادخل بكلمة السر</button>' +
        '<p class="small" style="margin:12px 0 6px">دي أسرع طريقة للتبديل بين حساب المدرب والمتدرب من غير ما تستنى إيميلات دخول. لو لسه ما عملتش كلمة سر لحسابك، ادخل مرة بلينك الإيميل وبعدين اعملها من <b>إعدادات حسابك</b> تحت في صفحتك.</p>'
      : REAL.authMode === 'signup'
      ? '<div class="row">' + passwordField('realPassword', 'اعمل كلمة سر', 'new-password', 1) +
        passwordField('realPassword2', 'أكد كلمة السر', 'new-password', 1) + '</div>' +
        '<p class="small" style="margin:0 0 10px">كلمة السر 8 حروف على الأقل وفيها حروف وأرقام، وما تستخدمهاش في حسابات تانية.</p>' +
        '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realPasswordSignup') + '>اعمل حسابي بكلمة سر</button>' +
        '<p class="small" style="margin:12px 0 6px">حسب إعدادات المشروع، ممكن يوصلك إيميل تأكيد ولازم تدوس اللينك اللي فيه قبل أول دخول بكلمة السر. لو دخلت على طول، الدعوة المحفوظة هتتفعّل بعد إنشاء ملفك.</p>'
      : '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + (REAL.busy ? 'disabled ' : '') + A('realSendEmail') + '>ابعت لي لينك الدخول على الإيميل</button>' +
        '<p class="small" style="margin:12px 0 6px">هيوصلك إيميل فيه <b>لينك دخول</b> — افتحه من نفس الموبايل والمتصفح وهتدخل على طول. مفيش كود أرقام في الإيميل حاليًا. بعد ما تدخل تقدر تعمل كلمة سر من إعدادات حسابك عشان تدخل بعد كده من غير إيميلات.</p>') +
    (REAL.authRole === 'trainee'
      ? '<label class="f" style="margin-top:14px">' + (REAL.inviteToken ? 'كود الدعوة محفوظ من اللينك ✓ لو عايز تغيّره الصق لينك أو كود تاني هنا' : 'عندك لينك أو كود دعوة من مدربك؟ الصقه هنا أو افتح لينك الدعوة نفسه') + '</label>' +
        '<input class="inp" id="realInviteCode" placeholder="الصق رسالة الدعوة أو اللينك أو الكود gymk_…" value="">'
      : '') +
    '</section></div>';
};

async function signInEmail(){
  const form = collectAuthForm('magic');
  if(!form) return;
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري إرسال لينك الدخول…'; render();
  const redirectTo = REAL.inviteToken ? inviteLink(REAL.inviteToken) : appBase();
  const {error} = await REAL.sb.auth.signInWithOtp({email: form.email, options:{emailRedirectTo: redirectTo, shouldCreateUser:true}});
  REAL.busy = false;
  if(error){ S.authError = errAr(error); REAL.authMsg = ''; }
  else REAL.authMsg = 'اتبعت لينك الدخول لإيميلك ✓ افتح الإيميل من نفس الموبايل والمتصفح ودوس اللينك، وهتدخل على طول' + (REAL.inviteToken ? ' والدعوة محفوظة وهتتفعّل بعد إنشاء ملف المتدرب.' : '.') + ' بص في الـ Spam لو ما وصلش في دقيقة. لو عامل كلمة سر لحسابك، تقدر تدخل بيها من تبويب «الدخول بكلمة سر» من غير ما تستنى الإيميل.';
  render();
}
async function signInPassword(){
  const form = collectAuthForm('password');
  if(!form) return;
  const passwordEl = document.getElementById('realPassword');
  const password = passwordEl ? passwordEl.value : '';
  if(!password){ S.authError = 'اكتب كلمة السر عشان تدخل.'; render(); return; }
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري الدخول بكلمة السر…'; render();
  const {data, error} = await REAL.sb.auth.signInWithPassword({email: form.email, password});
  REAL.busy = false;
  clearPasswordInputs();
  if(error){ S.authError = errAr(error); REAL.authMsg = ''; render(); return; }
  REAL.user = data && data.user ? data.user : REAL.user;
  REAL.authMsg = '';
  await loadAccount(true);
}
async function signUpPassword(){
  const form = collectAuthForm('signup');
  if(!form) return;
  const passwordEl = document.getElementById('realPassword');
  const confirmEl = document.getElementById('realPassword2');
  const password = passwordEl ? passwordEl.value : '';
  const confirm = confirmEl ? confirmEl.value : '';
  const invalid = validateNewPassword(password, confirm);
  if(invalid){ S.authError = invalid; render(); return; }
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري إنشاء حسابك…'; render();
  const redirectTo = REAL.inviteToken ? inviteLink(REAL.inviteToken) : appBase();
  const {data, error} = await REAL.sb.auth.signUp({
    email: form.email,
    password,
    options: {
      emailRedirectTo: redirectTo,
      data: {role: form.pending.role, display_name: form.name, whatsapp: form.whats || null}
    }
  });
  REAL.busy = false;
  clearPasswordInputs();
  if(error){ S.authError = errAr(error); REAL.authMsg = ''; render(); return; }
  if(data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0){
    S.authError = 'الإيميل ده له حساب بالفعل — ادخل بكلمة السر لو كنت عملتها، أو اطلب لينك دخول على الإيميل. نفس الإيميل ما ينفعش يبقى مدرب ومتدرب في نفس الوقت.';
    REAL.authMode = 'password'; REAL.authMsg = ''; render(); return;
  }
  if(data && data.session){
    REAL.user = data.session.user || data.user;
    REAL.authMsg = '';
    await loadAccount(true);
    return;
  }
  REAL.authMode = 'password';
  REAL.authMsg = 'اتعمل الحساب ✓ ممكن يكون مطلوب تأكيد الإيميل قبل أول دخول: افتح إيميل التأكيد ودوس اللينك اللي فيه، وبعدين ارجع ادخل من تبويب «الدخول بكلمة سر» بنفس الإيميل وكلمة السر.' +
    (REAL.inviteToken ? ' دعوة المدرب محفوظة على الجهاز ده وهتتفعّل بعد دخولك وإنشاء ملف المتدرب.' : '');
  render();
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
  REAL.passwordMsg = 'اتحفظت كلمة سر حسابك ✓ من المرة الجاية تقدر تسجل خروج وتدخل بإيميلك وكلمة السر على طول، من غير لينك إيميل.';
  render();
  toast('اتحفظت كلمة السر ✓ تقدر تدخل بيها من المرة الجاية');
}
async function saveProfile(preset){
  const p = preset || pendingProfile() || {};
  const role = REAL.inviteToken ? 'trainee' : (p.role || REAL.authRole || 'coach');
  const name = (preset ? p.name : fieldVal('realName') || p.name || '').trim();
  const whatsRaw = preset ? p.whatsapp : fieldVal('realWhats') || p.whatsapp || '';
  if(name.length < 2){ S.authError = 'اكتب اسمك الأول.'; REAL.needsProfile = true; render(); return false; }
  if(whatsRaw && !waE164(whatsRaw)){ S.authError = 'رقم الواتساب مش مظبوط — اكتبه بصيغة 0100…'; REAL.needsProfile = true; render(); return false; }
  const row = {id: REAL.user.id, role, display_name: name, whatsapp_e164: waE164(whatsRaw)};
  const {data, error} = await REAL.sb.from('profiles').insert(row).select().single();
  if(error){
    if(String(error.code) === '23505'){ /* profile already exists */
      const got = await REAL.sb.from('profiles').select('*').eq('id', REAL.user.id).maybeSingle();
      if(got.data){
        REAL.profile = got.data; REAL.needsProfile = false;
        if(REAL.inviteToken && got.data.role !== 'trainee'){
          REAL.inviteConflict = true; S.authError = errAr(new Error('TRAINEE_ONLY'));
        }
        return true;
      }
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
  S.account = {role:'coach', name: REAL.profile.display_name, contact: REAL.profile.whatsapp_e164 || ''};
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
async function loadAccount(force){
  if(!REAL.user) return;
  if(!force && REAL.loadingFor === REAL.user.id) return;
  REAL.loadingFor = REAL.user.id;
  try{
    const {data, error} = await REAL.sb.from('profiles').select('*').eq('id', REAL.user.id).maybeSingle();
    if(error) throw error;
    REAL.profile = data || null;
    if(!REAL.profile){
      const p = Object.assign({}, pendingInvite() || {}, pendingProfile() || {});
      if(p && p.name && p.name.trim().length >= 2){
        if(await saveProfile(p)) return loadAccount(true);
      }
      REAL.needsProfile = true; S.account = null; render(); return;
    }
    REAL.needsProfile = false;
    if(!REAL.inviteToken){
      const saved = pendingInvite();
      if(saved && saved.token){ REAL.inviteToken = saved.token; REAL.inviteFromStorage = true; }
    }
    syncAuthRole();
    if(REAL.inviteToken){
      if(REAL.profile.role === 'trainee') await redeemInvite(REAL.inviteToken);
      else {
        REAL.inviteConflict = true;
        S.authError = errAr(new Error('TRAINEE_ONLY'));
        savePendingInvite({token: REAL.inviteToken, role:'trainee'});
      }
    }
    if(REAL.profile.role === 'coach') await loadCoachData(); else await loadTraineeData();
    render();
  }catch(err){
    S.authError = errAr(err);
    if(!REAL.profile){ S.account = null; }
    render(); toast(errAr(err));
  }finally{ REAL.loadingFor = null; }
}
async function logout(){
  const keepInvite = isValidInviteToken(REAL.inviteToken) ? REAL.inviteToken : null;
  const prevRole = REAL.profile && REAL.profile.role;
  try{ if(REAL.sb) await REAL.sb.auth.signOut(); }catch(e){}
  REAL.user = null; REAL.profile = null; REAL.coach = null; REAL.needsProfile = false; REAL.needsInvite = false; S.customExercises = []; S.customSetupNeeded = false; S.customLoadError = ''; REAL.customSignedUrls = {}; REAL.customDraft = null;
  REAL.inviteConflict = false; REAL.passwordMsg = ''; REAL.passwordError = ''; REAL.authDraft = {};
  S.account = null; trainees = []; S.screen = 'dash'; S.mode = keepInvite ? 'trainee' : 'coach'; S.railSection = null;
  REAL.authRole = keepInvite ? 'trainee' : (prevRole === 'trainee' ? 'trainee' : 'coach');
  clearPending();
  if(keepInvite){
    REAL.inviteToken = keepInvite; REAL.authRole = 'trainee';
    savePendingInvite({token: keepInvite, role:'trainee', name:'', whatsapp:'', email:''});
    S.authError = '';
    REAL.authMsg = 'سجلت خروج من حساب المدرب ✓ دلوقتي سجّل بإيميل المتدرب المختلف عن إيميل المدرب عشان الدعوة تتفعّل.';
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
  toast('اتعمل لينك دعوة خاص بـ ' + name + (waNum(phone) ? ' — دوس «ابعت الدعوة واتساب» توصله على رقمه' : ' — انسخ اللينك وابعهوله'));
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
  toast('ابعت لينك الدعوة للمتدرب يفتحه من موبايله — هو هيسجل بإيميله ويتربط بيك، وانت هتشوفه هنا في متدربينك');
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
  go('dash');
  setTimeout(() => {
    jumpTo('dash-invite');
    const el = document.getElementById('inviteName');
    if(el){ el.value = name; el.focus(); }
  }, 90);
  toast('اتحفظ تقييم ' + name + ' على جهازك — اعمل له لينك دعوة دلوقتي، وأول ما يسجل ويرتبط بيك التقييم هيتطبق على ملفه');
};
const _vAI = vAI, _vTrainee = vTrainee;
vAI = function(){
  if(!trainees.length)
    return '<h1>مساعد المدرب الذكي</h1><section class="card waitCard"><h2>لسه مفيش متدربين مرتبطين بيك</h2>' +
      '<p class="sub">اعمل لينك دعوة لعميلك وابعهوله واتساب، وأول ما يسجل بإيميله ويرتبط بيك هيظهر هنا وتقدر تقيّمه وتقترح له خطته.</p>' +
      '<div class="row" style="justify-content:center;margin-top:14px"><button class="btn pri" ' + A('go','dash') + '>اعمل دعوة من الرئيسية</button>' +
      '<button class="btn" ' + A('go','assess') + '>قيّم عميل جديد الأول</button></div></section>';
  if(!trainees.find(t => t.id === S.aiTrainee)) S.aiTrainee = trainees[0].id;
  return _vAI();
};
vTrainee = function(){
  if(REAL.profile && REAL.profile.role === 'trainee' && REAL.needsInvite){
    return '<h1>حسابك يا ' + esc(REAL.profile.display_name.split(' ')[0]) + '</h1>' +
      '<section class="card waitCard"><span class="bigIco">' + railIcon('mail', 32) + '</span>' +
      '<h2>حسابك موجود — الدعوة لسه مستنية التفعيل</h2>' +
      '<p class="sub" style="max-width:540px;margin:0 auto">انت مسجل كمتدرب، بس لسه ما ارتبطتش بمدرب. افتح لينك الدعوة اللي مدربك بعتهولك واتساب وانت داخل بحسابك ده وهيتفعّل تلقائيًا، أو الصق لينك الدعوة أو الكود هنا ودوس تفعيل. أول ما الدعوة تتفعّل هترتبط بمدربك ويظهر برنامجك هنا أول ما يبعته.</p>' +
      (S.authError ? '<div class="errBox" style="margin-top:12px">' + esc(S.authError) + '</div>' : '') +
      '<div class="row" style="margin-top:16px"><div class="field" style="flex:1;min-width:200px">' +
      '<label class="f" for="realInviteCode2">رسالة الدعوة أو اللينك أو الكود</label>' +
      '<input class="inp" id="realInviteCode2" placeholder="الصق رسالة الدعوة أو اللينك أو الكود gymk_…"></div>' +
      '<button class="btn gold" style="margin-top:18px" ' + A('realRedeemManual') + '>فعّل الدعوة</button></div>' +
      '<div class="row" style="justify-content:center;margin-top:14px">' +
      '<button class="btn" ' + A('go','lib') + '>اتفرج على مكتبة التمارين</button>' +
      '<button class="btn ghost" ' + A('realLogout') + '>تسجيل خروج</button></div></section>';
  }
  if(!trainees.length)
    return '<section class="card waitCard"><h2>لسه مفيش متدربين مرتبطين بيك</h2>' +
      '<p class="sub">اعمل لينك دعوة من الرئيسية وابعهوله واتساب.</p>' +
      '<button class="btn pri" style="margin-top:14px" ' + A('go','dash') + '>روح للرئيسية</button></section>';
  return _vTrainee();
};


/* ---------- account settings: set/change password ---------- */
function accountSettingsHtml(){
  if(!REAL.profile || !REAL.user) return '';
  return secHead(9, 'إعدادات حسابك', 'اعمل كلمة سر عشان تدخل بعد كده بالإيميل وكلمة السر على طول، من غير ما تستنى لينك دخول في الإيميل.', 'account-settings') +
    '<section class="card accountSettings">' +
    '<h2>كلمة سر الدخول</h2>' +
    '<p class="sub">حسابك: <b>' + esc(REAL.profile.display_name) + '</b> (' + (REAL.profile.role === 'coach' ? 'مدرب' : 'متدرب') + ')' +
    (REAL.user.email ? ' • <span dir="ltr">' + esc(REAL.user.email) + '</span>' : '') + '</p>' +
    '<p class="small" style="margin:8px 0">لو دخلت قبل كده بلينك الإيميل، اعمل كلمة سر هنا مرة واحدة. كلمة السر بتتحفظ عند Supabase بشكل آمن ومش بتظهر في التطبيق ولا بتتخزن على الجهاز.</p>' +
    (REAL.passwordError ? '<div class="errBox">' + esc(REAL.passwordError) + '</div>' : '') +
    (REAL.passwordMsg ? '<div class="okBox" style="margin-bottom:12px">' + esc(REAL.passwordMsg) + '</div>' : '') +
    '<div class="row">' + passwordField('setPassword', 'كلمة سر جديدة', 'new-password', 1) +
    passwordField('setPassword2', 'أكد كلمة السر', 'new-password', 1) + '</div>' +
    '<p class="small" style="margin:0 0 10px">8 حروف على الأقل وفيها حروف وأرقام، وما تستخدمهاش في حسابات تانية.</p>' +
    '<div class="row"><button class="btn pri" ' + (REAL.busy ? 'disabled ' : '') + A('realSetPassword') + '>احفظ كلمة السر</button>' +
    '<button class="btn ghost" ' + A('realLogout') + '>تسجيل خروج</button></div>' +
    '</section>';
}
const _vDashReal = vDash;
vDash = function(){
  return _vDashReal() + (REAL.profile && REAL.profile.role === 'coach' ? accountSettingsHtml() : '');
};
const _vTraineeSettings = vTrainee;
vTrainee = function(){
  const html = _vTraineeSettings();
  return html + (REAL.profile && REAL.profile.role === 'trainee' ? accountSettingsHtml() : '');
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
    if(REAL.profile.role === 'coach'){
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
  if(!REAL.profile || REAL.profile.role !== 'coach'){ toast('التمارين الخاصة بيعملها حساب المدرب بس'); return; }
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
  if(!REAL.profile || REAL.profile.role !== 'coach'){ toast('التمارين الخاصة بيعملها حساب المدرب بس'); return; }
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
    let saved;
    if(d.editId){
      const {data, error} = await REAL.sb.from('custom_exercises').update(row)
        .eq('id', exerciseId).eq('coach_id', REAL.profile.id).select('*').single();
      if(error) throw error; saved = data;
    }else{
      const {data, error} = await REAL.sb.from('custom_exercises').insert(row).select('*').single();
      if(error) throw error; saved = data;
    }
    metadataSaved = true;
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
    const savedExercise = exById('custom:' + saved.id);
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
  if(!confirm('تحذف «' + e.name + '» من تمارينك الخاصة؟ البرامج اللي اتبعتت قبل كده هتفضل محتفظة بنسخة التمرين، لكن الفيديو الخاص هيتشال.')) return;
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
  const {data, error} = await REAL.sb.storage.from(CUSTOM_BUCKET).createSignedUrl(path, 3600);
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
  realRole: (el, role) => { if(REAL.inviteToken){ REAL.authRole = 'trainee'; toast('لينك الدعوة بيفتح حساب متدرب بس'); return; } REAL.authRole = role; S.authError = ''; render(); },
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
  realRefresh: () => loadAccount(true),
  realRedeemManual: async () => {
    const code = extractInviteToken(fieldVal('realInviteCode2'));
    if(!code){ toast('كود الدعوة مش بصيغة صح — الصق رسالة الدعوة أو اللينك كامل زي ما وصلك'); return; }
    REAL.inviteToken = code; savePendingInvite({token: code, role:'trainee'});
    if(await redeemInvite(code)) loadAccount(true); else render();
  },
  coachQuick: () => { if(REAL.inviteToken){ REAL.authRole = 'trainee'; toast('لينك الدعوة بيفتح حساب متدرب بس — الغي الدعوة الأول لو عايز تدخل كمدرب'); render(); return; } REAL.authRole = 'coach'; render(); },
  coachReturn: () => { if(REAL.inviteToken){ REAL.authRole = 'trainee'; toast('لينك الدعوة بيفتح حساب متدرب بس — الغي الدعوة الأول لو عايز تدخل كمدرب'); render(); return; } REAL.authRole = 'coach'; render(); },
  traineeQuick: () => { REAL.authRole = 'trainee'; render(); },
  traineeReturn: () => { REAL.authRole = 'trainee'; render(); },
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
    toast('رقم واتساب المتدرب بيضيفه هو بنفسه في ملفه — انت تقدر تبعتله على الرقم اللي حطه في الدعوة');
  }
});
document.addEventListener('keydown', function(e){
  if(e.key !== 'Enter') return;
  if(e.target && e.target.id === 'realEmail' && REAL.authMode === 'magic'){ e.preventDefault(); signInEmail(); }
  if(e.target && (e.target.id === 'realPassword' || e.target.id === 'realPassword2')){
    e.preventDefault();
    if(REAL.authMode === 'signup') signUpPassword(); else signInPassword();
  }
  if(e.target && (e.target.id === 'setPassword' || e.target.id === 'setPassword2')){ e.preventDefault(); setAccountPassword(); }
  if(e.target && e.target.id === 'realInviteCode2'){ e.preventDefault(); ACTIONS.realRedeemManual(); }
});

/* ---------- init ---------- */
trainees = [];
S.account = null; S.selTrainee = null; S.aiTrainee = null;
S.coachProfile = {name:'', contact:'', whatsapp:''};
window.__GYMK_REAL_READY__ = true;
if(!REAL.configured || !window.supabase){
  if(REAL.configured && !window.supabase)
    S.authError = 'مكتبة الاتصال بقاعدة البيانات ما حمّلتش — اتأكد من النت وحدّث الصفحة.';
  render();
} else {
  REAL.sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: {persistSession: true, autoRefreshToken: true, detectSessionInUrl: true}
  });
  REAL.sb.auth.onAuthStateChange(function(event, session){
    REAL.user = session ? session.user : null;
    if(REAL.user) setTimeout(() => loadAccount(false), 0);
    else if(event === 'SIGNED_OUT'){ REAL.profile = null; S.account = null; trainees = []; render(); }
  });
  REAL.sb.auth.getSession().then(function(res){
    REAL.user = res.data && res.data.session ? res.data.session.user : null;
    if(REAL.user) loadAccount(false); else render();
  }).catch(function(){ render(); });
  render();
}
})();
