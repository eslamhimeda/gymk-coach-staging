/* ============================================================================
   GYMK Coach — real backend layer (Supabase)
   Login MVP: email OTP / magic link (free). WhatsApp number is profile
   contact data for wa.me buttons only — it is NOT a login credential.
   Future: paid phone OTP can replace signInEmail() below without changing
   profiles/invites/programmes. No phone OTP is faked here.
   ============================================================================ */
(function(){
'use strict';
const cfg = window.GYMK_CONFIG || {};
const configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY &&
  cfg.SUPABASE_URL.indexOf('PASTE_') !== 0 && cfg.SUPABASE_ANON_KEY.indexOf('PASTE_') !== 0);
const REAL = {
  configured, sb:null, user:null, profile:null, coach:null,
  inviteToken: parseInviteToken(), needsProfile:false, needsInvite:false,
  authRole: null, busy:false, loadingFor:null, inviteConflict:false,
  programmeIdByTrainee:{}, versionByTrainee:{}, persistTimers:{}
};
try{
  const pending = JSON.parse(localStorage.getItem('gymk_pending_profile') || 'null');
  REAL.authRole = REAL.inviteToken ? 'trainee' : (pending && pending.role) || 'coach';
}catch(e){ REAL.authRole = REAL.inviteToken ? 'trainee' : 'coach'; }

function parseInviteToken(){
  try{
    const q = new URLSearchParams(location.search).get('invite');
    if(q) return q.trim();
    const h = location.hash.replace(/^#/, '');
    const hp = new URLSearchParams(h.indexOf('=') >= 0 ? h : '');
    return (hp.get('invite') || '').trim() || null;
  }catch(e){ return null; }
}
function extractInviteToken(value){
  const v = String(value || '').trim();
  if(!v) return null;
  // Whole WhatsApp message pasted: token may appear in the link and/or alone
  // on its own line. Prefer the gymk_ token anywhere in the text.
  const gymk = v.match(/gymk_[A-Za-z0-9_-]+/);
  if(gymk) return gymk[0];
  try{
    const u = new URL(v);
    const q = u.searchParams.get('invite');
    if(q) return q.trim();
    const hp = new URLSearchParams(u.hash.replace(/^#/, ''));
    if(hp.get('invite')) return hp.get('invite').trim();
  }catch(e){}
  const m = v.match(/[?&#]invite=([A-Za-z0-9_-]+)/);
  if(m) return m[1];
  // Single pasted code only; never send a whole message as a token.
  if(!/\s/.test(v)) return v.replace(/^[<("']+|[>)"'.,;:!?]+$/g, '');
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
function pendingInvite(){
  try{ return JSON.parse(localStorage.getItem('gymk_pending_invite') || sessionStorage.getItem('gymk_pending_invite') || 'null'); }catch(e){ return null; }
}
function savePendingInvite(patch){
  const cur = pendingInvite() || {};
  const next = Object.assign({}, cur, patch || {}, {savedAt: Date.now()});
  if(!next.token) return;
  try{ localStorage.setItem('gymk_pending_invite', JSON.stringify(next)); }catch(e){}
  try{ sessionStorage.setItem('gymk_pending_invite', JSON.stringify(next)); }catch(e){}
}
function clearPendingInvite(){
  try{ localStorage.removeItem('gymk_pending_invite'); }catch(e){}
  try{ sessionStorage.removeItem('gymk_pending_invite'); }catch(e){}
}
(function restorePendingInvite(){
  const saved = pendingInvite();
  if(REAL.inviteToken) savePendingInvite({token: REAL.inviteToken, role:'trainee'});
  else if(saved && saved.token) REAL.inviteToken = saved.token;
})();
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
  if(/rate limit|too many/i.test(m)) return 'طلبات الدخول كترت شوية — استنى دقيقة وجرب تاني، أو افتح لينك الدخول اللي وصلك في الإيميل.';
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
  return '<div class="noteBox" style="margin-bottom:12px"><b>GYMK Coach</b> — الدخول بالإيميل مجانًا، ورقم الواتساب بيتحط في ملفك للتواصل بس ومش هو وسيلة الدخول.</div>';
};

/* ---------- auth UI ---------- */
function roleBtn(role, label, desc, disabled){
  const on = REAL.authRole === role;
  return '<button class="card selCard ' + (on ? 'on' : '') + '" style="text-align:right;width:100%" ' +
    (disabled ? 'disabled aria-disabled="true"' : A('realRole', role)) + '>' +
    '<span class="checkDot">✓</span><h3 style="margin:0">' + label + '</h3><span class="small">' + desc + '</span></button>';
}
vAuth = function(){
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
      '<button class="btn ghost" style="width:100%;margin-top:8px" ' + A('realLogout') + '>تسجيل خروج</button>' +
      '</section></div>';
  }
  return '<div class="authWrap"><section class="card hero authHero"><div class="authLogo">G</div>' +
    '<h1>GYMK Coach</h1><p class="sub" style="max-width:640px;margin:0 auto">منظومة واحدة بحسابين: المدرب يدير متدربينه ويبعت برامجهم، والمتدرب يستلم برنامجه ويسجل تمرينه من موبايله. الدخول بالإيميل مجانًا، ورقم الواتساب بيتحط في الملف للتواصل بس.</p></section>' +
    (REAL.inviteToken
      ? '<section class="card" style="margin-top:14px;border-color:rgba(251,191,36,.5)"><h2>وصلك لينك دعوة من مدربك ✓</h2>' +
        '<p class="sub">الدعوة دي بتفعّل حساب <b>متدرب</b> بس. سجّل أو ادخل بإيميلك انت — لازم يكون إيميل مختلف عن إيميل المدرب — وضيف اسمك ورقم الواتساب بتاعك في ملفك، وبعدها الدعوة هتربطك بمدربك على طول ويظهر برنامجك هنا أول ما يبعته. رقم الواتساب للتواصل مع مدربك بس ومش هو وسيلة الدخول.</p></section>'
      : '') +
    '<section class="card authForm" style="margin-top:14px">' +
    (S.authError ? '<div class="errBox">' + esc(S.authError) + '</div>' : '') +
    (REAL.authMsg ? '<div class="okBox" style="margin-bottom:12px">' + esc(REAL.authMsg) + '</div>' : '') +
    '<div class="grid two" style="margin-bottom:14px">' +
      (REAL.inviteToken
        ? roleBtn('trainee', 'أنا متدرب ✓', 'اختيار مقفول على المتدرب لأنك فاتح لينك دعوة. استخدم إيميلك انت، مش إيميل المدرب.') +
          roleBtn('coach', 'أنا مدرب', 'مش متاح من لينك الدعوة ده. لو انت المدرب، انسخ اللينك وابعه للمتدرب يفتحه من موبايله.', true)
        : roleBtn('coach', 'أنا مدرب', 'لوحة متدربينك، دعوات بلينك واتساب، منشئ برامج، ومساعد بيقترح وانت تقرر.') +
          roleBtn('trainee', 'أنا متدرب', 'برنامجك وبريفه وشرح التمارين وتسجيل أوزانك، مرتبط بمدربك بلينك الدعوة.')) +
    '</div><div class="row">' +
      authField('realName', 'اسمك', REAL.authRole === 'coach' ? 'مثال: كابتن إسلام' : 'اسمك اللي المدرب هيشوفه', 'text', p.name || '', 1) +
      authField('realWhats', 'رقم الواتساب (للتواصل)', '0100…', 'tel', p.whatsapp || '', 1) +
    '</div><div class="row">' +
      authField('realEmail', 'الإيميل (وسيلة الدخول)', 'you@example.com', 'email', p.email || '', 1) +
    '</div>' +
    '<button class="btn pri" style="width:100%;padding:15px;font-size:15px" ' + A('realSendEmail') + '>ابعت لي لينك الدخول على الإيميل</button>' +
    '<p class="small" style="margin:12px 0 6px">هيوصلك إيميل فيه <b>لينك دخول</b> — افتحه من نفس الموبايل والمتصفح وهتدخل على طول من غير كلمة سر. مفيش كود أرقام في الإيميل حاليًا.</p>' +
    (REAL.authRole === 'trainee'
      ? '<label class="f" style="margin-top:14px">' + (REAL.inviteToken ? 'كود الدعوة محفوظ من اللينك ✓ لو عايز تغيّره الصق لينك أو كود تاني هنا' : 'عندك لينك أو كود دعوة من مدربك؟ الصقه هنا أو افتح لينك الدعوة نفسه') + '</label>' +
        '<input class="inp" id="realInviteCode" placeholder="الصق رسالة الدعوة أو اللينك أو الكود gymk_…" value="">'
      : '') +
    '</section></div>';
};

async function signInEmail(){
  const email = fieldVal('realEmail').toLowerCase();
  const name = fieldVal('realName'), whats = fieldVal('realWhats');
  const manual = document.getElementById('realInviteCode');
  if(manual && manual.value.trim()) REAL.inviteToken = extractInviteToken(manual.value);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ S.authError = 'اكتب إيميل صح عشان يوصلك لينك الدخول.'; render(); return; }
  if(REAL.inviteToken) REAL.authRole = 'trainee';
  if((REAL.inviteToken || REAL.authRole === 'trainee') && name.length < 2){ S.authError = 'اكتب اسمك الأول عشان ملفك يتعمل صح بعد الدخول.'; render(); return; }
  if(REAL.inviteToken && !waE164(whats)){ S.authError = 'اكتب رقم الواتساب بتاعك بصيغة 0100… عشان مدربك يقدر يكلمك من جوه التطبيق.'; render(); return; }
  if(whats && !waE164(whats)){ S.authError = 'رقم الواتساب مش مظبوط — اكتبه بصيغة 0100… أو سيبه فاضي دلوقتي وضيفه في ملفك بعد الدخول.'; render(); return; }
  const pending = {role: REAL.inviteToken ? 'trainee' : REAL.authRole, name, whatsapp: whats, email,
               invite: REAL.inviteToken || null};
  savePending(pending);
  if(REAL.inviteToken) savePendingInvite({token: REAL.inviteToken, role:'trainee', name, whatsapp: whats, email});
  REAL.busy = true; S.authError = ''; REAL.authMsg = 'جاري إرسال لينك الدخول…'; render();
  const redirectTo = REAL.inviteToken ? inviteLink(REAL.inviteToken) : appBase();
  const {error} = await REAL.sb.auth.signInWithOtp({email, options:{emailRedirectTo: redirectTo, shouldCreateUser:true}});
  REAL.busy = false;
  if(error){ S.authError = errAr(error); REAL.authMsg = ''; }
  else REAL.authMsg = 'اتبعت لينك الدخول لإيميلك ✓ افتح الإيميل من نفس الموبايل والمتصفح ودوس اللينك، وهتدخل على طول' + (REAL.inviteToken ? ' والدعوة محفوظة وهتتفعّل بعد إنشاء ملف المتدرب.' : '.') + ' بص في الـ Spam لو ما وصلش في دقيقة.';
  render();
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
      REAL.inviteToken = null; clearPendingInvite();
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
  programme.days.forEach((d, di) => { d.items = d.items || []; d.items.forEach((it, ii) => { if(!it.uid) it.uid = 'd' + di + 'i' + ii; }); });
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
      if(saved && saved.token) REAL.inviteToken = saved.token;
    }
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
  const keepInvite = REAL.inviteToken;
  try{ if(REAL.sb) await REAL.sb.auth.signOut(); }catch(e){}
  REAL.user = null; REAL.profile = null; REAL.coach = null; REAL.needsProfile = false; REAL.needsInvite = false;
  REAL.inviteConflict = false;
  S.account = null; trainees = []; S.screen = 'dash'; S.mode = keepInvite ? 'trainee' : 'coach'; S.railSection = null;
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
    const programme = clone(S.builder); programme.weeks = S.assignWeeks;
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

/* ---------- actions ---------- */
Object.assign(ACTIONS, {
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
  realDismissInvite: () => {
    REAL.inviteToken = null; REAL.inviteConflict = false; clearPendingInvite(); S.authError = '';
    try{ history.replaceState(null, '', appBase()); }catch(e){}
    render();
  },
  realSendEmail: () => signInEmail(),
  realSaveProfile: async () => { if(await saveProfile(null)) loadAccount(true); },
  realLogout: () => logout(),
  realRefresh: () => loadAccount(true),
  realRedeemManual: async () => {
    const code = extractInviteToken(fieldVal('realInviteCode2'));
    if(!code){ toast('الصق رسالة الدعوة أو اللينك أو الكود الأول'); return; }
    REAL.inviteToken = code; savePendingInvite({token: code, role:'trainee'});
    if(await redeemInvite(code)) loadAccount(true); else render();
  },
  coachQuick: () => { REAL.authRole = 'coach'; render(); },
  coachReturn: () => { REAL.authRole = 'coach'; render(); },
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
  if(e.target && e.target.id === 'realEmail'){ e.preventDefault(); signInEmail(); }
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
