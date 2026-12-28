// ── I CAN School · Safeguarding Platform — Apps Script backend ──────────────
// This is the ONLY backend for this app. There is no Node/Express server —
// the frontend (index.html) talks exclusively to this Web App over doPost.
//
// One-time setup (see README.md "Deployment" for full steps):
//   1. Deploy as a Web App (execute as: Me, access: Anyone).
//   2. Set the ADMIN_CODE script property (Project Settings > Script Properties)
//      OR just log in once with any code on a fresh sheet — see loginByCode().
//   3. Restrict the underlying Google Sheet's sharing to yourself only; the
//      Web App deployment is the only thing that needs to read/write it.

const SHEET_USERS = 'users';
const SHEET_CASES = 'cases';
const SHEET_SEND_REPORTS = 'send_reports';
const SHEET_SEND_CASES = 'send_cases';
const SHEET_STUDENTS = 'students';
const SHEET_FAMILIES = 'families';
const DEFAULT_BEHAVIOUR_SPREADSHEET_ID = '17GTqzvpNpoZqwBQae97mUu2_7joOAeEk04vxpkZaIPs';

// Roles that may edit the whole-school SEND report figures / whole-school
// dashboard. Kept in sync with index.html's IS_DSL_OR_PRINCIPAL.
const REPORT_ROLES = ['Lead DSL', 'Deputy DSL', 'Principal'];
// Roles that may log/edit individual SEND register entries. Broader than
// REPORT_ROLES — SENDCO can add students to the register without seeing the
// full whole-school report.
const SEND_CASE_ROLES = ['Lead DSL', 'Deputy DSL', 'Principal', 'SENDCO'];
// Roles with User Management / admin rights. 'Senior Leadership' is a legacy
// role kept for backward compatibility with older rows — it's no longer an
// option in the "create user" form (see index.html role <select>), but an
// existing user saved under it must keep working.
const ADMIN_ROLES = ['Lead DSL', 'Principal', 'Senior Leadership'];
// Roles assignable from the "create/edit user" form today.
const VALID_ROLES = ['Teacher', 'SENDCO', 'School Psychologist', 'Deputy DSL', 'Head of Primary', 'Head of Secondary', 'Head of Extra', 'Lead DSL', 'Principal'];

const CODE_MIN_LENGTH = 6;
const CODE_MAX_LENGTH = 24;
const NAME_MAX_LENGTH = 100;
const NOTES_MAX_LENGTH = 5000;
// Each iteration is a real Utilities.computeHmacSha256Signature call, and
// that bridge crossing (not the crypto itself) dominates cost in Apps
// Script — 12,000 of them made every single login noticeably slow. Lowered
// for interactive login latency; the iteration count travels inside each
// stored hash (see hashCodeStrong's "pbkdf2$<iter>$..." format), so this
// only affects newly-created hashes — existing ones keep verifying with
// whatever count they were created under.
const PBKDF2_ITERATIONS = 2000;
const SESSION_TTL_SECONDS = 1200; // 20 min sliding idle timeout
const SESSION_IDLE_MS = SESSION_TTL_SECONDS * 1000;
const SESSION_MAX_AGE_MS = 8 * 3600000; // 8h absolute cap, matches prior client-side session length
const SESSION_STORE_REFRESH_MS = 60000; // keep durable fallback reasonably fresh without rewriting it on every call
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_SECONDS = 900; // 15 min

function jsonOut(obj){
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function nowIso(){ return new Date().toISOString(); }
function norm(s){ return String(s || '').trim(); }
function normUpper(s){ return norm(s).toUpperCase(); }
function normLower(s){ return norm(s).toLowerCase(); }

// ── Validation (ported from the retired Node server's validators) ──────────
function validateString(value, min, max){
  min = min || 1; max = max || NAME_MAX_LENGTH;
  if(typeof value !== 'string') return { valid:false, error:'Must be a string' };
  const trimmed = value.trim();
  if(trimmed.length < min || trimmed.length > max) return { valid:false, error:'Must be ' + min + '-' + max + ' characters' };
  return { valid:true, value:trimmed };
}
function validateCode(value){
  if(typeof value !== 'string') return { valid:false, error:'Access code must be a string' };
  const trimmed = value.trim();
  if(trimmed.length < CODE_MIN_LENGTH || trimmed.length > CODE_MAX_LENGTH) return { valid:false, error:'Access code must be ' + CODE_MIN_LENGTH + '-' + CODE_MAX_LENGTH + ' characters' };
  if(/\s/.test(trimmed)) return { valid:false, error:'Access code cannot contain spaces' };
  if(!/^[\x21-\x7E]+$/.test(trimmed)) return { valid:false, error:'Access code contains invalid characters' };
  return { valid:true, value:trimmed };
}
// Accept the former role name in saved accounts and case assignments.
function normalizeRole(role){ return role === 'Pastoral Lead' ? 'School Psychologist' : role; }
function normalizeAssignee(value){ return (Array.isArray(value) ? value : String(value||'').split(',')).map(function(role){ return normalizeRole(String(role).trim()); }).filter(Boolean).join(', '); }
function validateRole(value){
  value = normalizeRole(value);
  if(VALID_ROLES.indexOf(value) < 0) return { valid:false, error:'Role must be one of: ' + VALID_ROLES.join(', ') };
  return { valid:true, value:value };
}
// Email is optional on a user record, but required for that user to receive
// any assignment/action notifications (see notifyAssignee/notifyActionOwner)
// — so an empty value is accepted, but a non-empty one must look like an email.
function validateEmail(value){
  const trimmed = norm(value);
  if(!trimmed) return { valid:true, value:'' };
  if(trimmed.length > NAME_MAX_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return { valid:false, error:'Enter a valid email address' };
  return { valid:true, value:trimmed };
}

// ── Hashing / crypto helpers ────────────────────────────────────────────────
function bytesToHex(bytes){
  return bytes.map(function(b){ const v=(b<0?b+256:b).toString(16); return v.length===1?'0'+v:v; }).join('');
}
function sha256Hex(s){
  return bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s)));
}
function timingSafeEqual(a, b){
  if(typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for(let i=0;i<a.length;i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i));
  return diff === 0;
}
function secureByteHex(numBytes){
  let hex = '';
  while(hex.length < numBytes*2) hex += Utilities.getUuid().replace(/-/g,'');
  return hex.slice(0, numBytes*2);
}
function secureBytes(numBytes){
  const hex = secureByteHex(numBytes);
  const bytes = [];
  for(let i=0;i<hex.length;i+=2) bytes.push(parseInt(hex.substr(i,2),16));
  return bytes;
}
function secureToken(){
  return secureByteHex(32); // 256 bits, hex-encoded
}

// Legacy (pre-security-overhaul) hashing kept only so existing users can be
// verified once and transparently migrated — see verifyUserCode().
function hashCode(code){ return sha256Hex(norm(code)); }
function hashCodeLegacy(code){ return sha256Hex(normUpper(code)); }

// PBKDF2 (RFC 8018-flavoured) built from HMAC-SHA256, since Apps Script's V8
// runtime has no native PBKDF2/bcrypt/WebCrypto. Iterated stretching makes
// brute-forcing a stolen hash meaningfully slower than the old single-round
// SHA-256.
//
// Deliberately works entirely in hex-string space rather than passing a
// hand-built byte array to Utilities.computeHmacSha256Signature: Apps
// Script's JS<->Java bridge only reliably recognizes a Byte[] parameter when
// the array is one it returned itself (e.g. from computeDigest/
// base64Decode), not one built with push()/concat() — regardless of whether
// the values are in a signed or unsigned range. Every call below uses only
// the plain (String, String) overload, the least ambiguous one available,
// so there's no array-vs-Byte[] type-matching to get wrong. This is an
// internal, self-consistent scheme (hash and verify always go through the
// same functions) — it doesn't need to match an external PBKDF2 test vector.
function hmacHex(hexMessage, keyString){
  return bytesToHex(Utilities.computeHmacSha256Signature(hexMessage, keyString));
}
function xorHex(aHex, bHex){
  let out = '';
  for(let i=0;i<aHex.length;i+=2){
    const v = (parseInt(aHex.substr(i,2),16) ^ parseInt(bHex.substr(i,2),16)) & 0xFF;
    out += (v<16?'0':'') + v.toString(16);
  }
  return out;
}
function pbkdf2Hex(password, saltHex, iterations){
  let U = hmacHex(saltHex + '00000001', password);
  let T = U;
  for(let c=1;c<iterations;c++){
    U = hmacHex(U, password);
    T = xorHex(T, U);
  }
  return T;
}
function hashCodeStrong(code, saltHex, iterations){
  const iter = iterations || PBKDF2_ITERATIONS;
  const salt = saltHex || secureByteHex(16);
  const hashHex = pbkdf2Hex(norm(code), salt, iter);
  return 'pbkdf2$' + iter + '$' + salt + '$' + hashHex;
}
function verifyStrongHash(code, stored){
  const parts = String(stored).split('$');
  if(parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iter = Number(parts[1]);
  const saltHex = parts[2];
  const actualHex = pbkdf2Hex(norm(code), saltHex, iter);
  return timingSafeEqual(actualHex, parts[3]);
}
// Verifies against whichever scheme the stored hash is in; the caller is
// responsible for re-hashing+saving on a successful legacy match (see
// loginByCode) so every account silently upgrades to PBKDF2 on next login.
function verifyUserCode(code, storedHash){
  if(!storedHash) return false;
  if(String(storedHash).indexOf('pbkdf2$') === 0) return verifyStrongHash(code, storedHash);
  return storedHash === hashCode(code) || storedHash === hashCodeLegacy(code);
}
function isLegacyHash(storedHash){
  return !!storedHash && String(storedHash).indexOf('pbkdf2$') !== 0;
}

function genCode(len){
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*_-+=';
  const all = upper + lower + digits + symbols;
  const size = Math.max(12, len || 14);
  const pool = secureBytes(size + 24); // extra bytes for the shuffle pass
  let pi = 0;
  const nextByte = function(){ const b = pool[pi++]; return b<0?b+256:b; };
  const pick = function(chars){ return chars.charAt(nextByte() % chars.length); };
  const out = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while(out.length < size) out.push(pick(all));
  for(let i=out.length-1;i>0;i--){
    const j = nextByte() % (i+1);
    const t = out[i]; out[i]=out[j]; out[j]=t;
  }
  return out.join('');
}

// ── Generic global rate limit (used by the unauthenticated public report
// path below — no per-caller identity is available to key on, so this caps
// total volume rather than per-caller attempts) ─────────────────────────────
function checkGlobalRateLimit(key, maxCount, windowSeconds){
  const cache = CacheService.getScriptCache();
  const count = Number(cache.get(key) || '0');
  if(count >= maxCount) return false;
  cache.put(key, String(count+1), windowSeconds);
  return true;
}

// ── Rate limiting (per submitted code, so brute-forcing one code is capped
// without locking out other users) ──────────────────────────────────────────
function rateLimited(code, fn){
  const cache = CacheService.getScriptCache();
  const key = 'fail_' + sha256Hex(normUpper(norm(code)));
  const attempts = Number(cache.get(key) || '0');
  if(attempts >= LOGIN_MAX_ATTEMPTS){
    return { ok:false, error:'Too many attempts with this code. Please wait 15 minutes and try again.' };
  }
  const result = fn();
  if(result && result.ok){
    cache.remove(key);
  } else {
    cache.put(key, String(attempts+1), LOGIN_LOCKOUT_SECONDS);
  }
  return result;
}

// ── Sessions (CacheService fast path + Script Properties durable fallback;
// opaque token never logged or stored raw) ───────────────────────────────────
function sessionKey(token){
  return 'sess_' + sha256Hex(token);
}
function cacheSession(key, raw){
  CacheService.getScriptCache().put(key, raw, SESSION_TTL_SECONDS);
}
function persistSessionRecord(key, raw){
  PropertiesService.getScriptProperties().setProperty(key, raw);
}
function removeSessionRecord(key){
  CacheService.getScriptCache().remove(key);
  PropertiesService.getScriptProperties().deleteProperty(key);
}
function loadSessionRecord(key){
  const cache = CacheService.getScriptCache();
  const cached = cache.get(key);
  if(cached) return { raw:cached, fromCache:true };
  const persisted = PropertiesService.getScriptProperties().getProperty(key);
  if(persisted) cacheSession(key, persisted);
  return { raw:persisted, fromCache:false };
}
function writeSessionRecord(key, session, persistToo){
  const raw = JSON.stringify(session);
  cacheSession(key, raw);
  if(persistToo !== false) persistSessionRecord(key, raw);
  return raw;
}
function createSession(user){
  const token = secureToken();
  const now = Date.now();
  writeSessionRecord(sessionKey(token), {
    userId: user.id, role: user.role, firstName: user.firstName, lastName: user.lastName,
    loginAt: now, lastSeenAt: now
  }, true);
  return token;
}
function requireSession(token){
  const t = norm(token);
  if(!t) return { ok:false, error:'Session expired. Please sign in again.', code:'AUTH' };
  const key = sessionKey(t);
  const loaded = loadSessionRecord(key);
  const raw = loaded.raw;
  if(!raw) return { ok:false, error:'Session expired. Please sign in again.', code:'AUTH' };
  let sess;
  try { sess = JSON.parse(raw); } catch(e){ removeSessionRecord(key); return { ok:false, error:'Session expired. Please sign in again.', code:'AUTH' }; }
  const now = Date.now();
  if(!sess.loginAt || !sess.lastSeenAt || (now - sess.lastSeenAt) > SESSION_IDLE_MS || (now - sess.loginAt) > SESSION_MAX_AGE_MS){
    removeSessionRecord(key);
    return { ok:false, error:'Session expired. Please sign in again.', code:'AUTH' };
  }
  // Sliding expiry: any authenticated call extends the idle window, with a
  // durable fallback in case CacheService evicts the session between requests.
  const previousLastSeenAt = Number(sess.lastSeenAt) || 0;
  sess.lastSeenAt = now;
  writeSessionRecord(key, sess, !loaded.fromCache || !previousLastSeenAt || (now - previousLastSeenAt) >= SESSION_STORE_REFRESH_MS);
  return { ok:true, user:{ id:sess.userId, firstName:sess.firstName, lastName:sess.lastName, role:normalizeRole(sess.role) }, cacheKey:key };
}
function logoutAction(token){
  const t = norm(token);
  if(t) removeSessionRecord(sessionKey(t));
  return { ok:true };
}

// ── Concurrency: short-held lock around every sheet write ──────────────────
function withLock(fn){
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); }
  finally { lock.releaseLock(); }
}

// ── Data version + cache (avoids re-reading whole sheets on every request) ─
function getDataVersion(){
  return Number(PropertiesService.getScriptProperties().getProperty('DATA_VERSION') || '0');
}
function bumpDataVersion(){
  const props = PropertiesService.getScriptProperties();
  const v = getDataVersion() + 1;
  props.setProperty('DATA_VERSION', String(v));
  return v;
}
function cacheGetJson(metaKey, chunkPrefix){
  try{
    const cache = CacheService.getScriptCache();
    const metaRaw = cache.get(metaKey);
    if(!metaRaw) return undefined;
    const meta = JSON.parse(metaRaw);
    if(meta.version !== getDataVersion()) return undefined;
    const parts = [];
    for(let i=0;i<meta.chunks;i++){
      const part = cache.get(chunkPrefix + i);
      if(part === null) return undefined;
      parts.push(part);
    }
    return JSON.parse(parts.join(''));
  }catch(e){ return undefined; }
}
function cachePutJson(metaKey, chunkPrefix, value){
  try{
    const cache = CacheService.getScriptCache();
    const json = JSON.stringify(value);
    const chunkSize = 90000;
    const chunks = [];
    for(let i=0;i<json.length;i+=chunkSize) chunks.push(json.slice(i, i+chunkSize));
    const puts = {};
    chunks.forEach(function(c,i){ puts[chunkPrefix+i] = c; });
    puts[metaKey] = JSON.stringify({ version:getDataVersion(), chunks:chunks.length });
    CacheService.getScriptCache().putAll(puts, 1500);
  }catch(e){ /* caching is best-effort only; ignore (e.g. payload too large) */ }
}

function getOrCreateSheet(name, headers){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if(!sh) sh = ss.insertSheet(name);
  if(sh.getLastRow()===0 && headers && headers.length){
    sh.getRange(1,1,1,headers.length).setValues([headers]);
  }
  return sh;
}

// ── Users ────────────────────────────────────────────────────────────────
function userHeaders(){
  return ['id','firstName','lastName','role','email','codeHash','active','createdAt','updatedAt','lastLogin'];
}
function loadUsers(){
  const sh = getOrCreateSheet(SHEET_USERS, userHeaders());
  const vals = sh.getDataRange().getValues();
  const users = [];
  for(let i=1;i<vals.length;i++){
    const r = vals[i];
    if(String(r.join('')).trim()==='') continue;
    users.push({
      id: r[0], rowId: i+1, firstName: r[1], lastName: r[2], role: normalizeRole(r[3] || 'Teacher'), email: r[4] || '',
      codeHash: r[5] || '', active: String(r[6]).toLowerCase() !== 'false',
      createdAt: r[7] || '', updatedAt: r[8] || '', lastLogin: r[9] || ''
    });
  }
  return users;
}
function userRow(u){
  return [u.id,u.firstName,u.lastName,u.role,u.email,u.codeHash,Boolean(u.active),u.createdAt,u.updatedAt,u.lastLogin];
}
// Targeted single-row write, used on the login hot path (see loginByCode) so
// a routine lastLogin timestamp update doesn't clear+rewrite the whole
// sheet — that used to happen on every single sign-in, holding the lock for
// the full rewrite and queueing up concurrent logins behind it.
function updateUserRow(u){
  const sh = getOrCreateSheet(SHEET_USERS, userHeaders());
  sh.getRange(u.rowId, 1, 1, userHeaders().length).setValues([userRow(u)]);
  bumpDataVersion();
}
function saveUsers(users){
  const sh = getOrCreateSheet(SHEET_USERS, userHeaders());
  const headers = userHeaders();
  sh.clearContents();
  sh.getRange(1,1,1,headers.length).setValues([headers]);
  if(users && users.length){
    const rows = users.map(userRow);
    sh.getRange(2,1,rows.length,headers.length).setValues(rows);
  }
  bumpDataVersion();
}
function publicUser(u){
  return { id:u.id, firstName:u.firstName, lastName:u.lastName, role:u.role, email:u.email,
    active:Boolean(u.active), createdAt:u.createdAt, updatedAt:u.updatedAt, lastLogin:u.lastLogin };
}

function bootstrapAdminCode(){
  const scriptProp = normUpper(PropertiesService.getScriptProperties().getProperty('ADMIN_CODE'));
  return scriptProp || null;
}
function isAdminCode(code){
  const admin = bootstrapAdminCode();
  return !!admin && normUpper(code) === admin;
}
// The bootstrap admin has no row in the users sheet, so its display name is
// stored separately in Script Properties — this is what lets a rename via
// Settings survive a fresh login instead of reverting to "System Admin".
function adminIdentity(){
  const props = PropertiesService.getScriptProperties();
  return { id:'__admin__', firstName: props.getProperty('ADMIN_FIRST_NAME') || 'System',
    lastName: props.getProperty('ADMIN_LAST_NAME') || 'Admin', role:'Lead DSL' };
}
function isAdminRole(role){ return ADMIN_ROLES.indexOf(role) >= 0; }
function isReportRole(role){ return REPORT_ROLES.indexOf(role) >= 0; }
function isSendCaseRole(role){ return SEND_CASE_ROLES.indexOf(role) >= 0; }
// Phase heads (and Head of Extra, who spans both phases) need read access to
// the user list so they can assign cases to SENDCO/School Psychologist/etc.
// school-wide (see index.html's loadAppUsers / IS_USER_MANAGER) — but not
// full User Management (create/edit/delete accounts, regenerate codes),
// which stays admin-only via isAdminRole.
function canListUsersRole(role){ return isAdminRole(role) || role==='Head of Primary' || role==='Head of Secondary' || role==='Head of Extra'; }

function findUserByName(name){
  const n = norm(name).toLowerCase();
  return loadUsers().find(function(u){ return (normLower(u.firstName)+' '+normLower(u.lastName)).trim()===n; });
}

// ── Role display names ──────────────────────────────────────────────────────
// Permission identity never changes — every role check elsewhere in this file
// and in index.html still compares against VALID_ROLES' fixed strings (e.g.
// role==='Lead DSL'), and that's also what's stored on each user row and on
// a case's assignee field. This only overlays what a role is CALLED in the
// UI and in notification emails, so a super user can rename "School Psychologist"
// to whatever this school actually calls that position without touching any
// permission logic, stored data, or existing user/case rows.
function loadRoleLabels(){
  let stored = {};
  try { stored = JSON.parse(PropertiesService.getScriptProperties().getProperty('ROLE_LABELS') || '{}'); } catch(e) {}
  const out = {};
  VALID_ROLES.forEach(function(r){ out[r] = normalizeRole((stored && stored[r]) ? stored[r] : r); });
  return out;
}
function getRoleLabels(){
  return { ok:true, labels: loadRoleLabels() };
}
function saveRoleLabelsAction(sessionUser, labels){
  if(!isAdminRole(sessionUser.role)) return { ok:false, error:'You do not have permission to rename roles' };
  if(!labels || typeof labels !== 'object') return { ok:false, error:'Labels are required' };
  const out = {};
  for(let i=0;i<VALID_ROLES.length;i++){
    const key = VALID_ROLES[i];
    const raw = labels[key];
    const v = validateString((raw && String(raw).trim()) || key, 1, NAME_MAX_LENGTH);
    if(!v.valid) return { ok:false, error:'"' + key + '": ' + v.error };
    out[key] = v.value;
  }
  try {
    PropertiesService.getScriptProperties().setProperty('ROLE_LABELS', JSON.stringify(out));
  } catch(e) { return { ok:false, error:'Could not save role names' }; }
  bumpDataVersion();
  return { ok:true, labels: out };
}

// ── Auth: login / logout / session-bound self-service ──────────────────────
// On a completely fresh deployment (no ADMIN_CODE property, no active
// admin-role users yet), the first code anyone logs in with becomes the
// admin code — this is the one-time self-provisioning step for a new sheet.
// Once any admin-role user or ADMIN_CODE exists, this path never triggers.
function loginByCode(code){
  const c = norm(code);
  const validation = validateCode(c);
  if(!validation.valid) return { ok:false, error:validation.error };

  if(isAdminCode(c)){
    const admin = adminIdentity();
    return { ok:true, user:admin, token:createSession(admin) };
  }

  const users = loadUsers();
  const idx = users.findIndex(function(u){ return verifyUserCode(c, u.codeHash); });

  if(idx < 0){
    const activeAdmins = users.filter(function(u){ return u.active && isAdminRole(u.role); });
    if(!bootstrapAdminCode() && activeAdmins.length===0){
      try { PropertiesService.getScriptProperties().setProperty('ADMIN_CODE', normUpper(c)); } catch(e) {}
      const admin = adminIdentity();
      return { ok:true, user:admin, token:createSession(admin) };
    }
    return { ok:false, error:'Access code not recognized' };
  }
  if(!users[idx].active) return { ok:false, error:'This access code has been deactivated.' };

  if(isLegacyHash(users[idx].codeHash)){
    users[idx].codeHash = hashCodeStrong(c); // transparent upgrade, zero lockouts
  }
  users[idx].lastLogin = nowIso();
  users[idx].updatedAt = nowIso();
  withLock(function(){ updateUserRow(users[idx]); });

  const pub = publicUser(users[idx]);
  return { ok:true, user:pub, token:createSession({ id:users[idx].id, role:users[idx].role, firstName:users[idx].firstName, lastName:users[idx].lastName }) };
}

function changeOwnCode(sessionUser, currentCode, newCode){
  const cur = norm(currentCode), nxt = norm(newCode);
  if(!cur || !nxt) return { ok:false, error:'Current and new password are required' };
  if(cur===nxt) return { ok:false, error:'New password must be different' };
  if(!isStrongPassword(nxt)) return { ok:false, error:'New password does not meet security requirements' };

  if(sessionUser.id === '__admin__'){
    if(!isAdminCode(cur)) return { ok:false, error:'Current password is incorrect' };
    try { PropertiesService.getScriptProperties().setProperty('ADMIN_CODE', normUpper(nxt)); return { ok:true }; }
    catch(e){ return { ok:false, error:'Could not update admin password' }; }
  }

  return withLock(function(){
    const users = loadUsers();
    const idx = users.findIndex(function(u){ return u.id===sessionUser.id; });
    if(idx<0) return { ok:false, error:'Account not found' };
    if(!users[idx].active) return { ok:false, error:'This account is deactivated' };
    if(!verifyUserCode(cur, users[idx].codeHash)) return { ok:false, error:'Current password is incorrect' };
    users[idx].codeHash = hashCodeStrong(nxt);
    users[idx].updatedAt = nowIso();
    saveUsers(users);
    return { ok:true };
  });
}
function isStrongPassword(code){
  const s = norm(code);
  return s.length>=12 && /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s) && /[^A-Za-z0-9]/.test(s) && !/\s/.test(s);
}

function updateOwnProfile(sessionUser, firstName, lastName){
  const fnV = validateString(firstName, 1, NAME_MAX_LENGTH);
  const lnV = validateString(lastName, 1, NAME_MAX_LENGTH);
  if(!fnV.valid) return { ok:false, error:'First name: ' + fnV.error };
  if(!lnV.valid) return { ok:false, error:'Last name: ' + lnV.error };

  if(sessionUser.id === '__admin__'){
    try {
      PropertiesService.getScriptProperties().setProperty('ADMIN_FIRST_NAME', fnV.value);
      PropertiesService.getScriptProperties().setProperty('ADMIN_LAST_NAME', lnV.value);
      return { ok:true, user:adminIdentity() };
    } catch(e){ return { ok:false, error:'Could not update admin profile' }; }
  }

  return withLock(function(){
    const users = loadUsers();
    const idx = users.findIndex(function(u){ return u.id===sessionUser.id; });
    if(idx<0) return { ok:false, error:'Account not found' };
    if(!users[idx].active) return { ok:false, error:'This account is deactivated' };
    users[idx].firstName = fnV.value; users[idx].lastName = lnV.value; users[idx].updatedAt = nowIso();
    saveUsers(users);
    return { ok:true, user:publicUser(users[idx]) };
  });
}

// ── Admin: user management (role re-checked server-side every call) ────────
function listUsers(sessionUser){
  if(!canListUsersRole(sessionUser.role)) return { ok:false, error:'You do not have permission to manage users' };
  const users = loadUsers();
  if(isAdminRole(sessionUser.role)) return { ok:true, users: users.map(publicUser) };
  // Phase heads only get enough to populate the case-assignee picker (name +
  // role, active accounts only) — active/inactive status, email and login
  // activity stay visible to true admins only.
  return { ok:true, users: users.filter(function(u){ return u.active; }).map(function(u){
    return { id:u.id, firstName:u.firstName, lastName:u.lastName, role:u.role };
  }) };
}
function saveUserAction(sessionUser, id, firstName, lastName, role, email){
  if(!isAdminRole(sessionUser.role)) return { ok:false, error:'You do not have permission to manage users' };
  const fnV = validateString(firstName, 1, NAME_MAX_LENGTH);
  const lnV = validateString(lastName, 1, NAME_MAX_LENGTH);
  if(!fnV.valid) return { ok:false, error:'First name: ' + fnV.error };
  if(!lnV.valid) return { ok:false, error:'Last name: ' + lnV.error };
  const roleV = validateRole(norm(role) || 'Teacher');
  if(!roleV.valid) return { ok:false, error:roleV.error };
  const emailV = validateEmail(email);
  if(!emailV.valid) return { ok:false, error:emailV.error };

  return withLock(function(){
    const users = loadUsers();
    let u = users.find(function(x){ return x.id === id; });
    if(u){
      u.firstName = fnV.value; u.lastName = lnV.value; u.role = roleV.value; u.email = emailV.value; u.updatedAt = nowIso();
      saveUsers(users);
      return { ok:true, user:publicUser(u) };
    }
    const code = genCode(14);
    u = { id:'u_'+Utilities.getUuid().replace(/-/g,'').slice(0,12), firstName:fnV.value, lastName:lnV.value,
      role:roleV.value, email:emailV.value, codeHash:hashCodeStrong(code), active:true, createdAt:nowIso(), updatedAt:nowIso(), lastLogin:'' };
    users.push(u);
    saveUsers(users);
    const out = publicUser(u); out.code = code;
    return { ok:true, user:out };
  });
}
function regenUserCode(sessionUser, id){
  if(!isAdminRole(sessionUser.role)) return { ok:false, error:'You do not have permission to manage users' };
  return withLock(function(){
    const users = loadUsers();
    const u = users.find(function(x){ return x.id===id; });
    if(!u) return { ok:false, error:'User not found' };
    const code = genCode(14);
    u.codeHash = hashCodeStrong(code); u.updatedAt = nowIso();
    saveUsers(users);
    return { ok:true, code:code };
  });
}
function toggleUser(sessionUser, id){
  if(!isAdminRole(sessionUser.role)) return { ok:false, error:'You do not have permission to manage users' };
  return withLock(function(){
    const users = loadUsers();
    const u = users.find(function(x){ return x.id===id; });
    if(!u) return { ok:false, error:'User not found' };
    u.active = !Boolean(u.active); u.updatedAt = nowIso();
    saveUsers(users);
    return { ok:true, active:Boolean(u.active) };
  });
}
function deleteUser(sessionUser, id){
  if(!isAdminRole(sessionUser.role)) return { ok:false, error:'You do not have permission to manage users' };
  return withLock(function(){
    const users = loadUsers();
    saveUsers(users.filter(function(u){ return u.id!==id; }));
    return { ok:true };
  });
}

// ── Email notifications ─────────────────────────────────────────────────────
// Cases are assigned to a role, not an individual (see index.html's
// ASSIGNABLE_ROLES / renderCaseAssignee) — so everyone active in that role
// gets notified, not a single named user.
function usersInRoles(roles){
  roles = roles.map(normalizeRole);
  return loadUsers().filter(function(u){ return u.active && u.email && roles.indexOf(u.role) >= 0; });
}
function notifyAssignee(role, caseId, studentName, category, notifier){
  role = normalizeRole(role);
  const users = usersInRoles([role]); // routing stays on the raw permission key
  const roleName = loadRoleLabels()[role] || role; // only the email text uses the custom display name
  users.forEach(function(u){
    try {
      MailApp.sendEmail({ to:u.email, subject:'[Safeguarding] A case has been assigned to your role (' + roleName + '): ' + studentName,
        body:'A safeguarding case has been assigned to the ' + roleName + ' role by ' + (notifier||'the system') + '.\n\n'
          + 'Student: ' + studentName + '\nCategory: ' + category + '\nCase reference: ' + caseId + '\n\n'
          + 'Please log in to review the full case record, chronology and any outstanding actions.\n\n'
          + 'This is an automated notification. Do not reply to this email.' });
    } catch(err) { /* best-effort notification */ }
  });
  return { ok:true };
}
function notifyActionOwner(owner, caseId, studentName, actionText, notifier){
  const u = findUserByName(owner);
  if(!u || !u.email) return { ok:true };
  try {
    MailApp.sendEmail({ to:u.email, subject:'[Safeguarding] New action assigned to you – ' + studentName,
      body:'A new action has been assigned to you by ' + (notifier||'the system') + '.\n\n'
        + 'Student: ' + studentName + '\nAction: ' + actionText + '\nCase reference: ' + caseId + '\n\n'
        + 'Please log in to review and complete this action.\n\nThis is an automated notification. Do not reply to this email.' });
  } catch(err) { /* best-effort notification */ }
  return { ok:true };
}
// Lead DSL/Deputy DSL/Principal always see every new concern immediately;
// the phase head for the student's department also gets it, using the same
// Secondary-vs-everything-else split as index.html's caseInPhase().
function relevantRolesForDepartment(department){
  return ['Lead DSL', 'Deputy DSL', 'Principal', norm(department)==='Secondary' ? 'Head of Secondary' : 'Head of Primary'];
}
// Fired from upsertCaseRecord() below the moment a brand-new case is first
// saved — not a client-triggered action, so it fires consistently for both
// the authenticated syncCase path and the unauthenticated publicSubmitConcern
// path (a report filed from the sign-in screen) from one place.
function notifyNewConcern(caseId, studentName, category, department, reporter){
  const users = usersInRoles(relevantRolesForDepartment(department));
  users.forEach(function(u){
    try {
      MailApp.sendEmail({ to:u.email, subject:'[Safeguarding] New concern logged: ' + studentName,
        body:'A new safeguarding concern has been logged by ' + (reporter||'a staff member') + '.\n\n'
          + 'Student: ' + studentName + '\nCategory: ' + category + '\nCase reference: ' + caseId + '\n\n'
          + 'Please log in to review the full case record.\n\n'
          + 'This is an automated notification. Do not reply to this email.' });
    } catch(err) { /* best-effort notification */ }
  });
}
// Fired from upsertCaseRecord() below when a case sync adds a new meeting-
// minutes entry (detected by the meetings array growing). Notifies whoever
// the case is currently assigned to; if nobody's assigned yet, falls back to
// the same DSL/Principal + phase-head set as a brand-new concern so it's
// never silently missed.
function notifyMeetingLogged(caseId, studentName, category, department, assigneeCsv, reporter){
  const assignedRoles = String(assigneeCsv||'').split(',').map(function(s){ return s.trim(); }).filter(Boolean);
  const roles = assignedRoles.length ? assignedRoles : relevantRolesForDepartment(department);
  const users = usersInRoles(roles);
  users.forEach(function(u){
    try {
      MailApp.sendEmail({ to:u.email, subject:'[Safeguarding] New meeting minutes logged: ' + studentName,
        body:'New meeting minutes have been logged on a safeguarding case by ' + (reporter||'a staff member') + '.\n\n'
          + 'Student: ' + studentName + '\nCategory: ' + category + '\nCase reference: ' + caseId + '\n\n'
          + 'Please log in to review the full record.\n\n'
          + 'This is an automated notification. Do not reply to this email.' });
    } catch(err) { /* best-effort notification */ }
  });
}

// ── SEND case log (SENDCO / DSL / Principal) ────────────────────────────────
// observationDate/parentMeetingDate/reviewDueDate were appended (not
// inserted, to keep old rows aligned) so the whole-school report's
// "Avg. days referral → observation / observation → parent meeting" and
// "IESP reviews due" figures can be computed live from real per-case dates
// instead of a DSL typing in a guessed number each month (see
// computeSendCaseStatsLive in index.html).
function sendCaseHeaders(){
  return ['id','studentId','studentName','department','status','needArea','notes','loggedBy','loggedAt','updatedAt',
    'observationDate','parentMeetingDate','reviewDueDate'];
}
function ensureSendCasesSheet(){ return getOrCreateSheet(SHEET_SEND_CASES, sendCaseHeaders()); }
function getSendCasesFresh(){
  const sh = ensureSendCasesSheet();
  const rows = sh.getDataRange().getValues();
  const list = [];
  for(let i=1;i<rows.length;i++){
    const row = rows[i];
    if(String(row.join('')).trim()==='') continue;
    list.push({ id:row[0], rowId:i+1, studentId:row[1]||'', studentName:row[2]||'', department:row[3]||'',
      status:row[4]||'', needArea:row[5]||'', notes:row[6]||'', loggedBy:row[7]||'', loggedAt:row[8]||'', updatedAt:row[9]||'',
      observationDate:row[10]||'', parentMeetingDate:row[11]||'', reviewDueDate:row[12]||'' });
  }
  return { ok:true, data:list };
}
function getSendCases(sessionUser){
  if(!isSendCaseRole(sessionUser.role)) return { ok:false, error:'You do not have permission to log SEND cases' };
  return getSendCasesFresh();
}
function saveSendCase(sessionUser, payloadJson){
  if(!isSendCaseRole(sessionUser.role)) return { ok:false, error:'You do not have permission to log SEND cases' };
  let p = {}; try { p = JSON.parse(payloadJson || '{}'); } catch(e) {}
  const studentName = norm(p.studentName), status = norm(p.status);
  if(!studentName) return { ok:false, error:'Student name is required' };
  if(!status) return { ok:false, error:'SEND status is required' };

  return withLock(function(){
    const sh = ensureSendCasesSheet();
    const list = getSendCasesFresh().data;
    const id = norm(p.id) || ('sc_' + Utilities.getUuid().replace(/-/g,'').slice(0,12));
    const idx = list.findIndex(function(x){ return x.id === id; });
    const loggedByName = norm((sessionUser.firstName||'') + ' ' + (sessionUser.lastName||'')) || 'Unknown';
    const now = nowIso();
    const row = [id, norm(p.studentId) || ('sid_' + studentName.replace(/\W/g,'')), studentName, norm(p.department), status,
      norm(p.needArea) || (idx>=0 ? (list[idx].needArea||'') : ''), norm(p.notes),
      idx>=0 ? (list[idx].loggedBy||loggedByName) : loggedByName, idx>=0 ? (list[idx].loggedAt||now) : now, now,
      norm(p.observationDate), norm(p.parentMeetingDate), norm(p.reviewDueDate)];
    if(idx >= 0) sh.getRange(list[idx].rowId, 1, 1, row.length).setValues([row]);
    else sh.appendRow(row);
    bumpDataVersion();
    return { ok:true, id:id };
  });
}
function deleteSendCase(sessionUser, id){
  if(!isSendCaseRole(sessionUser.role)) return { ok:false, error:'You do not have permission to log SEND cases' };
  return withLock(function(){
    const sh = ensureSendCasesSheet();
    const list = getSendCasesFresh().data;
    const idx = list.findIndex(function(x){ return x.id === id; });
    if(idx<0) return { ok:false, error:'SEND case not found' };
    sh.deleteRow(list[idx].rowId);
    bumpDataVersion();
    return { ok:true };
  });
}

// ── SEND whole-school report (Lead DSL / Deputy DSL / Principal) ───────────
function sendReportHeaders(){
  return ['period','month','overview','referrals','needs','stats','summary','updatedAt','updatedBy'];
}
function ensureSendReportsSheet(){ return getOrCreateSheet(SHEET_SEND_REPORTS, sendReportHeaders()); }
function getSendReport(sessionUser, period){
  if(!isReportRole(sessionUser.role)) return { ok:false, error:'You do not have permission to access the whole-school report' };
  const p = norm(period);
  if(!p) return { ok:false, error:'Period is required' };
  const sh = ensureSendReportsSheet();
  const rows = sh.getDataRange().getValues();
  for(let i=1;i<rows.length;i++){
    if(String(rows[i][0])===p){
      const row = rows[i];
      return { ok:true, data:{ period:p, month:row[1]||'', overview:parseJsonCell(row[2],{}), referrals:parseJsonCell(row[3],{}),
        needs:parseJsonCell(row[4],{}), stats:parseJsonCell(row[5],{}), summary:parseJsonCell(row[6],{}) } };
    }
  }
  return { ok:true, data:{ period:p, month:'', overview:{}, referrals:{}, needs:{}, stats:{}, summary:{} } };
}
function saveSendReport(sessionUser, period, month, payloadJson){
  if(!isReportRole(sessionUser.role)) return { ok:false, error:'You do not have permission to access the whole-school report' };
  const p = norm(period);
  if(!p) return { ok:false, error:'Period is required' };
  let payload = {}; try { payload = JSON.parse(payloadJson || '{}'); } catch(e) {}

  return withLock(function(){
    const sh = ensureSendReportsSheet();
    const rows = sh.getDataRange().getValues();
    const row = [p, norm(month), JSON.stringify(payload.overview||{}), JSON.stringify(payload.referrals||{}),
      JSON.stringify(payload.needs||{}), JSON.stringify(payload.stats||{}), JSON.stringify(payload.summary||{}),
      nowIso(), norm((sessionUser.firstName||'')+' '+(sessionUser.lastName||''))];
    for(let i=1;i<rows.length;i++){
      if(String(rows[i][0])===p){ sh.getRange(i+1,1,1,row.length).setValues([row]); bumpDataVersion(); return { ok:true }; }
    }
    sh.appendRow(row);
    bumpDataVersion();
    return { ok:true };
  });
}

// ── Cases ────────────────────────────────────────────────────────────────
// restricted/restrictedTo were appended (not inserted, to keep old rows
// aligned) so Lead DSL can hide a case from everyone except specific chosen
// users — see setCaseRestrictionAction()/getCases() below. restrictedTo
// holds user ids (not names), since Lead DSL already has the full user list
// with ids via listUsers() for the picker, and ids survive a rename.
function caseHeaders(){
  return ['id','timestamp','reporter','studentId','studentName','year','category','subcategory','risk','status',
    'description','location','assignee','department','strategies','agencies','bodyMap','timeline','actions',
    'strategyImpactPositive','strategyImpactNone','sendcoReason','strategyDuration','linkedCaseIds','studentClass','meetings',
    'restricted','restrictedTo'];
}
function ensureCasesSheet(){ return getOrCreateSheet(SHEET_CASES, caseHeaders()); }
function parseJsonCell(value, fallback){
  if(value===undefined || value===null || value==='') return fallback;
  if(typeof value === 'object') return value;
  try { return JSON.parse(value); } catch(e) { return fallback; }
}
function isModernCaseRow(row){
  if(!row || row.length < 19) return false;
  const id = String(row[0] || '');
  const studentId = String(row[3] || '');
  const hasJsonColumns = Array.isArray(parseJsonCell(row[15],null)) || Array.isArray(parseJsonCell(row[16],null)) ||
    Array.isArray(parseJsonCell(row[17],null)) || Array.isArray(parseJsonCell(row[18],null));
  return id.indexOf('c_')===0 || studentId.indexOf('s_')===0 || hasJsonColumns;
}
function getCasesFresh(){
  const sh = ensureCasesSheet();
  const rows = sh.getDataRange().getValues();
  const headers = rows[0] || [];
  const hasJsonHeader = headers.indexOf('payloadJson') >= 0 || headers.indexOf('actions') >= 0;
  const byId = {};
  for(let i=1;i<rows.length;i++){
    const row = rows[i];
    if(String(row.join('')).trim()==='') continue;
    const modernRow = hasJsonHeader || isModernCaseRow(row);
    if(modernRow){
      const c = {
        id: row[0] || ('c_'+i), date:row[1]||'', reporter:row[2]||'', studentId:row[3]||'', studentName:row[4]||'',
        year:row[5]||'', category:row[6]||'', subcategory:row[7]||'', risk:row[8]||'Medium', status:row[9]||'New',
        description:row[10]||'', location:row[11]||'', assignee:normalizeAssignee(row[12]), department:row[13]||'',
        strategies:parseJsonCell(row[14],[]), agencies:parseJsonCell(row[15],[]), bodyMap:parseJsonCell(row[16],[]),
        timeline:parseJsonCell(row[17],[]), actions:parseJsonCell(row[18],[]), strategyImpactPositive:row[19]||'',
        strategyImpactNone:row[20]||'', sendcoReason:row[21]||'', strategyDuration:row[22]||'',
        linkedCaseIds: parseJsonCell(row[23], []), studentClass: row[24]||'', meetings: parseJsonCell(row[25], []),
        restricted: String(row[26]).toLowerCase()==='true', restrictedTo: parseJsonCell(row[27], [])
      };
      byId[c.id] = {
        id:c.id, rowId:i+1, timestamp:c.date, reporterName:c.reporter, studentId:c.studentId, studentName:c.studentName,
        grade:c.year, category:c.category, severity:c.risk, description:c.description, location:c.location,
        status:c.status, assignee:c.assignee, department:c.department, strategies:c.strategies,
        agencies: Array.isArray(c.agencies) ? c.agencies.join(',') : String(c.agencies||''),
        bodyMap:c.bodyMap, timeline:c.timeline, actions:c.actions, strategyImpactPositive:c.strategyImpactPositive,
        strategyImpactNone:c.strategyImpactNone, sendcoReason:c.sendcoReason, strategyDuration:c.strategyDuration,
        linkedCaseIds:c.linkedCaseIds, studentClass:c.studentClass, meetings:c.meetings,
        restricted:c.restricted, restrictedTo:c.restrictedTo, payload:c
      };
      continue;
    }
    const legacyId = row[0] || ('legacy_'+(i+1));
    byId[legacyId] = { id:legacyId, rowId:i+1, timestamp:row[0], reporterName:row[1], studentId:'', studentName:row[5],
      grade:row[6], category:row[11], severity:row[12]||'', description:row[12], location:'', status:row[20]||'New',
      assignee:normalizeAssignee(row[21]), agencies:row[22]||'', linkedCaseIds:[], studentClass:'', meetings:[] };
  }
  return { ok:true, status:'success', data: Object.keys(byId).map(function(k){ return byId[k]; }) };
}
// The cache (cases_meta/cases_chunk_) always holds the full, unfiltered
// dataset under one shared key — restriction is applied per-request, below,
// AFTER reading from cache/sheet, so one user's filtered view is never what
// gets cached and handed to a different user next.
function filterRestrictedCases(list, sessionUser){
  const role = sessionUser && sessionUser.role;
  const uid = sessionUser && sessionUser.id;
  if(role === 'Lead DSL') return list; // Lead DSL always sees everything, restricted or not
  return list.filter(function(c){
    if(!c.restricted) return true;
    return Array.isArray(c.restrictedTo) && uid && c.restrictedTo.indexOf(uid) >= 0;
  });
}
function getCases(sessionUser, compact){
  const cached = cacheGetJson('cases_meta', 'cases_chunk_');
  const version = getDataVersion();
  const result = cached ? { ok:true, status:'success', data:cached } : getCasesFresh();
  if(!cached && result.ok) cachePutJson('cases_meta', 'cases_chunk_', result.data);
  const visible = filterRestrictedCases(result.data || [], sessionUser);
  // New clients can read the canonical payload directly. Older clients
  // and legacy rows still receive the original shape.
  result.data = compact ? visible.map(row => row.payload
    ? { rowId:row.rowId, payload:row.payload }
    : row) : visible;
  result.version = version;
  return result;
}

function normalizeCasePayload(p){
  return {
    id: p.id || ('c_'+Utilities.getUuid().replace(/-/g,'').slice(0,12)), date:p.date||nowIso(), reporter:p.reporter||'',
    studentId:p.studentId||'', studentName:p.studentName||'', year:p.year||'', category:p.category||'',
    subcategory:p.subcategory||'', risk:p.risk||'Medium', status:p.status||'New', description:p.description||'',
    location:p.location||'', assignee:normalizeAssignee(p.assignee), department:p.department||'',
    strategies: Array.isArray(p.strategies) ? p.strategies : String(p.strategies||'').split(',').filter(Boolean),
    agencies: Array.isArray(p.agencies) ? p.agencies : String(p.agencies||'').split(',').filter(Boolean),
    bodyMap: Array.isArray(p.bodyMap) ? p.bodyMap : [], timeline: Array.isArray(p.timeline) ? p.timeline : [],
    actions: Array.isArray(p.actions) ? p.actions : [], strategyImpactPositive:p.strategyImpactPositive||'',
    strategyImpactNone:p.strategyImpactNone||'', sendcoReason:p.sendcoReason||'', strategyDuration:p.strategyDuration||'',
    linkedCaseIds: Array.isArray(p.linkedCaseIds) ? p.linkedCaseIds.filter(Boolean) : [],
    studentClass: p.studentClass||'',
    meetings: Array.isArray(p.meetings) ? p.meetings : [],
    restricted: Boolean(p.restricted),
    restrictedTo: Array.isArray(p.restrictedTo) ? p.restrictedTo.filter(Boolean) : []
  };
}
// allowRestrictionChange defaults to false: a normal case save (syncCase,
// from any signed-in user, for any field) must never be able to alter
// restricted/restrictedTo, even if the client's local copy of those two
// fields is stale or was tampered with — only setCaseRestrictionAction()
// (Lead DSL-gated) calls this with it set to true. Without this, restricting
// a case would be purely cosmetic, since every other save path round-trips
// whatever restricted/restrictedTo value it already had in memory.
function upsertCaseRecord(payload, allowRestrictionChange){
  let isNew = false;
  let meetingAdded = false;
  const result = withLock(function(){
    const sh = ensureCasesSheet();
    const cases = getCasesFresh().data || [];
    const c = normalizeCasePayload(payload);
    const idx = cases.findIndex(function(x){ return x.id === c.id; });
    isNew = idx < 0;
    if(!isNew && !allowRestrictionChange){
      c.restricted = Boolean(cases[idx].restricted);
      c.restrictedTo = Array.isArray(cases[idx].restrictedTo) ? cases[idx].restrictedTo : [];
    }
    const prevMeetingsCount = isNew ? 0 : (Array.isArray(cases[idx].meetings) ? cases[idx].meetings.length : 0);
    meetingAdded = !isNew && c.meetings.length > prevMeetingsCount;
    const row = [c.id,c.date,c.reporter,c.studentId,c.studentName,c.year,c.category,c.subcategory,c.risk,c.status,
      c.description,c.location,c.assignee,c.department,JSON.stringify(c.strategies),JSON.stringify(c.agencies),
      JSON.stringify(c.bodyMap),JSON.stringify(c.timeline),JSON.stringify(c.actions),c.strategyImpactPositive,
      c.strategyImpactNone,c.sendcoReason,c.strategyDuration,JSON.stringify(c.linkedCaseIds),c.studentClass,JSON.stringify(c.meetings),
      Boolean(c.restricted),JSON.stringify(c.restrictedTo)];
    let rowId;
    if(idx >= 0){ rowId = Number(cases[idx].rowId || (idx+2)); sh.getRange(rowId,1,1,row.length).setValues([row]); }
    else { sh.appendRow(row); rowId = sh.getLastRow(); }
    bumpDataVersion();
    return { ok:true, rowId:rowId, case:c };
  });
  // Notifications are sent outside the lock (MailApp is slow-ish, and other
  // writers shouldn't be blocked waiting on it) and are always best-effort —
  // a failed email must never surface as a failed save.
  if(result && result.ok){
    try{
      if(isNew) notifyNewConcern(result.case.id, result.case.studentName, result.case.category, result.case.department, result.case.reporter);
      else if(meetingAdded) notifyMeetingLogged(result.case.id, result.case.studentName, result.case.category, result.case.department, result.case.assignee, result.case.reporter);
    }catch(e){ /* best-effort notification */ }
  }
  return result;
}
// Lets a concern be filed from the sign-in screen without an account (e.g. a
// visiting/supply staff member with no login yet — see
// openPublicReportFromAuth() in index.html). Deliberately narrow: no session
// required, but it can only ever create a brand-new case (the client-
// supplied id is discarded, so this can never be used to overwrite or
// target an existing row), status/assignee are forced rather than trusted
// from the caller, and it's rate-limited globally since it's the one write
// path in this API that doesn't require authentication.
function publicSubmitConcern(payload){
  const p = payload || {};
  const nameV = validateString(p.studentName, 1, NAME_MAX_LENGTH);
  if(!nameV.valid) return { ok:false, error:'Student name: ' + nameV.error };
  if(!norm(p.category)) return { ok:false, error:'Category is required' };

  if(!checkGlobalRateLimit('public_report_count', 20, 300)){
    return { ok:false, error:'Too many concerns submitted recently. Please wait a few minutes and try again, or ask a colleague to log in and report it directly.' };
  }

  const forced = Object.assign({}, p, { status:'New', assignee:'' });
  delete forced.id;
  return upsertCaseRecord(forced);
}
function updateCaseStatus(rowId, caseId, status){
  const data = getCasesFresh().data || [];
  const c = data.find(function(x){ return String(x.rowId)===String(rowId) || x.id===caseId; });
  if(!c) return { ok:false, error:'Case not found' };
  const payload = c.payload || normalizeCasePayload({
    id:c.id, date:c.timestamp, reporter:c.reporterName, studentName:c.studentName, year:c.grade, category:c.category,
    subcategory:'', risk:c.severity, status:status, description:c.description, location:'', assignee:c.assignee,
    department:c.department||'', studentClass:c.studentClass||'',
    agencies:(c.agencies||'').split(',').filter(Boolean), bodyMap:c.bodyMap||[], timeline:c.timeline||[], actions:c.actions||[],
    linkedCaseIds:c.linkedCaseIds||[], meetings:c.meetings||[]
  });
  payload.status = status;
  return upsertCaseRecord(payload);
}
// The only path allowed to change restricted/restrictedTo (see
// upsertCaseRecord's allowRestrictionChange) — everything else preserves
// whatever was already stored. restrictedTo is a list of user ids; Lead DSL
// themselves always sees a restricted case regardless of this list (see
// filterRestrictedCases), so they don't need to add themselves to it.
function setCaseRestrictionAction(sessionUser, caseId, rowId, restricted, restrictedTo){
  if(sessionUser.role !== 'Lead DSL') return { ok:false, error:'Only Lead DSL can restrict a case' };
  const data = getCasesFresh().data || [];
  const c = data.find(function(x){ return String(x.rowId)===String(rowId) || x.id===caseId; });
  if(!c) return { ok:false, error:'Case not found' };
  const payload = c.payload || normalizeCasePayload({
    id:c.id, date:c.timestamp, reporter:c.reporterName, studentName:c.studentName, year:c.grade, category:c.category,
    subcategory:'', risk:c.severity, status:c.status, description:c.description, location:'', assignee:c.assignee,
    department:c.department||'', studentClass:c.studentClass||'',
    agencies:(c.agencies||'').split(',').filter(Boolean), bodyMap:c.bodyMap||[], timeline:c.timeline||[], actions:c.actions||[],
    linkedCaseIds:c.linkedCaseIds||[], meetings:c.meetings||[]
  });
  payload.restricted = Boolean(restricted);
  payload.restrictedTo = Array.isArray(restrictedTo) ? restrictedTo.filter(Boolean) : [];
  return upsertCaseRecord(payload, true);
}
function deleteCaseAction(caseId, rowId){
  return withLock(function(){
    const sh = ensureCasesSheet();
    const data = getCasesFresh().data || [];
    const idx = data.findIndex(function(x){ return String(x.rowId)===String(rowId) || x.id===caseId; });
    if(idx<0) return { ok:false, error:'Case not found' };
    sh.deleteRow(data[idx].rowId);
    bumpDataVersion();
    return { ok:true, status:'success' };
  });
}

// ── Meeting-minute attachments (Drive-backed) ───────────────────────────────
// Files are stored in a single shared Drive folder with link-sharing on
// (anyone with the link can view) — a deliberate simplicity-over-
// confidentiality tradeoff: unlike everything else in this API, an
// attachment's URL works without an app session. The returned attachment
// metadata is folded into the meeting entry client-side and persisted via
// the normal syncCase — this action never touches the cases sheet itself.
const MEETING_ATTACHMENTS_FOLDER = 'Safeguarding — Meeting minute attachments';
const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024; // conservative — the file travels as base64 JSON in the POST body
const ALLOWED_ATTACHMENT_MIME = ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic'];
function ensureMeetingAttachmentsFolder(){
  const existing = DriveApp.getFoldersByName(MEETING_ATTACHMENTS_FOLDER);
  if(existing.hasNext()) return existing.next();
  return DriveApp.createFolder(MEETING_ATTACHMENTS_FOLDER);
}
function uploadMeetingAttachment(sessionUser, fileName, mimeType, base64Data){
  const nameV = validateString(fileName, 1, 200);
  if(!nameV.valid) return { ok:false, error:'File name: ' + nameV.error };
  if(ALLOWED_ATTACHMENT_MIME.indexOf(mimeType) < 0) return { ok:false, error:'Only PDF, Word documents and images can be attached' };
  let bytes;
  try { bytes = Utilities.base64Decode(base64Data); } catch(e){ return { ok:false, error:'Could not read file data' }; }
  if(!bytes || !bytes.length) return { ok:false, error:'File is empty' };
  if(bytes.length > ATTACHMENT_MAX_BYTES) return { ok:false, error:'File is too large — the limit is 10MB' };
  try{
    const blob = Utilities.newBlob(bytes, mimeType, nameV.value);
    const file = ensureMeetingAttachmentsFolder().createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return { ok:true, attachment:{ id:file.getId(), name:nameV.value, url:file.getUrl(), mimeType:mimeType,
      size:bytes.length, uploadedAt:nowIso(), uploadedBy: norm((sessionUser.firstName||'')+' '+(sessionUser.lastName||'')) } };
  }catch(e){ return { ok:false, error:'Could not upload file: ' + String(e) }; }
}

// ── Students (durable per-student metadata — familyId etc.) ────────────────
// Student name/year/form/keyAdult are normally derived from case rows
// client-side (see index.html's rebuildStudentsFromCases()) — this sheet
// only holds fields with no natural home on a case, so they survive a
// rebuild. name/year/form were added (appended, not inserted, to keep old
// rows aligned) so a student can also exist here BEFORE any case is logged
// for them — that's what importStudentsAction() below populates from an
// admin's CSV upload, so they show up in the report-a-concern autocomplete
// right away instead of only after their first concern is logged.
function studentsHeaders(){ return ['id','familyId','notes','createdAt','updatedAt','name','year','form']; }
function ensureStudentsSheet(){ return getOrCreateSheet(SHEET_STUDENTS, studentsHeaders()); }
function loadStudentMetaMap(){
  const sh = ensureStudentsSheet();
  const rows = sh.getDataRange().getValues();
  const map = {};
  for(let i=1;i<rows.length;i++){
    const r = rows[i];
    if(String(r.join('')).trim()==='') continue;
    map[r[0]] = { id:r[0], rowId:i+1, familyId:r[1]||'', notes:r[2]||'', createdAt:r[3]||'', updatedAt:r[4]||'',
      name:r[5]||'', year:r[6]||'', form:r[7]||'' };
  }
  return map;
}
function listStudentMeta(){
  const map = loadStudentMetaMap();
  return { ok:true, data: Object.keys(map).map(function(k){ const m=map[k]; return { id:m.id, familyId:m.familyId, notes:m.notes, name:m.name, year:m.year, form:m.form }; }) };
}
function saveStudentMetaAction(sessionUser, studentId, familyId, notes){
  const sid = norm(studentId);
  if(!sid) return { ok:false, error:'Student id is required' };
  const notesV = validateString(notes || '', 0, NOTES_MAX_LENGTH);
  if(!notesV.valid) return { ok:false, error:'Notes: ' + notesV.error };
  return withLock(function(){
    const sh = ensureStudentsSheet();
    const map = loadStudentMetaMap();
    const now = nowIso();
    // Only touches columns 1-5 (id/familyId/notes/createdAt/updatedAt) — a
    // roster row's name/year/form in columns 6-8 are left exactly as
    // importStudentsAction() set them.
    const row = [sid, norm(familyId), notesV.value, map[sid] ? map[sid].createdAt : now, now];
    if(map[sid]) sh.getRange(map[sid].rowId,1,1,row.length).setValues([row]);
    else sh.appendRow(row);
    bumpDataVersion();
    return { ok:true };
  });
}
// Admin-only bulk import of a student roster (name/year/form) from a CSV an
// admin pasted/uploaded client-side (see index.html's importStudentsCSV()).
// Only creates roster rows for names the client didn't already know about
// (from a case OR a prior import) — the client does that filtering before
// calling this, and this re-checks against the roster sheet itself so
// re-importing the same file twice doesn't create duplicate rows. It can't
// see students who only exist via a case and were never fetched into the
// caller's list, so a name collision there is possible in principle; the
// register view lets an admin spot and merge/delete duplicates manually.
function importStudentsAction(sessionUser, students){
  if(!isAdminRole(sessionUser.role)) return { ok:false, error:'You do not have permission to import students' };
  if(!Array.isArray(students) || !students.length) return { ok:false, error:'No students to import' };
  if(students.length > 2000) return { ok:false, error:'Import is limited to 2000 students at a time' };
  return withLock(function(){
    const sh = ensureStudentsSheet();
    const map = loadStudentMetaMap();
    const existingNames = {};
    Object.keys(map).forEach(function(id){ if(map[id].name) existingNames[normLower(map[id].name)] = true; });
    const now = nowIso();
    const rows = [];
    let skipped = 0;
    students.forEach(function(s){
      const nameV = validateString(s && s.name, 1, NAME_MAX_LENGTH);
      if(!nameV.valid){ skipped++; return; }
      const key = normLower(nameV.value);
      if(existingNames[key]){ skipped++; return; }
      existingNames[key] = true;
      const id = 's_' + Utilities.getUuid().replace(/-/g,'').slice(0,12);
      rows.push([id, '', '', now, now, nameV.value, validateString(s.year || '', 0, NAME_MAX_LENGTH).value || '', validateString(s.form || '', 0, NAME_MAX_LENGTH).value || '']);
    });
    if(rows.length) sh.getRange(sh.getLastRow()+1, 1, rows.length, studentsHeaders().length).setValues(rows);
    bumpDataVersion();
    return { ok:true, added:rows.length, skipped:skipped };
  });
}
// Merges a duplicate student record (mergeId) onto the one being kept
// (keepId) — reassigns every case and SEND case-log row, repoints family
// membership, and folds durable metadata (familyId/notes/roster name-year-
// form) onto keepId's row before deleting mergeId's row. Available to non-teaching
// signed-in users, same low-friction model as the rest of this app's case
// editing — not restricted to admins. Best-effort across four sheets under
// one lock; if something throws partway through, whatever was already
// written stays written (Apps Script has no cross-sheet transaction), so
// this always moves data forward (reassigning is idempotent to re-run) and
// never deletes a case outright.
function mergeStudentsAction(sessionUser, keepId, mergeId, keepName){
  if(sessionUser.role==='Teacher') return {ok:false,error:'Access denied'};
  const kid = norm(keepId), mid = norm(mergeId);
  if(!kid || !mid) return { ok:false, error:'Both students are required' };
  if(kid===mid) return { ok:false, error:'Cannot merge a student with themselves' };
  const nameV = validateString(keepName, 1, NAME_MAX_LENGTH);
  if(!nameV.valid) return { ok:false, error:'Student name: ' + nameV.error };

  return withLock(function(){
    let casesMoved = 0, sendCasesMoved = 0;

    // Cases — skip legacy-format rows (isModernCaseRow), which don't have a
    // real studentId in that column and could otherwise be corrupted.
    const caseSh = ensureCasesSheet();
    const caseRows = caseSh.getDataRange().getValues();
    for(let i=1;i<caseRows.length;i++){
      const row = caseRows[i];
      if(isModernCaseRow(row) && String(row[3])===mid){
        caseSh.getRange(i+1,4).setValue(kid);
        caseSh.getRange(i+1,5).setValue(nameV.value);
        casesMoved++;
      }
    }

    // SEND case log
    const sendSh = ensureSendCasesSheet();
    const sendRows = sendSh.getDataRange().getValues();
    for(let i=1;i<sendRows.length;i++){
      if(String(sendRows[i][1])===mid){
        sendSh.getRange(i+1,2).setValue(kid);
        sendSh.getRange(i+1,3).setValue(nameV.value);
        sendCasesMoved++;
      }
    }

    // Durable student metadata / roster row — prefer keepId's existing
    // values over mergeId's, then drop mergeId's row entirely.
    const studentsSh = ensureStudentsSheet();
    const metaMap = loadStudentMetaMap();
    const keepMeta = metaMap[kid];
    const mergeMeta = metaMap[mid];
    if(mergeMeta){
      const now = nowIso();
      const row = [
        kid,
        (keepMeta && keepMeta.familyId) || mergeMeta.familyId || '',
        (keepMeta && keepMeta.notes) || mergeMeta.notes || '',
        keepMeta ? keepMeta.createdAt : now,
        now,
        (keepMeta && keepMeta.name) || nameV.value,
        (keepMeta && keepMeta.year) || mergeMeta.year || '',
        (keepMeta && keepMeta.form) || mergeMeta.form || ''
      ];
      if(keepMeta) studentsSh.getRange(keepMeta.rowId,1,1,row.length).setValues([row]);
      else studentsSh.appendRow(row);
      studentsSh.deleteRow(mergeMeta.rowId);
    }

    // Families — repoint any membership from mergeId to keepId
    const famSh = ensureFamiliesSheet();
    const famRows = famSh.getDataRange().getValues();
    for(let i=1;i<famRows.length;i++){
      const ids = parseJsonCell(famRows[i][2], []);
      if(Array.isArray(ids) && ids.indexOf(mid) >= 0){
        const next = ids.map(function(x){ return x===mid ? kid : x; });
        const deduped = next.filter(function(x, idx){ return next.indexOf(x)===idx; });
        famSh.getRange(i+1,3).setValue(JSON.stringify(deduped));
      }
    }

    const behaviour = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('behaviour_events');
    if(behaviour && behaviour.getLastRow()>1){
      const ids = behaviour.getRange(2,1,behaviour.getLastRow()-1,1);
      ids.setValues(ids.getValues().map(function(row){ return row[0]===JSON.stringify(mid) ? [JSON.stringify(kid)] : row; }));
    }
    bumpDataVersion();
    return { ok:true, casesMoved: casesMoved, sendCasesMoved: sendCasesMoved };
  });
}

// ── Families ─────────────────────────────────────────────────────────────
function familiesHeaders(){ return ['familyId','familyName','studentIds','notes','createdAt','updatedAt']; }
function ensureFamiliesSheet(){ return getOrCreateSheet(SHEET_FAMILIES, familiesHeaders()); }
function listFamilies(){
  const sh = ensureFamiliesSheet();
  const rows = sh.getDataRange().getValues();
  const list = [];
  for(let i=1;i<rows.length;i++){
    const r = rows[i];
    if(String(r.join('')).trim()==='') continue;
    list.push({ familyId:r[0], rowId:i+1, familyName:r[1]||'', studentIds:parseJsonCell(r[2],[]), notes:r[3]||'', createdAt:r[4]||'', updatedAt:r[5]||'' });
  }
  return { ok:true, data:list };
}
function saveFamilyAction(sessionUser, payloadJson){
  let p = {}; try { p = JSON.parse(payloadJson || '{}'); } catch(e) {}
  const nameV = validateString(p.familyName, 1, NAME_MAX_LENGTH);
  if(!nameV.valid) return { ok:false, error:'Family name: ' + nameV.error };
  return withLock(function(){
    const sh = ensureFamiliesSheet();
    const existing = listFamilies().data;
    const familyId = norm(p.familyId) || ('fam_'+Utilities.getUuid().replace(/-/g,'').slice(0,10));
    const idx = existing.findIndex(function(x){ return x.familyId===familyId; });
    const now = nowIso();
    const row = [familyId, nameV.value, JSON.stringify(Array.isArray(p.studentIds)?p.studentIds.filter(Boolean):[]),
      norm(p.notes), idx>=0 ? existing[idx].createdAt : now, now];
    if(idx>=0) sh.getRange(existing[idx].rowId,1,1,row.length).setValues([row]);
    else sh.appendRow(row);
    bumpDataVersion();
    return { ok:true, familyId:familyId };
  });
}
function deleteFamilyAction(sessionUser, familyId){
  const fid = norm(familyId);
  if(!fid) return { ok:false, error:'Family id is required' };
  return withLock(function(){
    const sh = ensureFamiliesSheet();
    const existing = listFamilies().data;
    const idx = existing.findIndex(function(x){ return x.familyId===fid; });
    if(idx<0) return { ok:false, error:'Family not found' };
    sh.deleteRow(existing[idx].rowId);
    bumpDataVersion();
    return { ok:true };
  });
}

// ── HTTP entry points ───────────────────────────────────────────────────────
// Every action is POST-only: access codes and session tokens must never
// appear in a URL (Apps Script logs GET query strings). doGet exists only
// to answer with a clear error instead of a silent failure.
function doGet(e){
  return jsonOut({ ok:false, error:'This API only accepts POST requests.' });
}

// Read-only adapter for the Behaviour & Incident Dashboard form layout.
function readBehaviourSource_(ss){
  const ACTIVITY_SHEET='Incident activity', NAMES_SHEET='Student names';
  const SHEET_DENYLIST=['dashboard','settings','config','lookup','notes','incident activity','student names'];
  const getSpreadsheet_=()=>ss;
  var FORM_LAYOUT = { timestamp:0, date:1, time:2, student:3, grade:4, type:5, teacher:6,
                    card:7, location:8, description:9, measures:10, extra:11, injury:12 };
var LAST_PRIMARY_GRADE = 6; // grades 1–6 are Primary, 7 and up are Secondary
  var A = { id:0, key:1, student:2, kind:3, action:4, at:5, author:6, text:7, created:8, updated:9, deleted:10 };
  const nameColumnCount=5;
  var ACTIVITY_HEADERS = ['Entry ID', 'Incident key', 'Student', 'Kind', 'Action',
                        'Event date', 'Author', 'Text', 'Created', 'Updated', 'Deleted'];
  function classifyPhase_(sheetName) {
  var n = String(sheetName || '').toLowerCase();
  if (/prim|junior|\bks1\b|\bks2\b/.test(n)) return 'Primary';
  if (/second|high|senior|\bks3\b|\bks4\b|\bks5\b/.test(n)) return 'Secondary';
  if (/form|respons/.test(n)) return 'Unrouted';
  return null;
}

function phaseFromGrade_(grade) {
  var m = String(grade || '').match(/\d+/);
  if (!m) return 'Unrouted';
  return parseInt(m[0], 10) <= LAST_PRIMARY_GRADE ? 'Primary' : 'Secondary';
}
  function readTab_(sheet) {
  var name = sheet.getName();
  if (SHEET_DENYLIST.indexOf(name.toLowerCase().trim()) > -1) return null;

  var values = sheet.getDataRange().getValues();
  var headerIndex = findHeaderRow_(values);
  var cols = headerIndex > -1 ? mapColumns_(values[headerIndex]) : null;

  if (!cols || cols.student == null || cols.date == null) {
    // No usable question headers — fall back to the form's column order,
    // but only if the rows actually look like form responses.
    headerIndex = placeholderHeaderRow_(values);
    if (!looksLikeFormRows_(values, headerIndex + 1)) return null;
    cols = FORM_LAYOUT;
  }
  return { sheet: sheet, name: name, values: values, headerIndex: headerIndex,
           cols: cols, phase: classifyPhase_(name) };
}
  function findHeaderRow_(values) {
  var limit = Math.min(values.length, 8);
  for (var i = 0; i < limit; i++) {
    var joined = values[i].join(' ').toLowerCase();
    if (joined.indexOf('student') > -1 && joined.indexOf('incident') > -1) return i;
  }
  return -1;
}

function placeholderHeaderRow_(values) {
  var limit = Math.min(values.length, 3);
  for (var i = 0; i < limit; i++) {
    var cells = values[i].filter(function (c) { return String(c).trim() !== ''; });
    if (cells.length && cells.every(function (c) { return /^column\s*\d+$/i.test(String(c).trim()); })) return i;
  }
  return -1;
}

function looksLikeFormRows_(values, from) {
  var limit = Math.min(values.length, from + 20);
  for (var r = from; r < limit; r++) {
    var v = values[r];
    if (String(v[FORM_LAYOUT.student] || '').trim() &&
        toDate_(v[FORM_LAYOUT.date], null) &&
        (toDate_(v[FORM_LAYOUT.timestamp], null) || v.length >= 10)) return true;
  }
  return false;
}

function mapColumns_(header) {
  var cols = {};
  header.forEach(function (raw, i) {
    var h = String(raw || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!h) return;
    if (cols.timestamp == null && h.indexOf('timestamp') > -1) cols.timestamp = i;
    else if (cols.date == null && h.indexOf('date') > -1) cols.date = i;
    else if (cols.time == null && h.indexOf('time of') > -1) cols.time = i;
    else if (cols.student == null && h.indexOf('student') > -1) cols.student = i;
    else if (cols.grade == null && h.indexOf('grade') > -1) cols.grade = i;
    else if (cols.type == null && h.indexOf('incident type') > -1) cols.type = i;
    else if (cols.teacher == null && h.indexOf('teacher') > -1) cols.teacher = i;
    else if (cols.card == null && h.indexOf('card') > -1) cols.card = i;
    else if (cols.location == null && h.indexOf('location') > -1) cols.location = i;
    else if (cols.description == null && h.indexOf('description') > -1) cols.description = i;
    else if (cols.measures == null && h.indexOf('measures') > -1) cols.measures = i;
    else if (cols.extra == null && h.indexOf('additional') > -1) cols.extra = i;
    else if (cols.injury == null && h.indexOf('injur') > -1) cols.injury = i;
  });
  return cols;
}

function buildRow_(raw, cols, sheetName, phase) {
  var get = function (k) { return cols[k] == null ? '' : raw[cols[k]]; };

  var typed = String(get('student') || '').trim(); // exact spelling — part of the key, so keep it stable
  var student = typed.replace(/\s+/g, ' ');
  if (!student) return null;

  var stamp = toDate_(get('timestamp'), null);
  var date = toDate_(get('date'), stamp);
  if (!date) return null;

  // A time-only cell comes back as 30 Dec 1899. If that lands in the date
  // column, the row's real date is the form timestamp instead.
  if (date.getFullYear() < 1980) date = stamp || date;

  var timeVal = get('time');
  var hour = toHour_(timeVal);
  var injuryRaw = String(get('injury') || '').trim();
  var types = splitList_(get('type'));

  return {
    key: [
      stamp ? stamp.getTime() : '',
      typed.toLowerCase(),
      date.getTime(),
      types.join('|').toLowerCase()
    ].join('::'),
    sheet: sheetName,
    phase: phase,
    student: student,
    grade: String(get('grade') || '').trim() || 'Unspecified',
    date: Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd'),
    dateMs: date.getTime(),
    occurredMs: hour==null ? date.getTime() : new Date(date.getFullYear(),date.getMonth(),date.getDate(),Math.floor(hour),Math.round(hour%1*60)).getTime(),
    hour: hour,
    timeLabel: formatTime_(timeVal, hour),
    types: types.length ? types : ['Unspecified'],
    teacher: String(get('teacher') || '').trim() || 'Unspecified',
    card: normaliseCard_(get('card')),
    location: String(get('location') || '').trim() || 'Unspecified',
    description: String(get('description') || '').trim(),
    measures: splitList_(get('measures')),
    extra: String(get('extra') || '').replace(/^-+$/, '').trim(),
    injury: /^yes/i.test(injuryRaw),
    injuryLabel: injuryRaw || 'No',
    medical: /medical/i.test(injuryRaw)
  };
}
  function nameKey_(name) {
  return String(name || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zЀ-ӿ]+/g, ' ')
    .trim().split(' ').filter(String).sort().join(' ');
}
  function readNameRules_() {
  var sheet = getSpreadsheet_().getSheetByName(NAMES_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, nameColumnCount).getValues()
    .filter(function (v) { return String(v[0]).trim() && String(v[2]).trim(); })
    .map(function (v) {
      return {
        from: String(v[0]).trim(),
        rule: String(v[1]).trim().toLowerCase() === 'different' ? 'different' : 'same',
        to: String(v[2]).trim(),
        by: String(v[3] || ''),
        on: toMs_(v[4])
      };
    });
}

function applyNameRules_(rows, rules) {
  var same = {}, preferred = {};
  rules.forEach(function (r) {
    if (r.rule !== 'same') return;
    same[nameKey_(r.from)] = r.to;
    preferred[nameKey_(r.to)] = r.to;
  });

  var spellings = {}; // key -> { spelling: count }
  rows.forEach(function (r) {
    r.reportedAs = r.student;
    var name = r.student, hops = 0;
    while (same[nameKey_(name)] && nameKey_(same[nameKey_(name)]) !== nameKey_(name) && hops++ < 5) {
      name = same[nameKey_(name)];
    }
    var k = nameKey_(name);
    r.student = name;
    r.studentKey = k;
    if (!spellings[k]) spellings[k] = {};
    spellings[k][name] = (spellings[k][name] || 0) + 1;
  });

  // one display spelling per student: the confirmed name, else the most used
  var display = {};
  Object.keys(spellings).forEach(function (k) {
    if (preferred[k]) { display[k] = preferred[k]; return; }
    display[k] = Object.keys(spellings[k]).sort(function (a, b) {
      return spellings[k][b] - spellings[k][a] || properCase_(b) - properCase_(a) || a.localeCompare(b);
    })[0];
  });
  rows.forEach(function (r) { r.student = display[r.studentKey] || r.student; });
}

function properCase_(name) {
  return String(name).split(' ').every(function (w) { return w.charAt(0) !== w.charAt(0).toLowerCase(); }) ? 1 : 0;
}
  function getActivity() {
  var sheet = getSpreadsheet_().getSheetByName(ACTIVITY_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, ACTIVITY_HEADERS.length).getValues();
  var out = [];
  values.forEach(function (v) {
    if (!v[A.id] || v[A.deleted]) return;
    out.push({
      id: String(v[A.id]),
      key: String(v[A.key]),
      student: String(v[A.student]),
      kind: String(v[A.kind]),
      action: String(v[A.action] || ''),
      at: toMs_(v[A.at]) || toMs_(v[A.created]),
      author: String(v[A.author]),
      text: String(v[A.text] || ''),
      created: toMs_(v[A.created]),
      updated: toMs_(v[A.updated])
    });
  });
  out.sort(function (a, b) { return a.at - b.at || a.created - b.created; });
  return out;
}
  function toMs_(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return v.getTime();
  return 0;
}

/* ------------------------------------------------------------- helpers */

function normaliseCard_(v) {
  var s = String(v || '').toLowerCase();
  if (s.indexOf('red') > -1) return 'Red';
  if (s.indexOf('orange') > -1) return 'Orange';
  if (s.indexOf('yellow') > -1) return 'Yellow';
  return 'None';
}

function splitList_(v) {
  if (v == null || v === '') return [];
  var s = String(v), out = [], depth = 0, cur = '';
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function toDate_(v, fallback) {
  if (v instanceof Date && !isNaN(v.getTime())) {
    // 30 Dec 1899 is the spreadsheet epoch — that's a time, not a date.
    return v.getFullYear() < 1980 ? fallback : v;
  }
  var s = String(v || '').trim();
  if (!s) return fallback;
  // keep the clock part too, so a text timestamp matches the same timestamp
  // stored as a real date on another tab (they're part of the de-dup key)
  var m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    var y = parseInt(m[3], 10);
    if (y < 100) y += 2000;
    return new Date(y, parseInt(m[2], 10) - 1, parseInt(m[1], 10),
                    parseInt(m[4] || 0, 10), parseInt(m[5] || 0, 10), parseInt(m[6] || 0, 10));
  }
  var d = new Date(s);
  return isNaN(d.getTime()) ? fallback : d;
}

function formatTime_(v, hour) {
  if (v instanceof Date && !isNaN(v.getTime())) {
    return pad2_(v.getHours()) + ':' + pad2_(v.getMinutes());
  }
  if (hour != null) {
    var h = Math.floor(hour);
    return pad2_(h) + ':' + pad2_(Math.round((hour - h) * 60));
  }
  return String(v || '').trim();
}

function pad2_(n) { return n < 10 ? '0' + n : '' + n; }

function toHour_(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return v.getHours() + v.getMinutes() / 60;
  var s = String(v || '').toLowerCase().trim();
  var m = s.match(/(\d{1,2})[:.](\d{2})\s*(am|pm)?/);
  if (!m) return null;
  var h = parseInt(m[1], 10), mi = parseInt(m[2], 10), ap = m[3];
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  return h + mi / 60;
}

  var map = {};      // key -> best row
  var order = [];    // insertion order of keys

  ss.getSheets().forEach(function (sheet) {
    var tab = readTab_(sheet);
    if (!tab) return;
    var name = tab.name, tabPhase = tab.phase;

    for (var r = tab.headerIndex + 1; r < tab.values.length; r++) {
      var row = buildRow_(tab.values[r], tab.cols, name, tabPhase);
      if (!row) continue;
      if (!tabPhase) row.phase = phaseFromGrade_(row.grade);

      var existing = map[row.key];
      if (!existing) {
        map[row.key] = row;
        order.push(row.key);
      } else if (existing.phase === 'Unrouted' && row.phase !== 'Unrouted') {
        // the routed copy wins — it carries the real phase
        map[row.key] = row;
      }
    }
  });

  var rows = order.map(function (k) { return map[k]; });
  applyNameRules_(rows,readNameRules_());
  const entries=getActivity();
  const activity=new Map();
  entries.forEach(e=>{
    if(!activity.has(e.key)) activity.set(e.key,[]);
    activity.get(e.key).push(e);
  });
  rows.forEach(r=>{r.activity=activity.get(r.key)||[];});
  return rows;
}

function behaviourAction(user,p){
  if(!isReportRole(user.role)) return {ok:false,error:'Access denied'};
  if(user.id!=='__admin__' && !loadUsers().some(u=>u.id===user.id && u.active && u.role===user.role))
    return {ok:false,error:'Account changed. Sign in again.'};
  const sourceId = norm(PropertiesService.getScriptProperties().getProperty('BEHAVIOUR_SPREADSHEET_ID'))
    || DEFAULT_BEHAVIOUR_SPREADSHEET_ID;
  const source=SpreadsheetApp.openById(sourceId);
  if(source.getId()===SpreadsheetApp.getActiveSpreadsheet().getId())
    return {ok:false,error:'Select the separate behaviour workbook.'};
  const rows=readBehaviourSource_(source);
  return withLock(function(){
    // Only confirmed links and review decisions live in the safeguarding workbook.
    const sh=getOrCreateSheet('behaviour_events',['studentIdJSON','eventJSON']);
    const history=new Map();
    sh.getDataRange().getValues().slice(1).forEach(row=>{
      if(!row[1]) return;
      const event=JSON.parse(row[1]);
      event.studentId=JSON.parse(row[0]);
      if(!history.has(event.key)) history.set(event.key,[]);
      history.get(event.key).push(event);
    });
    if(p.action==='reviewBehaviour'){
      const incident=rows.find(r=>r.key===p.key);
      const studentId=norm(p.studentId), note=norm(p.note);
      const decisions=history.get(p.key)||[], last=decisions[decisions.length-1];
      if(!incident || (last ? last.id : '')!==norm(p.previous))
        return {ok:false,error:'Record changed. Refresh and retry.'};
      if(!['Linked','Monitoring','Closed','Unlinked'].includes(p.status) ||
         (p.status!=='Linked' && !note) || note.length>2000)
        return {ok:false,error:'Enter a decision of up to 2000 characters.'};
      if(p.status==='Linked'){
        if((last && last.studentId) || !studentId ||
           (!Object.prototype.hasOwnProperty.call(loadStudentMetaMap(),studentId) &&
            !getCases(user).data.some(c=>c.studentId===studentId)))
          return {ok:false,error:'Choose an existing student for an unlinked incident.'};
      }else if(!last || !last.studentId || last.studentId!==studentId){
        return {ok:false,error:'Confirm the student link first.'};
      }
      const event={id:Utilities.getUuid(),key:p.key,status:p.status,note,by:user.firstName+' '+user.lastName,userId:user.id,time:nowIso()};
      const id=p.status==='Unlinked'?'':studentId;
      sh.appendRow([JSON.stringify(id),JSON.stringify(event)]);
      decisions.push(Object.assign(event,{studentId:id}));
      history.set(p.key,decisions);
      bumpDataVersion();
    }
    const send=new Map();
    getSendCasesFresh().data.forEach(c=>{ if(c.studentId) send.set(c.studentId,c.status); });
    rows.forEach(r=>{
      const all=history.get(r.key)||[], last=all[all.length-1];
      r.previous=last?last.id:'';
      r.studentId=last?last.studentId:'';
      r.sendStatus=send.get(r.studentId)||'';
      r.status=r.studentId?last.status:'Unlinked';
      r.reviews=all.slice(all.map(e=>e.status).lastIndexOf('Linked')).filter(e=>e.studentId && e.studentId===r.studentId);
    });
    return {ok:true,data:rows,generatedAt:nowIso()};
  });
}

// ── Incident and accident reports ────────────────────────────────────────
const INCIDENT_SHEET = 'incident_reports';
const INCIDENT_FIELDS = {
  occurredAt: ['Date and time', 16, true],
  location: ['Location', 200, true],
  people: ['People involved', 500, true],
  type: ['Report type', 20, true],
  description: ['What happened', 5000, true],
  injury: ['Injury details', 2000, false],
  firstAid: ['First aid', 2000, false],
  actionTaken: ['Immediate action', 2000, false],
  witnesses: ['Witnesses', 500, false],
  parentNotified: ['Parent or carer notified', 20, false],
  reporter: ['Your name', 200, true]
};
const INCIDENT_HEADERS = ['id', 'submittedAt'].concat(Object.keys(INCIDENT_FIELDS), ['bodyMap']);

function publicSubmitIncident(payload){
  const p = payload || {};
  if(typeof p.id !== 'string' || !/^[a-f0-9]{32}$/.test(p.id)){
    return { ok:false, error:'Invalid report reference. Reopen the form and try again.' };
  }
  const values = {};
  for(const key of Object.keys(INCIDENT_FIELDS)){
    const [label, limit, required] = INCIDENT_FIELDS[key];
    const value = typeof p[key] === 'string' ? p[key].trim() : '';
    if(required && !value) return { ok:false, error:label + ' is required.' };
    if(value.length > limit) return { ok:false, error:label + ' must be at most ' + limit + ' characters.' };
    values[key] = value;
  }

  const occurred = new Date(values.occurredAt + ':00Z');
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(values.occurredAt) ||
     !Number.isFinite(occurred.getTime()) || occurred.toISOString().slice(0,16) !== values.occurredAt){
    return { ok:false, error:'Enter a valid incident date and time.' };
  }
  if(!['Incident', 'Accident', 'Near miss'].includes(values.type) ||
     !['', 'Yes', 'No', 'Not applicable'].includes(values.parentNotified)){
    return { ok:false, error:'Select a valid report type and parent notification status.' };
  }

  if(!Array.isArray(p.bodyMap) || p.bodyMap.length > 20){
    return { ok:false, error:'Add up to 20 injury markers.' };
  }
  const marks = [];
  for(const mark of p.bodyMap){
    if(!mark || !Number.isFinite(mark.x) || !Number.isFinite(mark.y) ||
       mark.x < 0 || mark.x > 100 || mark.y < 0 || mark.y > 100 ||
       typeof mark.note !== 'string' || mark.note.length > 200){
      return { ok:false, error:'An injury marker is invalid or its note exceeds 200 characters.' };
    }
    marks.push({ x:mark.x, y:mark.y, note:mark.note.trim() });
  }

  return withLock(function(){
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const existing = ss.getSheetByName(INCIDENT_SHEET);
    const count = existing ? existing.getLastRow() - 1 : 0;
    if(count > 0 && existing.getRange(2,1,count,1).createTextFinder(p.id).matchEntireCell(true).findNext()){
      return { ok:true };
    }
    if(!checkGlobalRateLimit('public_incident_count', 20, 300)){
      return { ok:false, error:'Too many reports submitted recently. Please wait a few minutes and retry.' };
    }
    const sh = getOrCreateSheet(INCIDENT_SHEET, INCIDENT_HEADERS);
    // Explicit text format preserves local occurrence times and names. The
    // apostrophe escapes formula-like values passed to setValues.
    const fields = Object.keys(INCIDENT_FIELDS).map(key => /^[=+\-@]/.test(values[key]) ? "'" + values[key] : values[key]);
    const row = [p.id, new Date().toISOString()].concat(fields, [JSON.stringify(marks)]);
    sh.getRange(sh.getLastRow()+1,1,1,row.length).setNumberFormat('@').setValues([row]);
    SpreadsheetApp.flush();
    return { ok:true };
  });
}

function listIncidentReports(user){
  // Read the current roster so demoting a user to SENDCO or disabling their
  // account takes effect immediately, even when their session predates it.
  const currentUser = user.id === '__admin__' ? user : loadUsers().find(u => u.id === user.id && u.active);
  if(!currentUser || currentUser.role === 'SENDCO' || !VALID_ROLES.includes(currentUser.role)){
    return { ok:false, error:'You do not have permission to view incident and accident reports.' };
  }
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INCIDENT_SHEET);
  const count = sh ? sh.getLastRow()-1 : 0;
  if(count <= 0) return { ok:true, data:[] };

  const rows = sh.getRange(2,1,count,INCIDENT_HEADERS.length).getDisplayValues();
  const data = rows.filter(row => row[0]).reverse().map(row => {
    const report = {};
    INCIDENT_HEADERS.forEach((key, index) => {
      report[key] = key === 'bodyMap' ? parseJsonCell(row[index], []) : row[index];
    });
    return report;
  });
  return { ok:true, data:data };
}

function doPost(e){
  try{
    const p = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const action = norm(p.action);
    if(!action) return jsonOut({ ok:false, error:'Missing action' });

    if(action === 'login') return jsonOut(rateLimited(p.code, function(){ return loginByCode(p.code); }));
    if(action === 'publicSyncCase') return jsonOut(publicSubmitConcern(p.payload));
    if(action === 'publicSubmitIncident') return jsonOut(publicSubmitIncident(p.payload));

    const session = requireSession(p.token);
    if(!session.ok) return jsonOut(session);
    const user = session.user;

    switch(action){
      case 'getBehaviour':
      case 'reviewBehaviour': return jsonOut(behaviourAction(user,p));
      case 'logout': return jsonOut(logoutAction(p.token));
      case 'changeOwnCode': return jsonOut(changeOwnCode(user, p.currentCode, p.newCode));
      case 'updateOwnProfile': return jsonOut(updateOwnProfile(user, p.firstName, p.lastName));
      case 'getVersion': return jsonOut({ ok:true, version:getDataVersion() });
      case 'getCases': return jsonOut(getCases(user, p.compact === true));
      case 'listIncidentReports': return jsonOut(listIncidentReports(user));
      case 'syncCase': return jsonOut(upsertCaseRecord(p.payload));
      case 'updateStatus': return jsonOut(updateCaseStatus(p.rowId, p.caseId, p.status));
      case 'setCaseRestriction': return jsonOut(setCaseRestrictionAction(user, p.caseId, p.rowId, p.restricted, p.restrictedTo));
      case 'deleteCase': return jsonOut(deleteCaseAction(p.caseId, p.rowId));
      case 'uploadMeetingAttachment': return jsonOut(uploadMeetingAttachment(user, p.fileName, p.mimeType, p.data));
      case 'notifyAssignee': return jsonOut(notifyAssignee(p.assignee, p.caseId, p.studentName, p.category, p.notifier));
      case 'notifyActionOwner': return jsonOut(notifyActionOwner(p.owner, p.caseId, p.studentName, p.actionText, p.notifier));
      case 'getSendReport': return jsonOut(getSendReport(user, p.period));
      case 'saveSendReport': return jsonOut(saveSendReport(user, p.period, p.month, p.payload));
      case 'getSendCases': return jsonOut(getSendCases(user));
      case 'saveSendCase': return jsonOut(saveSendCase(user, p.payload));
      case 'deleteSendCase': return jsonOut(deleteSendCase(user, p.id));
      case 'listUsers': return jsonOut(listUsers(user));
      case 'saveUser': return jsonOut(saveUserAction(user, p.id, p.firstName, p.lastName, p.role, p.email));
      case 'regenUserCode': return jsonOut(regenUserCode(user, p.id));
      case 'toggleUser': return jsonOut(toggleUser(user, p.id));
      case 'deleteUser': return jsonOut(deleteUser(user, p.id));
      case 'listStudentMeta': return jsonOut(listStudentMeta());
      case 'saveStudentMeta': return jsonOut(saveStudentMetaAction(user, p.studentId, p.familyId, p.notes));
      case 'importStudents': return jsonOut(importStudentsAction(user, p.students));
      case 'mergeStudents': return jsonOut(mergeStudentsAction(user, p.keepId, p.mergeId, p.keepName));
      case 'getRoleLabels': return jsonOut(getRoleLabels());
      case 'saveRoleLabels': return jsonOut(saveRoleLabelsAction(user, p.labels));
      case 'listFamilies': return jsonOut(listFamilies());
      case 'saveFamily': return jsonOut(saveFamilyAction(user, p.payload));
      case 'deleteFamily': return jsonOut(deleteFamilyAction(user, p.familyId));
      default: return jsonOut({ ok:false, error:'Unknown action' });
    }
  }catch(err){
    return jsonOut({ ok:false, error:String(err) });
  }
}
