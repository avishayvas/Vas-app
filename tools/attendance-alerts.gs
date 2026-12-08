/**
 * VAS - התרעות נוכחות במייל
 * רץ אוטומטית בשרתי גוגל (Google Apps Script), בחינם, גם כשאף טלפון לא פתוח.
 *  08:30  - מי שלא סימן "התחלת יום עבודה" מקבל מייל
 *  19:00  - מייל ערב בנוסח קבוע לכל עובד שחסר לו משהו היום: לא סימן התחלת יום, לא סימן סיום,
 *           או לא מילא יומן עבודה (לא כממלא וגם לא ברשימת הצוות של יומן אחר). בלי התרעה - רק בקשה להשלים.
 *  למחרת ב-08:30 - יום שנשאר פתוח בלי "סיום" נספר כהתרעה על יציאה
 *  כל 3 התרעות (ב-30 יום) - מייל אדום לעובד, עם העתק להנהלה
 * ימים: ראשון–חמישי. עובד שסומן "פטור היום" באפליקציה לא מקבל התרעה.
 *
 * התקנה: להדביק את הקובץ ב- script.google.com (מחשבון הגוגל שמחזיק את פרויקט ה-Firebase),
 * להריץ פעם אחת את הפונקציה setup ולאשר הרשאות. זהו.
 */
const PROJECT = 'vas-schedule';
const MANAGERS = ['avishay@s-vsecurity.com', 'office@s-vsecurity.com', 'ben@s-vsecurity.com'];
const NOT_CHECKED = ['אבישי', 'הילה', 'בן בר-גיל'];   // לא נבדקים (הנהלה ומשרד)
const APP_URL = 'https://avishayvas.github.io/Vas-app';
const WORK_DAYS = [0, 1, 2, 3, 4];   // ראשון=0 … חמישי=4
const STRIKE_WINDOW_DAYS = 30;
const STRIKES_TO_ESCALATE = 3;
const TZ = 'Asia/Jerusalem';

/* ---------- התקנה ---------- */
function setup(){
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('morningCheck').timeBased().atHour(8).nearMinute(30).everyDays(1).inTimezone(TZ).create();
  ScriptApp.newTrigger('eveningCheck').timeBased().atHour(19).nearMinute(0).everyDays(1).inTimezone(TZ).create();
  const team = loadTeam();
  Logger.log('הותקן. עובדים שייבדקו: ' + team.map(m => m.name + ' <' + m.email + '>').join(', '));
}

/* ---------- בדיקות ---------- */
function morningCheck(){ run('in'); }
function eveningCheck(){ evening(false); }
/* לבדיקה ידנית בלי לשלוח מיילים */
function dryRunMorning(){ run('in', true); }
function dryRunEvening(){ evening(true); }

function run(kind, dry){
  const now = new Date();
  const dow = Number(Utilities.formatDate(now, TZ, 'u')) % 7;   // u: 1=שני … 7=ראשון
  if (WORK_DAYS.indexOf(dow) < 0){ Logger.log('לא יום עבודה'); return; }
  const day = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
  const team = loadTeam();
  const all = loadCheckins();
  const alerts = loadAlerts();
  alerts.sent = alerts.sent || {}; alerts.strikes = alerts.strikes || {}; alerts.red = alerts.red || {}; alerts.exempt = alerts.exempt || {};
  let changed = false;
  const prev = prevWorkDay(day);

  team.forEach(m => {
    // רשומות היעדרות (חופשה / מחלה / מילואים) אינן החתמה - הן פוטרות את היום
    const absent = d => isAbsent(all, m.name, d);
    const ofDay = d => all.filter(c => c.by === m.name && c.d === d && c.kind !== 'absence' && c.t).sort((a,b) => String(a.t).localeCompare(String(b.t)));
    if (absent(day) && kind === 'out') return;
    const todays = ofDay(day), last = todays[todays.length - 1];
    if (kind === 'out'){
      // תזכורת בלבד - לא נספרת
      if ((alerts.exempt[day] || {})[m.name] || !last || last.type !== 'in') return;
      const key = day + '|remind|' + m.name;
      if (alerts.sent[key]) return;
      Logger.log((dry ? '[בדיקה] ' : '') + m.name + ' - תזכורת סיום יום');
      if (dry) return;
      sendReminder(m); alerts.sent[key] = true; changed = true;
      return;
    }
    const misses = [];
    if (!(alerts.exempt[day] || {})[m.name] && !absent(day) && !todays.some(c => c.type === 'in')) misses.push({ d: day, type: 'in' });
    const p = ofDay(prev), pl = p[p.length - 1];
    if (prev && !(alerts.exempt[prev] || {})[m.name] && !absent(prev) && pl && pl.type === 'in') misses.push({ d: prev, type: 'out' });
    misses.forEach(x => {
      const key = x.d + '|' + x.type + '|' + m.name;
      if (alerts.sent[key]) return;
      const list = (alerts.strikes[m.name] || []).filter(s => daysBetween(s.d, day) < STRIKE_WINDOW_DAYS);
      list.push({ d: x.d, type: x.type });
      const n = list.length, red = n >= STRIKES_TO_ESCALATE;
      Logger.log((dry ? '[בדיקה] ' : '') + m.name + ' - ' + (x.type === 'in' ? 'לא סימן כניסה' : 'לא סימן יציאה ב-' + x.d) + ' · התרעה ' + n + (red ? ' (חריגה)' : ''));
      if (dry) return;
      sendMail(m, x.type, n, red);
      alerts.strikes[m.name] = list; alerts.sent[key] = true;
      if (red) alerts.red[m.name] = { d: x.d, n: n };
      changed = true;
    });
  });

  Object.keys(alerts.sent).forEach(k => { if (daysBetween(k.split('|')[0], day) > 40) delete alerts.sent[k]; });
  Object.keys(alerts.exempt).forEach(k => { if (daysBetween(k, day) > 40) delete alerts.exempt[k]; });
  if (changed){ alerts.updated = new Date().toISOString(); saveAlerts(alerts); }
}
/* ---------- מייל ערב: מה חסר לעובד היום ---------- */
function evening(dry){
  const now = new Date();
  const dow = Number(Utilities.formatDate(now, TZ, 'u')) % 7;
  if (WORK_DAYS.indexOf(dow) < 0){ Logger.log('לא יום עבודה'); return; }
  const day = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
  const team = loadTeam(), all = loadCheckins(), alerts = loadAlerts();
  alerts.sent = alerts.sent || {}; alerts.exempt = alerts.exempt || {};
  const punch = fsGet('vas/punch', ['tasks', 'calls']) || {};
  const presence = [].concat(...(punch.tasks || []).map(t => t.presence || []), ...(punch.calls || []).map(c => c.presence || [])).filter(p => p && p.d === day);
  const logs = loadWorklogs(day);
  let changed = false;
  team.forEach(m => {
    if ((alerts.exempt[day] || {})[m.name]) return;
    if (isAbsent(all, m.name, day)) return;
    const mine = all.filter(c => c.by === m.name && c.d === day && c.kind !== 'absence' && c.t).sort((a,b) => String(a.t).localeCompare(String(b.t)));
    const site = presence.filter(p => p.by === m.name);
    const started = mine.some(c => c.type === 'in') || site.some(p => p.type === 'in');
    const last = mine[mine.length - 1];
    const siteOutAfter = last && site.some(p => p.type === 'out' && String(p.t) >= String(last.t));
    const open = last && last.type === 'in' && !siteOutAfter;
    const inLog = logs.some(l => l.createdByName === m.name || (l.crew || []).some(c => c && c.name === m.name));
    const missing = [];
    if (!started) missing.push('לא סומנה התחלת יום עבודה');
    if (open) missing.push('לא סומן סיום יום עבודה');
    if (!inLog) missing.push('לא מולא יומן עבודה להיום');
    if (!missing.length) return;
    const key = day + '|evening|' + m.name;
    if (alerts.sent[key]) return;
    Logger.log((dry ? '[בדיקה] ' : '') + m.name + ': ' + missing.join(', '));
    if (dry) return;
    sendEveningMail(m, day, missing);
    alerts.sent[key] = true; changed = true;
  });
  if (changed){ alerts.updated = new Date().toISOString(); saveAlerts(alerts); }
}
function sendEveningMail(m, day, missing){
  const d = day.split('-').reverse().join('.');
  const html = wrap('#1E4E79', `
    <p style="margin:0 0 12px">שלום ${esc(m.name)},</p>
    <p>בסיכום יום העבודה של ${d} חסרים באפליקציה הפרטים הבאים:</p>
    <ul style="margin:6px 0 14px;padding-right:20px">${missing.map(x => '<li>' + esc(x) + '</li>').join('')}</ul>
    <p>יש להשלים אותם עוד היום באפליקציה:</p>
    <ol style="margin:6px 0 14px;padding-right:20px">
      <li>התחלת יום וסיום יום: במסך הראשי, בכרטיס "יום עבודה". אם היית היום בחופשה, במחלה או במילואים, יש לסמן "היעדרות".</li>
      <li>יומן עבודה: בלשונית "יומן", למלא את האתר, העבודה שבוצעה, הכמויות, אנשי הצוות והשעות, ולהחתים את הלקוח אם אפשר.</li>
    </ol>
    <p>יומן עבודה מלא הוא הבסיס לחיוב הלקוח ולתשלום השעות, ולכן חשוב שיוגש באותו יום.</p>
    <p style="margin-top:18px"><a href="${APP_URL}" style="display:inline-block;background:#1E4E79;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">פתיחת האפליקציה</a></p>
    <p style="color:#6B7280;font-size:13px">אם כבר השלמת את הפרטים, אפשר להתעלם מההודעה.</p>`);
  MailApp.sendEmail({ to: m.email, subject: 'VAS · השלמת דיווח ליום ' + d, htmlBody: html, name: 'VAS Security', replyTo: MANAGERS[1] });
}
function loadWorklogs(day){
  const body = { structuredQuery: { from: [{ collectionId: 'worklogs' }], where: { fieldFilter: { field: { fieldPath: 'date' }, op: 'EQUAL', value: { stringValue: day } } } } };
  const r = UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents:runQuery', {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('קריאת יומני עבודה נכשלה ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 300));
  return JSON.parse(r.getContentText()).filter(x => x.document).map(x => decodeFields(x.document.fields || {}));
}
/* היעדרות: רשומה שהעובד סימן באפליקציה, או שורת מילואים / חופשה / מחלה שהמשרד רשם בלו"ז השבועי */
let SCHED_CACHE = null;
function loadSchedule(){ if (!SCHED_CACHE) SCHED_CACHE = fsGet('vas/schedule', ['workers', 'jobs']) || {}; return SCHED_CACHE; }
function firstName(n){ return String(n || '').replace(/["'׳״.]/g, '').trim().split(/\s+/)[0] || ''; }
function isAbsent(all, name, d){
  if (all.some(c => c.kind === 'absence' && c.by === name && c.d === d)) return true;
  const sc = loadSchedule(), ws = sc.workers || [];
  let w = ws.find(x => x.name === name);
  if (!w){ const f = ws.filter(x => firstName(x.name) && firstName(x.name) === firstName(name)); if (f.length === 1) w = f[0]; }
  if (!w) return false;
  return ((sc.jobs || {})[d] || []).some(j => j && j.workerId === w.id && j.status !== 'cancel' && /מילואים|חופש|מחלה|היעדר/.test((j.site || '') + ' ' + (j.type || '')));
}
function prevWorkDay(day){
  for (let i = 1; i <= 7; i++){
    const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - i);
    if (WORK_DAYS.indexOf(d.getUTCDay()) >= 0) return Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
  }
  return '';
}
function sendReminder(m){
  const html = wrap('#1E4E79', `<h2 style="margin:0 0 10px">שלום ${esc(m.name)},</h2>
    <p>יום העבודה שלך עדיין פתוח באפליקציה. כשמסיימים לוחצים <b>"סיום יום עבודה"</b>.</p>
    <p style="color:#555B69">יום שנשאר פתוח עד מחר בבוקר נספר כהתרעה על אי-דיווח יציאה.</p>
    <p><a href="${APP_URL}" style="display:inline-block;background:#1E4E79;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">פתיחת האפליקציה</a></p>`);
  MailApp.sendEmail({ to: m.email, subject: 'VAS · תזכורת: לסמן סיום יום עבודה', htmlBody: html, name: 'VAS Security', replyTo: MANAGERS[1] });
}

/* ---------- מיילים ---------- */
function sendMail(m, missing, n, red){
  const what = missing === 'in' ? 'כניסה לעבודה' : 'יציאה מהעבודה';
  const btn = missing === 'in' ? 'התחלת יום עבודה' : 'סיום יום עבודה';
  let subject, html;
  if (!red){
    subject = 'VAS · לא דווחה ' + what + (missing === 'in' ? ' היום' : ' ביום העבודה הקודם');
    html = wrap('#A15C07', `
      <h2 style="margin:0 0 10px">שלום ${esc(m.name)},</h2>
      <p>${missing === 'in' ? 'עד השעה <b>08:30</b> לא סומנה באפליקציה <b>כניסה לעבודה</b>.' : 'יום העבודה הקודם נשאר פתוח - לא סומנה באפליקציה <b>יציאה מהעבודה</b>.'}</p>
      <p>אם זו טעות או ששכחת - נכנסים עכשיו לאפליקציה ולוחצים <b>"${btn}"</b>.</p>
      <p style="background:#FBF2DC;border-radius:8px;padding:10px 12px;font-weight:700">זו התרעה ${n} מתוך ${STRIKES_TO_ESCALATE}. בהתרעה ה-${STRIKES_TO_ESCALATE} הנושא מועבר להנהלה.</p>
      <p><a href="${APP_URL}" style="display:inline-block;background:#1E4E79;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">פתיחת האפליקציה</a></p>`);
    MailApp.sendEmail({ to: m.email, subject: subject, htmlBody: html, name: 'VAS Security', replyTo: MANAGERS[1] });
  } else {
    subject = 'חריגה בדיווח נוכחות: ' + m.name + ' (הועבר להנהלה)';
    html = wrap('#B42318', `
      <h2 style="margin:0 0 10px;color:#B42318">חריגה בדיווח נוכחות</h2>
      <p><b>${esc(m.name)}</b>, זו ההתרעה ה-${n} ב-${STRIKE_WINDOW_DAYS} הימים האחרונים על אי-דיווח כניסה/יציאה.</p>
      <p style="background:#FDECEC;border:1.5px solid #D64545;border-radius:8px;padding:12px;font-weight:800;color:#B23A3A">זהו מצב חריג ולא תקין. הנושא הועבר להנהלה לטיפול.</p>
      <p>מעכשיו יש לסמן בכל יום עבודה <b>"התחלת יום עבודה"</b> עד 08:30 ו<b>"סיום יום עבודה"</b> בסוף היום.</p>
      <p><a href="${APP_URL}" style="display:inline-block;background:#1E4E79;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">פתיחת האפליקציה</a></p>`);
    MailApp.sendEmail({ to: m.email, cc: MANAGERS.join(','), subject: subject, htmlBody: html, name: 'VAS Security', replyTo: MANAGERS[1] });
  }
}
function wrap(color, inner){
  return `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;color:#111827;max-width:560px;margin:auto;border:1px solid #DCE1E7;border-top:4px solid ${color};background:#fff;padding:22px;border-radius:8px;line-height:1.6">
    <div style="font-size:18px;font-weight:700;color:#14202E;letter-spacing:1px;margin-bottom:16px">VAS <span style="font-weight:400;font-size:12px;letter-spacing:3px;color:#6B7280">SECURITY</span></div>
    ${inner}
    <div style="font-size:11px;color:#9CA3AF;margin-top:18px;border-top:1px solid #EEF0F3;padding-top:10px">הודעה אוטומטית ממערכת הנוכחות של ש.ו טכנולוגיות ביטחון בע"מ (VAS)</div></div>`;
}
function esc(s){ return String(s || '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c])); }

/* ---------- נתונים מ-Firestore ---------- */
function fsUrl(path){ return 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/' + path; }
function fsGet(path, fields){
  const q = fields ? '?' + fields.map(f => 'mask.fieldPaths=' + f).join('&') : '';
  const r = UrlFetchApp.fetch(fsUrl(path) + q, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  if (r.getResponseCode() === 404) return null;
  if (r.getResponseCode() !== 200) throw new Error('Firestore ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 300));
  return decodeFields(JSON.parse(r.getContentText()).fields || {});
}
function decode(v){
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode);
  return null;
}
function decodeFields(f){ const o = {}; Object.keys(f).forEach(k => o[k] = decode(f[k])); return o; }

function loadTeam(){
  const d = fsGet('vas/punch', ['team']) || {};
  return (d.team || []).filter(m => m && m.email && !/@tel\.s-vsecurity\.com$/i.test(String(m.email).trim()) && m.name && NOT_CHECKED.indexOf(m.name) < 0 && MANAGERS.indexOf(String(m.email).trim().toLowerCase()) < 0 && m.kind !== 'קבלן' && !/קבלן/.test(m.role || ''))
    .map(m => ({ name: m.name, email: String(m.email).trim() }));
}
function loadCheckins(){
  const a = (fsGet('vas/checkins') || {}).list || [];
  const b = (fsGet('vas/punch', ['checkins']) || {}).checkins || [];
  return a.concat(b).filter(Boolean);
}
function loadAlerts(){
  const d = fsGet('vas/alerts');
  try { return d && d.data ? JSON.parse(d.data) : {}; } catch(e){ return {}; }
}
function saveAlerts(obj){
  const body = { fields: { data: { stringValue: JSON.stringify(obj) } } };
  const r = UrlFetchApp.fetch(fsUrl('vas/alerts') + '?updateMask.fieldPaths=data', {
    method: 'patch', contentType: 'application/json', payload: JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('שמירה נכשלה ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 300));
}
function daysBetween(a, b){ return Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000); }
