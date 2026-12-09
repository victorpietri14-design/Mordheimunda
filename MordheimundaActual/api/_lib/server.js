import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit,{ipKeyGenerator} from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { APP_BUILD as SERVER_BUILD } from './build.js';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const publicDir=path.resolve(__dirname,'../../');
const app=express();
const isProd=config.nodeEnv==='production';
// Local-dev convenience: on your own machine (never on Vercel — VERCEL is
// always set to '1' there, in prod AND in preview deployments — and never
// when NODE_ENV=production), every logged-in account is treated as admin.
// This never reaches the live site: both guards would have to be false at
// once, which only happens running `npm start`/`node api/_lib/server.js`
// directly on a machine with no VERCEL env var set.
const localDevAdmin=!isProd && process.env.VERCEL!=='1';
const pool=config.databaseUrl?new Pool({connectionString:config.databaseUrl,ssl:config.databaseSsl?{rejectUnauthorized:false}:undefined,max:10,idleTimeoutMillis:30000}):null;

// Self-healing schema: db/schema.sql is the source of truth, but historically
// it had to be re-run by hand against the live database whenever a new table
// was added (e.g. rule_overrides), and forgetting that step is exactly what
// produced 500s like "relation rule_overrides does not exist" when an admin
// tried to edit a rule. schema.sql is fully idempotent (CREATE TABLE IF NOT
// EXISTS / additive ALTERs only), so it's safe to replay it on every boot —
// this keeps the live database in sync automatically, with no manual step,
// and prevents this whole class of bug for any future table/column too.
// V-SCHEMAONCE: replaying it on EVERY cold boot took table locks (ALTER
// TABLE locks even when there is nothing to add) — several instances
// starting together (after a deploy, or many players waking the site at
// once) blocked each other: deadlocks, slow first requests, and the
// database kept awake for nothing. Now the file's fingerprint is kept in
// site_settings: a boot whose schema.sql is unchanged only reads it; a
// changed one replays it once, behind a lock so only one instance does.
async function ensureSchema(){
  if(!pool)return;
  let client=null;
  try{
    const schemaPath=path.join(publicDir,'server','db','schema.sql');
    const sql=fs.readFileSync(schemaPath,'utf8');
    const hash=crypto.createHash('sha256').update(sql).digest('hex');
    // (checks the table first: a failed query would abort the transaction)
    const done=async q=>{const t=await q.query("SELECT to_regclass('public.site_settings') AS t");if(!t.rows[0]?.t)return false;const r=await q.query("SELECT value->>'hash' AS h FROM site_settings WHERE key='schemaHash'");return r.rows[0]?.h===hash};
    if(await done(pool)){console.log('Database schema is up to date.');return}
    client=await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(73010001)');
    if(!(await done(client))){
      await client.query(sql);
      await client.query("INSERT INTO site_settings(key,value,updated_at) VALUES('schemaHash',jsonb_build_object('hash',$1::text),NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[hash]);
    }
    await client.query('COMMIT');
    console.log('Database schema is up to date.');
  }catch(e){
    try{await client?.query('ROLLBACK')}catch(err){}
    console.error('Schema sync failed (continuing — existing tables are unaffected):',e.message);
  }finally{client?.release()}
}
await ensureSchema();
const cookie={httpOnly:true,secure:isProd,sameSite:'lax',path:'/'};
const hash=t=>crypto.createHash('sha256').update(t).digest('hex');
const token=()=>crypto.randomBytes(32).toString('base64url');
const pub=u=>({id:u.id,username:u.username,email:u.email||null,emailVerified:!!u.email_verified_at,isAdmin:localDevAdmin||!!u.is_admin});
const safeCompare=async(password,hashValue)=>bcrypt.compare(password,hashValue);
const clientIp=req=>String(req.ip||'').replace(/^::ffff:/,'').slice(0,64);
// V154: every login path mints its session here so the device metadata
// (User-Agent, IP, last activity) shown in Account → Connected devices is
// always recorded. Returns the raw token to set as the cookie.
async function createSession(db,user,req){
  const t=token();
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,token_version,user_agent,ip,last_seen_at) VALUES($1,$2,$3,NOW()+($4::int*INTERVAL '1 day'),$5,$6,$7,NOW())",[crypto.randomUUID(),user.id,hash(t),config.sessionDays,user.token_version||0,String(req.get('user-agent')||'').slice(0,512)||null,clientIp(req)||null]);
  return t;
}
function describeUserAgent(ua){
  ua=String(ua||'');
  const os=/iPhone|iPad|iPod/.test(ua)?'iOS':/Android/.test(ua)?'Android':/Windows/.test(ua)?'Windows':/Mac OS X/.test(ua)?'macOS':/CrOS/.test(ua)?'ChromeOS':/Linux/.test(ua)?'Linux':null;
  const browser=/Edg\//.test(ua)?'Edge':/OPR\/|Opera/.test(ua)?'Opera':/Firefox\//.test(ua)?'Firefox':/SamsungBrowser/.test(ua)?'Samsung Internet':/Chrome\/|CriOS/.test(ua)?'Chrome':/Safari\//.test(ua)?'Safari':null;
  return {browser,os,mobile:/Mobi|iPhone|iPod|Android/.test(ua)};
}
const isBootstrapAdminEmail=email=>!!email&&config.adminEmails.includes(String(email).toLowerCase());
const slugify=s=>String(s||'').toLowerCase().trim().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,60);

app.disable('x-powered-by');
app.set('trust proxy',config.trustProxy);
app.use(helmet({contentSecurityPolicy:false,referrerPolicy:{policy:'no-referrer'}}));
app.use(cors({origin:config.clientOrigin,credentials:true}));
app.use(cookieParser());
app.use(express.json({limit:'6mb'}));
app.use((req,res,next)=>{res.setHeader('Cache-Control','no-store');next()});
// V-ADMINLOG: every successful admin write is written to admin_log. For the
// writes that replace one well-known value (a site setting, or one row keyed
// by the URL), the value BEFORE the change is kept so it can be restored.
const ADMIN_LOG_SNAP=[
 [/^\/api\/admin\/help-texts$/,{setting:'helpTexts'}],[/^\/api\/admin\/race-looks$/,{setting:'raceLooks'}],[/^\/api\/admin\/price-rules$/,{setting:'equipmentPriceRules'}],
 [/^\/api\/admin\/warband-size-limits$/,{setting:'warbandSizeLimits'}],[/^\/api\/admin\/warband-hire-rules$/,{setting:'warbandHireRules'}],[/^\/api\/admin\/game-options$/,{setting:'gameOptions'}],[/^\/api\/admin\/quests$/,{setting:'questLibrary'}],
 [/^\/api\/admin\/trophies$/,{setting:'trophyLibrary'}],[/^\/api\/admin\/mutations$/,{setting:'mutationLibrary'}],[/^\/api\/admin\/translate-exclusions$/,{setting:'translateExclusions'}],[/^\/api\/admin\/translate-glossary$/,{setting:'translateGlossary'}],[/^\/api\/admin\/home\/event$/,{setting:'activeEvent'}],
 [/^\/api\/admin\/rules\/overrides\/([^/]+)\/(\d+)$/,{table:'rule_overrides',cols:['section_id','page']}],
 [/^\/api\/admin\/catalog\/overrides\/([^/]+)$/,{table:'catalog_overrides',cols:['faction_id']}],
 [/^\/api\/admin\/catalog\/weapon-overrides\/([^/]+)$/,{table:'weapon_overrides',cols:['weapon_name']}],
 [/^\/api\/admin\/catalog\/race-tags\/([^/]+)$/,{table:'faction_race_tags',cols:['faction_id']}],
 [/^\/api\/admin\/catalog\/race-maximums\/([^/]+)$/,{table:'race_stat_maximums',cols:['race']}],
 [/^\/api\/admin\/catalog\/domain-overrides\/([^/]+)$/,{table:'magic_domain_overrides',cols:['domain_key']}],
 [/^\/api\/admin\/catalog\/spell-weapon-profiles\/([^/]+)$/,{table:'spell_weapon_profile_overrides',cols:['entry_id']}]];
function adminLogTarget(p,body){if(p==='/api/admin/rules/overrides'&&body&&body.sectionId&&Number.isFinite(Number(body.page)))return {table:'rule_overrides',key:{section_id:String(body.sectionId),page:Number(body.page)}};for(const [re,spec] of ADMIN_LOG_SNAP){const m=re.exec(p);if(!m)continue;if(spec.setting)return {setting:spec.setting};const key={};spec.cols.forEach((c,i)=>{let v=decodeURIComponent(m[i+1]);if(c==='page')v=Number(v);key[c]=v});return {table:spec.table,key}}return null}
async function adminLogRead(t){if(t.setting){const q=await pool.query('SELECT value FROM site_settings WHERE key=$1',[t.setting]);return q.rows[0]?q.rows[0].value:null}
  const cols=Object.keys(t.key);const q=await pool.query(`SELECT * FROM ${t.table} WHERE ${cols.map((c,i)=>`${c}=$${i+1}`).join(' AND ')}`,cols.map(c=>t.key[c]));const r=q.rows[0];if(!r)return null;const o={...r};delete o.updated_by;delete o.updated_at;return o}
function adminLogInsert(user,method,path,t,before,ok){return pool.query('INSERT INTO admin_log(user_id,username,method,path,target,before,restorable) VALUES($1,$2,$3,$4,$5,$6,$7)',[user.user_id,user.username||null,method,String(path).slice(0,300),t?JSON.stringify(t):null,ok?JSON.stringify(before):null,!!ok])}
app.use('/api/admin',(req,res,next)=>{
  if(!pool||!['PUT','POST','DELETE','PATCH'].includes(req.method)||/^\/log\//.test(req.path))return next();
  const full='/api/admin'+req.path;const t=adminLogTarget(full,req.body);
  const go=before=>{res.on('finish',()=>{if(res.statusCode>=300||!req.user?.is_admin)return;let ok=!!t&&before!==undefined;try{if(ok&&Buffer.byteLength(JSON.stringify(before))>2*1024*1024)ok=false}catch(e){ok=false}
    adminLogInsert(req.user,req.method,full,t,before,ok).then(()=>{if(Math.random()<.05)pool.query('DELETE FROM admin_log WHERE id NOT IN (SELECT id FROM admin_log ORDER BY id DESC LIMIT 3000)').catch(()=>{})}).catch(()=>{})});next()};
  if(!t)return go(undefined);
  adminLogRead(t).then(go,()=>go(undefined));
});
// V-PUBLICCACHE: shared content every visitor downloads when opening the site
// (official warbands, scenarios, maps, rules edits, catalog changes, home
// news…) is the same for everyone, so Vercel's CDN may keep it for a minute:
// repeat visits no longer run the server or count against its transfer
// quota. Admins always get the live version (their requests carry a unique
// ?_t=, which the CDN never has in cache). Only successful answers are kept.
const PUBLIC_CACHED_GETS=new Set(['/api/catalog/race-looks','/api/catalog/help-texts','/api/catalog/price-rules','/api/catalog/warband-size-limits','/api/catalog/warband-hire-rules','/api/warbands/official','/api/scenarios','/api/quests','/api/trophies','/api/mutations','/api/home','/api/deployment-maps','/api/rules/overrides','/api/rules/nav-groups','/api/catalog/overrides','/api/catalog/weapon-overrides','/api/catalog/race-tags','/api/catalog/race-maximums','/api/catalog/faction-categories','/api/catalog/domain-overrides','/api/catalog/spell-weapon-profiles']);
app.use((req,res,next)=>{
  if(req.method!=='GET'||!PUBLIC_CACHED_GETS.has(req.path)||req.query._t!==undefined)return next();
  const json=res.json.bind(res);res.json=body=>{if(res.statusCode===200)res.setHeader('Cache-Control','public, max-age=0, s-maxage=600, stale-while-revalidate=86400');return json(body)};
  next();
});
// V-TRAFFICCAP: every API call is counted (calls, bytes in, bytes out) per
// day, per account (or visitor) and per route. Heavy routes — whole-account
// loads/saves, admin support, pictures, translation, shared warbands — are
// refused once an account has moved TRAFFIC_ACCOUNT_DAILY_MB today (x2.5 for
// an admin), or the whole site TRAFFIC_SITE_DAILY_MB (admins included: it is
// the absolute ceiling, sized to stay inside the FREE monthly allowances of
// Vercel Hobby and Neon even if a bug ran all month), and while an admin has
// paused sync. The
// device then keeps working on its own copy and sends it later: the worst
// case is a delayed save, never an exhausted allowance or a surprise bill.
const MB=1024*1024;
const trafficPending=new Map();let trafficFlushTimer=null;
const routeKey=req=>req.method+' '+(req.baseUrl+req.path).replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi,':id').replace(/\/\d+(?=\/|$)/g,'/:n').slice(0,120);
const trafficWho=req=>req.user?.user_id?String(req.user.user_id):'ip:'+String(req.ip||'?');
// Public routes (rules, catalog, pictures, translations…) don't check the
// login, so a signed-in player's reads there would land under their IP.
// When the request carries a session cookie, look its account up once
// (cached 10 min) so each player's whole usage shows under their account.
const trafficSessionWho=new Map();
async function trafficWhoFull(req){
  if(req.user?.user_id)return String(req.user.user_id);
  const raw=req.cookies?.mordheimunda_session;if(!raw||!pool)return trafficWho(req);
  const h=hash(raw),c=trafficSessionWho.get(h);
  if(c&&Date.now()-c.at<600000)return c.who||trafficWho(req);
  let who=null;
  try{const q=await pool.query('SELECT user_id FROM sessions WHERE token_hash=$1 AND expires_at>NOW()',[h]);who=q.rows[0]?String(q.rows[0].user_id):null}catch(e){}
  if(trafficSessionWho.size>2000)trafficSessionWho.clear();
  trafficSessionWho.set(h,{who,at:Date.now()});
  return who||trafficWho(req);
}
async function flushTraffic(){
  clearTimeout(trafficFlushTimer);trafficFlushTimer=null;if(!pool||!trafficPending.size)return;
  const rows=[...trafficPending.entries()];trafficPending.clear();
  for(const [k,v] of rows){const [who,route]=k.split('\u0000');
    await pool.query('INSERT INTO traffic_usage(day,who,route,calls,bytes_in,bytes_out) VALUES(CURRENT_DATE,$1,$2,$3,$4,$5) ON CONFLICT(day,who,route) DO UPDATE SET calls=traffic_usage.calls+EXCLUDED.calls,bytes_in=traffic_usage.bytes_in+EXCLUDED.bytes_in,bytes_out=traffic_usage.bytes_out+EXCLUDED.bytes_out',[who,route,v.calls,v.bin,v.bout]).catch(()=>{})}
}
app.use('/api/',(req,res,next)=>{
  if(!pool)return next();
  let out=0;const w=res.write.bind(res),e=res.end.bind(res);
  res.write=(c,...a)=>{if(c)out+=Buffer.isBuffer(c)?c.length:Buffer.byteLength(String(c));return w(c,...a)};
  res.end=(c,...a)=>{if(c&&typeof c!=='function')out+=Buffer.isBuffer(c)?c.length:Buffer.byteLength(String(c));return e(c,...a)};
  res.on('finish',async()=>{
    const who=await trafficWhoFull(req);
    // V-ANONMEM: a visitor without an account (very often a crawler) is
    // only counted in memory — enough for the per-visitor limit — and never
    // written to the database, so it no longer wakes it up.
    if(String(who).startsWith('ip:')){bumpTrafficCache(who,Number(req.headers['content-length']||0)+out);return}
    const k=who+'\u0000'+routeKey(req);const v=trafficPending.get(k)||{calls:0,bin:0,bout:0};
    v.calls++;v.bin+=Number(req.headers['content-length']||0)||0;v.bout+=out;trafficPending.set(k,v);
    const n=v.bin+v.bout;bumpTrafficCache(who,Number(req.headers['content-length']||0)+out);
    if(n>256*1024||trafficPending.size>40)flushTraffic();else if(!trafficFlushTimer)trafficFlushTimer=setTimeout(flushTraffic,15000);
  });
  next();
});
// Today's totals, refreshed from the database at most every 20 s and bumped
// locally in between, so a check never costs a query per request.
let trafficCache={at:0,day:'',site:0,who:new Map(),paused:false,pausedReason:''};
function bumpTrafficCache(who,n){if(!n)return;trafficCache.site+=n;trafficCache.who.set(who,(trafficCache.who.get(who)||0)+n)}
async function trafficTotals(){
  const day=new Date().toISOString().slice(0,10);
  if(Date.now()-trafficCache.at<20000&&trafficCache.day===day)return trafficCache;
  await flushTraffic();
  const t=await pool.query('SELECT who,SUM(bytes_in+bytes_out)::bigint AS n FROM traffic_usage WHERE day=CURRENT_DATE GROUP BY who');
  const p=await pool.query("SELECT value FROM site_settings WHERE key='syncPaused'");
  const who=new Map(t.rows.map(r=>[r.who,Number(r.n)]));
  trafficCache={at:Date.now(),day,site:[...who.values()].reduce((a,b)=>a+b,0),who,paused:!!p.rows[0]?.value?.on,pausedReason:String(p.rows[0]?.value?.reason||'')};
  return trafficCache;
}
async function trafficGuard(req,res,next){
  try{
    const t=await trafficTotals();const admin=!!req.user?.is_admin;
    if(t.paused&&!admin)return res.status(503).json({error:'SYNC_PAUSED',reason:t.pausedReason||'admin'});
    if(t.site>=config.trafficSiteDailyMb*MB)return res.status(503).json({error:'SYNC_PAUSED',reason:'site-limit'});
    if((t.who.get(trafficWho(req))||0)>=config.trafficAccountDailyMb*MB*(admin?2.5:1))return res.status(429).json({error:'TRAFFIC_LIMIT_ACCOUNT'});
  }catch(e){console.error('traffic guard',e)}
  next();
}
// V-POLLQUOTA: overall cap per visitor on every API route, so one stuck tab
// or runaway loop can never burn through the host's monthly free quota.
app.use('/api/',rateLimit({windowMs:10*60*1000,max:600,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}}));
// V-SYNCLOOP: whole-account uploads are the heaviest requests (megabytes
// each with images); a client stuck saving in a loop is cut off quickly.
const dataPutLimiter=rateLimit({windowMs:10*60*1000,max:120,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}});
// V-BUILDGUARD: two devices running different versions of the site can
// "correct" the same account in opposite ways and send it back and forth
// (what used up the Vercel quota on Oct 16). A save from a version older
// than this server's, or older than the version that saved the same account
// in the last 10 minutes, is refused with APP_OUTDATED; the device updates
// itself and sends its edit again. Clients too old to say their version are
// let through (they update themselves within a minute anyway).
const BUILD_RE=/^\d+(?:\.\d+)*$/;
const cmpBuild=(a,b)=>{const x=String(a).split('.').map(Number),y=String(b).split('.').map(Number);for(let i=0;i<Math.max(x.length,y.length);i++){const d=(x[i]||0)-(y[i]||0);if(d)return d<0?-1:1}return 0};
async function buildGuard(req,res,userId){
  const cb=String(req.get('x-app-build')||'');if(!BUILD_RE.test(cb))return true;
  if(BUILD_RE.test(SERVER_BUILD)&&cmpBuild(cb,SERVER_BUILD)<0){res.status(409).json({error:'APP_OUTDATED',build:SERVER_BUILD});return false}
  const q=await pool.query("SELECT last_build,(last_build_at>NOW()-INTERVAL '10 minutes') AS recent FROM user_data WHERE user_id=$1",[userId]);
  const r=q.rows[0];if(r?.recent&&BUILD_RE.test(r.last_build||'')&&cmpBuild(cb,r.last_build)<0){res.status(409).json({error:'APP_OUTDATED',build:r.last_build});return false}
  return true;
}
async function noteBuild(req,userId){const cb=String(req.get('x-app-build')||'');if(BUILD_RE.test(cb))await pool.query('UPDATE user_data SET last_build=$1,last_build_at=NOW() WHERE user_id=$2',[cb,userId]).catch(()=>{})}
app.put('/api/account/data',dataPutLimiter);app.put('/api/admin/support/:userId/data',dataPutLimiter);
// Admin content written with a picture inside (scenarios, maps, official
// warbands, campaigns…) is stored with links instead, whatever the route.
app.use('/api/admin/',async(req,res,next)=>{
  if(!pool||!['POST','PUT','PATCH'].includes(req.method)||req.path==='/rule-images'||req.path.startsWith('/media/'))return next();
  let has=false;try{has=!!req.body&&JSON.stringify(req.body).includes('data:image/')}catch(e){}
  if(!has)return next();
  // Only a signed-in admin's pictures are stored (auth answers 401 otherwise).
  auth(req,res,async()=>{
    if(req.user?.is_admin){try{const r=await mediaizeDeep(req.body,req.user.user_id);req.body=r.value}catch(e){console.error('media on write',e)}}
    next();
  });
});
app.use('/api/auth/',rateLimit({windowMs:15*60*1000,max:30,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}}));
app.use('/api/account/',rateLimit({windowMs:60*1000,max:120,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}}));
app.use('/api/admin/',rateLimit({windowMs:60*1000,max:60,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}}));

const requireDb=(req,res,next)=>pool?next():res.status(503).json({error:'DATABASE_NOT_CONFIGURED'});
const requireSameOrigin=(req,res,next)=>{
  if(!isProd)return next();
  const origin=req.get('origin');
  if(origin && origin!==config.clientOrigin)return res.status(403).json({error:'BAD_ORIGIN'});
  next();
};

async function buildTransport(){
  const {default:nodemailer}=await import('nodemailer');
  return nodemailer.createTransport({host:config.smtpHost,port:config.smtpPort,secure:config.smtpSecure,auth:config.smtpUser?{user:config.smtpUser,pass:config.smtpPassword}:undefined,connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000});
}
async function sendMail({to,subject,text,html}){
  if(!config.smtpHost){
    if(isProd){console.error(`[MAIL] SMTP_HOST is not set — cannot send "${subject}" to ${to}`);throw Error('SMTP_NOT_CONFIGURED');}
    console.log(`[DEV EMAIL]\nTo: ${to}\nSubject: ${subject}\n${text}`);return;
  }
  const transporter=await buildTransport();
  try{await transporter.sendMail({from:config.smtpFrom,to,subject,text,...(html?{html}:{})});}
  catch(e){console.error(`[MAIL] send failed to=${to} subject="${subject}" host=${config.smtpHost}:${config.smtpPort} secure=${config.smtpSecure} from=${config.smtpFrom} :: ${e.code||''} ${e.responseCode||''} ${e.message}`);throw e}
}
// Public recovery endpoints must answer {ok:true} whether or not the mail
// went out: a 500 here would both show "Server error" to a legitimate user
// and tell an attacker the address exists (the send only happens for real
// accounts). Failures are logged loudly above for the operator instead.
const sendMailQuietly=opts=>sendMail(opts).then(()=>true,()=>false);

// V152: HTML+text branded body for a password-reset email. Dark Warhammer
// aesthetic to match the rest of the app, plain-text fallback for clients
// that block HTML. English copy per plan; the reset link expires in 15 min.
function passwordResetEmail({username,link}){
  const safe=String(username||'').replace(/[<>&"']/g,c=>({"<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;","'":"&#39;"}[c]));
  const text=`Hail ${username},\n\nA password reset was requested for your Mordheimunda account.\n\nOpen the link below to choose a new password:\n${link}\n\nThis link expires in 15 minutes and can only be used once.\nIf you did not request this, you can safely ignore this email — your password will not change.\n\n— Mordheimunda`;
  return {text,html:brandedEmail({title:'Reset your password',safeUsername:safe,intro:'A password reset was requested for your Mordheimunda account. Click the button below to choose a new password.',cta:'Reset password',link,note:'This link <strong style="color:#c98a5a">expires in 15 minutes</strong> and can only be used once. If you did not request this reset, you can safely ignore this email — your password will not change.'})};
}

// V153: HTML+text body for the "confirm your email" mail sent right after
// signup. Same template as password reset (shared brandedEmail() below);
// only the copy and CTA change.
function verifyEmailEmail({username,link}){
  const safe=String(username||'').replace(/[<>&"']/g,c=>({"<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;","'":"&#39;"}[c]));
  const text=`Hail ${username},\n\nWelcome to Mordheimunda. Confirm your email address so we can send you password-recovery links and important account notices.\n\nOpen the link below to verify your email:\n${link}\n\nThis link expires in 24 hours.\nIf you did not create an account, you can safely ignore this email.\n\n— Mordheimunda`;
  return {text,html:brandedEmail({title:'Confirm your email',safeUsername:safe,intro:'Welcome to Mordheimunda. Confirm your email address so we can send you password-recovery links and important account notices.',cta:'Verify email',link,note:'This link <strong style="color:#c98a5a">expires in 24 hours</strong>. If you did not create an account, you can safely ignore this email.'})};
}

// Shared branded envelope for every transactional email so both flows share
// the same dark-Warhammer look; only the title/intro/cta/note vary.
function brandedEmail({title,safeUsername,intro,cta,link,note}){
  return `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#0b0908;font-family:Georgia,'Times New Roman',serif;color:#d9c9a3">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0908;padding:32px 12px">
 <tr><td align="center">
  <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#141210;border:1px solid #3a2a1a;border-radius:2px">
   <tr><td style="padding:28px 32px 8px 32px;border-bottom:1px solid #3a2a1a">
    <div style="font-family:'Cinzel',Georgia,serif;font-weight:700;font-size:22px;letter-spacing:.14em;color:#c98a5a;text-transform:uppercase">Mordheimunda</div>
    <div style="font-size:11px;letter-spacing:.18em;color:#7a6a4a;text-transform:uppercase;margin-top:4px">M17 Roster Manager</div>
   </td></tr>
   <tr><td style="padding:28px 32px 8px 32px">
    <h1 style="font-family:'Cinzel',Georgia,serif;font-size:20px;letter-spacing:.08em;color:#e8d9b5;margin:0 0 14px 0">${title}</h1>
    <p style="line-height:1.55;color:#c9b990;margin:0 0 14px 0">Hail <strong style="color:#e8d9b5">${safeUsername}</strong>,</p>
    <p style="line-height:1.55;color:#c9b990;margin:0 0 14px 0">${intro}</p>
   </td></tr>
   <tr><td align="center" style="padding:8px 32px 20px 32px">
    <a href="${link}" style="display:inline-block;padding:13px 26px;background:#3a1f10;border:1px solid #c98a5a;color:#f2e4c3;text-decoration:none;font-family:'Cinzel',Georgia,serif;font-size:13px;letter-spacing:.18em;text-transform:uppercase;border-radius:2px">${cta}</a>
   </td></tr>
   <tr><td style="padding:0 32px 24px 32px">
    <p style="line-height:1.55;color:#8a7a5a;font-size:13px;margin:0 0 10px 0">Or paste this link into your browser:</p>
    <p style="word-break:break-all;font-family:'Courier New',monospace;font-size:12px;color:#c98a5a;background:#0b0908;border:1px solid #2a1e14;padding:10px 12px;margin:0">${link}</p>
   </td></tr>
   <tr><td style="padding:0 32px 28px 32px;border-top:1px solid #2a1e14">
    <p style="line-height:1.55;color:#7a6a4a;font-size:12px;margin:16px 0 0 0">${note}</p>
   </td></tr>
   <tr><td style="padding:14px 32px;background:#0b0908;border-top:1px solid #2a1e14">
    <div style="font-size:10px;letter-spacing:.18em;color:#5a4a2f;text-transform:uppercase">Mordheimunda 26 · M17 Edition</div>
   </td></tr>
  </table>
 </td></tr>
</table></body></html>`;
}

// V153: fire off an email-verification token+mail for a freshly-created or
// email-changed account. Best-effort: an SMTP failure here must never
// prevent registration itself, so the caller passes {silent:true} and any
// throw is swallowed and logged (the user still lands on the site logged
// in, and can hit "Resend verification email" from the in-app banner).
async function issueVerificationEmail(user,{silent=false}={}){
  try{
    if(!user?.email)return false;
    await pool.query("UPDATE recovery_tokens SET used_at=NOW() WHERE user_id=$1 AND kind='verify_email' AND used_at IS NULL",[user.id]);
    const t=token();
    await pool.query("INSERT INTO recovery_tokens(id,user_id,token_hash,kind,expires_at) VALUES($1,$2,$3,'verify_email',NOW()+INTERVAL '24 hours')",[crypto.randomUUID(),user.id,hash(t)]);
    const link=`${config.frontendUrl}/verify-email.html?token=${encodeURIComponent(t)}`;
    const {text,html}=verifyEmailEmail({username:user.username,link});
    await sendMail({to:user.email,subject:'Confirm your Mordheimunda email',text,html});
    return true;
  }catch(e){
    if(!silent)throw e;
    console.error('issueVerificationEmail failed (continuing):',e.message);
    return false;
  }
}

async function auth(req,res,next){
  try{
    const raw=req.cookies.mordheimunda_session;
    if(!raw)return res.status(401).json({error:'NOT_AUTHENTICATED'});
    const q=await pool.query(`SELECT s.id AS session_id,s.user_id,s.token_version AS session_token_version,s.last_seen_at,u.username,u.email,u.email_verified_at,u.is_admin,u.token_version AS user_token_version
      FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.expires_at>NOW()`,[hash(raw)]);
    if(!q.rows[0]){res.clearCookie('mordheimunda_session',cookie);return res.status(401).json({error:'NOT_AUTHENTICATED'});}
    // V152: a password reset bumps users.token_version. Any pre-reset session
    // whose snapshotted version no longer matches is treated as expired, on
    // top of the existing DELETE FROM sessions the reset also runs.
    if(q.rows[0].session_token_version!==q.rows[0].user_token_version){
      await pool.query('DELETE FROM sessions WHERE id=$1',[q.rows[0].session_id]).catch(()=>{});
      res.clearCookie('mordheimunda_session',cookie);
      return res.status(401).json({error:'NOT_AUTHENTICATED'});
    }
    req.user=q.rows[0];
    // V154: refresh last_seen_at at most every 5 minutes (fire-and-forget)
    // so the device list stays meaningful without a write on every request.
    const seen=q.rows[0].last_seen_at?new Date(q.rows[0].last_seen_at).getTime():0;
    // V-SLIDINGSESSION: an active player is never logged out — each refresh
    // (at most every 5 minutes) pushes the expiry sessionDays ahead again and
    // renews the cookie; only an unused session expires.
    if(Date.now()-seen>5*60*1000){pool.query("UPDATE sessions SET last_seen_at=NOW(),ip=COALESCE($2,ip),expires_at=GREATEST(expires_at,NOW()+($3::int*INTERVAL '1 day')) WHERE id=$1",[req.user.session_id,clientIp(req)||null,config.sessionDays]).catch(()=>{});
      try{res.cookie('mordheimunda_session',raw,{...cookie,maxAge:config.sessionDays*86400000})}catch(e){}}
    // Bootstrap admin(s) from ADMIN_EMAILS stay admin even if the DB flag was
    // ever reset by hand; this keeps the env var authoritative for them.
    if(!req.user.is_admin && isBootstrapAdminEmail(req.user.email)){
      await pool.query('UPDATE users SET is_admin=true WHERE id=$1',[req.user.user_id]);
      req.user.is_admin=true;
    }
    // See localDevAdmin above: local-only, never true on Vercel/production.
    if(localDevAdmin)req.user.is_admin=true;
    next();
  }catch(e){next(e)}
}
const requireAdmin=(req,res,next)=>req.user?.is_admin?next():res.status(403).json({error:'ADMIN_REQUIRED'});

app.get('/api/health',async(_req,res)=>{
  // V-NOWAKE: monitors and crawlers call this often; checking the database
  // on each call kept it awake day and night. ?db=1 still checks it.
  if(_req.query.db!=='1')return res.json({ok:true,service:'mordheimunda-account-api',database:pool?'not-checked':false,email:!!config.smtpHost,version:config.appVersion});
  // V-HEALTHCAUSE: on failure, say WHY (a short code, never the address or
  // password) so the owner can tell a wrong password from a wrong host.
  let db=false,dbError=null;
  if(pool){try{await pool.query('SELECT 1');db=true}catch(e){const c=String(e?.code||'');dbError=c==='28P01'?'PASSWORD_REJECTED':c==='3D000'?'DATABASE_NOT_FOUND':c==='28000'?'ROLE_REJECTED':c==='ENOTFOUND'||c==='EAI_AGAIN'?'HOST_NOT_FOUND':c==='ECONNREFUSED'?'CONNECTION_REFUSED':/timeout/i.test(String(e?.message||''))||c==='ETIMEDOUT'?'TIMEOUT':/password|SASL|SCRAM/i.test(String(e?.message||''))?'PASSWORD_REJECTED':/ssl|tls|certificate/i.test(String(e?.message||''))?'SSL_ERROR':c?('PG_'+c.replace(/[^A-Z0-9_]/gi,'').slice(0,12)):'UNKNOWN'}}
  res.status(db||!pool?200:503).json({ok:!!(db||!pool),service:'mordheimunda-account-api',database:db,...(dbError?{dbError}:{}),...(!pool?{dbError:'DATABASE_URL_MISSING'}:{}),email:!!config.smtpHost,version:config.appVersion});
});

app.post('/api/auth/register',requireDb,requireSameOrigin,async(req,res,next)=>{
  const username=String(req.body?.username||'').trim();
  const email=String(req.body?.email||'').trim().toLowerCase()||null;
  const password=String(req.body?.password||'');
  if(!/^[A-Za-z0-9_-]{3,24}$/.test(username))return res.status(400).json({error:'INVALID_USERNAME'});
  // Email is required (not just for recovery): it's also how an account gets
  // matched against ADMIN_EMAILS and how an existing admin promotes another
  // account later, so an account with no email can never become admin.
  if(!email||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({error:'INVALID_EMAIL'});
  if(password.length<10||password.length>128)return res.status(400).json({error:'INVALID_PASSWORD'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const ex=await client.query('SELECT 1 FROM users WHERE lower(username)=lower($1) OR ($2::text IS NOT NULL AND lower(email)=lower($2)) LIMIT 1',[username,email]);
    if(ex.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'ACCOUNT_EXISTS'});}
    const id=crypto.randomUUID(),ph=await bcrypt.hash(password,12),isAdmin=isBootstrapAdminEmail(email);
    const q=await client.query('INSERT INTO users(id,username,email,password_hash,is_admin) VALUES($1,$2,$3,$4,$5) RETURNING id,username,email,email_verified_at,is_admin,token_version',[id,username,email,ph,isAdmin]);
    await client.query('INSERT INTO user_data(user_id,schema_version,payload,revision) VALUES($1,4,$2,1)',[id,JSON.stringify({rosters:[],active:null})]);
    await client.query('COMMIT');
    const t=await createSession(client,{id,token_version:q.rows[0].token_version},req);
    res.cookie('mordheimunda_session',t,{...cookie,maxAge:config.sessionDays*86400000});
    // V153: fire-and-forget the verification email; a failure here (bad
    // SMTP, transient network) must never block the signup itself — the
    // user is already logged in, and the in-app banner will offer "Resend
    // verification email" to try again.
    issueVerificationEmail({id,username:q.rows[0].username,email:q.rows[0].email},{silent:true}).catch(()=>{});
    res.status(201).json({user:pub(q.rows[0])});
  }catch(e){try{await client.query('ROLLBACK')}catch{};next(e)}finally{client.release()}
});

app.post('/api/auth/login',requireDb,requireSameOrigin,async(req,res,next)=>{housekeepSoon();
  try{
    const login=String(req.body?.login||'').trim(),password=String(req.body?.password||'');
    const q=await pool.query("SELECT id,username,email,password_hash,email_verified_at,is_admin,token_version FROM users WHERE lower(username)=lower($1) OR lower(coalesce(email,''))=lower($1) LIMIT 1",[login]);
    if(!q.rows[0]||!(await safeCompare(password,q.rows[0].password_hash)))return res.status(401).json({error:'INVALID_CREDENTIALS'});
    const u=q.rows[0];
    if(!u.is_admin && isBootstrapAdminEmail(u.email)){await pool.query('UPDATE users SET is_admin=true WHERE id=$1',[u.id]);u.is_admin=true;}
    const t=await createSession(pool,u,req);
    await pool.query('DELETE FROM sessions WHERE user_id=$1 AND expires_at<=NOW()',[u.id]);
    res.cookie('mordheimunda_session',t,{...cookie,maxAge:config.sessionDays*86400000});
    res.json({user:pub(u)});
  }catch(e){next(e)}
});

app.post('/api/auth/logout',requireDb,requireSameOrigin,async(req,res,next)=>{try{const t=req.cookies.mordheimunda_session;if(t)await pool.query('DELETE FROM sessions WHERE token_hash=$1',[hash(t)]);res.clearCookie('mordheimunda_session',cookie);res.json({ok:true})}catch(e){next(e)}});

// Local-dev only (see localDevAdmin above): signs in as a standing
// "local-admin" account — created on first call if it doesn't exist yet —
// instead of making you go through signup/login by hand on your own
// machine. Refuses outright on Vercel/production, same guard as
// localDevAdmin itself, so this can never be reached from the live site.
app.post('/api/auth/dev-admin',requireDb,requireSameOrigin,async(req,res,next)=>{
  if(!localDevAdmin)return res.status(403).json({error:'ADMIN_REQUIRED'});
  try{
    const username='local-admin',email='local-admin@mordheimunda.local';
    let u=(await pool.query('SELECT id,username,email,email_verified_at,is_admin,token_version FROM users WHERE lower(username)=lower($1)',[username])).rows[0];
    if(!u){
      const id=crypto.randomUUID(),ph=await bcrypt.hash(crypto.randomBytes(24).toString('hex'),12);
      u=(await pool.query('INSERT INTO users(id,username,email,password_hash,is_admin) VALUES($1,$2,$3,$4,true) RETURNING id,username,email,email_verified_at,is_admin,token_version',[id,username,email,ph])).rows[0];
      await pool.query('INSERT INTO user_data(user_id,schema_version,payload,revision) VALUES($1,4,$2,1)',[id,JSON.stringify({rosters:[],active:null})]);
    }
    const t=await createSession(pool,u,req);
    res.cookie('mordheimunda_session',t,{...cookie,maxAge:config.sessionDays*86400000});
    res.json({user:pub(u)});
  }catch(e){next(e)}
});

// V152: Dedicated rate limits for the password-reset request flow — 3/h per
// IP AND 3/h per email, on top of the generic /api/auth/ 30/15min limiter
// above. Two chained limiters (rather than one keyed by "ip|email") because
// the plan is strict: "3 req/h par IP et par email" — either quota alone
// tripping counts. The email limiter's key is lowercased+trimmed to match
// how the route itself normalizes the address, so casing tricks can't be
// used to bypass it. The `ip` here is whatever `req.ip` resolves to after
// `trust proxy` (set from TRUST_PROXY on Vercel), which express-rate-limit
// handles safely for both IPv4 and IPv6 via its default keyGenerator.
const forgotPasswordIpLimiter=rateLimit({windowMs:60*60*1000,max:3,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}});
const forgotPasswordEmailLimiter=rateLimit({windowMs:60*60*1000,max:3,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'},keyGenerator:req=>String(req.body?.email||'').trim().toLowerCase()||ipKeyGenerator(req.ip)});

app.post('/api/auth/forgot-password',requireDb,requireSameOrigin,forgotPasswordIpLimiter,forgotPasswordEmailLimiter,async(req,res,next)=>{
  const email=String(req.body?.email||'').trim().toLowerCase();
  try{
    // Anti-enumeration: the response is identical whether the email matches
    // an account or not (both success and "no such account" return {ok:true}
    // after the same-ish latency). Only the email actually gets sent to a
    // real address on our end.
    if(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){
      const q=await pool.query('SELECT id,username,email,email_verified_at FROM users WHERE lower(email)=lower($1) LIMIT 1',[email]);
      // V153: skip the send silently for accounts whose email was never
      // confirmed. The response stays {ok:true} (anti-enumeration), so an
      // attacker can't tell an unverified account from a non-existent one;
      // a legitimate owner of an unverified account has to click "Resend
      // verification email" from the in-app banner first.
      if(q.rows[0]&&q.rows[0].email_verified_at){
        // Invalidate every previously-issued unused password token for this
        // user before minting the new one, so an attacker who intercepted an
        // older link (or the user retrying a lost email) can't race two live
        // tokens against each other.
        await pool.query("UPDATE recovery_tokens SET used_at=NOW() WHERE user_id=$1 AND kind='password' AND used_at IS NULL",[q.rows[0].id]);
        const t=token();
        await pool.query("INSERT INTO recovery_tokens(id,user_id,token_hash,kind,expires_at) VALUES($1,$2,$3,'password',NOW()+INTERVAL '15 minutes')",[crypto.randomUUID(),q.rows[0].id,hash(t)]);
        const link=`${config.frontendUrl}/reset-password.html?token=${encodeURIComponent(t)}`;
        const {text,html}=passwordResetEmail({username:q.rows[0].username,link});
        await sendMailQuietly({to:q.rows[0].email,subject:'Reset your Mordheimunda password',text,html});
      }
    }
    res.json({ok:true});
  }catch(e){next(e)}
});

app.post('/api/auth/reset-password',requireDb,requireSameOrigin,async(req,res,next)=>{
  const t=String(req.body?.token||''),password=String(req.body?.password||'');
  // V152 policy: 8+ chars, at least one letter AND at least one digit.
  // Kept intentionally loose ("raisonnable, pas frustrant" per plan) on top
  // of the length bound the existing account-side change-password uses.
  const passwordOk=password.length>=8&&password.length<=128&&/[A-Za-z]/.test(password)&&/[0-9]/.test(password);
  if(t.length<20||!passwordOk)return res.status(400).json({error:'INVALID_RESET'});
  try{
    const q=await pool.query("SELECT id,user_id FROM recovery_tokens WHERE token_hash=$1 AND kind='password' AND used_at IS NULL AND expires_at>NOW() LIMIT 1",[hash(t)]);
    if(!q.rows[0])return res.status(400).json({error:'INVALID_RESET'});
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      // Bump the user's token_version alongside updating the password — the
      // auth middleware compares this to the version snapshotted on each
      // session at issue time, so any pre-reset session that somehow
      // survives the DELETE below (replica lag, cached row on another pod)
      // still stops working immediately.
      await client.query('UPDATE users SET password_hash=$1,token_version=token_version+1,updated_at=NOW() WHERE id=$2',[await bcrypt.hash(password,12),q.rows[0].user_id]);
      await client.query('UPDATE recovery_tokens SET used_at=NOW() WHERE id=$1',[q.rows[0].id]);
      await client.query('DELETE FROM sessions WHERE user_id=$1',[q.rows[0].user_id]);
      await client.query('COMMIT');
    }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
    res.json({ok:true});
  }catch(e){next(e)}
});

app.post('/api/auth/forgot-username',requireDb,requireSameOrigin,async(req,res,next)=>{const email=String(req.body?.email||'').trim().toLowerCase();try{const q=await pool.query('SELECT username,email FROM users WHERE lower(email)=lower($1) LIMIT 1',[email]);if(q.rows[0])await sendMailQuietly({to:q.rows[0].email,subject:'Mordheimunda — Nom d’utilisateur',text:`Votre nom d’utilisateur Mordheimunda est : ${q.rows[0].username}`});res.json({ok:true})}catch(e){next(e)}});

// V153: confirm an email address from the link sent in verifyEmailEmail().
// Public (token-based, no session required): the click could come from a
// mail client on a device where the user isn't logged in. Marks the token
// used and stamps users.email_verified_at only if not already stamped, so
// re-clicking an already-valid link is a no-op rather than an error.
app.post('/api/auth/verify-email',requireDb,requireSameOrigin,async(req,res,next)=>{
  const t=String(req.body?.token||'');
  if(t.length<20)return res.status(400).json({error:'INVALID_TOKEN'});
  try{
    const q=await pool.query("SELECT id,user_id FROM recovery_tokens WHERE token_hash=$1 AND kind='verify_email' AND used_at IS NULL AND expires_at>NOW() LIMIT 1",[hash(t)]);
    if(!q.rows[0])return res.status(400).json({error:'INVALID_TOKEN'});
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('UPDATE users SET email_verified_at=COALESCE(email_verified_at,NOW()),updated_at=NOW() WHERE id=$1',[q.rows[0].user_id]);
      await client.query('UPDATE recovery_tokens SET used_at=NOW() WHERE id=$1',[q.rows[0].id]);
      await client.query('COMMIT');
    }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
    res.json({ok:true});
  }catch(e){next(e)}
});

// V153: resend the verification email for the currently signed-in user.
// Auth-only (the in-app banner calls it), rate-limited to 3/h per user id
// so a stuck banner cannot become an email bomb. If the account is
// already verified we return {ok:true,alreadyVerified:true} rather than
// generating another token — the banner should just hide itself.
const resendVerificationLimiter=rateLimit({windowMs:60*60*1000,max:3,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'},keyGenerator:req=>req.user?.user_id||ipKeyGenerator(req.ip)});
app.post('/api/auth/resend-verification',requireDb,requireSameOrigin,auth,resendVerificationLimiter,async(req,res,next)=>{
  try{
    if(!req.user.email)return res.status(400).json({error:'NO_EMAIL'});
    if(req.user.email_verified_at)return res.json({ok:true,alreadyVerified:true});
    await issueVerificationEmail({id:req.user.user_id,username:req.user.username,email:req.user.email});
    res.json({ok:true});
  }catch(e){next(e)}
});

app.get('/api/account/me',requireDb,auth,(req,res)=>res.json({user:pub(req.user)}));
app.post('/api/account/change-password',requireDb,requireSameOrigin,auth,async(req,res,next)=>{const cur=String(req.body?.currentPassword||''),nextPassword=String(req.body?.newPassword||'');if(nextPassword.length<10||nextPassword.length>128)return res.status(400).json({error:'INVALID_PASSWORD'});try{const q=await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.user.user_id]);if(!q.rows[0]||!(await safeCompare(cur,q.rows[0].password_hash)))return res.status(401).json({error:'INVALID_CREDENTIALS'});await pool.query('UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2',[await bcrypt.hash(nextPassword,12),req.user.user_id]);await pool.query('DELETE FROM sessions WHERE user_id=$1 AND id<>$2',[req.user.user_id,req.user.session_id]);res.json({ok:true})}catch(e){next(e)}});

// V154: change the signed-in user's email address. Requires the current
// password (so a hijacked-but-unlocked browser can't silently redirect
// recovery mails), un-verifies the account and sends a fresh confirmation
// link to the NEW address; the OLD address gets a plain heads-up so the
// real owner can react if it wasn't them. 5/h per user (every attempt,
// including a wrong password, counts) on top of the generic limiter.
const changeEmailLimiter=rateLimit({windowMs:60*60*1000,max:5,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'},keyGenerator:req=>req.user?.user_id||ipKeyGenerator(req.ip)});
app.post('/api/account/change-email',requireDb,requireSameOrigin,auth,changeEmailLimiter,async(req,res,next)=>{
  const email=String(req.body?.newEmail||'').trim().toLowerCase(),cur=String(req.body?.currentPassword||'');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return res.status(400).json({error:'INVALID_EMAIL'});
  if(email===String(req.user.email||'').toLowerCase())return res.status(400).json({error:'SAME_EMAIL'});
  try{
    const q=await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.user.user_id]);
    if(!q.rows[0]||!(await safeCompare(cur,q.rows[0].password_hash)))return res.status(401).json({error:'INVALID_CREDENTIALS'});
    const ex=await pool.query('SELECT 1 FROM users WHERE lower(email)=lower($1) AND id<>$2 LIMIT 1',[email,req.user.user_id]);
    if(ex.rowCount)return res.status(409).json({error:'ACCOUNT_EXISTS'});
    const u=(await pool.query('UPDATE users SET email=$1,email_verified_at=NULL,updated_at=NOW() WHERE id=$2 RETURNING id,username,email,email_verified_at,is_admin,token_version',[email,req.user.user_id])).rows[0];
    const verificationSent=await issueVerificationEmail({id:u.id,username:u.username,email:u.email},{silent:true});
    const oldEmail=req.user.email;
    if(oldEmail)sendMail({to:oldEmail,subject:'Your Mordheimunda email was changed',text:`Hail ${u.username},\n\nThe email address on your Mordheimunda account was just changed to: ${email}\n\nIf you made this change, no action is needed.\nIf you did NOT make this change, sign in and change your password immediately, then sign out all other devices from Account → Connected devices.\n\n— Mordheimunda`}).catch(e=>console.error('change-email notice failed:',e.message));
    res.json({ok:true,verificationSent,user:pub(u)});
  }catch(e){next(e)}
});

// V154: per-device session manager. Lists every live session of the
// signed-in user (current one first), lets them revoke a single device, or
// sign out everything else at once. "Revoke others" bumps users.token_version
// — the same lever the password reset uses — and re-stamps only the current
// session with the new version, so any other session anywhere is rejected by
// auth() on its very next request even before the DELETE has propagated.
const isUuid=s=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s||''));
app.get('/api/account/sessions',requireDb,auth,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT id,created_at,last_seen_at,expires_at,user_agent,ip FROM sessions WHERE user_id=$1 AND expires_at>NOW() ORDER BY (id=$2) DESC,COALESCE(last_seen_at,created_at) DESC',[req.user.user_id,req.user.session_id]);
    res.json({sessions:q.rows.map(s=>({id:s.id,current:s.id===req.user.session_id,createdAt:s.created_at,lastSeenAt:s.last_seen_at||s.created_at,expiresAt:s.expires_at,ip:s.ip||null,...describeUserAgent(s.user_agent)}))});
  }catch(e){next(e)}
});
app.delete('/api/account/sessions/:id',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  const id=String(req.params.id||'');
  if(!isUuid(id))return res.status(404).json({error:'SESSION_NOT_FOUND'});
  if(id===req.user.session_id)return res.status(400).json({error:'CURRENT_SESSION'});
  try{
    const r=await pool.query('DELETE FROM sessions WHERE id=$1 AND user_id=$2',[id,req.user.user_id]);
    if(!r.rowCount)return res.status(404).json({error:'SESSION_NOT_FOUND'});
    res.json({ok:true});
  }catch(e){next(e)}
});
app.post('/api/account/sessions/revoke-others',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const v=await client.query('UPDATE users SET token_version=token_version+1,updated_at=NOW() WHERE id=$1 RETURNING token_version',[req.user.user_id]);
    await client.query('UPDATE sessions SET token_version=$1 WHERE id=$2',[v.rows[0].token_version,req.user.session_id]);
    const r=await client.query('DELETE FROM sessions WHERE user_id=$1 AND id<>$2',[req.user.user_id,req.user.session_id]);
    await client.query('COMMIT');
    res.json({ok:true,revoked:r.rowCount});
  }catch(e){try{await client.query('ROLLBACK')}catch{};next(e)}finally{client.release()}
});

// `revision` is BIGINT in Postgres, and node-postgres returns int8/BIGINT
// columns as JS *strings* by default (to avoid silent precision loss above
// 2^53) — every plain `SELECT revision` or `RETURNING revision` handed that
// string straight to the client. The client's own revision checks are all
// `Number.isInteger(x)`, which is false for a string, so `state.meta.
// cloudRevision` ended up a string after the very first successful save;
// every later save then computed expectedRevision as null and — since a
// null expectedRevision now correctly refuses to touch an existing row
// instead of blindly overwriting it — got permanently, deterministically
// stuck in a 409 loop that no amount of retrying could ever resolve.
// Reproduced live and confirmed: this is the root cause of the persistent
// "flushCloudSave 409 DATA_CONFLICT" that kept recurring. Casting to
// integer here means every revision this API ever returns is a genuine JS
// number, which is more than enough range for a per-account save counter.
const toInt=v=>{const n=typeof v==='string'?parseInt(v,10):v;return Number.isInteger(n)?n:null;};
app.get('/api/account/data',requireDb,auth,trafficGuard,async(req,res,next)=>{try{const q=await pool.query('SELECT schema_version,payload,revision::int AS revision,updated_at FROM user_data WHERE user_id=$1',[req.user.user_id]);res.json(q.rows[0]||{schema_version:4,payload:{rosters:[],active:null},revision:1,updated_at:null})}catch(e){next(e)}});
app.get('/api/account/data/revision',requireDb,auth,async(req,res,next)=>{try{const q=await pool.query('SELECT revision::int AS revision,updated_at FROM user_data WHERE user_id=$1',[req.user.user_id]);res.json(q.rows[0]||{revision:1,updated_at:null})}catch(e){next(e)}});
// V-HISTORY: automatic warband history. Before a save overwrites an
// account's data, the current payload is kept as a snapshot (at most one
// every 20 minutes, the 40 newest per account) with a small per-warband
// summary, so a player — or an admin viewing the account — can bring one
// warband back as it was. A snapshot failure never blocks the save.
const HISTORY_EVERY_MS=20*60*1000,HISTORY_KEEP=40;
async function snapshotUserData(userId,{force=false}={}){
  try{
    const last=await pool.query('SELECT saved_at FROM user_data_history WHERE user_id=$1 ORDER BY saved_at DESC LIMIT 1',[userId]);
    if(!force&&last.rowCount&&Date.now()-new Date(last.rows[0].saved_at).getTime()<HISTORY_EVERY_MS)return;
    const cur=await pool.query('SELECT payload,revision::int AS revision FROM user_data WHERE user_id=$1',[userId]);if(!cur.rowCount)return;
    const p=cur.rows[0].payload||{};if(!Array.isArray(p.rosters)||!p.rosters.length)return; // nothing to restore yet
    const summary={rosters:(Array.isArray(p.rosters)?p.rosters:[]).map(r=>({id:String(r?.id??''),name:String(r?.name||'').slice(0,120),factionId:String(r?.factionId||'').slice(0,120),fighters:Array.isArray(r?.fighters)?r.fighters.length:0,gold:Number(r?.gold||0)||0,reputation:Number(r?.reputation||0)||0}))};
    await pool.query('INSERT INTO user_data_history(id,user_id,revision,payload,summary,saved_at) VALUES($1,$2,$3,$4,$5,NOW())',[crypto.randomUUID(),userId,cur.rows[0].revision,JSON.stringify(p),JSON.stringify(summary)]);
    await pool.query('DELETE FROM user_data_history WHERE user_id=$1 AND id NOT IN (SELECT id FROM user_data_history WHERE user_id=$1 ORDER BY saved_at DESC LIMIT $2)',[userId,HISTORY_KEEP]);
  }catch(e){console.error('history snapshot',e)}
}
const historyList=async userId=>(await pool.query('SELECT id,revision::int AS revision,summary,saved_at FROM user_data_history WHERE user_id=$1 ORDER BY saved_at DESC LIMIT $2',[userId,HISTORY_KEEP])).rows.map(r=>({id:r.id,revision:r.revision,savedAt:r.saved_at,rosters:r.summary?.rosters||[]}));
const historyGet=async(userId,id)=>{if(!/^[0-9a-f-]{36}$/i.test(String(id)))return null;const q=await pool.query('SELECT id,payload,saved_at FROM user_data_history WHERE user_id=$1 AND id=$2',[userId,id]);return q.rows[0]?{id:q.rows[0].id,savedAt:q.rows[0].saved_at,payload:q.rows[0].payload}:null};
app.get('/api/account/history',requireDb,auth,async(req,res,next)=>{try{res.json({snapshots:await historyList(req.user.user_id)})}catch(e){next(e)}});
app.get('/api/account/history/:id',requireDb,auth,async(req,res,next)=>{try{const h=await historyGet(req.user.user_id,req.params.id);if(!h)return res.status(404).json({error:'NOT_FOUND'});res.json(h)}catch(e){next(e)}});
app.get('/api/admin/support/:userId/history',requireDb,auth,requireAdmin,async(req,res,next)=>{try{res.json({snapshots:await historyList(req.params.userId)})}catch(e){next(e)}});
app.get('/api/admin/support/:userId/history/:id',requireDb,auth,requireAdmin,async(req,res,next)=>{try{const h=await historyGet(req.params.userId,req.params.id);if(!h)return res.status(404).json({error:'NOT_FOUND'});res.json(h)}catch(e){next(e)}});

// V-AUTOTRANSLATE: translate the site's English-only texts (admin-written
// rules, quests, scenarios…) when a visitor reads the site in French. Each
// text is sent to the translation service once and kept in the translations table; afterwards
// it is served from the database. HTML fragments keep their tags
// (HTML mode). Provider: Google Cloud Translation, or Microsoft Translator
// as a fallback (see config.js); without a key nothing is translated.
// V-MTEXCLUDE: words an admin never wants translated (game terms such as
// "Warband", "Wyrdstone"…). Each occurrence is wrapped in a translate="no"
// span before sending — Google and Microsoft leave those untouched — and
// the span is removed from the result. Text-mode requests go through the
// HTML mode for this, then come back as plain text.
let mtExclusionsCache={at:0,terms:[]};
async function mtExclusions(){if(Date.now()-mtExclusionsCache.at<60000)return mtExclusionsCache.terms;try{const q=await pool.query("SELECT value FROM site_settings WHERE key='translateExclusions'");mtExclusionsCache={at:Date.now(),terms:(q.rows[0]?.value?.terms||[]).filter(Boolean)}}catch(e){mtExclusionsCache={at:Date.now(),terms:[]}}return mtExclusionsCache.terms}
const mtEscRe=t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const mtHtmlEsc=t=>String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const mtHtmlUnesc=t=>String(t).replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;|&#x27;|&apos;/g,"'").replace(/&nbsp;/g,' ').replace(/&amp;/g,'&');
// V-MTGLOSSARY: game terms translated the way the French rulebooks do
// ("hit roll" → "jet de touche", not "touche roulée"). Each occurrence is
// replaced by its French term inside a translate="no" span before sending, so
// the service builds the sentence around it. A term written with a capital
// matches only that spelling ("Strength" the characteristic, not "strength").
// Admin › Translation edits the list; built-in defaults until then.
const MT_GLOSSARY_DEFAULT=`hit roll = jet de touche
hit rolls = jets de touche
roll to hit = jet de touche
rolls to hit = jets de touche
wound roll = jet de blessure
wound rolls = jets de blessure
roll to wound = jet de blessure
rolls to wound = jets de blessure
save roll = jet de sauvegarde
save rolls = jets de sauvegarde
armour save = sauvegarde d’armure
armour saves = sauvegardes d’armure
injury roll = jet d’Injury
injury rolls = jets d’Injury
rout test = test de Rout
rout tests = tests de Rout
cool test = test de calme
cool tests = tests de calme
leadership test = test de Commandement
leadership tests = tests de Commandement
weapon skill = Capacité de Combat
ballistic skill = Capacité de Tir
Strength = Force
Toughness = Endurance
Attacks = Attaques
Leadership = Commandement
Willpower = Volonté
Movement = Mouvement
Wounds = Blessures
close combat weapon = arme de corps à corps
close combat weapons = armes de corps à corps
ranged weapon = arme de tir
ranged weapons = armes de tir
close combat = corps à corps
movement phase = phase de mouvement
shooting phase = phase de tir
close combat phase = phase de corps à corps
recovery phase = phase de récupération
end phase = phase de fin
gold crowns = couronnes d’or
infantry cap = plafond de l’infanterie
Out of Action = Out of Action
Seriously Injured = Seriously Injured
Flesh Wound = Flesh Wound
Pinned = Pinned
Prone = Prone
Engaged = Engaged
Broken = Broken
Ward save = Ward save
Two-Handed = Two-Handed
Hired Sword = Hired Sword
Hired Swords = Hired Swords
Henchman = Henchman
Henchmen = Henchmen`;
function mtParseGlossary(text){const out=[];const seen=new Set();String(text||'').split('\n').forEach(l=>{const m=l.match(/^\s*(.+?)\s*=\s*(.+?)\s*$/);if(!m)return;const en=m[1].slice(0,60),fr=m[2].slice(0,80);const k=en.toLowerCase();if(seen.has(k))return;seen.add(k);out.push({en,fr})});return out.slice(0,400)}
let mtGlossaryCache={at:0,entries:null,text:''};let mtGlossarySyncing=null;
async function mtGlossaryText(){try{const q=await pool.query("SELECT value FROM site_settings WHERE key='translateGlossary'");const t=q.rows[0]?.value?.text;return typeof t==='string'?t:MT_GLOSSARY_DEFAULT}catch(e){return MT_GLOSSARY_DEFAULT}}
async function mtGlossary(){if(mtGlossaryCache.entries&&Date.now()-mtGlossaryCache.at<60000)return mtGlossaryCache.entries;const text=await mtGlossaryText();const entries=mtParseGlossary(text);mtGlossaryCache={at:Date.now(),entries,text};
  if(!mtGlossarySyncing)mtGlossarySyncing=mtGlossarySync(entries).catch(e=>console.error('glossary sync',e.message)).finally(()=>{mtGlossarySyncing=null});
  // At most 3 s of waiting: the translation goes on even if the clean-up is slow.
  await Promise.race([mtGlossarySyncing,new Promise(r=>setTimeout(r,3000))]);return entries}
// Machine translations made before a term was added or changed are
// forgotten (never an admin's own corrections), so they come back with it.
async function mtGlossarySync(entries){const sig=crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  const q=await pool.query("SELECT value FROM site_settings WHERE key='translateGlossaryApplied'");const prev=q.rows[0]?.value;if(prev?.sig===sig)return;
  const before=new Map((prev?.entries||[]).map(e=>[e.en.toLowerCase(),e.fr]));const excl=(await mtExclusions()).map(t=>t.toLowerCase());const changed=entries.filter(e=>before.get(e.en.toLowerCase())!==e.fr&&!excl.includes(e.en.toLowerCase()));
  // Marked as applied first, then one single query: a slow clean-up must
  // never be started again by every translation request (serverless time limit).
  await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('translateGlossaryApplied',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({sig,entries})]);
  if(changed.length)await pool.query("DELETE FROM translations WHERE edited_by IS NULL AND target_lang='FR' AND source ILIKE ANY($1::text[])",[changed.map(e=>'%'+e.en.replace(/[%_\\]/g,m=>'\\'+m)+'%')])}
const mtNt=w=>`<span translate="no" class="notranslate">${w}</span>`;
function mtProtect(html,terms,glossary=[]){const gl=new Map();glossary.forEach(e=>{if(!terms.some(t=>t.toLowerCase()===e.en.toLowerCase()))gl.set(e.en.toLowerCase(),e)});
  const all=[...terms,...[...gl.values()].map(e=>e.en)];if(!all.length)return html;
  const re=new RegExp(`(^|[^\\p{L}\\p{N}])(${all.slice().sort((a,b)=>b.length-a.length).map(mtEscRe).join('|')})(?=$|[^\\p{L}\\p{N}])`,'giu');
  let before='';return html.split(/(<[^>]+>)/).map(part=>{if(part.startsWith('<'))return part;const r=part.replace(re,(m,pre,w,off,str)=>{const e=gl.get(w.toLowerCase());if(!e)return pre+mtNt(w);
    if(/^\p{Lu}/u.test(e.en)&&w!==e.en)return m; // capitalised term: exact spelling only
    // English rules capitalise "Hit roll" mid-sentence; French only at the start of a sentence.
    let fr=mtHtmlEsc(e.fr);const lead=(before+str.slice(0,off)+pre).replace(/\s+$/,'');const start=!lead||/[.!?:•\n]$/.test(lead);
    if(start&&/^\p{Ll}/u.test(fr))fr=fr[0].toUpperCase()+fr.slice(1);return pre+mtNt(fr)});before+=part;return r}).join('')}
const mtUnprotect=t=>String(t).replace(/<span translate="no" class="notranslate">([\s\S]*?)<\/span>/g,'$1').replace(/<span class="notranslate" translate="no">([\s\S]*?)<\/span>/g,'$1');
async function translateProtected(provider,texts,{html,target}){const terms=await mtExclusions();const glossary=target==='FR'?await mtGlossary():[];
  if(!terms.length&&!glossary.length)return translateWith(provider,texts,{html,target});
  const sent=texts.map(t=>mtProtect(html?t:mtHtmlEsc(t),terms,glossary));const out=await translateWith(provider,sent,{html:true,target});if(!out)return null;
  return out.map(t=>{if(typeof t!=='string')return t;const u=mtUnprotect(t);return html?u:mtHtmlUnesc(u)})}
function translateProvider(){return config.googleTranslateApiKey?'google':config.azureTranslatorKey?'azure':null}
// Returns the translations in the same order as `texts`, or null on error.
async function translateWith(provider,texts,{html,target}){
  const src=target==='FR'?'en':'fr',dst=target==='FR'?'fr':'en';
  try{
    if(provider==='google'){
      const endpoint=(config.googleTranslateApiUrl||'https://translation.googleapis.com/language/translate/v2')+'?key='+encodeURIComponent(config.googleTranslateApiKey);
      const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({q:texts,source:src,target:dst,format:html?'html':'text'})});
      if(!r.ok){console.error('Google Translate',r.status,(await r.text()).slice(0,200));return null}
      return ((await r.json())?.data?.translations||[]).map(t=>t?.translatedText);
    }
    if(provider==='azure'){
      const endpoint=(config.azureTranslatorUrl||'https://api.cognitive.microsofttranslator.com/translate')+`?api-version=3.0&from=${src}&to=${dst}${html?'&textType=html':''}`;
      const headers={'Ocp-Apim-Subscription-Key':config.azureTranslatorKey,'Content-Type':'application/json'};if(config.azureTranslatorRegion)headers['Ocp-Apim-Subscription-Region']=config.azureTranslatorRegion;
      const r=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(texts.map(t=>({Text:t})))});
      if(!r.ok){console.error('Microsoft Translator',r.status,(await r.text()).slice(0,200));return null}
      return ((await r.json())||[]).map(x=>x?.translations?.[0]?.text);
    }
  }catch(e){console.error('translate',provider,e.message)}
  return null;
}
const translateLimiter=rateLimit({windowMs:60*1000,max:120,standardHeaders:true,legacyHeaders:false});
// V-MTEDIT: an admin corrects a French translation by hand. Stored under the
// same key as the machine translation (hash of the English source), so it
// replaces it for everyone; the English text itself is never touched.
app.get('/api/admin/translate-settings',requireDb,auth,requireAdmin,async(req,res,next)=>{try{
  const u=await pool.query("SELECT COALESCE(SUM(chars) FILTER (WHERE day=CURRENT_DATE),0)::int AS d, COALESCE(SUM(chars),0)::int AS m FROM translation_usage WHERE day>=date_trunc('month',CURRENT_DATE)");
  const c=await pool.query('SELECT COUNT(*)::int AS n FROM translations');
  res.json({terms:await mtExclusions(),glossary:(await mtGlossaryText()),glossaryDefault:MT_GLOSSARY_DEFAULT,usage:{today:u.rows[0].d,month:u.rows[0].m,dailyLimit:config.translateDailyCharLimit,monthlyLimit:config.translateMonthlyCharLimit},cached:c.rows[0].n,enabled:!!translateProvider()})}catch(e){next(e)}});
// Saving the list forgets the machine translations (not the admin's own
// corrections) of texts containing a newly added word, so they are
// translated again with that word kept as is.
app.put('/api/admin/translate-exclusions',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const terms=[...new Set((Array.isArray(req.body?.terms)?req.body.terms:[]).map(t=>String(t||'').trim().slice(0,60)).filter(Boolean))].slice(0,300);
  try{const before=await mtExclusions();const added=terms.filter(t=>!before.some(b=>b.toLowerCase()===t.toLowerCase()));
    await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('translateExclusions',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({terms})]);
    mtExclusionsCache={at:0,terms:[]};let cleared=0;
    for(const t of added){const q=await pool.query("DELETE FROM translations WHERE edited_by IS NULL AND source ILIKE $1",['%'+t.replace(/[%_\\]/g,m=>'\\'+m)+'%']);cleared+=q.rowCount}
    res.json({terms,cleared})}catch(e){next(e)}});
app.put('/api/admin/translate-glossary',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const text=mtParseGlossary(String(req.body?.text||'').slice(0,40000)).map(e=>`${e.en} = ${e.fr}`).join('\n');
  try{await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('translateGlossary',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({text})]);
    const c=await pool.query("SELECT COUNT(*)::int AS n FROM translations WHERE edited_by IS NULL AND target_lang='FR'");mtGlossaryCache={at:0,entries:null,text:''};await mtGlossary();const c2=await pool.query("SELECT COUNT(*)::int AS n FROM translations WHERE edited_by IS NULL AND target_lang='FR'");
    res.json({text,count:mtParseGlossary(text).length,cleared:c.rows[0].n-c2.rows[0].n})}catch(e){next(e)}});
app.put('/api/admin/translations',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const source=String(req.body?.source||''),html=!!req.body?.html,target=String(req.body?.target||'FR').toUpperCase()==='EN'?'EN-GB':'FR';
  let translated=String(req.body?.translated||'');
  if(!source.trim()||!translated.trim()||source.length>6000||translated.length>12000)return res.status(400).json({error:'INVALID_TRANSLATION'});
  translated=translated.replace(/<\s*\/?\s*(script|iframe|object|embed|style)[^>]*>/gi,'').replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi,m=>/onclick/i.test(m)?m:'');
  try{const hash=crypto.createHash('sha256').update((html?'h:':'t:')+source).digest('hex');
    await pool.query('INSERT INTO translations(hash,target_lang,source,translated,edited_by,edited_at) VALUES($1,$2,$3,$4,$5,NOW()) ON CONFLICT(hash,target_lang) DO UPDATE SET translated=EXCLUDED.translated,edited_by=EXCLUDED.edited_by,edited_at=NOW()',[hash,target,source,translated,req.user.user_id]);
    res.json({ok:true,translated})}catch(e){next(e)}
});
app.post('/api/translate',requireDb,requireSameOrigin,translateLimiter,trafficGuard,async(req,res,next)=>{
  const target=String(req.body?.target||'FR').toUpperCase()==='EN'?'EN-GB':'FR';
  const html=!!req.body?.html;
  const texts=(Array.isArray(req.body?.texts)?req.body.texts:[]).slice(0,60).map(t=>String(t??'')).filter(t=>t.trim()&&t.length<=6000);
  if(!texts.length)return res.json({translations:{}});
  try{
    const key=t=>crypto.createHash('sha256').update((html?'h:':'t:')+t).digest('hex');
    const keys=texts.map(key);const out={};
    const q=await pool.query('SELECT hash,translated FROM translations WHERE target_lang=$1 AND hash=ANY($2)',[target,keys]);
    const have=new Map(q.rows.map(r=>[r.hash,r.translated]));
    const missing=[];texts.forEach((t,i)=>{if(have.has(keys[i]))out[t]=have.get(keys[i]);else if(!missing.includes(t))missing.push(t)});
    const provider=translateProvider();let capped=false;
    if(missing.length&&provider){
      // Services refuse oversized requests (Google: a few thousand characters
      // per call), which used to fail a whole page at once. Send small
      // chunks; if a chunk still fails, retry its texts one by one.
      const chunks=[];let cur=[],size=0;for(const t of missing){if(cur.length&&(cur.length>=25||size+t.length>4000)){chunks.push(cur);cur=[];size=0}cur.push(t);size+=t.length}if(cur.length)chunks.push(cur);
      const store=async(src,t)=>{if(typeof t!=='string')return;out[src]=t;await pool.query('INSERT INTO translations(hash,target_lang,source,translated) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[key(src),target,src,t])};
      // V-TRANSLATECAP: never go past the free allowance — count what is
      // sent per day and stop once the daily or monthly cap is reached.
      const usage=async()=>{const q=await pool.query("SELECT COALESCE(SUM(chars) FILTER (WHERE day=CURRENT_DATE),0)::int AS d, COALESCE(SUM(chars) FILTER (WHERE date_trunc('month',day)=date_trunc('month',CURRENT_DATE)),0)::int AS m FROM translation_usage WHERE day>=date_trunc('month',CURRENT_DATE)");return q.rows[0]};
      const spend=async n=>{await pool.query('INSERT INTO translation_usage(day,chars) VALUES(CURRENT_DATE,$1) ON CONFLICT(day) DO UPDATE SET chars=translation_usage.chars+EXCLUDED.chars',[n])};
      const canSend=async n=>{const u=await usage();return u.d+n<=config.translateDailyCharLimit&&u.m+n<=config.translateMonthlyCharLimit};
      const send=async list=>{const n=list.reduce((a,t)=>a+t.length,0);if(!(await canSend(n))){capped=true;return null}await spend(n);return translateProtected(provider,list,{html,target})};
      for(const chunk of chunks){if(capped)break;const done=await send(chunk);
        // One INSERT for the whole chunk (one query per text could take the
        // request past the hosting time limit on a long page).
        if(done){const rows=chunk.map((src,i)=>[src,done[i]]).filter(([,t])=>typeof t==='string');rows.forEach(([src,t])=>{out[src]=t});
          if(rows.length)await pool.query('INSERT INTO translations(hash,target_lang,source,translated) SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[]) ON CONFLICT DO NOTHING',[rows.map(([src])=>key(src)),rows.map(()=>target),rows.map(([src])=>src),rows.map(([,t])=>t)])}
        else if(chunk.length>1&&!capped){for(const one of chunk){if(capped)break;const d=await send([one]);if(d)await store(one,d[0])}}}
      if(capped)console.warn('Translation cap reached — no new texts sent today/this month');
    }
    // How many asked texts got nothing back (service refused or failed): shown to an admin.
    const failed=texts.filter(t=>typeof out[t]!=='string').length;
    res.json({translations:out,enabled:!!translateProvider(),capped,failed:capped?0:failed});
  }catch(e){next(e)}
});

// V-SHARE: a player can share one warband as a read-only link. The public
// endpoint returns only that warband plus the player's custom content (so
// custom fighters/equipment display), never their other warbands.
app.get('/api/account/shares',requireDb,auth,async(req,res,next)=>{try{const q=await pool.query('SELECT token,roster_id,created_at FROM warband_shares WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC',[req.user.user_id]);res.json({shares:q.rows.map(r=>({token:r.token,rosterId:r.roster_id,createdAt:r.created_at}))})}catch(e){next(e)}});
app.post('/api/account/shares',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  const rosterId=String(req.body?.rosterId||'').slice(0,120);if(!rosterId)return res.status(400).json({error:'INVALID_ROSTER'});
  try{const ex=await pool.query('SELECT token FROM warband_shares WHERE user_id=$1 AND roster_id=$2 AND revoked_at IS NULL LIMIT 1',[req.user.user_id,rosterId]);
    if(ex.rowCount)return res.json({token:ex.rows[0].token,rosterId});
    const token=crypto.randomBytes(12).toString('base64url');await pool.query('INSERT INTO warband_shares(token,user_id,roster_id) VALUES($1,$2,$3)',[token,req.user.user_id,rosterId]);res.status(201).json({token,rosterId})}catch(e){next(e)}});
app.delete('/api/account/shares/:token',requireDb,requireSameOrigin,auth,async(req,res,next)=>{try{await pool.query('UPDATE warband_shares SET revoked_at=NOW() WHERE token=$1 AND user_id=$2 AND revoked_at IS NULL',[req.params.token,req.user.user_id]);res.json({ok:true})}catch(e){next(e)}});
app.get('/api/shared/:token',requireDb,trafficGuard,async(req,res,next)=>{
  if(!/^[A-Za-z0-9_-]{8,40}$/.test(req.params.token))return res.status(404).json({error:'NOT_FOUND'});
  try{const q=await pool.query('SELECT s.roster_id,u.username,d.payload FROM warband_shares s JOIN users u ON u.id=s.user_id LEFT JOIN user_data d ON d.user_id=s.user_id WHERE s.token=$1 AND s.revoked_at IS NULL',[req.params.token]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    const p=q.rows[0].payload||{};const roster=(Array.isArray(p.rosters)?p.rosters:[]).find(r=>String(r?.id)===String(q.rows[0].roster_id));
    if(!roster)return res.status(404).json({error:'NOT_FOUND'});
    const out={rosters:[roster],active:roster.id};for(const [k,v] of Object.entries(p))if(/^custom/.test(k))out[k]=v;
    res.setHeader('Cache-Control','no-store');res.json({owner:q.rows[0].username,rosterId:roster.id,payload:out})}catch(e){next(e)}});

// V-EXPORT: full backup for an admin, fetched part by part (one table page
// per request keeps every response small) and assembled into one file by
// the browser. Never includes password hashes, sessions or reset tokens.
const EXPORT_TABLES={users:5,official_warbands:20,catalog_overrides:20,weapon_overrides:200,rule_nav_groups:200,faction_race_tags:200,race_stat_maximums:200,faction_categories:200,faction_category_members:500,rule_overrides:50,magic_domain_overrides:100,spell_weapon_profile_overrides:200,campaigns:20,campaign_members:200,campaign_markets:20,campaign_trades:200,campaign_battles:100,scenarios:20,deployment_maps:5,site_news:200,site_settings:20,rule_images:5,friendships:500,user_data_history:0};
// Dates of the last automatic (weekly GitHub backup, which writes
// lastAutoBackup itself) and manual (full export) backups.
app.get('/api/admin/backup-status',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query("SELECT key,value->>'at' AS at FROM site_settings WHERE key IN ('lastAutoBackup','lastManualBackup')");const m=Object.fromEntries(q.rows.map(r=>[r.key,r.at]));res.json({auto:m.lastAutoBackup||null,manual:m.lastManualBackup||null})}catch(e){next(e)}
});
app.get('/api/admin/export',requireDb,auth,requireAdmin,async(req,res,next)=>{
  const table=String(req.query.table||'');const offset=Math.max(0,Number(req.query.offset)||0);
  if(!table){
    // V-BACKUPSTATUS: a full export (not the light "game content" one) is the
    // admin's manual backup; its date is shown next to the weekly automatic one.
    if(req.query.full==='1')pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('lastManualBackup',jsonb_build_object('at',NOW()),NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()").catch(e=>console.error('backup date',e));
    return res.json({tables:Object.entries(EXPORT_TABLES).filter(([,n])=>n>0).map(([t,n])=>({table:t,pageSize:n}))});
  }
  const limit=EXPORT_TABLES[table];if(!limit)return res.status(400).json({error:'UNKNOWN_TABLE'});
  try{
    const q=table==='users'
      ?await pool.query('SELECT u.id,u.username,u.email,u.created_at,d.payload,d.revision::int AS revision,d.updated_at FROM users u LEFT JOIN user_data d ON d.user_id=u.id ORDER BY u.created_at,u.id LIMIT $1 OFFSET $2',[limit,offset])
      :await pool.query(`SELECT * FROM ${table} ORDER BY 1 LIMIT $1 OFFSET $2`,[limit,offset]);
    const rows=q.rows.map(r=>{const o={};for(const [k,v] of Object.entries(r))o[k]=Buffer.isBuffer(v)?{base64:v.toString('base64')}:v;return o});
    res.json({table,offset,rows,done:rows.length<limit});
  }catch(e){next(e)}
});

app.put('/api/account/data',requireDb,requireSameOrigin,auth,trafficGuard,async(req,res,next)=>{housekeepSoon();
  const data=req.body?.data;if(!data||typeof data!=='object'||Array.isArray(data))return res.status(400).json({error:'INVALID_DATA'});
  const payload=JSON.stringify(data);if(Buffer.byteLength(payload)>5*1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
  try{
    if(!(await buildGuard(req,res,req.user.user_id)))return;
    // Accept a numeric string too (defense in depth: an already-cached old
    // client, or any future BIGINT-as-string slip, should self-heal rather
    // than being permanently locked into the null-revision path).
    const expectedRevision=toInt(req.body?.expectedRevision);
    // IMPORTANT: a null expectedRevision must NEVER blindly overwrite a row
    // that already exists server-side. It used to (ON CONFLICT DO UPDATE,
    // no revision check at all), which meant any client that didn't yet
    // know its current revision — a device linking to an account for the
    // first time, or a save that raced ahead of the initial revision fetch
    // on page load — would silently clobber whatever another device had
    // already saved, with no merge and no 409. That is the exact shape of
    // "two devices each keep only their own custom content" reports: the
    // last blind null-revision write erases the other device's exclusive
    // data outright. Now a null expectedRevision is only ever allowed to
    // INSERT a brand-new row (DO NOTHING on conflict); if the row already
    // exists this returns 409 like any other stale write, which routes the
    // client through its existing merge-then-retry conflict path instead
    // of an overwrite.
    const q=expectedRevision===null
      ?await pool.query(`INSERT INTO user_data(user_id,schema_version,payload,revision,updated_at) VALUES($1,4,$2,1,NOW()) ON CONFLICT(user_id) DO NOTHING RETURNING revision::int AS revision,updated_at`,[req.user.user_id,payload])
      :(await snapshotUserData(req.user.user_id),await pool.query(`UPDATE user_data SET payload=$1,schema_version=4,revision=revision+1,updated_at=NOW() WHERE user_id=$2 AND revision=$3 RETURNING revision::int AS revision,updated_at`,[payload,req.user.user_id,expectedRevision]));
    if(!q.rows[0])return res.status(409).json({error:'DATA_CONFLICT'});
    await noteBuild(req,req.user.user_id);
    res.json({ok:true,revision:q.rows[0].revision,updatedAt:q.rows[0].updated_at});
  }catch(e){next(e)}
});

// ---- Official (admin-published) warbands ---------------------------------
// A custom warband an admin has "officialized" is stored here and merged by
// every client into the normal faction list — same shape the client already
// builds for a book faction (id/displayName/group/budget/warriors/equipment) —
// plus whatever custom skills/spells/traits/special rules that warband's
// fighters and equipment actually reference (the client resolves and bundles
// those before sending). The custom-defined recruitment restrictions travel
// untouched; only the starting budget is normalized to the standard 1000 GC
// (forced here, not trusted from the client).
const arr=v=>Array.isArray(v)?v:[];
// V-POOLSCOPEALL: mirrors app.js's own CONTENT_POOL_WARBAND_NAME — the
// synthetic "No warband (available to every warband)" container the Custom-
// tab officialize picker creates on demand (ensureContentPoolWarbandId).
// Needed here too so toOfficialFaction below can tell a pool-published item
// apart from one genuinely scoped to a single real warband.
const CONTENT_POOL_WARBAND_NAME='◇ Contenu Sans Warband (Système — ne pas supprimer)';
// V-WARBANDIDSHAPE (Task #80): official_warbands.id is a raw UUID everywhere
// server-side, but the client has historically used TWO different shapes
// for "which warband": the raw UUID (every admin-list-driven flow — Manage,
// Publish/Unpublish, and importOfficialWarbandForEditing) and the
// `official-<uuid>` form toOfficialFaction hands back as the MERGED
// FACTION's id (which confirmOfficializeCustomWarband mistakenly stored
// straight into cw.officialId). A request built from that second shape
// never matched a row here — silently 404ing instead of saving. Stripping
// an optional 'official-' prefix here makes every one of these routes
// accept either shape, so a stale prefixed id already saved client-side
// keeps working without a separate client migration.
const rawWarbandId=req=>String(req.params.id||'').trim().replace(/^official-/,'');
const toOfficialFaction=row=>{
  const id=`official-${row.id}`;
  // A genuinely custom equipment item (carries customEquipmentId) was scoped
  // to the admin's original custom warband via its old `.factions` id, which
  // is meaningless now. Re-scope it to this new official faction id so the
  // client's existing per-faction equipment restriction keeps working.
  // V-POOLSCOPEALL: EXCEPT when this warband is the "No warband (available
  // to every warband)" content pool — officializing an item there (picking
  // that option in the Custom-tab picker) is the admin explicitly choosing
  // universal availability, but rescoping it to the pool's own synthetic
  // faction id like every other warband made it match NO real warband's id,
  // so warriorBandAllowed/customEquipmentForFaction (client) silently
  // rejected it from every fighter's Band List everywhere — the opposite of
  // "available to every warband" (reported: Lance/Barding/Fireglaive/Iron
  // Fist pushed this way never appeared in any warband's buying list, on any
  // account, while still showing fine in the Référentiel since that lookup
  // never checks factions at all). The '__ALL__' sentinel is recognized by
  // customEquipmentForFaction client-side as "matches every faction".
  const isPool=row.name===CONTENT_POOL_WARBAND_NAME;
  // V-COVERINGSCOPE: a covering keeps the warbands ticked in its form in
  // covering.bandFactions, because `factions` is rewritten just below. Ones
  // published before that field existed only had them in `factions`, so
  // every player lost them (the admin still saw his own Custom copy): carry
  // them over here.
  const keepCoveringBands=e=>e.covering&&typeof e.covering==='object'&&!Array.isArray(e.covering.bandFactions)?{covering:{...e.covering,bandFactions:arr(e.factions).filter(f=>f&&f!=='__ALL__')}}:{};
  const equipment=arr(row.definition?.equipment).map(e=>e&&e.customEquipmentId?{...e,...keepCoveringBands(e),factions:isPool?['__ALL__']:[id]}:e);
  return {
    id,displayName:row.name,group:'OFFICIAL',budget:1000,
    warriors:arr(row.definition?.warriors),equipment,
    skillTrees:arr(row.definition?.skillTrees),skills:arr(row.definition?.skills),
    magicDomains:arr(row.definition?.magicDomains),spells:arr(row.definition?.spells),
    traits:arr(row.definition?.traits),specialRules:arr(row.definition?.specialRules),
    choices:row.definition?.choices&&typeof row.definition.choices==='object'?row.definition.choices:null,
    bandRuleNames:arr(row.definition?.bandRuleNames),
    creatures:arr(row.definition?.creatures),
    // V-WARBANDIDSHAPE (Task #80): whether an admin has directly edited this
    // warband via the Admin → Gestion editor (PUT with viaAdminEditor:true,
    // below) — the client uses this to stop the ORIGINAL custom-warband
    // owner's "Publier les modifications" republish from silently
    // overwriting whatever the admin added there (a full replace either way,
    // and republishing rebuilds its payload from the owner's own local
    // draft, which never saw the admin's direct edit).
    adminEditedAt:row.admin_edited_at||null,
    // V150: when set, this warband is a Supplement — an alternative/
    // replacement for the named base faction id (a book slug or another
    // `official-<uuid>` id) rather than a standalone top-level faction. The
    // client assigns packId/baseFactionId from this when merging into
    // D.factions, which the existing pack-resolution logic (faction(r),
    // availableSupplementsForFaction) already knows how to handle.
    supplementOf:row.supplement_of||null
  };
};

app.get('/api/warbands/official',requireDb,async(req,res,next)=>{
  // Public feed merged into every account's faction list: published only.
  // A draft (new or unpublished-for-correction) stays admin-only until
  // it's republished — see PATCH /api/admin/warbands/:id/status below.
  try{const q=await pool.query("SELECT id,name,definition,supplement_of,admin_edited_at FROM official_warbands WHERE status='published' ORDER BY created_at ASC");res.json({warbands:q.rows.map(toOfficialFaction)})}catch(e){next(e)}
});

app.get('/api/admin/warbands',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{
    const q=await pool.query(`SELECT ow.id,ow.slug,ow.name,ow.status,ow.supplement_of,ow.created_at,ow.updated_at,ow.admin_edited_at,u.username AS created_by_username
      FROM official_warbands ow LEFT JOIN users u ON u.id=ow.created_by ORDER BY ow.created_at DESC`);
    res.json({warbands:q.rows});
  }catch(e){next(e)}
});

// Full definition of one official warband, for prefilling the edit form —
// the list endpoint above deliberately omits it (it can be sizeable).
app.get('/api/admin/warbands/:id',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT id,name,status,supplement_of,admin_edited_at,definition FROM official_warbands WHERE id=$1',[rawWarbandId(req)]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    const row=q.rows[0];
    res.json({warband:{id:row.id,name:row.name,status:row.status,supplementOf:row.supplement_of||null,adminEditedAt:row.admin_edited_at||null,...row.definition}});
  }catch(e){next(e)}
});

// Shared by create (POST) and edit (PUT): same shape, same limits either way.
function validateWarbandDefinition(body){
  const name=String(body?.name||'').trim();
  const warriors=Array.isArray(body?.warriors)?body.warriors:null;
  const equipment=Array.isArray(body?.equipment)?body.equipment:[];
  // Optional bundled custom content the warband's fighters/equipment reference
  // (skill trees & their skills, magic domains & their spells, traits, special
  // rules) — merged client-side into the shared catalog for every account.
  const skillTrees=arr(body?.skillTrees),skills=arr(body?.skills);
  const magicDomains=arr(body?.magicDomains),spells=arr(body?.spells);
  const traits=arr(body?.traits),specialRules=arr(body?.specialRules);
  // Animals & Mounts (Custom > Animaux & Montures) individually officialized
  // onto this warband — same shape as the client's own state.customCreatures
  // rows ({customCreatureId,kind,name,cost,profile,sv,ruleNames,rules}).
  // Mount-kind entries are turned back into purchasable equipment client-side
  // (see mountCreatureAsEquipment/allCustomCreatureList in app.js); Animal-kind
  // ones are carried here ready for a future standalone-recruitment feature.
  const creatures=arr(body?.creatures);
  // Names (from `traits`/`specialRules` above) that apply to the WHOLE
  // warband rather than one specific fighter/weapon — e.g. "Undead don't
  // check Rout". Kept as a separate name list because `traits`/`specialRules`
  // is a flat union of band-wide AND per-fighter/per-weapon rules once
  // bundled; without this, the client can't tell which ones to auto-apply to
  // every recruited fighter versus which are already scoped to their own
  // profile/weapon.
  const bandRuleNames=arr(body?.bandRuleNames).filter(n=>typeof n==='string').slice(0,80);
  // Optional (V150): marks this warband as a Supplement of another faction
  // id at create time, so it never shows as a standalone top-level faction.
  // Same string can also be set/cleared later via the dedicated
  // PATCH /api/admin/warbands/:id/supplement endpoint below.
  let supplementOf=body?.supplementOf;
  supplementOf=(typeof supplementOf==='string'&&supplementOf.trim())?supplementOf.trim().slice(0,120):null;
  if(!name||name.length>80)return {error:'INVALID_NAME'};
  if(!warriors||!warriors.length||warriors.length>150||equipment.length>600)return {error:'INVALID_DEFINITION'};
  // 500 (was 80): the shared "no warband" content pool carries every
  // free-standing rule/skill/spell, which quickly went past 80.
  if([skillTrees,skills,magicDomains,spells,traits,specialRules].some(a=>a.length>500))return {error:'INVALID_DEFINITION'};
  if(creatures.length>300)return {error:'INVALID_DEFINITION'};
  // Warband choices (tribe at creation, per-fighter Marks, Eye of the Gods…):
  // plain data rendered escaped client-side; kept as an object, size-capped.
  let choices=body?.choices&&typeof body.choices==='object'&&!Array.isArray(body.choices)?body.choices:null;
  if(choices&&Buffer.byteLength(JSON.stringify(choices))>200*1024)return {error:'DATA_TOO_LARGE'};
  if(choices&&!Array.isArray(choices.groups))choices=null;
  const definition={warriors,equipment,skillTrees,skills,magicDomains,spells,traits,specialRules,bandRuleNames,creatures,choices};
  const payload=JSON.stringify(definition);
  if(Buffer.byteLength(payload)>2*1024*1024)return {error:'DATA_TOO_LARGE'};
  return {name,payload,supplementOf};
}

app.post('/api/admin/warbands',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateWarbandDefinition(req.body);
  if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  try{
    const base=slugify(v.name)||'warband';
    let slug=base,suffix=1;
    // eslint-disable-next-line no-constant-condition
    while(true){
      const clash=await pool.query('SELECT 1 FROM official_warbands WHERE slug=$1',[slug]);
      if(!clash.rowCount)break;
      slug=`${base}-${++suffix}`;
    }
    const id=crypto.randomUUID();
    const q=await pool.query('INSERT INTO official_warbands(id,slug,name,created_by,definition,supplement_of) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,definition,supplement_of',[id,slug,v.name,req.user.user_id,v.payload,v.supplementOf]);
    if(v.name!==CONTENT_POOL_WARBAND_NAME)await addNews('warband',`${v.name} — new warband`,`/rules/warbands/official-${id}`,req.user.user_id);
    else await newsForWarbandEdit(v.name,'published',null,JSON.parse(v.payload),req.user.user_id);
    res.status(201).json({warband:toOfficialFaction(q.rows[0])});
  }catch(e){next(e)}
});

// Edit an already-published (or draft) official warband in place — same
// validation as creating one, but the slug and status are left untouched so
// editing never changes the warband's URL/id shape or silently republishes
// a draft that was pulled back on purpose.
app.put('/api/admin/warbands/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateWarbandDefinition(req.body);
  if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  const id=rawWarbandId(req);
  // V-WARBANDLOCK (Task #80): two different screens can both push a full
  // replacement definition here — the Admin → Gestion direct editor
  // (viaAdminEditor:true below) and the original custom-warband owner's
  // "Publier les modifications" republish (rebuilt from THEIR OWN local
  // draft, which never sees whatever the admin added directly, e.g. a
  // vampire's exclusive skill). Once an admin has edited a warband directly,
  // this warband is "locked" to that editor: a republish from the owner's
  // draft is rejected instead of silently overwriting the admin's changes.
  const viaAdminEditor=!!req.body?.viaAdminEditor;
  try{
    const cur=await pool.query('SELECT admin_edited_at,definition,status FROM official_warbands WHERE id=$1',[id]);
    if(!cur.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    if(cur.rows[0].admin_edited_at&&!viaAdminEditor)return res.status(409).json({error:'ADMIN_LOCKED'});
    // An edit that doesn't mention `choices` keeps the warband's existing ones.
    let payload=v.payload;
    if(req.body?.choices===undefined&&cur.rows[0].definition?.choices){const d=JSON.parse(payload);d.choices=cur.rows[0].definition.choices;payload=JSON.stringify(d)}
    const q=await pool.query(`UPDATE official_warbands SET name=$1,definition=$2,updated_at=NOW()${viaAdminEditor?',admin_edited_at=NOW()':''} WHERE id=$3 RETURNING id,name,definition,supplement_of,admin_edited_at`,[v.name,payload,id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    await newsForWarbandEdit(v.name,cur.rows[0].status,cur.rows[0].definition,JSON.parse(payload),req.user.user_id);
    res.json({warband:toOfficialFaction(q.rows[0])});
  }catch(e){next(e)}
});

// Set or clear whether an already-published (or draft) official warband is a
// Supplement of another faction (V150) — used both at officialize time (via
// the `supplementOf` field on POST above) and, separately, to retroactively
// convert an existing warband into a Supplement or back into an independent
// one, without touching its name/definition. `baseFactionId` is the id of
// the faction it should appear under in Create Warband (a book slug or
// another warband's `official-<uuid>` id); null/omitted clears it.
app.patch('/api/admin/warbands/:id/supplement',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  let baseFactionId=req.body?.baseFactionId;
  baseFactionId=(typeof baseFactionId==='string'&&baseFactionId.trim())?baseFactionId.trim().slice(0,120):null;
  try{
    const q=await pool.query('UPDATE official_warbands SET supplement_of=$1,updated_at=NOW() WHERE id=$2 RETURNING id,supplement_of',[baseFactionId,rawWarbandId(req)]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    res.json({ok:true,supplementOf:q.rows[0].supplement_of});
  }catch(e){next(e)}
});

// Unpublish (pull back for corrections) or republish. Never deletes data —
// unpublishing just drops the warband out of GET /api/warbands/official
// until it's flipped back, so an admin can safely rework it without racing
// against accounts that already merged the old version this session.
app.patch('/api/admin/warbands/:id/status',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const status=req.body?.status;
  if(status!=='draft'&&status!=='published')return res.status(400).json({error:'INVALID_STATUS'});
  try{
    const prev=await pool.query('SELECT status,name FROM official_warbands WHERE id=$1',[rawWarbandId(req)]);
    const q=await pool.query('UPDATE official_warbands SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status',[status,rawWarbandId(req)]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    if(status==='published'&&prev.rows[0]?.status==='draft'&&prev.rows[0].name!==CONTENT_POOL_WARBAND_NAME)await addNews('warband',`${prev.rows[0].name} — published again`,`/rules/warbands/official-${q.rows[0].id}`,req.user.user_id);
    res.json({ok:true,status:q.rows[0].status});
  }catch(e){next(e)}
});

// Permanent deletion is only allowed once a warband has been pulled back to
// draft — an admin cannot delete a warband that's still live for every
// account in a single click. Unpublish first (PATCH .../status), confirm,
// then delete.
app.delete('/api/admin/warbands/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    const id=rawWarbandId(req);
    const cur=await pool.query('SELECT status FROM official_warbands WHERE id=$1',[id]);
    if(!cur.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    if(cur.rows[0].status!=='draft')return res.status(409).json({error:'MUST_UNPUBLISH_FIRST'});
    const q=await pool.query('DELETE FROM official_warbands WHERE id=$1 RETURNING id',[id]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// ---- Scenarios (admin-authored "battle plans") ----------------------------
// Same whole-payload-replace shape and draft/published lifecycle as official
// warbands above. `definition` carries every section of the scenario; see
// schema.sql for the full field list. The client never builds these from
// book data — they only ever come from here, admin-written.
const SCENARIO_CATEGORIES=['1v1','multiplayers','campaign','event','history'];
const toScenario=row=>({
  id:row.id,name:row.name,category:row.category,
  categories:Array.isArray(row.categories)&&row.categories.length?row.categories:[row.category||'1v1'],
  status:row.status,
  createdAt:row.created_at,updatedAt:row.updated_at,
  ...row.definition
});
function validateScenarioDefinition(body){
  const name=String(body?.name||'').trim();
  // V-SCENARIOS-MULTICAT: a scenario can carry several categories now.
  // `categories` is the real list (deduped, valid values only, at least one);
  // `category` (singular) is kept = categories[0] for any code/query that
  // still reads the old column.
  const rawCats=Array.isArray(body?.categories)?body.categories:(body?.category?[body.category]:[]);
  let categories=[...new Set(rawCats.filter(c=>SCENARIO_CATEGORIES.includes(c)))].slice(0,5);
  if(!categories.length)categories=['1v1'];
  const category=categories[0];
  if(!name||name.length>120)return {error:'INVALID_NAME'};
  const str=(v,max)=>typeof v==='string'?v.slice(0,max):'';
  const num=(v,min,max,def)=>Number.isFinite(+v)?Math.max(min,Math.min(max,+v)):def;
  const arrOf=(v,max,itemMax)=>Array.isArray(v)?v.slice(0,max).map(x=>typeof x==='string'?x.slice(0,itemMax):x):[];
  const definition={
    summary:str(body?.summary,4000),
    // V-MAPBUILDER2 / V-PLAYMODE: which fixed table size(s) this scenario
    // can be played on — the deployment-map picker AND the Play-mode random
    // deployment generator only offer/produce maps for an allowed size,
    // since a 48x48 zone layout doesn't make sense stretched onto a 48x72
    // table. tableSizes is the real list (one or both); tableSize (singular)
    // is kept = tableSizes[0] for any older code that still reads it.
    tableSizes:(()=>{const t=[...new Set((Array.isArray(body?.tableSizes)?body.tableSizes:(body?.tableSize?[body.tableSize]:[])).filter(x=>['48x48','48x72'].includes(x)))];return t.length?t:['48x48']})(),
    get tableSize(){return this.tableSizes[0]},
    bandsMin:Number.isFinite(+body?.bandsMin)?Math.max(1,Math.min(10,+body.bandsMin)):2,
    bandsMax:Number.isFinite(+body?.bandsMax)?Math.max(1,Math.min(10,+body.bandsMax)):2,
    battlefield:{terrainType:str(body?.battlefield?.terrainType,300),setupInstructions:str(body?.battlefield?.setupInstructions,8000)},
    roles:{attacker:str(body?.roles?.attacker,4000),defender:str(body?.roles?.defender,4000)},
    preparation:{enabled:!!body?.preparation?.enabled,text:str(body?.preparation?.text,8000)},
    // V-SCNPLAINRULES: plain explanatory text now, not a "Name | Text" rule
    // list — a list fragmented a pasted paragraph into bogus per-line rules.
    // Accepts a plain string going forward; a legacy array (saved before
    // this change) is flattened into one paragraph so older scenarios don't
    // lose their text the next time they're saved.
    specialRules:typeof body?.specialRules==='string'?str(body.specialRules,20000):(Array.isArray(body?.specialRules)?body.specialRules.slice(0,40).map(r=>[r?.name,r?.text].filter(x=>typeof x==='string'&&x).join(' — ')).join('\n\n').slice(0,4000):''),
    // V-SCENARIOS-FORMULA: how many fighters EACH warband fields, decided
    // per band (never pooled/shared across bands). Three modes:
    //  - custom: admin types the exact value/text, shown verbatim, never computed.
    //  - random: a dice formula (count D faces), rolled per band.
    //  - hybrid: a fixed base + one roll of a die, plus automatically half
    //    of that band's own total fighters.
    bandsFormula:{
      mode:['custom','random','hybrid','bonus'].includes(body?.bandsFormula?.mode)?body.bandsFormula.mode:'custom',
      customText:str(body?.bandsFormula?.customText,1000),
      adjacentText:str(body?.bandsFormula?.adjacentText,4000),
      adjacentTextBefore:str(body?.bandsFormula?.adjacentTextBefore,4000),
      bonusText:str(body?.bandsFormula?.bonusText,600),
      bonusTailColor:['green','yellow'].includes(body?.bandsFormula?.bonusTailColor)?body.bandsFormula.bonusTailColor:'',
      randomDiceCount:num(body?.bandsFormula?.randomDiceCount,1,10,1),
      randomDiceFaces:num(body?.bandsFormula?.randomDiceFaces,2,100,6),
      hybridBase:num(body?.bandsFormula?.hybridBase,0,50,0),
      hybridDieFaces:num(body?.bandsFormula?.hybridDieFaces,2,100,6),
      bonusBase:num(body?.bandsFormula?.bonusBase,0,50,4),
      bonusDieFaces:[0,3,6].includes(Number(body?.bandsFormula?.bonusDieFaces))?Number(body.bandsFormula.bonusDieFaces):0
    },
    // V-SCNPLAINRULES: same fix as specialRules — plain text, not a
    // "Threshold | Reward" list (which fragmented a pasted paragraph).
    underdogBonus:typeof body?.underdogBonus==='string'?str(body.underdogBonus,4000):(Array.isArray(body?.underdogBonus)?body.underdogBonus.slice(0,10).map(u=>[u?.threshold,u?.reward].filter(x=>typeof x==='string'&&x).join(' — ')).join('\n\n').slice(0,2000):''),
    deployment:{tableEdgeRule:str(body?.deployment?.tableEdgeRule,8000),zones:arrOf(body?.deployment?.zones,20,200),mapIds:Array.isArray(body?.deployment?.mapIds)?body.deployment.mapIds.filter(x=>typeof x==='string').slice(0,200):[]},
    experience:Array.isArray(body?.experience)?body.experience.slice(0,20).map(x=>({name:str(x?.name,400),text:str(x?.text,4000)})):[],
    objectives:{primary:str(body?.objectives?.primary,8000),secondary:str(body?.objectives?.secondary,8000)},
    endCondition:str(body?.endCondition,8000),
    // V-SCNNPC: neutral creatures (NPC profiles) the scenario brings — all of
    // them, or the players pick ONE of the listed profiles.
    npcs:{mode:body?.npcs?.mode==='choose'?'choose':'all',note:str(body?.npcs?.note,4000),list:Array.isArray(body?.npcs?.list)?body.npcs.list.slice(0,12).map(x=>({id:str(x?.id,120),name:str(x?.name,120),count:str(x?.count,20)})).filter(x=>x.id||x.name):[]},
    victory:{major:str(body?.victory?.major,4000),minor:str(body?.victory?.minor,4000),draw:str(body?.victory?.draw,4000)},
    rewards:arrOf(body?.rewards,30,8000),
    campaignSeries:{seriesId:str(body?.campaignSeries?.seriesId,120),seriesName:str(body?.campaignSeries?.seriesName,120),position:str(body?.campaignSeries?.position,20)},
    eventWindow:{start:str(body?.eventWindow?.start,40),end:str(body?.eventWindow?.end,40)},
    // Only real images: an uploaded data:image (png/jpeg/webp/gif) or an https URL.
    thumbnail:(()=>{const v=str(body?.thumbnail,2*1024*1024);return /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v)||/^https:\/\/[^\s"'<>]+$/.test(v)||/^\/api\/rule-images\/[0-9a-f-]{36}$/i.test(v)?v:''})(),
    thumbnailFocus:(()=>{const f=body?.thumbnailFocus;if(!f||typeof f!=='object')return null;const n=(v,lo,hi,d)=>{const x=Number(v);return Number.isFinite(x)?Math.max(lo,Math.min(hi,x)):d};return {x:n(f.x,0,1,0.5),y:n(f.y,0,1,0.5),zoom:n(f.zoom,1,2.5,1)}})()
  };
  const payload=JSON.stringify(definition);
  if(Buffer.byteLength(payload)>4*1024*1024)return {error:'DATA_TOO_LARGE'};
  return {name,category,categories,payload};
}

// V-IMGLINKS: lists carry a short link to each inline picture instead of the
// picture itself; the link (versioned by a hash of the picture) is served
// alone and cached for a year. Admin editing still reads the full scenario.
const imgVersion=d=>crypto.createHash('sha1').update(d).digest('hex').slice(0,12);
const sendDataImage=(res,d)=>{const m=/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(d||''));if(!m)return res.status(404).json({error:'NOT_FOUND'});res.setHeader('Content-Type',m[1]);res.setHeader('Cache-Control','public, max-age=31536000, s-maxage=31536000, immutable');res.send(Buffer.from(m[2],'base64'))};
const lightScenario=s=>{if(typeof s.thumbnail==='string'&&s.thumbnail.startsWith('data:'))s.thumbnail=`/api/scenarios/${s.id}/thumb?v=${imgVersion(s.thumbnail)}`;return s};
// V-STORYLOCK: a published scenario linked to a story episode that is still
// locked (campaign › Camps & story) stays out of the public feed until the
// GM opens one of its episodes (active or done). Admins get those through
// /api/admin/scenarios/story-hidden.
async function storyLockedScenarioIds(){const q=await pool.query("SELECT definition->'story' AS s FROM campaigns");const locked=new Set(),open=new Set();
  q.rows.forEach(r=>{const arcs=Array.isArray(r.s?.arcs)?r.s.arcs:[];arcs.forEach(a=>{const as=['locked','active','done'].includes(a?.state)?a.state:null;(Array.isArray(a?.episodes)?a.episodes:[]).forEach(e=>{if(!e?.scenarioId)return;const st=as||e.state;(st==='active'||st==='done'?open:locked).add(String(e.scenarioId))})})});
  open.forEach(id=>locked.delete(id));return locked}
app.get('/api/scenarios',requireDb,async(req,res,next)=>{
  // Public feed: published only, same semantics as /api/warbands/official.
  try{const q=await pool.query("SELECT id,name,category,categories,status,definition,created_at,updated_at FROM scenarios WHERE status='published' ORDER BY created_at ASC");let locked=new Set();try{locked=await storyLockedScenarioIds()}catch(e){}
    res.json({scenarios:q.rows.filter(r=>!locked.has(String(r.id))).map(toScenario).map(lightScenario)})}catch(e){next(e)}
});
app.get('/api/admin/scenarios/story-hidden',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const locked=[...await storyLockedScenarioIds()];if(!locked.length)return res.json({scenarios:[]});const q=await pool.query("SELECT id,name,category,categories,status,definition,created_at,updated_at FROM scenarios WHERE status='published' AND id::text = ANY($1::text[]) ORDER BY created_at ASC",[locked]);res.json({scenarios:q.rows.map(toScenario).map(lightScenario).map(x=>({...x,storyHidden:true}))})}catch(e){next(e)}
});
app.get('/api/scenarios/:id/thumb',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT definition->>'thumbnail' AS t FROM scenarios WHERE id=$1",[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});sendDataImage(res,q.rows[0].t)}catch(e){next(e)}
});

app.get('/api/admin/scenarios',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT id,name,category,categories,status,created_at,updated_at FROM scenarios ORDER BY created_at DESC');res.json({scenarios:q.rows.map(toScenario)})}catch(e){next(e)}
});

app.get('/api/admin/scenarios/:id',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT id,name,category,categories,status,definition,created_at,updated_at FROM scenarios WHERE id=$1',[req.params.id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    res.json({scenario:toScenario(q.rows[0])});
  }catch(e){next(e)}
});

app.post('/api/admin/scenarios',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateScenarioDefinition(req.body);
  if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  try{
    const base=slugify(v.name)||'scenario';
    let slug=base,suffix=1;
    // eslint-disable-next-line no-constant-condition
    while(true){
      const clash=await pool.query('SELECT 1 FROM scenarios WHERE slug=$1',[slug]);
      if(!clash.rowCount)break;
      slug=`${base}-${++suffix}`;
    }
    const id=crypto.randomUUID();
    const q=await pool.query('INSERT INTO scenarios(id,slug,name,category,categories,definition,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,name,category,categories,status,definition,created_at,updated_at',[id,slug,v.name,v.category,JSON.stringify(v.categories),v.payload,req.user.user_id]);
    res.status(201).json({scenario:toScenario(q.rows[0])});
  }catch(e){next(e)}
});

app.put('/api/admin/scenarios/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateScenarioDefinition(req.body);
  if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  try{
    const q=await pool.query('UPDATE scenarios SET name=$1,category=$2,categories=$3,definition=$4,updated_at=NOW() WHERE id=$5 RETURNING id,name,category,categories,status,definition,created_at,updated_at',[v.name,v.category,JSON.stringify(v.categories),v.payload,req.params.id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    res.json({scenario:toScenario(q.rows[0])});
  }catch(e){next(e)}
});

app.patch('/api/admin/scenarios/:id/status',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const status=req.body?.status;
  if(status!=='draft'&&status!=='published')return res.status(400).json({error:'INVALID_STATUS'});
  try{
    const prev=await pool.query('SELECT status,name FROM scenarios WHERE id=$1',[req.params.id]);
    const q=await pool.query('UPDATE scenarios SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status',[status,req.params.id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    if(status==='published'&&prev.rows[0]?.status!=='published')await addNews('scenario',`${prev.rows[0].name} — new scenario`,`/rules/scenarios/${req.params.id}`,req.user.user_id);
    res.json({ok:true,status:q.rows[0].status});
  }catch(e){next(e)}
});

app.delete('/api/admin/scenarios/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    const cur=await pool.query('SELECT status FROM scenarios WHERE id=$1',[req.params.id]);
    if(!cur.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    if(cur.rows[0].status!=='draft')return res.status(409).json({error:'MUST_UNPUBLISH_FIRST'});
    await pool.query('DELETE FROM scenarios WHERE id=$1',[req.params.id]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// ---- Campaigns (V-CAMPAIGNS) ----------------------------------------------
// Admins create and edit campaigns; players read the published ones and
// enter / withdraw their own warbands (one campaign per warband at a time).
const CAMPAIGN_COLOR=/^#[0-9a-f]{6}$/i;
// Join codes avoid look-alike characters (no O/0, I/1/L); lookups also treat
// O as 0 and I/L as 1, so older codes typed either way still match.
const CODE_ALPHABET='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const campaignCode=()=>Array.from(crypto.randomBytes(6),b=>CODE_ALPHABET[b%CODE_ALPHABET.length]).join('');
function validateCampaign(body){
  const name=String(body?.name||'').trim();
  if(!name||name.length>80)return {error:'INVALID_NAME'};
  const color=CAMPAIGN_COLOR.test(String(body?.color||''))?String(body.color):'#ff8a3d';
  const def=body?.definition&&typeof body.definition==='object'&&!Array.isArray(body.definition)?body.definition:{};
  const payload=JSON.stringify(def);
  if(Buffer.byteLength(payload)>2*1024*1024)return {error:'DATA_TOO_LARGE'};
  return {name,color,payload};
}
// V-ACTSECRET: the outcomes of an act (what happens if each camp wins) stay
// on the server until the GM closes the act; then only the winner's outcome
// is sent to players. Admin routes keep the full definition.
function publicCampaignDefinition(def){const d=def&&typeof def==='object'?def:{};const arcs=Array.isArray(d.story?.arcs)?d.story.arcs:null;if(!arcs)return d;
  return {...d,story:{...d.story,arcs:arcs.map(a=>{if(!a||typeof a!=='object')return a;const {outcomes,...rest}=a;const done=a.state==='done'&&a.winner&&outcomes&&outcomes[a.winner];return done?{...rest,outcomes:{[a.winner]:outcomes[a.winner]}}:rest})}}}
const toPublicCampaign=(row,members)=>({...toCampaign(row,members),definition:publicCampaignDefinition(row.definition||{}),joinCode:undefined});
const toCampaign=(row,members)=>({id:row.id,name:row.name,color:row.color,status:row.status,joinCode:row.join_code,definition:row.definition||{},createdAt:row.created_at,updatedAt:row.updated_at,...(members?{members}:{})});
const toMember=r=>({rosterId:r.roster_id,userId:r.user_id,username:r.username||'',rosterName:r.roster_name,faction:r.faction,stats:r.stats||{},joinedAt:r.joined_at,leftAt:r.left_at});
async function campaignMembers(id){const q=await pool.query('SELECT m.*,u.username FROM campaign_members m LEFT JOIN users u ON u.id=m.user_id WHERE m.campaign_id=$1 ORDER BY m.joined_at ASC',[id]);return q.rows.map(toMember)}
app.get('/api/campaigns',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT c.*,(SELECT COUNT(*) FROM campaign_members m WHERE m.campaign_id=c.id AND m.left_at IS NULL)::int AS member_count FROM campaigns c WHERE status='published' ORDER BY created_at ASC");res.json({campaigns:q.rows.map(r=>({...toPublicCampaign(r),memberCount:r.member_count}))})}catch(e){next(e)}
});
app.get('/api/campaigns/:id',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT * FROM campaigns WHERE id=$1 AND status='published'",[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});res.json({campaign:toPublicCampaign(q.rows[0],await campaignMembers(req.params.id))})}catch(e){next(e)}
});
// The signed-in player's entries (and the campaigns they are in).
app.get('/api/account/campaigns',requireDb,auth,async(req,res,next)=>{
  try{const q=await pool.query('SELECT m.*,c.name AS campaign_name,c.color AS campaign_color,c.status AS campaign_status FROM campaign_members m JOIN campaigns c ON c.id=m.campaign_id WHERE m.user_id=$1 ORDER BY m.joined_at DESC',[req.user.user_id]);res.json({entries:q.rows.map(r=>({...toMember(r),campaignId:r.campaign_id,campaignName:r.campaign_name,campaignColor:r.campaign_color,campaignStatus:r.campaign_status}))})}catch(e){next(e)}
});
async function joinCampaign(req,res,campaignRow){
  const rosterId=String(req.body?.rosterId||'').trim().slice(0,120);
  if(!rosterId)return res.status(400).json({error:'INVALID_ROSTER'});
  const rosterName=String(req.body?.rosterName||'').trim().slice(0,80),faction=String(req.body?.faction||'').trim().slice(0,80);
  const other=await pool.query('SELECT campaign_id FROM campaign_members WHERE user_id=$1 AND roster_id=$2 AND left_at IS NULL AND campaign_id<>$3',[req.user.user_id,rosterId,campaignRow.id]);
  if(other.rowCount)return res.status(409).json({error:'ALREADY_IN_A_CAMPAIGN'});
  const taken=await pool.query('SELECT user_id FROM campaign_members WHERE campaign_id=$1 AND roster_id=$2',[campaignRow.id,rosterId]);
  if(taken.rowCount&&taken.rows[0].user_id!==req.user.user_id)return res.status(409).json({error:'ROSTER_ID_TAKEN'});
  await pool.query(`INSERT INTO campaign_members(campaign_id,roster_id,user_id,roster_name,faction) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (campaign_id,roster_id) DO UPDATE SET roster_name=EXCLUDED.roster_name,faction=EXCLUDED.faction,left_at=NULL,joined_at=CASE WHEN campaign_members.left_at IS NULL THEN campaign_members.joined_at ELSE NOW() END`,[campaignRow.id,rosterId,req.user.user_id,rosterName,faction]);
  res.json({ok:true,campaign:{id:campaignRow.id,name:campaignRow.name,color:campaignRow.color}});
}
app.post('/api/campaigns/:id/join',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const q=await pool.query("SELECT * FROM campaigns WHERE id=$1 AND status='published'",[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});await joinCampaign(req,res,q.rows[0])}catch(e){next(e)}
});
app.post('/api/campaigns/join-code',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const code=String(req.body?.code||'').replace(/\s+/g,'').toUpperCase();const q=await pool.query("SELECT * FROM campaigns WHERE translate(upper(join_code),'OIL','011')=translate($1,'OIL','011') AND status='published'",[code]);if(!q.rowCount)return res.status(404).json({error:'CODE_NOT_FOUND'});await joinCampaign(req,res,q.rows[0])}catch(e){next(e)}
});
app.post('/api/campaigns/:id/leave',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const rosterId=String(req.body?.rosterId||'');const q=await pool.query('UPDATE campaign_members SET left_at=NOW() WHERE campaign_id=$1 AND roster_id=$2 AND user_id=$3 AND left_at IS NULL',[req.params.id,rosterId,req.user.user_id]);res.json({ok:true,left:q.rowCount})}catch(e){next(e)}
});
// An admin or the campaign's creator withdraws any warband from it (same as
// the player's own 'leave': the entry is kept, marked left, so its history
// stays; the player's copy drops the campaign link on its next sync).
app.post('/api/campaigns/:id/members/remove',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const rosterId=String(req.body?.rosterId||'');const c=await pool.query('SELECT created_by FROM campaigns WHERE id=$1',[req.params.id]);if(!c.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    if(!req.user.is_admin&&c.rows[0].created_by!==req.user.user_id)return res.status(403).json({error:'NOT_ALLOWED'});
    const q=await pool.query('UPDATE campaign_members SET left_at=NOW() WHERE campaign_id=$1 AND roster_id=$2 AND left_at IS NULL',[req.params.id,rosterId]);res.json({ok:true,removed:q.rowCount})}catch(e){next(e)}
});
// V-CAMPMARKET2: shared campaign market + auction house (see schema.sql).
const toTrade=r=>({id:r.id,kind:r.kind,status:r.status,rosterId:r.roster_id,rosterName:r.roster_name,mine:false,userId:r.user_id,itemName:r.item_name,item:r.item||null,price:r.price,note:r.note,otherRosterId:r.other_roster_id,otherRosterName:r.other_roster_name,otherUserId:r.other_user_id,collected:r.collected,createdAt:r.created_at,updatedAt:r.updated_at});
async function campaignMemberOk(cid,rosterId,userId){const q=await pool.query('SELECT 1 FROM campaign_members WHERE campaign_id=$1 AND roster_id=$2 AND user_id=$3 AND left_at IS NULL',[cid,String(rosterId||''),userId]);return q.rowCount>0}
const marketKey=k=>String(k||'').trim().toLowerCase().slice(0,120);
app.get('/api/campaigns/:id/market',requireDb,async(req,res,next)=>{
  try{const m=await pool.query('SELECT * FROM campaign_markets WHERE campaign_id=$1',[req.params.id]);const t=await pool.query("SELECT * FROM campaign_trades WHERE campaign_id=$1 AND (status='open' OR (status='done' AND (collected=FALSE OR updated_at>NOW()-INTERVAL '30 days'))) ORDER BY created_at DESC LIMIT 300",[req.params.id]);
    res.json({stock:m.rows[0]?.stock||null,initial:m.rows[0]?.initial||null,premium:m.rows[0]?.premium||{},stockedAt:m.rows[0]?.stocked_at||null,trades:t.rows.map(toTrade)})}catch(e){next(e)}
});
app.put('/api/admin/campaigns/:id/market',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const stock=req.body?.stock&&typeof req.body.stock==='object'?req.body.stock:{};const clean={};Object.entries(stock).slice(0,3000).forEach(([k,v])=>{const n=Math.max(0,Math.min(999,Math.floor(Number(v)||0)));clean[marketKey(k)]=n});
    await pool.query(`INSERT INTO campaign_markets(campaign_id,stock,initial,stocked_at) VALUES($1,$2,$2,NOW()) ON CONFLICT (campaign_id) DO UPDATE SET stock=EXCLUDED.stock,initial=EXCLUDED.initial,stocked_at=NOW()`,[req.params.id,JSON.stringify(clean)]);res.json({ok:true,stock:clean})}catch(e){next(e)}
});
// Admin top-up of the shared stock: refill a % of each item's stocked quantity,
// add N to every item, or set one item's quantity. No ceiling.
app.post('/api/admin/campaigns/:id/market/adjust',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const b=req.body||{};const q=await pool.query('SELECT stock,initial FROM campaign_markets WHERE campaign_id=$1',[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_STOCKED'});
    const stock={...(q.rows[0].stock||{})},initial=q.rows[0].initial||{};const clamp=n=>Math.max(0,Math.min(9999,Math.floor(n)));
    if(b.mode==='percent'){const pct=Math.max(0,Math.min(1000,Number(b.value)||0));Object.keys(initial).forEach(k=>{stock[k]=clamp(Number(stock[k]||0)+Math.ceil(Number(initial[k]||0)*pct/100))})}
    else if(b.mode==='add'){const n=Math.max(-999,Math.min(999,Math.round(Number(b.value)||0)));Object.keys(stock).forEach(k=>{stock[k]=clamp(Number(stock[k]||0)+n)})}
    else if(b.mode==='set'){const k=marketKey(b.key);if(!k)return res.status(400).json({error:'INVALID_ITEM'});stock[k]=clamp(Number(b.value)||0)}
    else return res.status(400).json({error:'INVALID_MODE'});
    await pool.query('UPDATE campaign_markets SET stock=$2 WHERE campaign_id=$1',[req.params.id,JSON.stringify(stock)]);res.json({ok:true,stock})}catch(e){next(e)}
});
app.post('/api/campaigns/:id/market/take',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{if(!await campaignMemberOk(req.params.id,req.body?.rosterId,req.user.user_id))return res.status(403).json({error:'NOT_A_MEMBER'});const k=marketKey(req.body?.key);
    const q=await pool.query(`UPDATE campaign_markets SET stock=jsonb_set(stock,ARRAY[$2::text],to_jsonb((stock->>$2::text)::int-1)) WHERE campaign_id=$1 AND COALESCE((stock->>$2::text)::int,0)>0 RETURNING stock`,[req.params.id,k]);
    if(!q.rowCount)return res.status(409).json({error:'SOLD_OUT'});res.json({ok:true,stock:q.rows[0].stock})}catch(e){next(e)}
});
app.post('/api/campaigns/:id/market/give',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{if(!await campaignMemberOk(req.params.id,req.body?.rosterId,req.user.user_id))return res.status(403).json({error:'NOT_A_MEMBER'});const k=marketKey(req.body?.key);
    const q=await pool.query(`UPDATE campaign_markets SET stock=jsonb_set(stock,ARRAY[$2::text],to_jsonb(COALESCE((stock->>$2::text)::int,0)+1)) WHERE campaign_id=$1 AND stock ? $2::text RETURNING stock`,[req.params.id,k]);
    res.json({ok:true,stock:q.rows[0]?.stock||null})}catch(e){next(e)}
});
// V-MARKETSELL: a player sells a (non-exclusive) item into the shared market.
// Already stocked: +1 copy, and a premium it still carries shrinks by 10 %
// (down to the base price). Not stocked yet: it enters with 1 copy at a 50 %
// premium. The answer says which case applied, so the client pays the seller
// accordingly (half the current price, or 75 % of the base price).
app.post('/api/campaigns/:id/market/sell',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  const client=await pool.connect();
  try{if(!await campaignMemberOk(req.params.id,req.body?.rosterId,req.user.user_id))return res.status(403).json({error:'NOT_A_MEMBER'});const k=marketKey(req.body?.key);if(!k)return res.status(400).json({error:'INVALID_ITEM'});
    await client.query('BEGIN');
    const q=await client.query('SELECT stock,premium FROM campaign_markets WHERE campaign_id=$1 FOR UPDATE',[req.params.id]);
    if(!q.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'NOT_STOCKED'})}
    const stock={...(q.rows[0].stock||{})},premium={...(q.rows[0].premium||{})};
    const present=Object.prototype.hasOwnProperty.call(stock,k);const before=Number(premium[k])||1;
    if(present){stock[k]=Math.min(9999,Math.floor(Number(stock[k]||0))+1);if(premium[k]!=null){const next=Math.round(before*0.9*10000)/10000;if(next<=1.0001)delete premium[k];else premium[k]=next}}
    else{stock[k]=1;premium[k]=1.5}
    await client.query('UPDATE campaign_markets SET stock=$2,premium=$3 WHERE campaign_id=$1',[req.params.id,JSON.stringify(stock),JSON.stringify(premium)]);
    await client.query('COMMIT');
    res.json({ok:true,present,premiumBefore:before,stock,premium})}
  catch(e){try{await client.query('ROLLBACK')}catch(_){}next(e)}finally{client.release()}
});
app.post('/api/campaigns/:id/trades',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const b=req.body||{};if(!await campaignMemberOk(req.params.id,b.rosterId,req.user.user_id))return res.status(403).json({error:'NOT_A_MEMBER'});const kind=b.kind==='request'?'request':'offer';const price=Math.max(0,Math.min(100000,Math.floor(Number(b.price)||0)));const itemName=String(b.itemName||'').trim().slice(0,120);if(!itemName)return res.status(400).json({error:'INVALID_ITEM'});
    const item=kind==='offer'&&b.item&&typeof b.item==='object'?b.item:null;if(item&&Buffer.byteLength(JSON.stringify(item))>20000)return res.status(413).json({error:'DATA_TOO_LARGE'});
    const q=await pool.query('INSERT INTO campaign_trades(id,campaign_id,kind,roster_id,roster_name,user_id,item_name,item,price,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',[crypto.randomUUID(),req.params.id,kind,String(b.rosterId),String(b.rosterName||'').slice(0,80),req.user.user_id,itemName,item?JSON.stringify(item):null,price,String(b.note||'').slice(0,300)]);res.json({trade:toTrade(q.rows[0])})}catch(e){next(e)}
});
// The other side fills an open trade: buys an offer, or answers a request with an item.
app.post('/api/campaigns/:id/trades/:tid/accept',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const b=req.body||{};if(!await campaignMemberOk(req.params.id,b.rosterId,req.user.user_id))return res.status(403).json({error:'NOT_A_MEMBER'});const item=b.item&&typeof b.item==='object'?b.item:null;if(item&&Buffer.byteLength(JSON.stringify(item))>20000)return res.status(413).json({error:'DATA_TOO_LARGE'});
    const q=await pool.query(`UPDATE campaign_trades SET status='done',other_roster_id=$3,other_roster_name=$4,other_user_id=$5,item=CASE WHEN kind='request' THEN $6::jsonb ELSE item END,updated_at=NOW() WHERE id=$2 AND campaign_id=$1 AND status='open' AND roster_id<>$3 AND (kind='offer' OR $6::jsonb IS NOT NULL) RETURNING *`,[req.params.id,req.params.tid,String(b.rosterId),String(b.rosterName||'').slice(0,80),req.user.user_id,item?JSON.stringify(item):null]);
    if(!q.rowCount)return res.status(409).json({error:'TRADE_GONE'});res.json({trade:toTrade(q.rows[0])})}catch(e){next(e)}
});
app.post('/api/campaigns/:id/trades/:tid/cancel',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const q=await pool.query(`UPDATE campaign_trades SET status='cancelled',updated_at=NOW() WHERE id=$2 AND campaign_id=$1 AND status='open' AND user_id=$3 RETURNING *`,[req.params.id,req.params.tid,req.user.user_id]);if(!q.rowCount)return res.status(409).json({error:'TRADE_GONE'});res.json({trade:toTrade(q.rows[0])})}catch(e){next(e)}
});
// The poster collects a filled trade once (gold for an offer, the item for a request).
app.post('/api/campaigns/:id/trades/:tid/collect',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const q=await pool.query(`UPDATE campaign_trades SET collected=TRUE,updated_at=NOW() WHERE id=$2 AND campaign_id=$1 AND status='done' AND collected=FALSE AND user_id=$3 RETURNING *`,[req.params.id,req.params.tid,req.user.user_id]);if(!q.rowCount)return res.status(409).json({error:'TRADE_GONE'});res.json({trade:toTrade(q.rows[0])})}catch(e){next(e)}
});
// V-CAMPBATTLES: battle log of a campaign (see schema.sql).
const toBattle=r=>({id:r.id,createdBy:r.created_by,playedOn:r.played_on,scenario:r.scenario,sides:r.sides||[],report:r.report,hero:r.hero,conditions:r.conditions,confirmations:r.confirmations||{},status:r.status,createdAt:r.created_at});
function cleanBattleSides(raw){return (Array.isArray(raw)?raw:[]).slice(0,8).map(s=>({rosterId:String(s?.rosterId||'').slice(0,120),rosterName:String(s?.rosterName||'').slice(0,80),result:['win','draw','loss'].includes(s?.result)?s.result:'draw',points:Math.max(-999,Math.min(999,Math.round(Number(s?.points)||0))),...(s?.ep?{ep:String(s.ep).slice(0,40),camp:String(s?.camp||'').slice(0,40),obj:Math.max(0,Math.min(99,Math.round(Number(s?.obj)||0)))}:{})})).filter(s=>s.rosterId)}
app.get('/api/campaigns/:id/battles',requireDb,async(req,res,next)=>{
  try{const q=await pool.query('SELECT * FROM campaign_battles WHERE campaign_id=$1 ORDER BY COALESCE(played_on,created_at::date) DESC, created_at DESC LIMIT 300',[req.params.id]);res.json({battles:q.rows.map(toBattle)})}catch(e){next(e)}
});
app.post('/api/campaigns/:id/battles',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const b=req.body||{};const sides=cleanBattleSides(b.sides);if(sides.length<2)return res.status(400).json({error:'TWO_WARBANDS_NEEDED'});
    const mem=await pool.query('SELECT roster_id,user_id FROM campaign_members WHERE campaign_id=$1 AND left_at IS NULL',[req.params.id]);const owner=new Map(mem.rows.map(r=>[r.roster_id,r.user_id]));
    if(!sides.every(s=>owner.has(s.rosterId)))return res.status(400).json({error:'NOT_A_MEMBER'});
    if(!req.user.is_admin&&!sides.some(s=>owner.get(s.rosterId)===req.user.user_id))return res.status(403).json({error:'NOT_YOUR_BATTLE'});
    const conf={};sides.forEach(s=>{if(owner.get(s.rosterId)===req.user.user_id)conf[s.rosterId]=true});const status=sides.every(s=>conf[s.rosterId])?'confirmed':'pending';
    const d=/^\d{4}-\d{2}-\d{2}$/.test(String(b.playedOn||''))?b.playedOn:null;
    const q=await pool.query('INSERT INTO campaign_battles(id,campaign_id,created_by,played_on,scenario,sides,report,hero,conditions,confirmations,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[crypto.randomUUID(),req.params.id,req.user.user_id,d,String(b.scenario||'').slice(0,160),JSON.stringify(sides),String(b.report||'').slice(0,8000),String(b.hero||'').slice(0,120),String(b.conditions||'').slice(0,300),JSON.stringify(conf),status]);
    res.json({battle:toBattle(q.rows[0])})}catch(e){next(e)}
});
// A side's owner confirms (or disputes) the result.
app.post('/api/campaigns/:id/battles/:bid/confirm',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const agree=req.body?.agree!==false;const q=await pool.query('SELECT * FROM campaign_battles WHERE id=$1 AND campaign_id=$2',[req.params.bid,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    const bt=q.rows[0];const mem=await pool.query('SELECT roster_id FROM campaign_members WHERE campaign_id=$1 AND user_id=$2 AND left_at IS NULL',[req.params.id,req.user.user_id]);const mine=new Set(mem.rows.map(r=>r.roster_id));
    const sides=bt.sides||[];const conf={...(bt.confirmations||{})};let touched=false;sides.forEach(s=>{if(mine.has(s.rosterId)){conf[s.rosterId]=agree;touched=true}});if(!touched)return res.status(403).json({error:'NOT_YOUR_BATTLE'});
    const status=sides.some(s=>conf[s.rosterId]===false)?'disputed':sides.every(s=>conf[s.rosterId]===true)?'confirmed':'pending';
    const u=await pool.query('UPDATE campaign_battles SET confirmations=$2,status=$3,updated_at=NOW() WHERE id=$1 RETURNING *',[bt.id,JSON.stringify(conf),status]);res.json({battle:toBattle(u.rows[0])})}catch(e){next(e)}
});
app.put('/api/admin/campaigns/:id/battles/:bid',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const b=req.body||{};const sides=cleanBattleSides(b.sides);const status=['confirmed','pending','disputed'].includes(b.status)?b.status:'confirmed';const d=/^\d{4}-\d{2}-\d{2}$/.test(String(b.playedOn||''))?b.playedOn:null;
    const q=await pool.query('UPDATE campaign_battles SET played_on=$3,scenario=$4,sides=$5,report=$6,hero=$7,conditions=$8,status=$9,updated_at=NOW() WHERE id=$1 AND campaign_id=$2 RETURNING *',[req.params.bid,req.params.id,d,String(b.scenario||'').slice(0,160),JSON.stringify(sides),String(b.report||'').slice(0,8000),String(b.hero||'').slice(0,120),String(b.conditions||'').slice(0,300),status]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});res.json({battle:toBattle(q.rows[0])})}catch(e){next(e)}
});
app.delete('/api/campaigns/:id/battles/:bid',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const q=await pool.query('DELETE FROM campaign_battles WHERE id=$1 AND campaign_id=$2 AND (created_by=$3 OR $4::boolean) RETURNING id',[req.params.bid,req.params.id,req.user.user_id,!!req.user.is_admin]);if(!q.rowCount)return res.status(403).json({error:'NOT_ALLOWED'});res.json({ok:true})}catch(e){next(e)}
});
// Updates the public line of the player's own entry (name, rating…).
app.put('/api/campaigns/:id/entry',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{const rosterId=String(req.body?.rosterId||'');const stats=req.body?.stats&&typeof req.body.stats==='object'?req.body.stats:{};if(Buffer.byteLength(JSON.stringify(stats))>64000)return res.status(413).json({error:'DATA_TOO_LARGE'});
    const q=await pool.query('UPDATE campaign_members SET roster_name=COALESCE($4,roster_name),stats=$5 WHERE campaign_id=$1 AND roster_id=$2 AND user_id=$3 RETURNING roster_id',[req.params.id,rosterId,req.user.user_id,req.body?.rosterName?String(req.body.rosterName).slice(0,80):null,JSON.stringify(stats)]);res.json({ok:true,updated:q.rowCount})}catch(e){next(e)}
});
app.get('/api/admin/campaigns',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT * FROM campaigns ORDER BY created_at DESC');res.json({campaigns:q.rows.map(r=>toCampaign(r))})}catch(e){next(e)}
});
app.get('/api/admin/campaigns/:id',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT * FROM campaigns WHERE id=$1',[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});res.json({campaign:toCampaign(q.rows[0],await campaignMembers(req.params.id))})}catch(e){next(e)}
});
app.post('/api/admin/campaigns',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateCampaign(req.body);if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  try{let code=campaignCode();for(let i=0;i<5;i++){const c=await pool.query('SELECT 1 FROM campaigns WHERE join_code=$1',[code]);if(!c.rowCount)break;code=campaignCode()}
    const q=await pool.query('INSERT INTO campaigns(id,name,color,join_code,definition,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[crypto.randomUUID(),v.name,v.color,code,v.payload,req.user.user_id]);res.status(201).json({campaign:toCampaign(q.rows[0])})}catch(e){next(e)}
});
app.put('/api/admin/campaigns/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateCampaign(req.body);if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  try{const q=await pool.query('UPDATE campaigns SET name=$1,color=$2,definition=$3,updated_at=NOW() WHERE id=$4 RETURNING *',[v.name,v.color,v.payload,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});res.json({campaign:toCampaign(q.rows[0])})}catch(e){next(e)}
});
app.patch('/api/admin/campaigns/:id/status',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const status=req.body?.status==='published'?'published':'draft';
  try{const prev=await pool.query('SELECT status,name FROM campaigns WHERE id=$1',[req.params.id]);const q=await pool.query('UPDATE campaigns SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status',[status,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});if(status==='published'&&prev.rows[0]?.status!=='published')await addNews('campaign',`${prev.rows[0].name} — campaign opened`,`/rules/campaign/${req.params.id}`,req.user.user_id);res.json({ok:true,status})}catch(e){next(e)}
});
app.post('/api/admin/campaigns/:id/code',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const code=campaignCode();const q=await pool.query('UPDATE campaigns SET join_code=$1 WHERE id=$2 RETURNING join_code',[code,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});res.json({joinCode:q.rows[0].join_code})}catch(e){next(e)}
});
app.delete('/api/admin/campaigns/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const cur=await pool.query('SELECT status FROM campaigns WHERE id=$1',[req.params.id]);if(!cur.rowCount)return res.status(404).json({error:'NOT_FOUND'});if(cur.rows[0].status!=='draft')return res.status(409).json({error:'MUST_UNPUBLISH_FIRST'});await pool.query('DELETE FROM campaigns WHERE id=$1',[req.params.id]);res.json({ok:true})}catch(e){next(e)}
});

// ---- Home page: site news + Active Event (V-HOME) -------------------------
const NEWS_KINDS=['warband','hired-sword','fighter','campaign','scenario','update'];
async function addNews(kind,title,link,userId){
  try{await pool.query('INSERT INTO site_news(id,kind,title,link,created_by) VALUES($1,$2,$3,$4,$5)',[crypto.randomUUID(),NEWS_KINDS.includes(kind)?kind:'update',String(title||'').slice(0,160),String(link||'').slice(0,300),userId||null])}catch(e){console.warn('addNews failed',e.message)}
}
const toNews=r=>({id:r.id,kind:r.kind,title:r.title,link:r.link,createdAt:r.created_at});
const warriorIsHS=w=>!!w&&(w.hiredSword===true||w.type==='Hired Sword');
// New warriors of an edited, published warband become news — Hired Swords
// on their own, others as "X joins <warband>".
async function newsForWarbandEdit(name,status,before,after,userId){
  if(status!=='published')return;
  const old=new Set((before?.warriors||[]).map(w=>String(w?.name||'').toLowerCase()));
  for(const w of (after?.warriors||[])){
    const n=String(w?.name||'');if(!n||old.has(n.toLowerCase()))continue;
    if(warriorIsHS(w))await addNews('hired-sword',`${n} — new Hired Sword`,'/rules/warbands/hired-swords',userId);
    else if(name!==CONTENT_POOL_WARBAND_NAME)await addNews('fighter',`${n} joins ${name}`,'',userId);
  }
}
// ---- Quests library (V-QUESTS): admin-edited quest trees, public read ----
app.get('/api/quests',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value,updated_at FROM site_settings WHERE key='questLibrary'");res.json({library:q.rowCount?q.rows[0].value:null,updatedAt:q.rowCount?q.rows[0].updated_at:null})}catch(e){next(e)}
});
// V-TROPHIES: custom trophy library (admin-uploaded pictures, stored as
// rule_images and referenced here by id) for completed Great Quests.
app.get('/api/trophies',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='trophyLibrary'");res.json({library:q.rowCount?q.rows[0].value:{trophies:[]}})}catch(e){next(e)}
});
app.put('/api/admin/trophies',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const list=Array.isArray(req.body?.library?.trophies)?req.body.library.trophies:null;
  if(!list||list.length>200)return res.status(400).json({error:'INVALID_TROPHIES'});
  const clean={trophies:list.map(t=>({id:String(t?.id||'').slice(0,60),name:String(t?.name||'').slice(0,80),imageId:String(t?.imageId||'').slice(0,36)})).filter(t=>t.id&&/^[0-9a-f-]{36}$/i.test(t.imageId))};
  try{await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('trophyLibrary',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify(clean)]);res.json({library:clean})}catch(e){next(e)}
});
// V-MUTATIONS: one mutation library for the site (Custom › Mutations).
function sanitizeMutationLibrary(v){const src=v&&typeof v==='object'?v:{};const str=(x,n)=>String(x??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,n);
  const mutations=(Array.isArray(src.mutations)?src.mutations:[]).slice(0,300).map(m=>{const a=m?.attack&&typeof m.attack==='object'?{range:str(m.attack.range,24),strength:str(m.attack.strength,12),ap:str(m.attack.ap,12),damage:str(m.attack.damage,12),traits:str(m.attack.traits,200)}:null;
    return {id:str(m?.id,60),name:str(m?.name,80),cost:Math.max(0,Math.min(9999,Math.round(Number(m?.cost)||0))),factions:(Array.isArray(m?.factions)?m.factions:[]).slice(0,300).map(x=>str(x,120)).filter(Boolean),text:str(m?.text,4000),rules:(Array.isArray(m?.rules)?m.rules:[]).slice(0,20).map(x=>str(x,80)).filter(Boolean),attack:a}}).filter(m=>m.id&&m.name);
  const grantSkills=(Array.isArray(src.grantSkills)?src.grantSkills:[]).slice(0,100).map(x=>str(x,80)).filter(Boolean);return {mutations,grantSkills}}
app.get('/api/mutations',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='mutationLibrary'");res.json({library:sanitizeMutationLibrary(q.rows[0]?.value)})}catch(e){next(e)}
});
app.put('/api/admin/mutations',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const library=sanitizeMutationLibrary(req.body?.library);const json=JSON.stringify(library);if(Buffer.byteLength(json)>1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
    await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('mutationLibrary',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[json]);res.json({library})}catch(e){next(e)}
});
app.get('/api/admin/quests/backup',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value,updated_at FROM site_settings WHERE key='questLibraryBackup'");res.json({library:q.rowCount?q.rows[0].value:null,updatedAt:q.rowCount?q.rows[0].updated_at:null})}catch(e){next(e)}
});
app.put('/api/admin/quests',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const clip=(v,n)=>String(v??'').slice(0,n);
  const lib=req.body?.library;
  try{
    // V-QUESTGUARD: refuse a save made from a stale editor (the library was
    // saved elsewhere since it loaded), and keep the previous library as a
    // backup so an accidental overwrite can be restored.
    const cur=await pool.query("SELECT value,updated_at FROM site_settings WHERE key='questLibrary'");
    const curStamp=cur.rowCount?new Date(cur.rows[0].updated_at).toISOString():null;
    const sent=req.body?.expectedUpdatedAt?new Date(req.body.expectedUpdatedAt).toISOString():null;
    if(curStamp&&sent!==curStamp)return res.status(409).json({error:'QUESTS_STALE'});
    if(cur.rowCount)await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('questLibraryBackup',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify(cur.rows[0].value)]);
    if(lib===null){await pool.query("DELETE FROM site_settings WHERE key='questLibrary'");return res.json({library:null})}
    const trees=Array.isArray(lib?.trees)?lib.trees:null;
    if(!trees||trees.length>60)return res.status(400).json({error:'INVALID_QUESTS'});
    const scope=sc=>{if(!sc||typeof sc!=='object')return undefined;const factions=(Array.isArray(sc.factions)?sc.factions:[]).slice(0,200).map(x=>clip(x,120)).filter(Boolean);const fighters=(Array.isArray(sc.fighters)?sc.fighters:[]).slice(0,200).map(e=>({factionId:clip(e?.factionId,120),name:clip(e?.name,80)})).filter(e=>e.name);const races=(Array.isArray(sc.races)?sc.races:[]).slice(0,60).map(x=>clip(x,60)).filter(Boolean);return factions.length||fighters.length||races.length?{factions,fighters,...(races.length?{races}:{})}:undefined};
    const universalXp=(Array.isArray(lib?.universalXp)?lib.universalXp:[]).slice(0,40).map(l=>({id:clip(l?.id,60),name:clip(l?.name,120),xp:Math.max(0,Math.min(10,Math.round(Number(l?.xp)||0))),repeatable:!!l?.repeatable})).filter(l=>l.id&&l.name);
    const clean={...(Array.isArray(lib?.universalXp)?{universalXp}:{}),trees:trees.map(t=>({id:clip(t?.id,60),scope:scope(t?.scope),ignoreSkills:!!t?.ignoreSkills,name:clip(t?.name,60),icon:clip(t?.icon,4),color:clip(t?.color,16),caster:!!t?.caster,requireAll:!!t?.requireAll,...(typeof t?.leaderOnly==='boolean'?{leaderOnly:t.leaderOnly}:{}),skillTrees:(Array.isArray(t?.skillTrees)?t.skillTrees:[]).slice(0,20).map(x=>clip(x,60)),quests:(Array.isArray(t?.quests)?t.quests:[]).slice(0,20).map(q=>({id:clip(q?.id,60),scope:scope(q?.scope),name:clip(q?.name,80),text:clip(q?.text,400),xp:Math.max(0,Math.min(10,Math.round(Number(q?.xp)||0)))}))})).filter(t=>t.id&&t.name)};
    const w=await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('questLibrary',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW() RETURNING updated_at",[JSON.stringify(clean)]);
    res.json({library:clean,updatedAt:w.rows[0]?.updated_at||null});
  }catch(e){next(e)}
});
app.get('/api/home',requireDb,async(req,res,next)=>{
  try{
    const n=await pool.query('SELECT * FROM site_news ORDER BY created_at DESC LIMIT 12');
    const e=await pool.query("SELECT value,updated_at FROM site_settings WHERE key='activeEvent'");
    res.json({news:n.rows.map(toNews),event:e.rowCount?{...e.rows[0].value,updatedAt:e.rows[0].updated_at}:null});
  }catch(e){next(e)}
});
app.put('/api/admin/home/event',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const b=req.body||{};const clip=(v,n)=>String(v||'').slice(0,n);
  const value={title:clip(b.title,120),text:clip(b.text,2000),campaignId:clip(b.campaignId,80),link:clip(b.link,300),label:clip(b.label,40)};
  try{
    if(!value.title&&!value.text){await pool.query("DELETE FROM site_settings WHERE key='activeEvent'");return res.json({event:null})}
    await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('activeEvent',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify(value)]);
    res.json({event:value});
  }catch(e){next(e)}
});
app.post('/api/admin/news',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const title=String(req.body?.title||'').trim();if(!title)return res.status(400).json({error:'INVALID_TITLE'});
  try{await addNews(req.body?.kind||'update',title,req.body?.link||'',req.user.user_id);res.status(201).json({ok:true})}catch(e){next(e)}
});
app.delete('/api/admin/news/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{await pool.query('DELETE FROM site_news WHERE id=$1',[req.params.id]);res.json({ok:true})}catch(e){next(e)}
});

// ---- Deployment maps (admin-managed library of numbered map images) ------
// A map is EITHER an uploaded raster image (inline data URL, same convention
// app.js already uses for fighter/warband portraits) OR a vector map built
// in the admin's own in-browser map builder (V-MAPBUILDER2) — a small shape
// list on a fixed 48"x48" or 48"x72" table, rendered client-side as flat
// SVG, so nothing here depends on any outside artwork. Visible to everyone
// (needed to render a drawn card in Play), writable by admins.
const toDeploymentMap=row=>({id:row.id,number:row.number,name:row.name,image:row.image,shapes:row.shapes&&row.shapes.tableInches&&Array.isArray(row.shapes.items)?row.shapes:{tableInches:{w:48,h:48},items:[]}});
const DEPLOY_SHAPE_TYPES=['circle','rect','tri','line','token','text'];
const DEPLOY_PALETTE_KEYS=['accent','accent2','muted','danger','info','wip','arcane','line','text'];
const DEPLOY_TOKEN_ICONS=['dot','star','skull','flag','cross','chest','warning','ring'];
// V-MAPFIELDLOSS: the client (assets/app.js) always works with the 48"x72"
// table expressed in ITS OWN landscape convention ({w:72,h:48} — see its own
// DEPLOY_TABLE_SIZES and mapShapesToLandscape, which runs unconditionally on
// every map-builder load) — never the portrait {w:48,h:72} this list used to
// require. Every save of a non-square map therefore failed this exact-match
// check, silently fell back to the 48x48 default, and corrupted the table's
// whole coordinate space (positions shifting/landing off-canvas, reading as
// "shapes disappeared"). Both orientations are accepted here so a save never
// depends on which convention happened to be in memory, and legacy rows
// saved the old (portrait) way still match too.
const DEPLOY_TABLE_SIZES=[{w:48,h:48},{w:48,h:72},{w:72,h:48}];
function validateDeploymentShapes(raw){
  const tiRaw=raw?.tableInches;
  const tableInches=DEPLOY_TABLE_SIZES.find(s=>s.w===+tiRaw?.w&&s.h===+tiRaw?.h)||{w:48,h:48};
  const num=v=>Number.isFinite(+v)?+v:0;
  const str=(v,max)=>typeof v==='string'?v.slice(0,max):'';
  const col=v=>DEPLOY_PALETTE_KEYS.includes(v)?v:'accent';
  // V-MAPFIELDLOSS: these optional per-item fields are genuine, user-set map-
  // builder state (arrival-marker glyph, "circle outline hidden" toggle,
  // per-axis "don't show the wall-distance number" toggle, border anchoring
  // for circles) that the client reads back on every render/resize — they
  // were being silently dropped on every save because this validator never
  // copied them through, which is also why "only some shapes" looked broken
  // (only the ones actually using one of these optional fields).
  const bool=v=>v===true;
  // V-AXISANCHOR: an axis can be independently unset (null) — e.g. a circle
  // pinned to the vertical center line (fx:0.5) with its Y free to keep a
  // fixed wall distance (fy:null). The old check ran every axis through
  // fracs.includes(+v.fx) — and +null is 0, which IS one of the fracs — so a
  // free axis was silently coerced into "locked at 0%" on every save,
  // corrupting the per-axis anchor the moment it left the client. Each axis
  // is now validated independently, with null staying null.
  const anchorAxis=f=>{
    if(f==null)return null;
    const fracs=[0,0.25,0.5,0.75,1];
    return fracs.includes(+f)?+f:null;
  };
  const anchor=v=>{
    if(!v||typeof v!=='object')return null;
    const fx=anchorAxis(v.fx),fy=anchorAxis(v.fy);
    if(fx==null&&fy==null)return null;
    return {fx,fy};
  };
  const items=(Array.isArray(raw?.items)?raw.items:[]).slice(0,120).map(it=>{
    if(!DEPLOY_SHAPE_TYPES.includes(it?.type))return null;
    const base={type:it.type,color:col(it.color),label:str(it.label,60)};
    if(it.type==='circle'){
      const o={...base,cx:num(it.cx),cy:num(it.cy),r:Math.max(4,num(it.r))};
      if(it.marker==='turn1'||it.marker==='turn2')o.marker=it.marker;
      if(bool(it.noCircle))o.noCircle=true;
      if(bool(it.noDimX))o.noDimX=true;
      if(bool(it.noDimY))o.noDimY=true;
      const a=anchor(it.anchor);if(a)o.anchor=a;
      return o;
    }
    if(it.type==='rect'){
      const o={...base,x:num(it.x),y:num(it.y),w:Math.max(4,num(it.w)),h:Math.max(4,num(it.h))};
      if(bool(it.noDimX))o.noDimX=true;
      if(bool(it.noDimY))o.noDimY=true;
      return o;
    }
    if(it.type==='tri')return {...base,corner:['nw','ne','sw','se'].includes(it.corner)?it.corner:'nw',size:Math.max(4,num(it.size))};
    if(it.type==='line')return {...base,x1:num(it.x1),y1:num(it.y1),x2:num(it.x2),y2:num(it.y2),dash:!!it.dash};
    if(it.type==='token')return {...base,cx:num(it.cx),cy:num(it.cy),number:str(it.number,10),icon:DEPLOY_TOKEN_ICONS.includes(it.icon)?it.icon:'dot'};
    if(it.type==='text')return {...base,x:num(it.x),y:num(it.y),text:str(it.text,80),size:Math.max(8,Math.min(28,num(it.size)||11))};
    return null;
  }).filter(Boolean);
  return {tableInches,items};
}

app.get('/api/deployment-maps',requireDb,async(req,res,next)=>{
  try{const q=await pool.query('SELECT id,number,name,image,shapes FROM deployment_maps ORDER BY number ASC');res.json({maps:q.rows.map(toDeploymentMap).map(m=>{if(typeof m.image==='string'&&m.image.startsWith('data:'))m.image=`/api/deployment-maps/${m.id}/image?v=${imgVersion(m.image)}`;return m})})}catch(e){next(e)}
});
app.get('/api/deployment-maps/:id/image',requireDb,async(req,res,next)=>{
  try{const q=await pool.query('SELECT image FROM deployment_maps WHERE id=$1',[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});sendDataImage(res,q.rows[0].image)}catch(e){next(e)}
});

app.post('/api/admin/deployment-maps',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const name=String(req.body?.name||'').trim().slice(0,120);
  const image=String(req.body?.image||'');
  const hasImage=image.startsWith('data:image/')||/^\/api\/rule-images\/[0-9a-f-]{36}$/i.test(image);
  const shapes=validateDeploymentShapes(req.body?.shapes);
  if(!hasImage&&!shapes.items.length)return res.status(400).json({error:'INVALID_MAP'});
  if(hasImage&&Buffer.byteLength(image)>3*1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
  try{
    const id=crypto.randomUUID();
    const q=await pool.query('INSERT INTO deployment_maps(id,name,image,shapes,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,number,name,image,shapes',[id,name,hasImage?image:'',JSON.stringify(shapes),req.user.user_id]);
    res.status(201).json({map:toDeploymentMap(q.rows[0])});
  }catch(e){next(e)}
});

app.put('/api/admin/deployment-maps/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const name=String(req.body?.name||'').trim().slice(0,120);
  const shapes=validateDeploymentShapes(req.body?.shapes);
  // V-IMGLIGHT: an optional lighter copy of the map's picture (Admin › lighten pictures).
  const image=typeof req.body?.image==='string'?req.body.image:'';
  if(image){if(!image.startsWith('data:image/')||Buffer.byteLength(image)>3*1024*1024)return res.status(400).json({error:'INVALID_IMAGE'});
    try{const q=await pool.query('UPDATE deployment_maps SET image=$1 WHERE id=$2 RETURNING id,number,name,image,shapes',[image,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});return res.json({map:toDeploymentMap(q.rows[0])})}catch(e){return next(e)}}
  try{
    const q=shapes.items.length
      ? await pool.query('UPDATE deployment_maps SET name=$1,shapes=$2 WHERE id=$3 RETURNING id,number,name,image,shapes',[name,JSON.stringify(shapes),req.params.id])
      : await pool.query('UPDATE deployment_maps SET name=$1 WHERE id=$2 RETURNING id,number,name,image,shapes',[name,req.params.id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    res.json({map:toDeploymentMap(q.rows[0])});
  }catch(e){next(e)}
});

app.delete('/api/admin/deployment-maps/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM deployment_maps WHERE id=$1',[req.params.id]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// ---- Admin management ------------------------------------------------------
app.get('/api/admin/admins',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT id,username,email FROM users WHERE is_admin=true ORDER BY username ASC');res.json({admins:q.rows})}catch(e){next(e)}
});

// Accepts either an email or a username, so accounts created before email
// was made mandatory (which may have no email at all) can still be promoted.
app.post('/api/admin/promote',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const identifier=String(req.body?.identifier||req.body?.email||'').trim().toLowerCase();
  if(!identifier)return res.status(400).json({error:'INVALID_IDENTIFIER'});
  try{
    const q=await pool.query('UPDATE users SET is_admin=true,updated_at=NOW() WHERE lower(email)=lower($1) OR lower(username)=lower($1) RETURNING id,username,email',[identifier]);
    if(!q.rows[0])return res.status(404).json({error:'ACCOUNT_NOT_FOUND'});
    res.json({user:q.rows[0]});
  }catch(e){next(e)}
});

app.post('/api/admin/demote',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const identifier=String(req.body?.identifier||req.body?.email||'').trim().toLowerCase();
  if(!identifier)return res.status(400).json({error:'INVALID_IDENTIFIER'});
  try{
    const q=await pool.query('UPDATE users SET is_admin=false,updated_at=NOW() WHERE lower(email)=lower($1) OR lower(username)=lower($1) RETURNING id,username,email',[identifier]);
    if(!q.rows[0])return res.status(404).json({error:'ACCOUNT_NOT_FOUND'});
    res.json({user:q.rows[0]});
  }catch(e){next(e)}
});

// ---- Rulebook text overrides (V145) ---------------------------------------
// The rulebook itself is baked into the client (RULES_BOOK in app.js) so the
// Règles tab works offline and never depends on the API. This table only
// carries admin corrections layered on top of that baked-in text, so the
// read is public (same audience as the rulebook it patches) and the write
// is admin-only.
app.get('/api/rules/overrides',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT section_id,page,text,updated_at FROM rule_overrides');
    res.json({overrides:q.rows.map(r=>({sectionId:r.section_id,page:r.page,text:r.text,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/rules/overrides',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const sectionId=String(req.body?.sectionId||'').trim();
  const page=Number(req.body?.page);
  const text=String(req.body?.text??'');
  if(!sectionId||!Number.isInteger(page))return res.status(400).json({error:'INVALID_OVERRIDE'});
  try{
    if(!text.trim()){
      await pool.query('DELETE FROM rule_overrides WHERE section_id=$1 AND page=$2',[sectionId,page]);
      return res.json({ok:true,removed:true});
    }
    await pool.query(`INSERT INTO rule_overrides(section_id,page,text,updated_by,updated_at) VALUES($1,$2,$3,$4,NOW())
      ON CONFLICT (section_id,page) DO UPDATE SET text=EXCLUDED.text,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[sectionId,page,text,req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
// V-RULEIMAGES: an admin uploads a picture (data URL, already downscaled
// client-side), gets an id, and the rule text carries [IMG id=…]. Served
// publicly with a long cache: an id never changes content.
const RULE_IMAGE_TYPES=['image/png','image/jpeg','image/webp','image/gif'];
app.post('/api/admin/rule-images',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const m=String(req.body?.dataUrl||'').match(/^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/);
  if(!m||!RULE_IMAGE_TYPES.includes(m[1]))return res.status(400).json({error:'INVALID_IMAGE'});
  const buf=Buffer.from(m[2],'base64');
  if(!buf.length||buf.length>3*1024*1024)return res.status(413).json({error:'IMAGE_TOO_LARGE'});
  try{const id=crypto.randomUUID();await pool.query('INSERT INTO rule_images(id,mime,data,created_by) VALUES($1,$2,$3,$4)',[id,m[1],buf,req.user.user_id]);res.status(201).json({id})}catch(e){next(e)}
});
app.get('/api/rule-images/:id',requireDb,async(req,res,next)=>{
  if(!/^[0-9a-f-]{36}$/i.test(req.params.id))return res.status(404).end();
  try{const q=await pool.query('SELECT mime,data FROM rule_images WHERE id=$1',[req.params.id]);if(!q.rowCount)return res.status(404).end();
    // s-maxage: Vercel's CDN keeps the picture too, so after the first view
    // it is served without running this function (an id never changes).
    res.setHeader('Content-Type',q.rows[0].mime);res.setHeader('Cache-Control','public, max-age=31536000, s-maxage=31536000, immutable');res.send(q.rows[0].data)}catch(e){next(e)}
});
// V-MEDIA: images used to be written inside the data itself (a player's whole
// account, scenarios, maps…), so every save re-sent every picture. Now each
// picture is stored once in rule_images and the data keeps only its link
// (/api/rule-images/<id>), visible to everyone like any image on the web.
const MEDIA_RE=/data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)/g;
const MEDIA_LINK=id=>'/api/rule-images/'+id;
async function storeMedia(mime,b64,userId){
  const buf=Buffer.from(b64,'base64');if(!buf.length||buf.length>4*1024*1024)return null;
  if(mime==='image/jpg')mime='image/jpeg';
  const sha=crypto.createHash('sha256').update(buf).digest('hex');
  const id=crypto.randomUUID();
  await pool.query('INSERT INTO rule_images(id,mime,data,created_by,sha256) VALUES($1,$2,$3,$4,$5) ON CONFLICT (sha256) WHERE sha256 IS NOT NULL DO NOTHING',[id,mime,buf,userId||null,sha]);
  // Read it back: the link only replaces the picture once it is really stored.
  const q=await pool.query('SELECT id,octet_length(data)::int AS n FROM rule_images WHERE sha256=$1',[sha]);
  return q.rowCount&&q.rows[0].n===buf.length?q.rows[0].id:null;
}
async function mediaizeString(str,userId){
  if(typeof str!=='string'||!str.includes('data:image/'))return {value:str,count:0};
  const found=[...new Set([...str.matchAll(MEDIA_RE)].map(m=>m[0]))];let out=str,count=0;
  for(const full of found){const m=full.match(/^data:(image\/[a-z]+);base64,(.+)$/);const id=m?await storeMedia(m[1],m[2],userId):null;if(id){out=out.split(full).join(MEDIA_LINK(id));count++}}
  return {value:out,count};
}
async function mediaizeDeep(v,userId){
  if(typeof v==='string')return mediaizeString(v,userId);
  if(Array.isArray(v)){let count=0;const out=[];for(const x of v){const r=await mediaizeDeep(x,userId);out.push(r.value);count+=r.count}return {value:out,count}}
  if(v&&typeof v==='object'){let count=0;const out={};for(const [k,x] of Object.entries(v)){const r=await mediaizeDeep(x,userId);out[k]=r.value;count+=r.count}return {value:out,count}}
  return {value:v,count:0};
}
const mediaLimiter=rateLimit({windowMs:10*60*1000,max:200,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}});
app.post('/api/media',requireDb,requireSameOrigin,auth,mediaLimiter,trafficGuard,async(req,res,next)=>{
  const m=String(req.body?.dataUrl||'').match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if(!m)return res.status(400).json({error:'INVALID_IMAGE'});
  try{const id=await storeMedia(m[1],m[2],req.user.user_id);if(!id)return res.status(413).json({error:'IMAGE_TOO_LARGE'});res.status(201).json({id,url:MEDIA_LINK(id)})}catch(e){next(e)}
});
// One-shot conversion of everything already stored (run from Admin →
// Backup). Works in small steps (each call stops after ~15 s and says
// whether more is left) so it never hits the function time limit. A
// player's account gets a history snapshot first, so it can be restored.
// V-ERRREPORT: players who turned it on send the errors their device
// recorded. Anonymous: no account, no IP stored; the same error from the
// same version just adds to its counter. Kept 30 days, at most 2000 rows.
const errReportLimiter=rateLimit({windowMs:10*60*1000,max:10,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}});
const errClip=(v,n)=>String(v??'').replace(/[\u0000-\u001f]/g,' ').replace(/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi,'…@…').slice(0,n);
// V-PERFSAMPLE: one sample per visit for a share of visits; anonymous.
const perfLimiter=rateLimit({windowMs:10*60*1000,max:6,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}});
app.post('/api/perf',requireDb,perfLimiter,async(req,res,next)=>{
  try{const b=req.body||{};const ms=v=>{const n=Math.round(Number(v));return Number.isFinite(n)&&n>=0&&n<120000?n:null};
    const device=['phone','tablet','desktop'].includes(b.device)?b.device:'desktop';
    await pool.query('INSERT INTO perf_samples(build,device,first_ms,load_ms,view_ms) VALUES($1,$2,$3,$4,$5)',[String(b.build||'').slice(0,40),device,ms(b.first),ms(b.load),ms(b.view)]);
    if(Math.random()<0.05)await pool.query("DELETE FROM perf_samples WHERE at<NOW()-INTERVAL '30 days'").catch(()=>{});
    res.json({ok:true})}catch(e){next(e)}
});
app.get('/api/admin/perf',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query(`SELECT at::date::text AS day,device,COUNT(*)::int AS n,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY first_ms) AS first_p50,percentile_cont(0.75) WITHIN GROUP (ORDER BY first_ms) AS first_p75,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY load_ms) AS load_p50,percentile_cont(0.5) WITHIN GROUP (ORDER BY view_ms) AS view_p50
      FROM perf_samples WHERE at>NOW()-INTERVAL '14 days' GROUP BY 1,2 ORDER BY 1 DESC,2`);
    const b=await pool.query(`SELECT build,COUNT(*)::int AS n,percentile_cont(0.5) WITHIN GROUP (ORDER BY first_ms) AS first_p50,percentile_cont(0.75) WITHIN GROUP (ORDER BY first_ms) AS first_p75 FROM perf_samples WHERE at>NOW()-INTERVAL '30 days' GROUP BY build ORDER BY MAX(at) DESC LIMIT 8`);
    res.json({days:q.rows,builds:b.rows})}catch(e){next(e)}
});
app.post('/api/errors',requireDb,errReportLimiter,async(req,res,next)=>{
  try{
    const list=Array.isArray(req.body?.errors)?req.body.errors.slice(0,15):[];
    const device=errClip(req.body?.device,90);let n=0;
    for(const e of list){const msg=errClip(e?.msg,300);if(!msg)continue;const hits=Math.max(1,Math.min(1000,Math.floor(Number(e?.n)||1)));
      await pool.query('INSERT INTO client_errors(build,msg,src,route,action,device,hits) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(build,msg,src) DO UPDATE SET hits=client_errors.hits+EXCLUDED.hits,last_at=NOW(),route=EXCLUDED.route,action=EXCLUDED.action,device=EXCLUDED.device',[errClip(e?.build,40),msg,errClip(e?.src,160),errClip(e?.route,120),errClip(e?.action,80),device,hits]);n++}
    if(Math.random()<0.05)await pool.query("DELETE FROM client_errors WHERE last_at<NOW()-INTERVAL '30 days' OR id NOT IN (SELECT id FROM client_errors ORDER BY last_at DESC LIMIT 2000)").catch(()=>{});
    res.json({ok:true,stored:n});
  }catch(e){next(e)}
});
// V-FEEDBACK: "Report a problem" — anonymous, rate-limited, size-capped.
const feedbackLimiter=rateLimit({windowMs:10*60*1000,max:5,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}});
const FEEDBACK_KINDS=new Set(['bug','rule','text','idea']);
function feedbackRoster(r){if(!r||typeof r!=='object'||Array.isArray(r))return null;const strip=v=>{if(Array.isArray(v))return v.map(strip);if(v&&typeof v==='object'){const o={};for(const[k,x]of Object.entries(v)){if(/^(icon|portrait|image|img|photo)/i.test(k)&&typeof x==='string'&&x.length>200)continue;o[k]=strip(x)}return o}return v};const c=strip(r);const txt=JSON.stringify(c);return txt.length<=300000?c:null}
app.post('/api/feedback',requireDb,requireSameOrigin,feedbackLimiter,async(req,res,next)=>{
  try{const b=req.body||{};const body=errClip(b.body,2000).trim();if(body.length<3)return res.status(400).json({error:'EMPTY'});
    const kind=FEEDBACK_KINDS.has(b.kind)?b.kind:'bug';
    const errors=(Array.isArray(b.errors)?b.errors:[]).slice(0,10).map(e=>({msg:errClip(e?.msg,300),src:errClip(e?.src,160),n:Math.max(1,Math.min(999,Math.floor(Number(e?.n)||1)))})).filter(e=>e.msg);
    const roster=feedbackRoster(b.roster);
    await pool.query('INSERT INTO feedback_reports(kind,body,route,build,device,lang,errors,roster) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[kind,body,errClip(b.route,160),errClip(b.build,40),errClip(b.device,90),errClip(b.lang,5),JSON.stringify(errors),roster?JSON.stringify(roster):null]);
    if(Math.random()<0.1)await pool.query("DELETE FROM feedback_reports WHERE (resolved AND created_at<NOW()-INTERVAL '90 days') OR id NOT IN (SELECT id FROM feedback_reports ORDER BY created_at DESC LIMIT 1000)").catch(()=>{});
    res.json({ok:true})}catch(e){next(e)}
});
app.get('/api/admin/feedback',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT id,kind,body,route,build,device,lang,errors,(roster IS NOT NULL) AS has_roster,resolved,created_at FROM feedback_reports ORDER BY resolved ASC,created_at DESC LIMIT 300');res.json({reports:q.rows})}catch(e){next(e)}
});
app.get('/api/admin/feedback/:id/roster',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT roster FROM feedback_reports WHERE id=$1',[Math.floor(Number(req.params.id))||0]);if(!q.rows[0]?.roster)return res.status(404).json({error:'NOT_FOUND'});res.json({roster:q.rows[0].roster})}catch(e){next(e)}
});
app.post('/api/admin/feedback/:id/resolve',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{await pool.query('UPDATE feedback_reports SET resolved=$2 WHERE id=$1',[Math.floor(Number(req.params.id))||0,req.body?.resolved!==false]);res.json({ok:true})}catch(e){next(e)}
});
app.delete('/api/admin/feedback/:id',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{await pool.query('DELETE FROM feedback_reports WHERE id=$1',[Math.floor(Number(req.params.id))||0]);res.json({ok:true})}catch(e){next(e)}
});
app.get('/api/admin/errors',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT id,build,msg,src,route,action,device,hits,first_at,last_at FROM client_errors ORDER BY last_at DESC LIMIT 200');res.json({errors:q.rows})}catch(e){next(e)}
});
app.delete('/api/admin/errors/:id',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{if(req.params.id==='all')await pool.query('DELETE FROM client_errors');else await pool.query('DELETE FROM client_errors WHERE id=$1',[Math.floor(Number(req.params.id))||0]);res.json({ok:true})}catch(e){next(e)}
});
app.get('/api/admin/traffic',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{
    await flushTraffic();const t=await trafficTotals();
    const day=await pool.query('SELECT COALESCE(SUM(bytes_in),0)::bigint AS i,COALESCE(SUM(bytes_out),0)::bigint AS o,COALESCE(SUM(calls),0)::bigint AS c FROM traffic_usage WHERE day=CURRENT_DATE');
    const month=await pool.query("SELECT COALESCE(SUM(bytes_in),0)::bigint AS i,COALESCE(SUM(bytes_out),0)::bigint AS o,COALESCE(SUM(calls),0)::bigint AS c FROM traffic_usage WHERE day>=date_trunc('month',CURRENT_DATE)");
    const routes=await pool.query('SELECT route,SUM(calls)::bigint AS calls,SUM(bytes_in)::bigint AS bin,SUM(bytes_out)::bigint AS bout FROM traffic_usage WHERE day=CURRENT_DATE GROUP BY route ORDER BY SUM(bytes_in+bytes_out) DESC LIMIT 300');
    const who=await pool.query("SELECT t.who,u.username,SUM(t.calls)::bigint AS calls,SUM(t.bytes_in+t.bytes_out)::bigint AS bytes FROM traffic_usage t LEFT JOIN users u ON t.who=u.id::text WHERE t.day=CURRENT_DATE GROUP BY t.who,u.username ORDER BY SUM(t.bytes_in+t.bytes_out) DESC LIMIT 10");
    const days=await pool.query("SELECT day::text AS day,SUM(bytes_in+bytes_out)::bigint AS bytes,SUM(calls)::bigint AS calls FROM traffic_usage WHERE day>CURRENT_DATE-14 GROUP BY day ORDER BY day");
    const N=x=>Number(x||0);
    res.json({today:{in:N(day.rows[0].i),out:N(day.rows[0].o),calls:N(day.rows[0].c)},month:{in:N(month.rows[0].i),out:N(month.rows[0].o),calls:N(month.rows[0].c)},
      routes:routes.rows.map(r=>({route:r.route,calls:N(r.calls),in:N(r.bin),out:N(r.bout)})),accounts:who.rows.map(r=>({who:r.username||(String(r.who).startsWith('ip:')?'visiteur':r.who),calls:N(r.calls),bytes:N(r.bytes)})),
      days:days.rows.map(r=>({day:r.day,bytes:N(r.bytes),calls:N(r.calls)})),limits:{accountDailyMb:config.trafficAccountDailyMb,siteDailyMb:config.trafficSiteDailyMb},paused:t.paused,pausedReason:t.pausedReason});
  }catch(e){next(e)}
});
// Per-account traffic over a period, every account (not only the top 10),
// and one account's detail by route and by day — to see where an unusual
// amount of data comes from.
app.get('/api/admin/traffic/accounts',requireDb,auth,requireAdmin,async(req,res,next)=>{
  const days=[1,7,30].includes(Number(req.query.days))?Number(req.query.days):1;
  try{await flushTraffic();
    const q=await pool.query("SELECT t.who,u.username,u.email,SUM(t.calls)::bigint AS calls,SUM(t.bytes_in)::bigint AS bin,SUM(t.bytes_out)::bigint AS bout,MAX(t.day)::text AS last FROM traffic_usage t LEFT JOIN users u ON t.who=u.id::text WHERE t.day>CURRENT_DATE-$1::int GROUP BY t.who,u.username,u.email ORDER BY SUM(t.bytes_in+t.bytes_out) DESC LIMIT 500",[days]);
    // A visitor row is an IP: name the accounts that have signed in from it,
    // so the admin can tell their own devices from strangers.
    const ips=[...new Set(q.rows.filter(r=>String(r.who).startsWith('ip:')).map(r=>String(r.who).slice(3).replace(/^::ffff:/,'')))];
    const likely=new Map();
    if(ips.length){const l=await pool.query('SELECT DISTINCT s.ip,u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.ip=ANY($1::text[])',[ips]).catch(()=>({rows:[]}));for(const r of l.rows){const k=String(r.ip);likely.set(k,[...(likely.get(k)||[]),r.username])}}
    res.json({days,accounts:q.rows.map(r=>{const ip=String(r.who).startsWith('ip:')?String(r.who).slice(3).replace(/^::ffff:/,''):null;return {who:r.who,name:r.username||(ip?'visiteur ('+ip+')':r.who),email:r.email||'',visitor:!!ip,likely:ip?(likely.get(ip)||[]):[],calls:Number(r.calls),in:Number(r.bin),out:Number(r.bout),last:r.last}})});
  }catch(e){next(e)}
});
app.get('/api/admin/traffic/account',requireDb,auth,requireAdmin,async(req,res,next)=>{
  const who=String(req.query.who||'').slice(0,200);const days=[1,7,30].includes(Number(req.query.days))?Number(req.query.days):7;
  if(!who)return res.status(400).json({error:'INVALID_ACCOUNT'});
  try{await flushTraffic();
    const routes=await pool.query('SELECT route,SUM(calls)::bigint AS calls,SUM(bytes_in)::bigint AS bin,SUM(bytes_out)::bigint AS bout FROM traffic_usage WHERE who=$1 AND day>CURRENT_DATE-$2::int GROUP BY route ORDER BY SUM(bytes_in+bytes_out) DESC LIMIT 30',[who,days]);
    const byDay=await pool.query('SELECT day::text AS day,SUM(calls)::bigint AS calls,SUM(bytes_in+bytes_out)::bigint AS bytes FROM traffic_usage WHERE who=$1 AND day>CURRENT_DATE-$2::int GROUP BY day ORDER BY day',[who,days]);
    res.json({who,days,routes:routes.rows.map(r=>({route:r.route,calls:Number(r.calls),in:Number(r.bin),out:Number(r.bout)})),byDay:byDay.rows.map(r=>({day:r.day,calls:Number(r.calls),bytes:Number(r.bytes)}))});
  }catch(e){next(e)}
});
app.put('/api/admin/sync-pause',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const on=!!req.body?.on;await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('syncPaused',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({on,reason:on?'admin':''})]);trafficCache.at=0;res.json({ok:true,paused:on})}catch(e){next(e)}
});
const MEDIA_SKIP_TABLES=new Set(['traffic_usage','rule_images','user_data_history','translations','sessions','recovery_tokens','schema_migrations','translation_usage','admin_support_access_log']);
app.post('/api/admin/media/convert',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const started=Date.now(),budget=15000,done={};let images=0,more=false;
  try{
    const ud=await pool.query("SELECT user_id FROM user_data WHERE payload::text LIKE '%data:image/%' LIMIT 50");
    for(const row of ud.rows){
      if(Date.now()-started>budget){more=true;break}
      await snapshotUserData(row.user_id,{force:true});
      const cur=await pool.query('SELECT payload,revision::int AS revision FROM user_data WHERE user_id=$1',[row.user_id]);
      const r=await mediaizeDeep(cur.rows[0].payload,row.user_id);
      if(r.count){const u=await pool.query('UPDATE user_data SET payload=$1,revision=revision+1,updated_at=NOW() WHERE user_id=$2 AND revision=$3',[JSON.stringify(r.value),row.user_id,cur.rows[0].revision]);if(u.rowCount){done.user_data=(done.user_data||0)+1;images+=r.count}else more=true}
    }
    if(ud.rowCount===50)more=true;
    const cols=await pool.query("SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema='public' AND data_type IN ('json','jsonb','text')");
    for(const c of cols.rows){
      if(MEDIA_SKIP_TABLES.has(c.table_name)||c.table_name==='user_data')continue;
      if(Date.now()-started>budget){more=true;break}
      const t='"'+c.table_name.replace(/"/g,'')+'"',col='"'+c.column_name.replace(/"/g,'')+'"';
      const rows=await pool.query(`SELECT ctid::text AS rid,${col} AS v FROM ${t} WHERE ${col}::text LIKE '%data:image/%' LIMIT 20`);
      for(const row of rows.rows){
        if(Date.now()-started>budget){more=true;break}
        const r=await mediaizeDeep(row.v,null);if(!r.count)continue;
        const val=c.data_type==='text'?r.value:JSON.stringify(r.value);
        await pool.query(`UPDATE ${t} SET ${col}=$1 WHERE ctid=$2::tid`,[val,row.rid]);
        done[c.table_name]=(done[c.table_name]||0)+1;images+=r.count;
      }
      if(rows.rowCount===20)more=true;
    }
    res.json({ok:true,images,updated:done,more});
  }catch(e){next(e)}
});
app.delete('/api/admin/rules/overrides/:sectionId/:page',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const page=Number(req.params.page);
  if(!req.params.sectionId||!Number.isInteger(page))return res.status(400).json({error:'INVALID_OVERRIDE'});
  try{
    await pool.query('DELETE FROM rule_overrides WHERE section_id=$1 AND page=$2',[req.params.sectionId,page]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// ---- Base M17 catalog overrides (V147) -------------------------------------
// Same idea as rule_overrides, but for a book faction's fighter profiles and
// equipment (data/catalog.js, baked into the client). Public read (it's
// reference content everyone needs to see the corrected values), admin-only
// write. The server has no knowledge of catalog.js's baseline content — same
// as rule_overrides not knowing RULES_BOOK's baseline text — so the client
// always sends the full warriors/equipment arrays; there is nothing to merge
// server-side, only to store and hand back.
app.get('/api/catalog/overrides',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT faction_id,warriors,equipment,band_rule_names,traits,special_rules,skill_trees,skills,magic_domains,spells,updated_at,display_name FROM catalog_overrides');
    res.json({overrides:q.rows.map(r=>({factionId:r.faction_id,displayName:r.display_name||null,warriors:r.warriors,equipment:r.equipment,bandRuleNames:r.band_rule_names,traits:r.traits,specialRules:r.special_rules,skillTrees:r.skill_trees,skills:r.skills,magicDomains:r.magic_domains,spells:r.spells,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/overrides/:factionId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const factionId=String(req.params.factionId||'').trim();
  const warriors=Array.isArray(req.body?.warriors)?req.body.warriors:null;
  const equipment=Array.isArray(req.body?.equipment)?req.body.equipment:null;
  // V151: the rest of the warband-linked content (rules/traits/skills/magic),
  // same optional-and-defaulted-to-[] shape as official_warbands.definition.
  const bandRuleNames=Array.isArray(req.body?.bandRuleNames)?req.body.bandRuleNames:[];
  const traits=Array.isArray(req.body?.traits)?req.body.traits:[];
  const specialRules=Array.isArray(req.body?.specialRules)?req.body.specialRules:[];
  const skillTrees=Array.isArray(req.body?.skillTrees)?req.body.skillTrees:[];
  const skills=Array.isArray(req.body?.skills)?req.body.skills:[];
  const magicDomains=Array.isArray(req.body?.magicDomains)?req.body.magicDomains:[];
  const spells=Array.isArray(req.body?.spells)?req.body.spells:[];
  const displayName=String(req.body?.displayName||'').trim().slice(0,80)||null;
  if(!factionId||!warriors||!warriors.length||warriors.length>80||!equipment||equipment.length>400)return res.status(400).json({error:'INVALID_OVERRIDE'});
  if(bandRuleNames.length>200||traits.length>200||specialRules.length>200||skillTrees.length>40||skills.length>400||magicDomains.length>40||spells.length>400)return res.status(400).json({error:'INVALID_OVERRIDE'});
  const wPayload=JSON.stringify(warriors),ePayload=JSON.stringify(equipment);
  const brnPayload=JSON.stringify(bandRuleNames),trPayload=JSON.stringify(traits),srPayload=JSON.stringify(specialRules);
  const stPayload=JSON.stringify(skillTrees),skPayload=JSON.stringify(skills),mdPayload=JSON.stringify(magicDomains),spPayload=JSON.stringify(spells);
  const totalBytes=[wPayload,ePayload,brnPayload,trPayload,srPayload,stPayload,skPayload,mdPayload,spPayload].reduce((s,p)=>s+Buffer.byteLength(p),0);
  if(totalBytes>2*1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
  try{
    await pool.query(`INSERT INTO catalog_overrides(faction_id,warriors,equipment,band_rule_names,traits,special_rules,skill_trees,skills,magic_domains,spells,updated_by,updated_at,display_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),$12)
      ON CONFLICT (faction_id) DO UPDATE SET warriors=EXCLUDED.warriors,equipment=EXCLUDED.equipment,band_rule_names=EXCLUDED.band_rule_names,traits=EXCLUDED.traits,special_rules=EXCLUDED.special_rules,skill_trees=EXCLUDED.skill_trees,skills=EXCLUDED.skills,magic_domains=EXCLUDED.magic_domains,spells=EXCLUDED.spells,updated_by=EXCLUDED.updated_by,updated_at=NOW(),display_name=EXCLUDED.display_name`,
      [factionId,wPayload,ePayload,brnPayload,trPayload,srPayload,stPayload,skPayload,mdPayload,spPayload,req.user.user_id,displayName]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/overrides/:factionId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM catalog_overrides WHERE faction_id=$1',[req.params.factionId]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Shared weapon/gear pool corrections and additions (V148). D.weapons is the
// pool every faction/warband draws its equipment from (a faction's own
// `equipment` array is only ever item NAMES into it — see catalog_overrides
// above). Keyed by the weapon's exact name; public read, admin-only write.
// V-PRICERULES: special prices for a warband (or one fighter type of it):
// the same item can cost and be worth less for them — e.g. Full plate
// armour for Blood Dragons, Blessed water for Witch Hunters, blackpowder
// weapons for Mercenaries. One list for every faction (book, packs,
// official warbands), keyed by the faction id and optional fighter id.
const sanitizePriceRules=list=>(Array.isArray(list)?list:[]).slice(0,600).map(r=>({factionId:String(r?.factionId||'').slice(0,120),warriorId:r?.warriorId?String(r.warriorId).slice(0,120):null,item:String(r?.item||'').trim().slice(0,120),price:Number.isFinite(Number(r?.price))&&r?.price!==''&&r?.price!=null?Math.max(0,Math.round(Number(r.price))):null,value:Number.isFinite(Number(r?.value))&&r?.value!==''&&r?.value!=null?Math.max(0,Math.round(Number(r.value))):null,pricePct:Number.isFinite(Number(r?.pricePct))&&r?.pricePct!==''&&r?.pricePct!=null&&Number(r.pricePct)>0?Math.min(100,Math.round(Number(r.pricePct))):null,valuePct:Number.isFinite(Number(r?.valuePct))&&r?.valuePct!==''&&r?.valuePct!=null&&Number(r.valuePct)>0?Math.min(100,Math.round(Number(r.valuePct))):null,rarityMin:Number.isFinite(Number(r?.rarityMin))&&r?.rarityMin!==''&&r?.rarityMin!=null?Math.min(20,Math.max(0,Math.round(Number(r.rarityMin)))):null,rarityMax:Number.isFinite(Number(r?.rarityMax))&&r?.rarityMax!==''&&r?.rarityMax!=null?Math.min(20,Math.max(0,Math.round(Number(r.rarityMax)))):null})).filter(r=>r.factionId&&r.item&&(r.price!=null||r.value!=null||(r.item==='*'&&(r.pricePct!=null||r.valuePct!=null))));
app.get('/api/catalog/price-rules',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='equipmentPriceRules'");res.json({rules:sanitizePriceRules(q.rows[0]?.value?.rules)})}catch(e){next(e)}
});
app.put('/api/admin/price-rules',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const rules=sanitizePriceRules(req.body?.rules);await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('equipmentPriceRules',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({rules})]);res.json({rules})}catch(e){next(e)}
});
// V-WARBANDSIZE: optional maximum number of fighters per warband (Hired
// Swords not counted), one map for every faction (book, packs, official
// warbands, supplements), keyed by faction id. Empty / 0 = no limit.
const sanitizeSizeLimits=obj=>{const out={};if(obj&&typeof obj==='object'&&!Array.isArray(obj)){Object.entries(obj).slice(0,500).forEach(([k,v])=>{const id=String(k||'').slice(0,120);const n=Math.round(Number(v));if(id&&Number.isFinite(n)&&n>=1&&n<=200)out[id]=n})}return out};
// V-RACELOOK: how each race, warband and supplement looks on the
// "Create a warband" screen — colour, motif, tagline and an optional image
// (small WebP data URL) per race; an optional image per warband / supplement.
const RACE_LOOK_MOTIFS=new Set(['stripes','forge','lines','hatch','glow','mist','scales','rings','plain']);
// (pictures sent by an admin are stored as /api/rule-images/<id> links by the
// media middleware before they reach this route)
const looksImg=v=>{const t=String(v||'');return /^\/api\/rule-images\/[0-9a-f-]{36}$/i.test(t)||(/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(t)&&t.length<=160000)?t:''};
const looksKey=k=>String(k||'').slice(0,80);
const looksFocus=f=>{if(!f||typeof f!=='object')return null;const c=(v,lo,hi,d)=>{const n=Number(v);return Number.isFinite(n)?Math.round(Math.max(lo,Math.min(hi,n))*1000)/1000:d};return {x:c(f.x,0,1,.5),y:c(f.y,0,1,.5),zoom:c(f.zoom,1,2.5,1)}};
function sanitizeRaceLooks(v){const out={races:{},factions:{},packs:{},cats:{}};const src=v&&typeof v==='object'?v:{};
  for(const [k,r] of Object.entries(src.races||{}).slice(0,40)){if(!r||typeof r!=='object')continue;const o={};
    if(/^#[0-9a-f]{6}$/i.test(String(r.color||'')))o.color=String(r.color);if(RACE_LOOK_MOTIFS.has(r.motif))o.motif=r.motif;
    const tl=String(r.tagline||'').replace(/[\u0000-\u001f]/g,' ').trim().slice(0,90);if(tl)o.tagline=tl;const im=looksImg(r.image);if(im){o.image=im;const fo=looksFocus(r.focus);if(fo)o.focus=fo}
    if(Object.keys(o).length)out.races[looksKey(k)]=o}
  // V-WBCATS: the three categories apart (Dramatis Personae, Hired Swords, neutral creatures)
  for(const [k,r] of Object.entries(src.cats||{})){if(!['dramatis','hired','neutral'].includes(k)||!r||typeof r!=='object')continue;const o={};if(/^#[0-9a-f]{6}$/i.test(String(r.color||'')))o.color=String(r.color);const tl=String(r.tagline||'').replace(/[\u0000-\u001f]/g,' ').trim().slice(0,90);if(tl)o.tagline=tl;const im=looksImg(r.image);if(im){o.image=im;const fo=looksFocus(r.focus);if(fo)o.focus=fo}if(Object.keys(o).length)out.cats[k]=o}
  for(const kind of ['factions','packs'])for(const [k,r] of Object.entries(src[kind]||{}).slice(0,400)){const im=looksImg(r?.image);if(im){const fo=looksFocus(r?.focus);out[kind][looksKey(k)]=fo?{image:im,focus:fo}:{image:im}}}
  return out}
app.get('/api/catalog/race-looks',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='raceLooks'");res.json({looks:sanitizeRaceLooks(q.rows[0]?.value)})}catch(e){next(e)}
});
app.put('/api/admin/race-looks',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const looks=sanitizeRaceLooks(req.body?.looks);const json=JSON.stringify(looks);if(Buffer.byteLength(json)>4*1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
    await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('raceLooks',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[json]);res.json({looks})}catch(e){next(e)}
});
// V-HELPTEXTS: the admin's rewrites of the in-app help (FR/EN per text key)
// and the factions flagged "Beginner" for the guided warband creation.
function sanitizeHelpTexts(v){const out={texts:{},beginner:[]};const src=v&&typeof v==='object'?v:{};const clean=x=>String(x??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,1200);
  for(const [k,t] of Object.entries(src.texts&&typeof src.texts==='object'?src.texts:{}).slice(0,800)){if(!/^[a-z0-9_.:-]{1,100}$/i.test(k)||!t||typeof t!=='object')continue;const o={};const fr=clean(t.fr),en=clean(t.en);if(fr)o.fr=fr;if(en)o.en=en;if(Object.keys(o).length)out.texts[k]=o}
  if(Array.isArray(src.beginner))out.beginner=[...new Set(src.beginner.map(x=>String(x||'').slice(0,120)).filter(Boolean))].slice(0,40);else out.beginner=null;
  return out}
app.get('/api/catalog/help-texts',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='helpTexts'");res.json({help:sanitizeHelpTexts(q.rows[0]?.value)})}catch(e){next(e)}
});
app.put('/api/admin/help-texts',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const help=sanitizeHelpTexts(req.body?.help);const json=JSON.stringify(help);if(Buffer.byteLength(json)>1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
    await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('helpTexts',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[json]);res.json({help})}catch(e){next(e)}
});
app.get('/api/admin/log',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{const before=Number(req.query.before)||null;const q=await pool.query(`SELECT id,at,username,method,path,target,restorable,restored_at,restored_by FROM admin_log ${before?'WHERE id<$1':''} ORDER BY id DESC LIMIT 100`,before?[before]:[]);res.json({entries:q.rows})}catch(e){next(e)}
});
app.post('/api/admin/log/:id/restore',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const q=await pool.query('SELECT * FROM admin_log WHERE id=$1',[Number(req.params.id)||0]);const e=q.rows[0];if(!e)return res.status(404).json({error:'NOT_FOUND'});
    if(!e.restorable||!e.target)return res.status(400).json({error:'NOT_RESTORABLE'});if(e.restored_at)return res.status(409).json({error:'ALREADY_RESTORED'});
    const t=e.target,b=e.before;let now;try{now=await adminLogRead(t)}catch(x){now=undefined}
    if(t.setting){
      if(b===null)await pool.query('DELETE FROM site_settings WHERE key=$1',[t.setting]);
      else await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[t.setting,JSON.stringify(b)]);
    }else{
      const spec=(ADMIN_LOG_SNAP.find(([,s])=>s.table===t.table)||[])[1];if(!spec)return res.status(400).json({error:'NOT_RESTORABLE'});const kc=Object.keys(t.key);
      if(b===null)await pool.query(`DELETE FROM ${t.table} WHERE ${kc.map((c,i)=>`${c}=$${i+1}`).join(' AND ')}`,kc.map(c=>t.key[c]));
      else{const cols=Object.keys(b).filter(c=>/^[a-z_]+$/.test(c));const vals=cols.map(c=>b[c]!==null&&typeof b[c]==='object'?JSON.stringify(b[c]):b[c]);
        const sets=cols.filter(c=>!spec.cols.includes(c)).map(c=>`${c}=EXCLUDED.${c}`).concat(['updated_by=EXCLUDED.updated_by','updated_at=NOW()']).join(',');
        await pool.query(`INSERT INTO ${t.table}(${[...cols,'updated_by','updated_at'].join(',')}) VALUES(${cols.map((c,i)=>`$${i+1}`).join(',')},$${cols.length+1},NOW()) ON CONFLICT(${spec.cols.join(',')}) DO UPDATE SET ${sets}`,[...vals,req.user.user_id])}
    }
    await pool.query('UPDATE admin_log SET restored_at=NOW(),restored_by=$2 WHERE id=$1',[e.id,req.user.username||null]);
    await adminLogInsert(req.user,'RESTORE',e.path,t,now,now!==undefined);
    res.json({ok:true})}catch(err){next(err)}
});
app.get('/api/catalog/warband-size-limits',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='warbandSizeLimits'");res.json({limits:sanitizeSizeLimits(q.rows[0]?.value?.limits)})}catch(e){next(e)}
});
app.put('/api/admin/warband-size-limits',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const limits=sanitizeSizeLimits(req.body?.limits);await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('warbandSizeLimits',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({limits})]);res.json({limits})}catch(e){next(e)}
});
// V-HIREBAN: per-warband ban on hiring Hired Swords and/or Dramatis Personae
// (e.g. Strigoï « Feared »), keyed by faction id: {hs:true, dp:true}.
const sanitizeHireRules=obj=>{const out={};if(obj&&typeof obj==='object'&&!Array.isArray(obj)){Object.entries(obj).slice(0,500).forEach(([k,v])=>{const id=String(k||'').slice(0,120);if(!id||!v||typeof v!=='object')return;const e={};if(v.hs===true)e.hs=true;if(v.dp===true)e.dp=true;if(e.hs||e.dp)out[id]=e})}return out};
app.get('/api/catalog/warband-hire-rules',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='warbandHireRules'");res.json({rules:sanitizeHireRules(q.rows[0]?.value?.rules)})}catch(e){next(e)}
});
app.put('/api/admin/warband-hire-rules',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const rules=sanitizeHireRules(req.body?.rules);await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('warbandHireRules',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({rules})]);res.json({rules})}catch(e){next(e)}
});
// Site-wide optional game rules (V-STARTVET): {startVeteran:bool}.
const sanitizeGameOptions=o=>({startVeteran:!!(o&&typeof o==='object'&&o.startVeteran===true)});
app.get('/api/catalog/game-options',requireDb,async(req,res,next)=>{
  try{const q=await pool.query("SELECT value FROM site_settings WHERE key='gameOptions'");res.json({options:sanitizeGameOptions(q.rows[0]?.value?.options)})}catch(e){next(e)}
});
app.put('/api/admin/game-options',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{const options=sanitizeGameOptions(req.body?.options);await pool.query("INSERT INTO site_settings(key,value,updated_at) VALUES('gameOptions',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify({options})]);res.json({options})}catch(e){next(e)}
});
app.get('/api/catalog/weapon-overrides',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT weapon_name,data,updated_at FROM weapon_overrides');
    res.json({overrides:q.rows.map(r=>({name:r.weapon_name,data:r.data,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/weapon-overrides/:name',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const name=String(req.params.name||'').trim();
  const data=req.body?.data&&typeof req.body.data==='object'&&!Array.isArray(req.body.data)?req.body.data:null;
  if(!name||!data||typeof data.name!=='string'||!data.name.trim())return res.status(400).json({error:'INVALID_WEAPON'});
  const payload=JSON.stringify(data);
  if(Buffer.byteLength(payload)>200*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
  try{
    await pool.query(`INSERT INTO weapon_overrides(weapon_name,data,updated_by,updated_at) VALUES($1,$2,$3,NOW())
      ON CONFLICT (weapon_name) DO UPDATE SET data=EXCLUDED.data,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[name,payload,req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/weapon-overrides/:name',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM weapon_overrides WHERE weapon_name=$1',[req.params.name]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Race-category tags for the "Create warband" picker (V149). Public read,
// admin-only write. `race` is free text validated client-side against a
// fixed list — kept unconstrained here (no CHECK) the same way
// official_warbands.status is, since this file re-runs on every deploy.
const RACE_TAG_MAX_LEN=40;
app.get('/api/catalog/race-tags',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT faction_id,race,updated_at FROM faction_race_tags');
    res.json({tags:q.rows.map(r=>({factionId:r.faction_id,race:r.race,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/race-tags/:factionId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const factionId=String(req.params.factionId||'').trim();
  const race=String(req.body?.race||'').trim();
  if(!factionId||!race||race.length>RACE_TAG_MAX_LEN)return res.status(400).json({error:'INVALID_RACE_TAG'});
  try{
    await pool.query(`INSERT INTO faction_race_tags(faction_id,race,updated_by,updated_at) VALUES($1,$2,$3,NOW())
      ON CONFLICT (faction_id) DO UPDATE SET race=EXCLUDED.race,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[factionId,race,req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/race-tags/:factionId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM faction_race_tags WHERE faction_id=$1',[req.params.factionId]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Racial stat maximums (V-RACEMAX): public read, admin-only write.
app.get('/api/catalog/race-maximums',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT race,maxima,updated_at FROM race_stat_maximums');
    res.json({maximums:q.rows.map(r=>({race:r.race,maxima:r.maxima,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/race-maximums/:race',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const race=String(req.params.race||'').trim();
  const raw=req.body?.maxima;
  if(!race||race.length>RACE_TAG_MAX_LEN||!Array.isArray(raw)||raw.length>20)return res.status(400).json({error:'INVALID_RACE_MAXIMUMS'});
  const maxima=raw.map(v=>v===null||v===''||v===undefined?null:Number(v)).map(v=>v===null||!Number.isFinite(v)?null:Math.max(0,Math.min(99,Math.round(v))));
  try{
    await pool.query(`INSERT INTO race_stat_maximums(race,maxima,updated_by,updated_at) VALUES($1,$2,$3,NOW())
      ON CONFLICT (race) DO UPDATE SET maxima=EXCLUDED.maxima,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[race,JSON.stringify(maxima),req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/race-maximums/:race',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM race_stat_maximums WHERE race=$1',[String(req.params.race||'').trim()]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Warband categories (V-WBCATEGORIES): "créer des catégories qui
// ressembleraient à une warband pour en mettre des warband officielle en
// sous warband. Mais la grande serait vide" — an empty, race-scoped
// organizational shell (e.g. "Human Mercenaries") that several standalone,
// fully playable warbands can be grouped under on the Rules: Warbands
// directory. It never carries a roster/definition of its own and has no
// detail page — purely a label a faction_id can be filed under. Distinct
// from official_warbands.supplement_of (one warband that IS a variant of a
// single base warband, e.g. Blood Dragons of Undead): a category groups
// several independent warbands side by side. Public read, admin-only write.
const FACTION_CATEGORY_NAME_MAX_LEN=60;
app.get('/api/catalog/faction-categories',requireDb,async(req,res,next)=>{
  try{
    const cats=await pool.query('SELECT id,race,name,sort_order,updated_at FROM faction_categories ORDER BY race,sort_order,name');
    const mem=await pool.query('SELECT faction_id,category_id FROM faction_category_members');
    res.json({
      categories:cats.rows.map(r=>({id:r.id,race:r.race,name:r.name,sortOrder:r.sort_order,updatedAt:r.updated_at})),
      members:mem.rows.map(r=>({factionId:r.faction_id,categoryId:r.category_id}))
    });
  }catch(e){next(e)}
});
app.post('/api/admin/catalog/faction-categories',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const race=String(req.body?.race||'').trim();
  const name=String(req.body?.name||'').trim();
  if(!race||!name||name.length>FACTION_CATEGORY_NAME_MAX_LEN)return res.status(400).json({error:'INVALID_CATEGORY'});
  try{
    const id=crypto.randomUUID();
    await pool.query('INSERT INTO faction_categories(id,race,name,updated_by,updated_at) VALUES($1,$2,$3,$4,NOW())',[id,race,name,req.user.user_id]);
    res.json({ok:true,id});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/faction-categories/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const sets=[],vals=[];let i=1;
  if(req.body?.name!=null){
    const name=String(req.body.name).trim();
    if(!name||name.length>FACTION_CATEGORY_NAME_MAX_LEN)return res.status(400).json({error:'INVALID_CATEGORY'});
    sets.push(`name=$${i++}`);vals.push(name);
  }
  if(req.body?.race!=null){
    const race=String(req.body.race).trim();
    if(!race)return res.status(400).json({error:'INVALID_CATEGORY'});
    sets.push(`race=$${i++}`);vals.push(race);
  }
  if(req.body?.sortOrder!=null){sets.push(`sort_order=$${i++}`);vals.push(toInt(req.body.sortOrder)||0);}
  if(!sets.length)return res.status(400).json({error:'INVALID_CATEGORY'});
  sets.push(`updated_by=$${i++}`);vals.push(req.user.user_id);
  sets.push('updated_at=NOW()');
  vals.push(req.params.id);
  try{
    const q=await pool.query(`UPDATE faction_categories SET ${sets.join(',')} WHERE id=$${i} RETURNING id`,vals);
    if(!q.rows[0])return res.status(404).json({error:'CATEGORY_NOT_FOUND'});
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/faction-categories/:id',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    // ON DELETE CASCADE on faction_category_members clears its members too —
    // those warbands just become unassigned, nothing about them changes.
    await pool.query('DELETE FROM faction_categories WHERE id=$1',[req.params.id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/faction-category-members/:factionId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const factionId=String(req.params.factionId||'').trim();
  const categoryId=String(req.body?.categoryId||'').trim();
  if(!factionId||!categoryId)return res.status(400).json({error:'INVALID_CATEGORY_MEMBER'});
  try{
    const cat=await pool.query('SELECT id FROM faction_categories WHERE id=$1',[categoryId]);
    if(!cat.rows[0])return res.status(404).json({error:'CATEGORY_NOT_FOUND'});
    await pool.query(`INSERT INTO faction_category_members(faction_id,category_id,updated_by,updated_at) VALUES($1,$2,$3,NOW())
      ON CONFLICT (faction_id) DO UPDATE SET category_id=EXCLUDED.category_id,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[factionId,categoryId,req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/faction-category-members/:factionId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM faction_category_members WHERE faction_id=$1',[req.params.factionId]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Official magic-domain display overrides (Task #56): admin-only rename +
// frame color for a BOOK domain/prayer list, shown in the Référentiel.
// domain_key is the domain's permanent key in MAGIC_DOMAINS and is never
// itself changed here — only the DISPLAYED name/color are, so every
// existing magicAccess grant / spell.domain match (all keyed on that same
// original name) keeps working unmodified. Public read, admin-only write.
app.get('/api/catalog/domain-overrides',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT domain_key,name,color,group_name,updated_at FROM magic_domain_overrides');
    res.json({overrides:q.rows.map(r=>({domainKey:r.domain_key,name:r.name,color:r.color,group:r.group_name||null,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/domain-overrides/:domainKey',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const domainKey=String(req.params.domainKey||'').trim();
  const name=req.body?.name!=null?String(req.body.name).trim().slice(0,80):null;
  const color=req.body?.color!=null?String(req.body.color).trim().slice(0,20):null;
  const group=req.body?.group!=null?(String(req.body.group).trim().slice(0,60)||null):null;
  if(!domainKey)return res.status(400).json({error:'INVALID_DOMAIN'});
  try{
    await pool.query(`INSERT INTO magic_domain_overrides(domain_key,name,color,group_name,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,NOW())
      ON CONFLICT (domain_key) DO UPDATE SET name=EXCLUDED.name,color=EXCLUDED.color,group_name=EXCLUDED.group_name,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[domainKey,name,color,group,req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/domain-overrides/:domainKey',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM magic_domain_overrides WHERE domain_key=$1',[req.params.domainKey]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Admin-attached weapon profile for a BOOK spell (V-SPELLWEAPON-BOOK, made
// shared in Task #84) — same public-read/admin-write pattern as the override
// tables above. Previously saved only through the ordinary account-data
// endpoint (private to the admin's own account); moved here so every player
// sees the same base version.
app.get('/api/catalog/spell-weapon-profiles',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT entry_id,data,updated_at FROM spell_weapon_profile_overrides');
    res.json({overrides:q.rows.map(r=>({entryId:r.entry_id,data:r.data,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.put('/api/admin/catalog/spell-weapon-profiles/:entryId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const entryId=String(req.params.entryId||'').trim();
  const data=req.body?.data;
  if(!entryId)return res.status(400).json({error:'INVALID_ENTRY'});
  if(!data||typeof data!=='object'||Array.isArray(data))return res.status(400).json({error:'INVALID_DATA'});
  try{
    await pool.query(`INSERT INTO spell_weapon_profile_overrides(entry_id,data,updated_by,updated_at) VALUES($1,$2,$3,NOW())
      ON CONFLICT (entry_id) DO UPDATE SET data=EXCLUDED.data,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[entryId,JSON.stringify(data),req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
app.delete('/api/admin/catalog/spell-weapon-profiles/:entryId',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM spell_weapon_profile_overrides WHERE entry_id=$1',[req.params.entryId]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// Rules-page nav categories (V151) — admin-editable grouping of the
// RULES_BOOK sections shown as theme cards on the Règles page. A single
// row (id=1) holds the whole ordered list; no row yet means "use the app's
// baked-in default groups", which the client already has, so `groups` comes
// back null in that case rather than an error.
function validateRuleNavGroups(body){
  const groups=Array.isArray(body?.groups)?body.groups:null;
  if(!groups||!groups.length||groups.length>40)return {error:'INVALID_GROUPS'};
  for(const g of groups){
    if(!g||typeof g!=='object')return {error:'INVALID_GROUPS'};
    if(typeof g.id!=='string'||!g.id.trim()||g.id.length>60)return {error:'INVALID_GROUPS'};
    if(typeof g.fr!=='string'||!g.fr.trim()||g.fr.length>120)return {error:'INVALID_GROUPS'};
    if(typeof g.en!=='string'||!g.en.trim()||g.en.length>120)return {error:'INVALID_GROUPS'};
    if(typeof g.icon!=='string'||g.icon.length>8)return {error:'INVALID_GROUPS'};
    if(typeof g.pages!=='string'||g.pages.length>60)return {error:'INVALID_GROUPS'};
    if(!Array.isArray(g.ids)||!g.ids.every(x=>typeof x==='string')||g.ids.length>80)return {error:'INVALID_GROUPS'};
  }
  const payload=JSON.stringify(groups);
  if(Buffer.byteLength(payload)>512*1024)return {error:'DATA_TOO_LARGE'};
  return {payload};
}
app.get('/api/rules/nav-groups',requireDb,async(req,res,next)=>{
  try{
    const q=await pool.query('SELECT groups,updated_at FROM rule_nav_groups WHERE id=1');
    res.json({groups:q.rowCount?q.rows[0].groups:null,updatedAt:q.rowCount?q.rows[0].updated_at:null});
  }catch(e){next(e)}
});
app.put('/api/admin/rules/nav-groups',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  const v=validateRuleNavGroups(req.body);
  if(v.error)return res.status(v.error==='DATA_TOO_LARGE'?413:400).json({error:v.error});
  try{
    await pool.query(`INSERT INTO rule_nav_groups(id,groups,updated_by,updated_at) VALUES(1,$1,$2,NOW())
      ON CONFLICT (id) DO UPDATE SET groups=EXCLUDED.groups,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[v.payload,req.user.user_id]);
    res.json({ok:true});
  }catch(e){next(e)}
});
// Reverts to the app's baked-in default groups (removes the override row).
app.delete('/api/admin/rules/nav-groups',requireDb,requireSameOrigin,auth,requireAdmin,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM rule_nav_groups WHERE id=1');
    res.json({ok:true});
  }catch(e){next(e)}
});

// ---- Friends (V89) ---------------------------------------------------------
// A friendship is a contact list only: it never grants access to another
// account's warbands or custom content (that stays strictly 1:1 via
// user_data). Two directed `friendships` rows are written on acceptance so
// either side can unfriend independently.
app.use('/api/friends',rateLimit({windowMs:60*1000,max:60,standardHeaders:true,legacyHeaders:false,message:{error:'RATE_LIMITED'}}));
const pubFriend=u=>({id:u.id,username:u.username});

// V-SHAREDPLAY: shared Play Mode games (see schema.sql). The host creates
// the game when it includes another account's warband; the owners of those
// warbands (campaign members, or friends for a skirmish) are invited and can
// join to follow the same scenario, deployment and conditions. Only the host
// changes the game. Clients ask GET …/state (a few bytes) and fetch the
// whole game only when its revision moved.
const PLAY_DATA_MAX=1024*1024;
const playClip=v=>{const t=JSON.stringify(v??{});return t.length>PLAY_DATA_MAX?null:JSON.parse(t)};
// Who owns the other warbands of the game: campaign members of its campaign,
// or friends of the host picked in a slot. Returns Map userId -> [rosterIds].
async function playGameInvitees(hostId,campaignId,data){
  const out=new Map();const slots=Array.isArray(data?.slots)?data.slots:[];
  const add=(uid,rid)=>{uid=String(uid);if(uid===String(hostId))return;if(!out.has(uid))out.set(uid,[]);if(rid&&!out.get(uid).includes(String(rid)))out.get(uid).push(String(rid))};
  const ids=slots.map(sl=>sl?.rosterId).filter(Boolean).map(String);
  // V-INVITESKIP: warbands of other players that could not be invited are
  // reported back to the host instead of being dropped silently.
  const skipped=[];
  const campIds=slots.filter(sl=>sl?.source==='campaign'&&sl.rosterId).map(sl=>String(sl.rosterId));
  if(campaignId&&ids.length){const q=await pool.query('SELECT roster_id,user_id FROM campaign_members WHERE campaign_id=$1 AND roster_id=ANY($2::text[]) AND left_at IS NULL',[campaignId,ids]);q.rows.forEach(r=>add(r.user_id,r.roster_id));const found=new Set(q.rows.map(r=>String(r.roster_id)));slots.forEach(sl=>{if(sl?.source==='campaign'&&sl.rosterId&&!found.has(String(sl.rosterId)))skipped.push({name:[sl.friendWarbandName||sl.rosterName,sl.friendUsername].filter(Boolean).join(' · ').slice(0,80),why:'campaign'})})}
  else if(campIds.length)slots.forEach(sl=>{if(sl?.source==='campaign'&&sl.rosterId)skipped.push({name:[sl.friendWarbandName||sl.rosterName,sl.friendUsername].filter(Boolean).join(' · ').slice(0,80),why:'campaign'})});
  const friendIds=[...new Set(slots.filter(sl=>sl?.source==='friend'&&sl.friendId).map(sl=>String(sl.friendId)))];
  if(friendIds.length){const q=await pool.query('SELECT friend_id FROM friendships WHERE user_id=$1 AND friend_id::text=ANY($2::text[])',[hostId,friendIds]);const ok=new Set(q.rows.map(r=>String(r.friend_id)));slots.forEach(sl=>{if(sl?.source!=='friend'||!sl.friendId)return;if(ok.has(String(sl.friendId)))add(sl.friendId,sl.friendWarbandId);else skipped.push({name:[sl.friendWarbandName||sl.rosterName,sl.friendUsername].filter(Boolean).join(' · ').slice(0,80),why:'friend'})})}
  out.skipped=skipped;
  return out;
}
async function playSyncPlayers(gameId,inv){
  const keep=[...inv.keys()];
  await pool.query("DELETE FROM play_game_players WHERE game_id=$1 AND NOT (user_id::text=ANY($2::text[]))",[gameId,keep]);
  for(const [uid,rids] of inv)await pool.query("INSERT INTO play_game_players(game_id,user_id,roster_ids) VALUES($1,$2,$3) ON CONFLICT(game_id,user_id) DO UPDATE SET roster_ids=EXCLUDED.roster_ids",[gameId,uid,rids]);
}
async function playPlayers(gameId){const q=await pool.query('SELECT p.user_id,u.username,p.status,p.roster_ids FROM play_game_players p JOIN users u ON u.id=p.user_id WHERE p.game_id=$1 ORDER BY u.username',[gameId]);return q.rows.map(r=>({userId:r.user_id,username:r.username,status:r.status,rosterIds:r.roster_ids}))}
// The game as seen by the host or one of its players; null when not theirs.
async function playGameFor(id,uid){
  if(!/^[0-9a-f-]{36}$/i.test(String(id||'')))return null;
  const g=await pool.query('SELECT g.*,u.username AS host_name FROM play_games g JOIN users u ON u.id=g.host_id WHERE g.id=$1',[id]);const row=g.rows[0];if(!row)return null;
  const isHost=String(row.host_id)===String(uid);
  if(!isHost){const p=await pool.query('SELECT 1 FROM play_game_players WHERE game_id=$1 AND user_id=$2',[id,uid]);if(!p.rows[0])return null}
  return {row,isHost};
}
const playOut=(row,players,withData,uid)=>({you:uid?String(uid):undefined,id:row.id,hostId:row.host_id,hostName:row.host_name,campaignId:row.campaign_id,revision:row.revision,status:row.status,updatedAt:row.updated_at,players,...(withData?{data:row.data,engaged:row.engaged||{}}:{})});
app.post('/api/play-games',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{
    const data=playClip(req.body?.data);if(!data)return res.status(413).json({error:'GAME_TOO_LARGE'});
    const campaignId=/^[0-9a-f-]{36}$/i.test(String(req.body?.campaignId||''))?req.body.campaignId:null;
    const inv=await playGameInvitees(req.user.user_id,campaignId,data);
    if(!inv.size)return res.json({game:null,skipped:inv.skipped||[]});
    const id=crypto.randomUUID();
    await pool.query('INSERT INTO play_games(id,host_id,campaign_id,data) VALUES($1,$2,$3,$4)',[id,req.user.user_id,campaignId,data]);
    await playSyncPlayers(id,inv);
    const g=await playGameFor(id,req.user.user_id);
    res.json({game:playOut(g.row,await playPlayers(id),false),skipped:inv.skipped||[]});
  }catch(e){next(e)}
});
app.put('/api/play-games/:id',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{
    const g=await playGameFor(req.params.id,req.user.user_id);if(!g||!g.isHost)return res.status(404).json({error:'GAME_NOT_FOUND'});
    if(g.row.status!=='active')return res.status(409).json({error:'GAME_ENDED'});
    const data=playClip(req.body?.data);if(!data)return res.status(413).json({error:'GAME_TOO_LARGE'});
    const u=await pool.query('UPDATE play_games SET data=$2,revision=revision+1,updated_at=NOW() WHERE id=$1 RETURNING revision',[g.row.id,data]);
    const inv=await playGameInvitees(req.user.user_id,g.row.campaign_id,data);await playSyncPlayers(g.row.id,inv);
    res.json({revision:u.rows[0].revision,players:await playPlayers(g.row.id),skipped:inv.skipped||[]});
  }catch(e){next(e)}
});
// V-ENGAGED: a warband's engaged fighters and underdog purchases. Its owner
// writes it (a player for the warbands they were invited with, the host for
// their own); it lives beside the host's data so neither overwrites the other.
app.post('/api/play-games/:id/engaged',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{
    const g=await playGameFor(req.params.id,req.user.user_id);if(!g)return res.status(404).json({error:'GAME_NOT_FOUND'});
    if(g.row.status!=='active')return res.status(409).json({error:'GAME_ENDED'});
    const rid=String(req.body?.rosterId||'').slice(0,80);if(!rid)return res.status(400).json({error:'INVALID_ROSTER'});
    let ok=false;
    if(g.isHost){const slots=Array.isArray(g.row.data?.slots)?g.row.data.slots:[];ok=slots.some(sl=>String(sl?.rosterId||'')===rid&&sl?.source==='own');if(!ok){const p=await pool.query("SELECT 1 FROM play_game_players WHERE game_id=$1 AND status<>'joined' AND $2=ANY(roster_ids)",[g.row.id,rid]);ok=!!p.rows[0]}}
    else{const p=await pool.query('SELECT roster_ids FROM play_game_players WHERE game_id=$1 AND user_id=$2',[g.row.id,req.user.user_id]);ok=(p.rows[0]?.roster_ids||[]).includes(rid)}
    if(!ok)return res.status(403).json({error:'NOT_YOUR_WARBAND'});
    const entry=req.body?.entry==null?null:playClip(req.body.entry);if(req.body?.entry!=null&&!entry)return res.status(413).json({error:'GAME_TOO_LARGE'});
    const u=entry?await pool.query("UPDATE play_games SET engaged=jsonb_set(engaged,ARRAY[$2::text],$3::jsonb,true),revision=revision+1,updated_at=NOW() WHERE id=$1 RETURNING revision",[g.row.id,rid,JSON.stringify(entry)])
      :await pool.query("UPDATE play_games SET engaged=engaged-$2::text,revision=revision+1,updated_at=NOW() WHERE id=$1 RETURNING revision",[g.row.id,rid]);
    res.json({revision:u.rows[0].revision});
  }catch(e){next(e)}
});
// The host picks the fighters of a warband whose owner hasn't joined yet:
// the owner's warband is read (fighters only, no pictures), only for a
// warband invited in this game and only while its owner is away.
app.get('/api/play-games/:id/roster/:rid',requireDb,auth,async(req,res,next)=>{
  try{
    const g=await playGameFor(req.params.id,req.user.user_id);if(!g||!g.isHost)return res.status(404).json({error:'GAME_NOT_FOUND'});
    const rid=String(req.params.rid||'').slice(0,80);
    const p=await pool.query("SELECT user_id,status FROM play_game_players WHERE game_id=$1 AND $2=ANY(roster_ids)",[g.row.id,rid]);const row=p.rows[0];
    if(!row)return res.status(404).json({error:'NOT_IN_GAME'});if(row.status==='joined')return res.status(409).json({error:'OWNER_JOINED'});
    const d=await pool.query('SELECT payload FROM user_data WHERE user_id=$1',[row.user_id]);
    const r=(Array.isArray(d.rows[0]?.payload?.rosters)?d.rows[0].payload.rosters:[]).find(x=>String(x?.id)===rid);if(!r)return res.status(404).json({error:'ROSTER_NOT_FOUND'});
    const fighters=(Array.isArray(r.fighters)?r.fighters:[]).map(x=>{const c={...x};if(typeof c.image==='string'&&c.image.startsWith('data:'))c.image='';return c});
    res.json({roster:{id:r.id,name:r.name||'',factionId:r.factionId||'',campaignId:r.campaignId||null,fighters}});
  }catch(e){next(e)}
});
// Small: revision, status and the players' statuses — polled while a game is open.
app.get('/api/play-games/:id/state',requireDb,auth,async(req,res,next)=>{
  try{const g=await playGameFor(req.params.id,req.user.user_id);if(!g)return res.status(404).json({error:'GAME_NOT_FOUND'});res.json({game:playOut(g.row,await playPlayers(g.row.id),false,req.user.user_id)})}catch(e){next(e)}
});
app.get('/api/play-games/:id',requireDb,auth,async(req,res,next)=>{
  try{const g=await playGameFor(req.params.id,req.user.user_id);if(!g)return res.status(404).json({error:'GAME_NOT_FOUND'});res.json({game:playOut(g.row,await playPlayers(g.row.id),true,req.user.user_id)})}catch(e){next(e)}
});
// Games this account is invited to and hasn't answered (or joined), still
// active and touched in the last 2 days.
app.get('/api/play-invites',requireDb,auth,async(req,res,next)=>{
  try{
    const q=await pool.query(`SELECT g.id,g.campaign_id,g.data->>'scenarioName' AS scenario_name,g.data->>'campaignName' AS campaign_name,g.data->'slots' AS slots,g.updated_at,u.username AS host_name,p.status,p.roster_ids FROM play_game_players p JOIN play_games g ON g.id=p.game_id JOIN users u ON u.id=g.host_id
      WHERE p.user_id=$1 AND p.status IN ('invited','joined','left') AND g.status='active' AND g.updated_at>NOW()-INTERVAL '2 days' ORDER BY g.updated_at DESC LIMIT 10`,[req.user.user_id]);
    res.json({invites:q.rows.map(r=>({id:r.id,campaignId:r.campaign_id,scenarioName:r.scenario_name||'',campaignName:r.campaign_name||'',bands:Array.isArray(r.slots)?r.slots.length:0,hostName:r.host_name,status:r.status,rosterIds:r.roster_ids,updatedAt:r.updated_at}))});
  }catch(e){next(e)}
});
app.post('/api/play-games/:id/:action',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  if(!['join','decline','leave','end'].includes(req.params.action))return res.status(404).json({error:'NOT_FOUND'});
  try{
    const g=await playGameFor(req.params.id,req.user.user_id);if(!g)return res.status(404).json({error:'GAME_NOT_FOUND'});const a=req.params.action;
    if(a==='end'){if(!g.isHost)return res.status(403).json({error:'HOST_ONLY'});await pool.query("UPDATE play_games SET status='ended',revision=revision+1,updated_at=NOW() WHERE id=$1",[g.row.id]);return res.json({ok:true})}
    if(g.isHost)return res.status(400).json({error:'HOST_CANNOT'});
    const st={join:'joined',decline:'declined',leave:'left'}[a];
    await pool.query('UPDATE play_game_players SET status=$3,updated_at=NOW() WHERE game_id=$1 AND user_id=$2',[g.row.id,req.user.user_id,st]);
    if(a==='join'){const g2=await playGameFor(g.row.id,req.user.user_id);return res.json({game:playOut(g2.row,await playPlayers(g.row.id),true,req.user.user_id)})}
    res.json({ok:true});
  }catch(e){next(e)}
});
app.get('/api/friends',requireDb,auth,async(req,res,next)=>{
  try{
    const friends=await pool.query(`SELECT u.id,u.username FROM friendships f JOIN users u ON u.id=f.friend_id WHERE f.user_id=$1 ORDER BY u.username ASC`,[req.user.user_id]);
    const incoming=await pool.query(`SELECT r.id,u.id AS user_id,u.username,r.created_at FROM friend_requests r JOIN users u ON u.id=r.requester_id WHERE r.recipient_id=$1 AND r.status='pending' ORDER BY r.created_at ASC`,[req.user.user_id]);
    const outgoing=await pool.query(`SELECT r.id,u.id AS user_id,u.username,r.created_at FROM friend_requests r JOIN users u ON u.id=r.recipient_id WHERE r.requester_id=$1 AND r.status='pending' ORDER BY r.created_at ASC`,[req.user.user_id]);
    res.json({friends:friends.rows.map(pubFriend),incoming:incoming.rows,outgoing:outgoing.rows});
  }catch(e){next(e)}
});

app.post('/api/friends/requests',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  const identifier=String(req.body?.identifier||'').trim().toLowerCase();
  if(!identifier)return res.status(400).json({error:'INVALID_IDENTIFIER'});
  try{
    const target=await pool.query('SELECT id,username FROM users WHERE lower(username)=lower($1) OR lower(coalesce(email,\'\'))=lower($1) LIMIT 1',[identifier]);
    if(!target.rows[0])return res.status(404).json({error:'ACCOUNT_NOT_FOUND'});
    if(target.rows[0].id===req.user.user_id)return res.status(400).json({error:'CANNOT_ADD_SELF'});
    const already=await pool.query('SELECT 1 FROM friendships WHERE user_id=$1 AND friend_id=$2',[req.user.user_id,target.rows[0].id]);
    if(already.rowCount)return res.status(409).json({error:'ALREADY_FRIENDS'});
    // A pending request already exists in either direction — surface it
    // rather than creating a duplicate (the UNIQUE constraint would 500).
    const existing=await pool.query(`SELECT id FROM friend_requests WHERE status='pending' AND ((requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1))`,[req.user.user_id,target.rows[0].id]);
    if(existing.rowCount)return res.status(409).json({error:'REQUEST_ALREADY_PENDING'});
    const id=crypto.randomUUID();
    await pool.query(`INSERT INTO friend_requests(id,requester_id,recipient_id) VALUES($1,$2,$3)
      ON CONFLICT (requester_id,recipient_id) DO UPDATE SET status='pending',created_at=NOW(),responded_at=NULL`,[id,req.user.user_id,target.rows[0].id]);
    res.status(201).json({ok:true,recipient:pubFriend(target.rows[0])});
  }catch(e){next(e)}
});

// Accept/decline only act on a request addressed to the caller; cancelling
// only acts on one the caller sent — both routed through the same id so the
// client doesn't need to know in advance which side of the row it's on.
app.post('/api/friends/requests/:id/accept',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const q=await client.query(`SELECT requester_id,recipient_id FROM friend_requests WHERE id=$1 AND recipient_id=$2 AND status='pending' FOR UPDATE`,[req.params.id,req.user.user_id]);
    if(!q.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'NOT_FOUND'});}
    const {requester_id,recipient_id}=q.rows[0];
    await client.query(`UPDATE friend_requests SET status='accepted',responded_at=NOW() WHERE id=$1`,[req.params.id]);
    await client.query(`INSERT INTO friendships(user_id,friend_id) VALUES($1,$2),($2,$1) ON CONFLICT DO NOTHING`,[requester_id,recipient_id]);
    await client.query('COMMIT');
    res.json({ok:true});
  }catch(e){await client.query('ROLLBACK').catch(()=>{});next(e)}finally{client.release()}
});

app.post('/api/friends/requests/:id/decline',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{
    const q=await pool.query(`UPDATE friend_requests SET status='declined',responded_at=NOW() WHERE id=$1 AND recipient_id=$2 AND status='pending' RETURNING id`,[req.params.id,req.user.user_id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    res.json({ok:true});
  }catch(e){next(e)}
});

app.delete('/api/friends/requests/:id',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{
    const q=await pool.query(`UPDATE friend_requests SET status='cancelled',responded_at=NOW() WHERE id=$1 AND requester_id=$2 AND status='pending' RETURNING id`,[req.params.id,req.user.user_id]);
    if(!q.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    res.json({ok:true});
  }catch(e){next(e)}
});

app.delete('/api/friends/:userId',requireDb,requireSameOrigin,auth,async(req,res,next)=>{
  try{
    await pool.query('DELETE FROM friendships WHERE (user_id=$1 AND friend_id=$2) OR (user_id=$2 AND friend_id=$1)',[req.user.user_id,req.params.userId]);
    res.json({ok:true});
  }catch(e){next(e)}
});

// V-PLAYMODE: the one deliberate, narrow exception to "friendship never
// grants data access" above — when setting up a game in Play mode, a player
// can field a friend's warband (e.g. running a game for people at their own
// table who don't have accounts open on this device). This returns only a
// minimal, read-only roster summary (id/name/faction/fighter count), never
// the friend's full warband definition or any other account data, and only
// once the two are mutual friends. Not logged like admin support access —
// this is an ordinary permission the player granted by accepting the
// friend request, not a staff bypass.
app.get('/api/friends/:userId/warbands',requireDb,auth,async(req,res,next)=>{
  try{
    const isFriend=await pool.query('SELECT 1 FROM friendships WHERE user_id=$1 AND friend_id=$2',[req.user.user_id,req.params.userId]);
    if(!isFriend.rowCount)return res.status(403).json({error:'NOT_FRIENDS'});
    const u=await pool.query('SELECT username FROM users WHERE id=$1',[req.params.userId]);
    if(!u.rowCount)return res.status(404).json({error:'NOT_FOUND'});
    const d=await pool.query('SELECT payload FROM user_data WHERE user_id=$1',[req.params.userId]);
    const rosters=Array.isArray(d.rows[0]?.payload?.rosters)?d.rows[0].payload.rosters:[];
    const warbands=rosters.map(r=>({id:r.id,name:r.name||'',factionId:r.factionId||'',fighterCount:Array.isArray(r.fighters)?r.fighters.length:0}));
    res.json({username:u.rows[0].username,warbands});
  }catch(e){next(e)}
});

// ---- Admin support access (V89, write added V146) --------------------------
// An admin can look up — and, since V146, directly edit — another account's
// saved warbands/custom content, WITHOUT that account having to share
// anything first (no friendship needed, no consent flow — this is an admin
// capability, not a social one). Every lookup AND every write is logged
// (with which of the two it was), and the consulted user can read that log
// about themselves via GET /api/account/access-log. Official-warband
// editing (a separate, already-shared resource) still goes through
// /api/admin/warbands and is unaffected by this.
app.get('/api/admin/support/search',requireDb,auth,requireAdmin,async(req,res,next)=>{
  const q=String(req.query.q||'').trim();
  try{
    // An empty query browses the most recently active accounts instead of
    // forcing the admin to already know a username — needed for "which
    // warband is that player asking about" support flows, and for the
    // live-edit panel where the admin may not have a query in hand yet.
    const r=q.length<2
      ?await pool.query(`SELECT u.id,u.username,u.email FROM users u LEFT JOIN user_data d ON d.user_id=u.id ORDER BY d.updated_at DESC NULLS LAST, u.username ASC LIMIT 30`)
      :await pool.query(`SELECT id,username,email FROM users WHERE lower(username) LIKE lower($1) OR lower(coalesce(email,'')) LIKE lower($1) ORDER BY username ASC LIMIT 30`,[`%${q}%`]);
    res.json({users:r.rows});
  }catch(e){next(e)}
});

// Full roster of registered accounts (not just the 30 most recently active,
// and not gated behind typing 2+ characters of a query first) — lets an
// admin browse everyone who has ever signed up, the way they'd browse a
// friends list, and jump straight into any of their warbands. This is a
// listing only: it does NOT touch user_data and is NOT written to
// admin_support_access_log — that log stays reserved for actual lookups/
// edits of a specific account's saved content (see /api/admin/support/:userId
// just below), so merely seeing a username in this list is never recorded as
// "consulted".
app.get('/api/admin/support/all',requireDb,auth,requireAdmin,async(req,res,next)=>{
  try{
    const r=await pool.query(`SELECT u.id,u.username,u.email,u.created_at,(d.payload IS NOT NULL) AS has_data FROM users u LEFT JOIN user_data d ON d.user_id=u.id ORDER BY u.username ASC LIMIT 5000`);
    res.json({users:r.rows});
  }catch(e){next(e)}
});

app.get('/api/admin/support/:userId',requireDb,auth,requireAdmin,trafficGuard,async(req,res,next)=>{
  try{
    const u=await pool.query('SELECT id,username,email FROM users WHERE id=$1',[req.params.userId]);
    if(!u.rows[0])return res.status(404).json({error:'ACCOUNT_NOT_FOUND'});
    const d=await pool.query('SELECT schema_version,payload,revision::int AS revision,updated_at FROM user_data WHERE user_id=$1',[req.params.userId]);
    // The consultation is recorded before the data is returned, so a
    // request that fails partway still leaves an honest trail.
    await pool.query('INSERT INTO admin_support_access_log(id,admin_id,target_user_id,action) VALUES($1,$2,$3,$4)',[crypto.randomUUID(),req.user.user_id,req.params.userId,'view']);
    res.json({user:u.rows[0],data:d.rows[0]||{schema_version:4,payload:{rosters:[],active:null},revision:1,updated_at:null}});
  }catch(e){next(e)}
});

// Write side of admin support access (V146): lets an admin correct or
// update another account's saved data directly — e.g. fixing a warband
// after an in-person campaign session — without that player having to make
// the change themselves. Mirrors PUT /api/account/data's shape and
// optimistic-concurrency guard (a null expectedRevision only ever creates a
// row; an existing row requires the caller's expectedRevision to match, or
// this returns 409 so the admin reloads the latest copy before overwriting
// anything). Every write is logged the same way a read is, but as its own
// 'edit' action, so the consulted player can tell a lookup from a change.
// Same shape and cap as rosterStoryPublic() in assets/app.js.
const STORY_MAX=15000;
function publicStoryOf(r){const st=r?.story&&typeof r.story==='object'?r.story:null;if(!st)return null;const motto=String(st.motto||'');let left=STORY_MAX-motto.length;const ch=[];
  for(const x of Array.isArray(st.chapters)?st.chapters:[]){if(!x||typeof x!=='object')continue;if(left<=0)break;const title=String(x.title||'').slice(0,120);const text=String(x.text||'').slice(0,Math.max(0,left-title.length));left-=title.length+text.length;if(title||text.trim())ch.push({title,text})}
  return motto.trim()||ch.length?{motto:motto.slice(0,200),chapters:ch}:null}
async function syncStoriesToCampaigns(userId,data){const rosters=Array.isArray(data?.rosters)?data.rosters:[];
  for(const r of rosters){if(!r||typeof r!=='object'||!r.id||!('story' in r))continue;const st=publicStoryOf(r);
    await pool.query(st?`UPDATE campaign_members SET stats=COALESCE(stats,'{}'::jsonb)||jsonb_build_object('story',$1::jsonb) WHERE roster_id=$2 AND user_id=$3`:`UPDATE campaign_members SET stats=COALESCE(stats,'{}'::jsonb)-'story' WHERE roster_id=$2 AND user_id=$3 AND $1::text IS NULL`,[st?JSON.stringify(st):null,String(r.id),userId])}}
app.put('/api/admin/support/:userId/data',requireDb,requireSameOrigin,auth,requireAdmin,trafficGuard,async(req,res,next)=>{
  const data=req.body?.data;if(!data||typeof data!=='object'||Array.isArray(data))return res.status(400).json({error:'INVALID_DATA'});
  const payload=JSON.stringify(data);if(Buffer.byteLength(payload)>5*1024*1024)return res.status(413).json({error:'DATA_TOO_LARGE'});
  try{
    const u=await pool.query('SELECT id FROM users WHERE id=$1',[req.params.userId]);
    if(!u.rows[0])return res.status(404).json({error:'ACCOUNT_NOT_FOUND'});
    if(!(await buildGuard(req,res,req.params.userId)))return;
    const expectedRevision=toInt(req.body?.expectedRevision);
    const q=expectedRevision===null
      ?await pool.query(`INSERT INTO user_data(user_id,schema_version,payload,revision,updated_at) VALUES($1,4,$2,1,NOW()) ON CONFLICT(user_id) DO NOTHING RETURNING revision::int AS revision,updated_at`,[req.params.userId,payload])
      :(await snapshotUserData(req.params.userId),await pool.query(`UPDATE user_data SET payload=$1,schema_version=4,revision=revision+1,updated_at=NOW() WHERE user_id=$2 AND revision=$3 RETURNING revision::int AS revision,updated_at`,[payload,req.params.userId,expectedRevision]));
    if(!q.rows[0])return res.status(409).json({error:'DATA_CONFLICT'});
    await noteBuild(req,req.params.userId);
    // V-STORYSUPPORT: an admin editing a player's warband (support) can't
    // push that player's campaign entry from the browser (it is sent as the
    // admin), so the warband's public story is copied to its campaigns here.
    try{await syncStoriesToCampaigns(req.params.userId,data)}catch(e){}
    await pool.query('INSERT INTO admin_support_access_log(id,admin_id,target_user_id,action) VALUES($1,$2,$3,$4)',[crypto.randomUUID(),req.user.user_id,req.params.userId,'edit']);
    res.json({ok:true,revision:q.rows[0].revision,updatedAt:q.rows[0].updated_at});
  }catch(e){next(e)}
});

// Self-service: "who has looked at my data, and when" — visible to the
// consulted account itself, never aggregated across other accounts.
app.get('/api/account/access-log',requireDb,auth,async(req,res,next)=>{
  try{
    const r=await pool.query(`SELECT l.accessed_at,l.action,u.username AS admin_username FROM admin_support_access_log l JOIN users u ON u.id=l.admin_id WHERE l.target_user_id=$1 ORDER BY l.accessed_at DESC LIMIT 50`,[req.user.user_id]);
    res.json({entries:r.rows});
  }catch(e){next(e)}
});

// Housekeeping keeps expired credentials from accumulating forever.
// V-NOWAKE: it used to run on an hourly timer, which woke the database every
// hour even with nobody on the site (a warm instance keeps its timers). Now
// it rides on a sign-in, at most once every 6 hours per instance.
let housekeepAt=0;
function housekeepSoon(){if(!pool||Date.now()-housekeepAt<6*3600*1000)return;housekeepAt=Date.now();pool.query("DELETE FROM sessions WHERE expires_at<=NOW(); DELETE FROM recovery_tokens WHERE expires_at<=NOW() OR used_at IS NOT NULL; DELETE FROM traffic_usage WHERE who LIKE 'ip:%' OR day<CURRENT_DATE-60").catch(e=>console.error('housekeeping',e))}

// V152: One-shot manual migration endpoint. schema.sql is already re-run on
// every cold boot (see ensureSchema above), so this is only here to give the
// operator a way to force-apply it on demand — e.g. when a deploy is
// suspected of having missed the boot step, or to sanity-check a fresh
// column landed on the live database. Guarded by a shared secret in
// MIGRATE_TOKEN (Authorization: Bearer <token> OR ?token=<token>); when
// MIGRATE_TOKEN is unset in the environment the endpoint refuses every
// request, so a route that outlives its usefulness can never be triggered
// by a stranger.
app.post('/api/admin/migrate',requireDb,async(req,res,next)=>{
  const supplied=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'')||String(req.query.token||'');
  if(!config.migrateToken||supplied!==config.migrateToken)return res.status(403).json({error:'FORBIDDEN'});
  try{
    const schemaPath=path.join(publicDir,'server','db','schema.sql');
    const sql=fs.readFileSync(schemaPath,'utf8');
    await pool.query(sql);
    res.json({ok:true,applied:true});
  }catch(e){next(e)}
});

// V155: operator-only SMTP diagnostic, same MIGRATE_TOKEN guard. Verifies
// the connection/login against the configured relay and, if ?to= is given,
// sends a real test mail there — returning the transport's exact error
// (code + server response) instead of the generic 500 the public recovery
// endpoints deliberately hide. Never reveals the SMTP password.
app.get('/api/admin/smtp-check',async(req,res)=>{
  const supplied=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'')||String(req.query.token||'');
  if(!config.migrateToken||supplied!==config.migrateToken)return res.status(403).json({error:'FORBIDDEN'});
  const cfg={host:config.smtpHost||null,port:config.smtpPort,secure:config.smtpSecure,user:config.smtpUser||null,from:config.smtpFrom,passwordSet:!!config.smtpPassword};
  if(!config.smtpHost)return res.status(200).json({ok:false,step:'config',error:'SMTP_HOST is not set in this environment',config:cfg});
  const to=String(req.query.to||'').trim();
  try{
    const transporter=await buildTransport();
    await transporter.verify();
    if(!to)return res.json({ok:true,step:'verify',config:cfg,hint:'Connection + login OK. Add ?to=you@example.com to send a real test mail.'});
    const info=await transporter.sendMail({from:config.smtpFrom,to,subject:'Mordheimunda SMTP test',text:`SMTP test from Mordheimunda at ${new Date().toISOString()}. If you read this, password-recovery emails will go out.`});
    res.json({ok:true,step:'send',config:cfg,to,messageId:info.messageId,response:info.response});
  }catch(e){res.status(200).json({ok:false,step:to?'send':'verify',config:cfg,error:e.message,code:e.code||null,responseCode:e.responseCode||null,response:e.response||null})}
});

// V152: dedicated static HTML pages for the password-reset flow. Served
// explicitly (rather than through the /assets or /data static mounts) so
// the request hits Express directly on Vercel; vercel.json's catch-all
// rewrite is updated in the same commit to leave these two paths alone.
const sendResetPage=name=>(_req,res)=>res.sendFile(path.join(publicDir,name),{headers:{'Cache-Control':'no-store'}});
app.get('/forgot-password.html',sendResetPage('forgot-password.html'));
app.get('/reset-password.html',sendResetPage('reset-password.html'));
app.get('/verify-email.html',sendResetPage('verify-email.html'));

// Only the actual client assets are servable as static files — never the whole
// project root (which would otherwise also expose server source, the DB schema,
// .env.example, docs and scratch scripts to anyone who guesses the path).
const staticOpts={etag:true,maxAge:isProd?'1h':0};
app.use('/assets',express.static(path.join(publicDir,'assets'),staticOpts));
app.use('/data',express.static(path.join(publicDir,'data'),staticOpts));
const sendIndex=(_req,res)=>res.sendFile(path.join(publicDir,'index.html'),{headers:{'Cache-Control':'no-cache'}});
app.get('/',sendIndex);
app.get(/.*/,sendIndex);
// V-GZIPPUT: a body the server cannot read (unknown compression, broken
// gzip, bad JSON, too big) gets a clear answer instead of a 500.
app.use((err,_req,res,next)=>{const t=err?.type;if(t==='encoding.unsupported'||t==='stream.encoding.set')return res.status(415).json({error:'BAD_BODY_ENCODING'});if(t==='entity.too.large')return res.status(413).json({error:'DATA_TOO_LARGE'});if(t==='entity.parse.failed'||(err?.status===400&&(err?.errno!=null||/compress|gzip|deflate|incorrect header|unexpected end/i.test(String(err?.message||'')))))return res.status(400).json({error:'BAD_BODY_ENCODING'});next(err)});
app.use((err,_req,res,_next)=>{console.error(err);res.status(500).json({error:'INTERNAL_SERVER_ERROR'})});

if(pool)pool.on('error',e=>console.error('PostgreSQL pool error',e));

// Vercel imports this module as a serverless function. Local development can still
// run the same Express app with `npm start`.
if(process.env.VERCEL !== '1') {
  const server=app.listen(config.port,()=>console.log(`Mordheimunda server listening on http://localhost:${config.port}`));
  const shutdown=async()=>{server.close(async()=>{if(pool)await pool.end();process.exit(0)})};
  process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
}

export default app;
