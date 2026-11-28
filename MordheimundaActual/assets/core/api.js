/* Single network boundary for authentication and cloud persistence. */
(function(){
  const cfg=()=>window.MORDHEIMUNDA_CONFIG||{};
  const gzipOff=()=>{try{return localStorage.getItem('mu_gzip_off')==='1'}catch{return false}};
  async function request(path,options={}){
    const configured=String(cfg().apiBaseUrl||'').replace(/\/$/,'');
    const base=configured || ((/^https?:$/.test(location.protocol))?location.origin:'');
    if(!base)throw new Error('API_NOT_CONFIGURED');
    const init={credentials:'include',...options,headers:{'Content-Type':'application/json','X-App-Build':(typeof APP_BUILD!=='undefined'?APP_BUILD:''),...(options.headers||{})}};
    if(options.keepalive===true) init.keepalive=true;
    // V-PUBLICCACHE: shared content is cached a minute by the CDN for players;
    // an admin always asks for the live version (unique query = never cached).
    if((!init.method||init.method==='GET')&&typeof isAdminSession==='function'&&isAdminSession())path+=(path.includes('?')?'&':'?')+'_t='+Date.now();
    // V-GZIPPUT: big uploads (the whole account, a live game) are sent
    // gzip-compressed, often 5 to 10 times smaller. If the server ever
    // refuses the compressed form, the same request goes again uncompressed
    // and this device stops compressing.
    let zipped=false;
    if(options.compress&&typeof init.body==='string'&&init.body.length>4096&&typeof CompressionStream==='function'&&!gzipOff()){
      try{init.body=await new Response(new Blob([init.body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();init.headers['Content-Encoding']='gzip';zipped=true}catch(e){init.body=options.body}
    }
    delete init.compress;
    let res=await fetch(base+path,init);
    if(zipped&&[400,415,500].includes(res.status)){
      let b=null;try{b=await res.clone().json()}catch{}
      if(res.status===415||!b?.error||b.error==='BAD_BODY_ENCODING'||b.error==='INTERNAL_SERVER_ERROR'){
        delete init.headers['Content-Encoding'];init.body=options.body;res=await fetch(base+path,init);
        if(res.ok){try{localStorage.setItem('mu_gzip_off','1')}catch{}}
      }
    }
    let body=null;try{body=await res.json()}catch{}
    if(!res.ok){const e=new Error(body?.error||`HTTP_${res.status}`);e.status=res.status;throw e}return body;
  }
  /* French-mode rule corrections live beside the English ones under a "fr:" prefix. */
  const ruleLangSection=id=>(typeof siteLanguage!=='undefined'&&siteLanguage==='fr'?'fr:':'')+id;
  window.MordheimundaAPI={request,health:()=>request('/api/health'),session:()=>request('/api/account/me'),register:p=>request('/api/auth/register',{method:'POST',body:JSON.stringify(p)}),login:p=>request('/api/auth/login',{method:'POST',body:JSON.stringify(p)}),logout:()=>request('/api/auth/logout',{method:'POST'}),
  /* Local-dev only — see localDevAdmin in server.js. 403 on the live site. */
  devAdminLogin:()=>request('/api/auth/dev-admin',{method:'POST'}),recoverPassword:p=>request('/api/auth/forgot-password',{method:'POST',body:JSON.stringify(p)}),resetPassword:p=>request('/api/auth/reset-password',{method:'POST',body:JSON.stringify(p)}),verifyEmail:p=>request('/api/auth/verify-email',{method:'POST',body:JSON.stringify(p)}),resendVerification:()=>request('/api/auth/resend-verification',{method:'POST'}),recoverUsername:p=>request('/api/auth/forgot-username',{method:'POST',body:JSON.stringify(p)}),changePassword:p=>request('/api/account/change-password',{method:'POST',body:JSON.stringify(p)}),
  /* V154: change email (re-verification). */
  changeEmail:p=>request('/api/account/change-email',{method:'POST',body:JSON.stringify(p)}),
  loadData:()=>request('/api/account/data'),dataRevision:()=>request('/api/account/data/revision'),saveData:(data,expectedRevision=null)=>request('/api/account/data',{method:'PUT',compress:true,body:JSON.stringify({data,...(Number.isInteger(expectedRevision)?{expectedRevision}:{})})}),officialWarbands:()=>request('/api/warbands/official'),adminListWarbands:()=>request('/api/admin/warbands'),adminGetWarband:id=>request('/api/admin/warbands/'+encodeURIComponent(id)),adminOfficializeWarband:p=>request('/api/admin/warbands',{method:'POST',body:JSON.stringify(p)}),adminUpdateOfficialWarband:(id,p)=>request('/api/admin/warbands/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify(p)}),adminSetOfficialWarbandStatus:(id,status)=>request('/api/admin/warbands/'+encodeURIComponent(id)+'/status',{method:'PATCH',body:JSON.stringify({status})}),adminSetWarbandSupplement:(id,baseFactionId)=>request('/api/admin/warbands/'+encodeURIComponent(id)+'/supplement',{method:'PATCH',body:JSON.stringify({baseFactionId:baseFactionId||null})}),adminDeleteOfficialWarband:id=>request('/api/admin/warbands/'+encodeURIComponent(id),{method:'DELETE'}),adminListAdmins:()=>request('/api/admin/admins'),adminPromote:identifier=>request('/api/admin/promote',{method:'POST',body:JSON.stringify({identifier})}),adminDemote:identifier=>request('/api/admin/demote',{method:'POST',body:JSON.stringify({identifier})}),
  /* Friends (V89) — contact list only, never grants warband/custom-content access. */
  friends:()=>request('/api/friends'),
  playCreate:(data,campaignId)=>request('/api/play-games',{method:'POST',compress:true,body:JSON.stringify({data,campaignId})}),
  playPush:(id,data)=>request('/api/play-games/'+encodeURIComponent(id),{method:'PUT',compress:true,body:JSON.stringify({data})}),
  playState:id=>request('/api/play-games/'+encodeURIComponent(id)+'/state'),
  playGet:id=>request('/api/play-games/'+encodeURIComponent(id)),
  playAction:(id,action)=>request('/api/play-games/'+encodeURIComponent(id)+'/'+action,{method:'POST'}),
  playInvites:()=>request('/api/play-invites'),
  playForeignRoster:(id,rid)=>request('/api/play-games/'+encodeURIComponent(id)+'/roster/'+encodeURIComponent(rid)),
  playEngaged:(id,rosterId,entry)=>request('/api/play-games/'+encodeURIComponent(id)+'/engaged',{method:'POST',body:JSON.stringify({rosterId,entry})}),
  sendFriendRequest:identifier=>request('/api/friends/requests',{method:'POST',body:JSON.stringify({identifier})}),
  acceptFriendRequest:id=>request('/api/friends/requests/'+encodeURIComponent(id)+'/accept',{method:'POST'}),
  declineFriendRequest:id=>request('/api/friends/requests/'+encodeURIComponent(id)+'/decline',{method:'POST'}),
  cancelFriendRequest:id=>request('/api/friends/requests/'+encodeURIComponent(id),{method:'DELETE'}),
  removeFriend:userId=>request('/api/friends/'+encodeURIComponent(userId),{method:'DELETE'}),
  /* V-PLAYMODE: the one narrow exception to the "never grants access" rule
     above — a read-only roster summary (name/faction/fighter count, never
     the full definition) of a mutual friend's warbands, for picking who
     plays what in Play mode. 403s if the two aren't friends. */
  friendWarbands:userId=>request('/api/friends/'+encodeURIComponent(userId)+'/warbands'),
  /* Admin support (V89, write added V146) — lookup and direct edit of
     another account's data. Every call is logged server-side (view vs edit). */
  adminSupportSearch:q=>request('/api/admin/support/search?q='+encodeURIComponent(q||'')),
  /* All registered accounts, browseable like a friends list (V-ADMINALLUSERS) — not just the 30 most recent. */
  adminListAllUsers:()=>request('/api/admin/support/all'),
  adminSupportView:userId=>request('/api/admin/support/'+encodeURIComponent(userId)),
  adminSupportSaveData:(userId,data,expectedRevision=null)=>request('/api/admin/support/'+encodeURIComponent(userId)+'/data',{method:'PUT',compress:true,body:JSON.stringify({data,...(Number.isInteger(expectedRevision)?{expectedRevision}:{})})}),
  accountAccessLog:()=>request('/api/account/access-log'),
  /* Rulebook text overrides (V145) — public read, admin-only write. Lets an
     admin correct a page of the built-in rulebook (baked into RULES_BOOK in
     app.js) from the Règles tab itself, without editing code/redeploying. */
  ruleOverrides:()=>request('/api/rules/overrides'),
  adminSaveRuleOverride:(sectionId,page,text)=>request('/api/admin/rules/overrides',{method:'PUT',body:JSON.stringify({sectionId:ruleLangSection(sectionId),page,text})}),
  adminDeleteRuleOverride:(sectionId,page)=>request('/api/admin/rules/overrides/'+encodeURIComponent(ruleLangSection(sectionId))+'/'+encodeURIComponent(page),{method:'DELETE'}),
  /* Base M17 catalog overrides (V147) — public read, admin-only write. Lets
     an admin correct a book faction's fighter profiles/equipment (baked into
     data/catalog.js) from the site itself, without editing code/redeploying. */
  catalogOverrides:()=>request('/api/catalog/overrides'),
  adminSaveCatalogOverride:(factionId,p)=>request('/api/admin/catalog/overrides/'+encodeURIComponent(factionId),{method:'PUT',body:JSON.stringify(p)}),
  adminResetCatalogOverride:factionId=>request('/api/admin/catalog/overrides/'+encodeURIComponent(factionId),{method:'DELETE'}),
  /* Shared weapon/gear pool overrides (V148) — public read, admin-only
     write. Lets an admin correct or add to the D.weapons pool every
     faction/warband draws from, without editing data/catalog.js. */
  weaponOverrides:()=>request('/api/catalog/weapon-overrides'),
  priceRules:()=>request('/api/catalog/price-rules'),
  adminSavePriceRules:rules=>request('/api/admin/price-rules',{method:'PUT',body:JSON.stringify({rules})}),
  warbandSizeLimits:()=>request('/api/catalog/warband-size-limits'),
  adminSaveWarbandSizeLimits:limits=>request('/api/admin/warband-size-limits',{method:'PUT',body:JSON.stringify({limits})}),
  warbandHireRules:()=>request('/api/catalog/warband-hire-rules'),
  gameOptions:()=>request('/api/catalog/game-options'),
  adminSaveGameOptions:options=>request('/api/admin/game-options',{method:'PUT',body:JSON.stringify({options})}),
  adminSaveWarbandHireRules:rules=>request('/api/admin/warband-hire-rules',{method:'PUT',body:JSON.stringify({rules})}),
  adminSaveWeaponOverride:(name,data)=>request('/api/admin/catalog/weapon-overrides/'+encodeURIComponent(name),{method:'PUT',body:JSON.stringify({data})}),
  adminResetWeaponOverride:name=>request('/api/admin/catalog/weapon-overrides/'+encodeURIComponent(name),{method:'DELETE'}),
  /* Race-category tags for the "Create warband" picker (V149) — public
     read, admin-only write. */
  raceTags:()=>request('/api/catalog/race-tags'),
  raceMaximums:()=>request('/api/catalog/race-maximums'),
  adminSetRaceMaximums:(race,maxima)=>request('/api/admin/catalog/race-maximums/'+encodeURIComponent(race),{method:'PUT',body:JSON.stringify({maxima})}),
  adminClearRaceMaximums:race=>request('/api/admin/catalog/race-maximums/'+encodeURIComponent(race),{method:'DELETE'}),
  adminSetRaceTag:(factionId,race)=>request('/api/admin/catalog/race-tags/'+encodeURIComponent(factionId),{method:'PUT',body:JSON.stringify({race})}),
  adminClearRaceTag:factionId=>request('/api/admin/catalog/race-tags/'+encodeURIComponent(factionId),{method:'DELETE'}),
  /* Warband categories (V-WBCATEGORIES) — empty, race-scoped grouping shells
     ("Human Mercenaries") that several standalone warbands can be assigned
     under on the Rules: Warbands directory. Public read, admin-only write. */
  factionCategories:()=>request('/api/catalog/faction-categories'),
  adminCreateFactionCategory:(race,name)=>request('/api/admin/catalog/faction-categories',{method:'POST',body:JSON.stringify({race,name})}),
  adminUpdateFactionCategory:(id,p)=>request('/api/admin/catalog/faction-categories/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify(p)}),
  adminDeleteFactionCategory:id=>request('/api/admin/catalog/faction-categories/'+encodeURIComponent(id),{method:'DELETE'}),
  adminSetFactionCategoryMember:(factionId,categoryId)=>request('/api/admin/catalog/faction-category-members/'+encodeURIComponent(factionId),{method:'PUT',body:JSON.stringify({categoryId})}),
  adminClearFactionCategoryMember:factionId=>request('/api/admin/catalog/faction-category-members/'+encodeURIComponent(factionId),{method:'DELETE'}),
  /* Rules-page nav categories (V151) — public read, admin-only write. Lets
     an admin rename/reorder/add/delete the Règles topic-grid theme groups
     and move sections between them, from the site itself. */
  ruleNavGroups:()=>request('/api/rules/nav-groups'),
  adminSaveRuleNavGroups:groups=>request('/api/admin/rules/nav-groups',{method:'PUT',body:JSON.stringify({groups})}),
  adminResetRuleNavGroups:()=>request('/api/admin/rules/nav-groups',{method:'DELETE'}),
  /* Official magic-domain display overrides (Task #56) — admin-only rename
     + frame color for a book domain/prayer list, shown in the Reference.
     Public read, admin-only write. */
  domainOverrides:()=>request('/api/catalog/domain-overrides'),
  adminSaveDomainOverride:(domainKey,data)=>request('/api/admin/catalog/domain-overrides/'+encodeURIComponent(domainKey),{method:'PUT',body:JSON.stringify(data)}),
  adminResetDomainOverride:domainKey=>request('/api/admin/catalog/domain-overrides/'+encodeURIComponent(domainKey),{method:'DELETE'}),
  /* Admin-attached weapon profile for a BOOK spell (V-SPELLWEAPON-BOOK, made
     shared in Task #84) — public read, admin-only write. Previously stored
     only in the admin's own account data, so it never showed up for any
     other player. */
  spellWeaponProfiles:()=>request('/api/catalog/spell-weapon-profiles'),
  adminSaveSpellWeaponProfile:(entryId,data)=>request('/api/admin/catalog/spell-weapon-profiles/'+encodeURIComponent(entryId),{method:'PUT',body:JSON.stringify({data})}),
  adminDeleteSpellWeaponProfile:entryId=>request('/api/admin/catalog/spell-weapon-profiles/'+encodeURIComponent(entryId),{method:'DELETE'}),
  /* V-SCENARIOS: admin-authored scenarios — public read (published only),
     admin-only write. Same draft/published lifecycle as official warbands. */
  scenarios:()=>request('/api/scenarios'),
  adminListScenarios:()=>request('/api/admin/scenarios'),
  adminStoryHiddenScenarios:()=>request('/api/admin/scenarios/story-hidden'),
  adminGetScenario:id=>request('/api/admin/scenarios/'+encodeURIComponent(id)),
  adminCreateScenario:p=>request('/api/admin/scenarios',{method:'POST',body:JSON.stringify(p)}),
  adminUpdateScenario:(id,p)=>request('/api/admin/scenarios/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify(p)}),
  adminSetScenarioStatus:(id,status)=>request('/api/admin/scenarios/'+encodeURIComponent(id)+'/status',{method:'PATCH',body:JSON.stringify({status})}),
  adminDeleteScenario:id=>request('/api/admin/scenarios/'+encodeURIComponent(id),{method:'DELETE'}),
  /* V-SCENARIOS: deployment-map image library — public read, admin-only
     write. `number` is the stable short id admins reference when picking
     which cards a scenario can draw from. */
  deploymentMaps:()=>request('/api/deployment-maps'),
  adminCreateDeploymentMap:p=>request('/api/admin/deployment-maps',{method:'POST',body:JSON.stringify(p)}),
  adminUpdateDeploymentMap:(id,p)=>request('/api/admin/deployment-maps/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify(p)}),
  adminDeleteDeploymentMap:id=>request('/api/admin/deployment-maps/'+encodeURIComponent(id),{method:'DELETE'}),
  /* V-CAMPAIGNS */
  campaigns:()=>request('/api/campaigns'),
  campaign:id=>request('/api/campaigns/'+encodeURIComponent(id)),
  myCampaignEntries:()=>request('/api/account/campaigns'),
  joinCampaign:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/join',{method:'POST',body:JSON.stringify(p)}),
  joinCampaignByCode:p=>request('/api/campaigns/join-code',{method:'POST',body:JSON.stringify(p)}),
  leaveCampaign:(id,rosterId)=>request('/api/campaigns/'+encodeURIComponent(id)+'/leave',{method:'POST',body:JSON.stringify({rosterId})}),
  removeCampaignMember:(id,rosterId)=>request('/api/campaigns/'+encodeURIComponent(id)+'/members/remove',{method:'POST',body:JSON.stringify({rosterId})}),
  updateCampaignEntry:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/entry',{method:'PUT',body:JSON.stringify(p)}),
  campaignMarket:id=>request('/api/campaigns/'+encodeURIComponent(id)+'/market'),
  adminStockCampaignMarket:(id,stock)=>request('/api/admin/campaigns/'+encodeURIComponent(id)+'/market',{method:'PUT',body:JSON.stringify({stock})}),
  adminAdjustCampaignMarket:(id,p)=>request('/api/admin/campaigns/'+encodeURIComponent(id)+'/market/adjust',{method:'POST',body:JSON.stringify(p)}),
  campaignMarketTake:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/market/take',{method:'POST',body:JSON.stringify(p)}),
  campaignMarketGive:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/market/give',{method:'POST',body:JSON.stringify(p)}),
  campaignMarketSell:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/market/sell',{method:'POST',body:JSON.stringify(p)}),
  campaignTradePost:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/trades',{method:'POST',body:JSON.stringify(p)}),
  campaignTradeAccept:(id,tid,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/trades/'+encodeURIComponent(tid)+'/accept',{method:'POST',body:JSON.stringify(p)}),
  campaignTradeCancel:(id,tid)=>request('/api/campaigns/'+encodeURIComponent(id)+'/trades/'+encodeURIComponent(tid)+'/cancel',{method:'POST'}),
  campaignTradeCollect:(id,tid)=>request('/api/campaigns/'+encodeURIComponent(id)+'/trades/'+encodeURIComponent(tid)+'/collect',{method:'POST'}),
  campaignBattles:id=>request('/api/campaigns/'+encodeURIComponent(id)+'/battles'),
  campaignBattleAdd:(id,p)=>request('/api/campaigns/'+encodeURIComponent(id)+'/battles',{method:'POST',body:JSON.stringify(p)}),
  campaignBattleConfirm:(id,bid,agree)=>request('/api/campaigns/'+encodeURIComponent(id)+'/battles/'+encodeURIComponent(bid)+'/confirm',{method:'POST',body:JSON.stringify({agree})}),
  campaignBattleDelete:(id,bid)=>request('/api/campaigns/'+encodeURIComponent(id)+'/battles/'+encodeURIComponent(bid),{method:'DELETE'}),
  adminCampaignBattleSave:(id,bid,p)=>request('/api/admin/campaigns/'+encodeURIComponent(id)+'/battles/'+encodeURIComponent(bid),{method:'PUT',body:JSON.stringify(p)}),
  adminCampaigns:()=>request('/api/admin/campaigns'),
  adminCampaign:id=>request('/api/admin/campaigns/'+encodeURIComponent(id)),
  adminCreateCampaign:p=>request('/api/admin/campaigns',{method:'POST',body:JSON.stringify(p)}),
  adminUpdateCampaign:(id,p)=>request('/api/admin/campaigns/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify(p)}),
  adminSetCampaignStatus:(id,status)=>request('/api/admin/campaigns/'+encodeURIComponent(id)+'/status',{method:'PATCH',body:JSON.stringify({status})}),
  adminNewCampaignCode:id=>request('/api/admin/campaigns/'+encodeURIComponent(id)+'/code',{method:'POST'}),
  adminDeleteCampaign:id=>request('/api/admin/campaigns/'+encodeURIComponent(id),{method:'DELETE'}),
  /* V-HOME: site news + Active Event shown on the Home page. */
  home:()=>request('/api/home'),
  adminSetHomeEvent:p=>request('/api/admin/home/event',{method:'PUT',body:JSON.stringify(p)}),
  /* V-QUESTS: quest library (public read, admin write). */
  quests:()=>request('/api/quests'),
  trophies:()=>request('/api/trophies'),
  accountHistory:()=>request('/api/account/history'),
  translate:(texts,{html=false,target='FR'}={})=>request('/api/translate',{method:'POST',body:JSON.stringify({texts,html,target})}),
  adminSaveTranslation:(source,translated,html=true)=>request('/api/admin/translations',{method:'PUT',body:JSON.stringify({source,translated,html,target:'FR'})}),
  adminTranslateSettings:()=>request('/api/admin/translate-settings'),
  adminTraffic:()=>request('/api/admin/traffic'),
  raceLooks:()=>request('/api/catalog/race-looks'),helpTexts:()=>request('/api/catalog/help-texts'),adminLog:before=>request('/api/admin/log'+(before?'?before='+encodeURIComponent(before):'')),adminLogRestore:id=>request('/api/admin/log/'+encodeURIComponent(id)+'/restore',{method:'POST',body:'{}'}),adminSaveHelpTexts:help=>request('/api/admin/help-texts',{method:'PUT',compress:true,body:JSON.stringify({help})}),adminSaveRaceLooks:looks=>request('/api/admin/race-looks',{method:'PUT',compress:true,body:JSON.stringify({looks})}),
  sendPerf:p=>request('/api/perf',{method:'POST',body:JSON.stringify(p)}),adminPerf:()=>request('/api/admin/perf'),
  sendErrors:(errors,device)=>request('/api/errors',{method:'POST',body:JSON.stringify({errors,device})}),adminErrors:()=>request('/api/admin/errors'),sendFeedback:f=>request('/api/feedback',{method:'POST',compress:true,body:JSON.stringify(f)}),adminFeedback:()=>request('/api/admin/feedback'),adminFeedbackRoster:id=>request('/api/admin/feedback/'+encodeURIComponent(id)+'/roster'),adminFeedbackResolve:(id,resolved)=>request('/api/admin/feedback/'+encodeURIComponent(id)+'/resolve',{method:'POST',body:JSON.stringify({resolved})}),adminDeleteFeedback:id=>request('/api/admin/feedback/'+encodeURIComponent(id),{method:'DELETE'}),adminDeleteError:id=>request('/api/admin/errors/'+encodeURIComponent(id),{method:'DELETE'}),
  adminTrafficAccounts:days=>request('/api/admin/traffic/accounts?days='+encodeURIComponent(days||1)),
  adminTrafficAccount:(who,days)=>request('/api/admin/traffic/account?who='+encodeURIComponent(who)+'&days='+encodeURIComponent(days||7)),
  adminSetSyncPause:on=>request('/api/admin/sync-pause',{method:'PUT',body:JSON.stringify({on})}),
  adminSaveTranslateExclusions:terms=>request('/api/admin/translate-exclusions',{method:'PUT',body:JSON.stringify({terms})}),
  adminSaveTranslateGlossary:text=>request('/api/admin/translate-glossary',{method:'PUT',body:JSON.stringify({text})}),
  shares:()=>request('/api/account/shares'),
  createShare:rosterId=>request('/api/account/shares',{method:'POST',body:JSON.stringify({rosterId})}),
  revokeShare:token=>request('/api/account/shares/'+encodeURIComponent(token),{method:'DELETE'}),
  sharedWarband:token=>request('/api/shared/'+encodeURIComponent(token)),
  accountHistoryGet:id=>request('/api/account/history/'+encodeURIComponent(id)),
  adminSupportHistory:uid=>request('/api/admin/support/'+encodeURIComponent(uid)+'/history'),
  adminSupportHistoryGet:(uid,id)=>request('/api/admin/support/'+encodeURIComponent(uid)+'/history/'+encodeURIComponent(id)),
  adminExport:(table,offset=0,full=false)=>request('/api/admin/export'+(table?`?table=${encodeURIComponent(table)}&offset=${Number(offset)||0}`:(full?'?full=1':''))),adminBackupStatus:()=>request('/api/admin/backup-status'),
  adminSaveTrophies:library=>request('/api/admin/trophies',{method:'PUT',body:JSON.stringify({library})}),
  mutations:()=>request('/api/mutations'),
  adminSaveMutations:library=>request('/api/admin/mutations',{method:'PUT',compress:true,body:JSON.stringify({library})}),
  adminQuestsBackup:()=>request('/api/admin/quests/backup'),adminSaveQuests:(library,expectedUpdatedAt=null)=>request('/api/admin/quests',{method:'PUT',body:JSON.stringify({library,expectedUpdatedAt})}),
  adminAddNews:p=>request('/api/admin/news',{method:'POST',body:JSON.stringify(p)}),
  adminDeleteNews:id=>request('/api/admin/news/'+encodeURIComponent(id),{method:'DELETE'}),
  /* V-RULEIMAGES: pictures in rule text. */
  adminUploadRuleImage:dataUrl=>request('/api/admin/rule-images',{method:'POST',body:JSON.stringify({dataUrl})}),
  uploadMedia:dataUrl=>request('/api/media',{method:'POST',body:JSON.stringify({dataUrl})}),
  adminConvertMedia:()=>request('/api/admin/media/convert',{method:'POST',body:'{}'})};
})();
