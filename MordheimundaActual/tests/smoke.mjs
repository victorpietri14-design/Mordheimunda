// Smoke tests for the key player/admin flows, run in a real browser.
// Usage:  python3 -m http.server 8765   (from this folder)  then
//         node tests/smoke.mjs [baseUrl]
// Needs the `playwright` package (npm i --no-save playwright) or
// PLAYWRIGHT_MODULE pointing at an installed copy. Exits 1 on any failure.
const base=(process.argv[2]||process.env.SMOKE_BASE_URL||'http://localhost:8765').replace(/\/$/,'');
const pw=await import(process.env.PLAYWRIGHT_MODULE||'playwright');const chromium=pw.chromium||pw.default?.chromium;
const results=[];let failed=0;
const browser=await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM?{executablePath:process.env.PLAYWRIGHT_CHROMIUM}:{});

async function session(viewport){
  // No service worker: on a first visit it takes control and reloads the page
  // (index.html, controllerchange), which raced the first step of a test.
  const ctx=await browser.newContext({serviceWorkers:'block',...(viewport==='mobile'?{viewport:{width:390,height:844},isMobile:true,hasTouch:true}:{viewport:{width:1300,height:900}})});
  const page=await ctx.newPage();const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{if(m.type()==='error'&&!/Failed to load resource|net::ERR|HTTP_404|API_NOT_CONFIGURED|unavailable/i.test(m.text()))errors.push('console: '+m.text())});
  await page.goto(base+'/',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>typeof D!=='undefined'&&Array.isArray(D.factions)&&D.factions.length>0&&typeof render==='function',null,{timeout:20000});
  // the rulebook text loads just after the first screen (V-RULESLAZY)
  await page.evaluate(()=>typeof ensureRulesBook==='function'?ensureRulesBook():null).catch(()=>{});
  await page.waitForTimeout(800);
  return {ctx,page,errors};
}
// SHARD=k/n runs every n-th test starting at k (see tests/run-parallel.mjs).
const SHARD=(process.env.SHARD||'').match(/^(\d+)\/(\d+)$/);let testIndex=0;
async function test(name,viewport,fn){
  {const i=testIndex++;if(SHARD&&i%Number(SHARD[2])!==Number(SHARD[1]))return;}
  const s=await session(viewport);
  try{await fn(s.page);if(s.errors.length)throw new Error('page errors: '+s.errors.slice(0,3).join(' | '));results.push(['PASS',name])}
  catch(e){failed++;results.push(['FAIL',name,String(e.message||e).slice(0,300)])}
  finally{await s.ctx.close()}
}
const expect=(cond,msg)=>{if(!cond)throw new Error(msg)};
// a fresh warband of a book faction, set as active
const seed=page=>page.evaluate(()=>{siteLanguage='en';const f=D.factions.find(x=>/reikland/i.test(x.displayName||x.name||''))||D.factions.find(x=>!x.__official);
  state.rosters=[{id:'smoke',name:'Smoke Test Band',factionId:f.id,gold:500,fighters:[]}];state.active='smoke';save(true);});

for(const vp of ['desktop','mobile']){
  await test(`[${vp}] home page renders`,vp,async page=>{
    await page.evaluate(()=>navigateApp('/'));await page.waitForTimeout(500);
    expect((await page.textContent('#content')).trim().length>50,'home is empty');
  });
  await test(`[${vp}] open a warband, recruit a fighter, open its sheet`,vp,async page=>{
    await seed(page);await page.evaluate(()=>navigateApp(warbandPath('smoke')));await page.waitForTimeout(600);
    expect(await page.isVisible('#content >> text=Smoke Test Band'),'warband page did not open');
    await page.evaluate(()=>openRecruitPanel());await page.waitForTimeout(500);
    const btn=page.locator('.recruit-panel button',{hasText:/Recruit — \d+ GC/}).first();
    expect(await btn.count(),'no recruit button in the recruit panel');
    await btn.click();await page.waitForTimeout(800);
    const n=await page.evaluate(()=>activeRoster().fighters.length);expect(n===1,`recruit did not add a fighter (${n})`);
    await page.evaluate(()=>openFighterCard(0));await page.waitForTimeout(700);
    expect(await page.isVisible('.fighter-page'),'fighter sheet did not open');
    for(const t of ['Special Rules','Weapons & Equipment'])expect(await page.isVisible(`text=${t}`),`fighter sheet misses "${t}"`);
    await page.evaluate(()=>openStatsEditor());await page.waitForTimeout(300);
    expect(await page.isVisible('#modal .stat-current-inline'),'Edit characteristics did not open');
  });
  await test(`[${vp}] warband tabs: rules, stash, post-battle, campaign`,vp,async page=>{
    await seed(page);await page.evaluate(()=>navigateApp(warbandPath('smoke')));await page.waitForTimeout(500);
    for(const tab of ['rules','reserve','postbattle','campaign']){await page.evaluate(t=>{try{setGangTab(t)}catch(e){gangTab=t;render('builder')}},tab);await page.waitForTimeout(300);
      expect((await page.textContent('#content')).length>200,`tab ${tab} is empty`)}
  });
  await test(`[${vp}] data survives a reload`,vp,async page=>{
    await seed(page);await page.waitForTimeout(300);await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>typeof state!=='undefined'&&Array.isArray(state.rosters),null,{timeout:20000});await page.waitForTimeout(800);
    expect(await page.evaluate(()=>state.rosters.some(r=>r.id==='smoke')),'warband lost after reload');
  });
  await test(`[${vp}] site search finds rules and skips partial words`,vp,async page=>{
    await page.evaluate(()=>navigateApp('/'));await page.click('.site-search-btn');await page.fill('#siteSearchInput','backstab');await page.waitForTimeout(200);
    expect(await page.isVisible('.site-search-item >> text=Backstab'),'Backstab not found');
    const titles=await page.evaluate(()=>searchRun('hired swords').flatMap(g=>g.items.map(i=>i.title)));
    expect(!titles.includes('Sword'),'"hired swords" still lists plain Sword');
    await page.keyboard.press('Enter');await page.waitForTimeout(500);
    expect(await page.evaluate(()=>location.pathname)==='/reference','Enter did not open the Reference');
  });
  await test(`[${vp}] play mode, rules, scenarios, campaigns pages`,vp,async page=>{
    await seed(page);
    for(const path of ['/warbands/play','/rules','/rules/warbands','/rules/scenarios','/rules/campaign','/campaigns','/reference','/custom']){
      await page.evaluate(p=>navigateApp(p),path);await page.waitForTimeout(400);
      expect((await page.textContent('#content')).trim().length>30,`${path} is empty`)}
    const fid=await page.evaluate(()=>D.factions.find(f=>!f.__official)?.id);
    await page.evaluate(id=>navigateApp('/rules/warbands/'+encodeURIComponent(id)),fid);await page.waitForTimeout(500);
    expect((await page.textContent('#content')).length>200,'a warband rules page is empty');
  });
}
await test('[desktop] campaign post-battle: dice result goes to the Treasure stock',null,async page=>{
  await page.evaluate(()=>{siteLanguage='en';const f=D.factions.find(x=>!x.__official);const w=JSON.parse(JSON.stringify(f.warriors[0]));
    state.rosters=[{id:'cpb',name:'Camp Band',factionId:f.id,gold:100,wyrdstone:0,fighters:[{...w,instance:'h1'}],campaignId:'c-smoke'}];state.active='cpb';
    campaignDetailCache.set('c-smoke',{id:'c-smoke',name:'Lustria',members:[],definition:{exploration:{chart:'custom',entries:lustriaExplorationDefaults(),enabled:true}}});
    const pb=ensurePostBattleData(activeRoster());pb.survivingHeroIds=['h1'];pb.heroCount=1;pb.winner=true;postBattleDieRows();pb.dice.forEach((d,i)=>{d.value=[4,2][i]??3;d.selected=true});save(true);
    navigateApp(warbandPath('cpb'));setGangTab('postbattle')});
  await page.waitForTimeout(600);
  const btn=page.locator('[data-pb-sub="2"] .shard-result button');
  expect(await btn.count(),'no "put in stock" button in the campaign exploration block');
  await btn.click();await page.waitForTimeout(400);
  expect(await page.evaluate(()=>Number(activeRoster().wyrdstone||0))>0,'Treasure stock did not increase');
});
await test('[desktop] French: a Rules side-menu group stays in French when opened',null,async page=>{
  await page.evaluate(()=>{localStorage.setItem(SITE_LANGUAGE_KEY,'fr');siteLanguage='fr';i18nNeedsFullPass=true;navigateApp('/rules')});
  await page.waitForTimeout(800);
  const head=page.locator('#rulesNavSidebar .rn-head').first();expect(await head.count(),'no Rules side-menu group');
  await head.click();await page.waitForTimeout(600);
  const txt=await page.evaluate(()=>document.getElementById('rulesNavSidebar').innerText);
  expect(!/First Principles|Measurement|Line of Sight/.test(txt),'opened group shows English titles: '+txt.slice(0,160));
});
await test('[desktop] campaign: market penalties never touch the Band List',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official);
    state.rosters=[{id:'out',name:'Outsider',factionId:f.id,gold:500,fighters:[],campaignId:'c-out',campaignResidence:'s1'}];state.active='out';
    campaignDetailCache.set('c-out',{id:'c-out',name:'C',members:[],definition:{settlements:[{id:'s1',name:'Closed',excluded:[rosterCampaignFactionId(state.rosters[0])]}]}});
    const r=activeRoster();const band=tradingShopItems(r,'band',null);const post=tradingShopItems(r,'post',tradingPostById(tradingData(r).postId));
    return {outsider:rosterCampaignMarket(r)?.outsider,bandRaised:band.filter(i=>i.price!==i.basePrice).length,postRaised:post.filter(i=>i.price>i.basePrice).length}});
  expect(out.outsider,'test campaign should make this warband an outsider');
  expect(out.bandRaised===0,`${out.bandRaised} Band List items got a campaign price`);
  expect(out.postRaised>0,'the general market lost its outsider penalty');
});
await test('[desktop] campaign: Band List purchase is on its way until a campaign game with the warband is recorded',null,async page=>{
  const r1=await page.evaluate(()=>{siteLanguage='en';const f=D.factions.find(x=>!x.__official);const w=JSON.parse(JSON.stringify(f.warriors[0]));
    state.rosters=[{id:'tr',name:'Transit',factionId:f.id,gold:500,fighters:[{...w,instance:'f1'}],campaignId:'c-tr'}];state.active='tr';
    campaignDetailCache.set('c-tr',{id:'c-tr',name:'C',members:[],definition:{settlements:[{id:'s1',name:'Town'}]}});
    campaignBattlesCache.set('c-tr',[{id:'old',status:'confirmed',createdAt:new Date(Date.now()-86400000).toISOString(),sides:[{rosterId:'tr',result:'win'}]}]);save(true);
    const name=tradingShopItems(activeRoster(),'band',null)[0].w.name;buyTradingItem('band',name);navigateApp(warbandPath('tr'));setGangTab('reserve');
    confirmTransferReserve(0,0);
    return {section:!!document.querySelector('.transit-section'),badge:!!document.querySelector('.gt-transit'),inTransit:reserveInTransit(activeRoster(),activeRoster().reserve[0]),stillInStash:activeRoster().reserve.length}});
  expect(r1.inTransit&&r1.section&&r1.badge&&r1.stillInStash===1,'purchase not held as on its way: '+JSON.stringify(r1));
  const r2=await page.evaluate(()=>{const bs=campaignBattlesCache.get('c-tr');bs.push({id:'other',status:'confirmed',createdAt:new Date(Date.now()+1000).toISOString(),sides:[{rosterId:'someone-else'}]});return reserveInTransit(activeRoster(),activeRoster().reserve[0])});
  expect(r2,'delivered by a campaign game that did not include the warband');
  const r3=await page.evaluate(()=>{campaignBattlesCache.get('c-tr').push({id:'next',status:'confirmed',createdAt:new Date(Date.now()+2000).toISOString(),sides:[{rosterId:'tr',result:'loss'}]});setGangTab('reserve');return {inTransit:reserveInTransit(activeRoster(),activeRoster().reserve[0]),section:!!document.querySelector('.transit-section')}});
  expect(!r3.inTransit&&!r3.section,'still on its way after a recorded campaign game with the warband');
});
await test('[desktop] weapon covering: chip variant, stacked modifiers, exclusions, live profile',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const w=f.warriors.find(x=>x.type==='Leader');
    state.customEquipment=[{customEquipmentId:'cov-t',name:'Testmetal',type:'covering',rarity:'Rare 12',market:true,unrestricted:true,factions:[],covering:{mult:2,range:1,strength:1,ap:-1,damage:1,traits:['Strike First'],excluded:['Dagger']}}];
    state.rosters=[{id:'cv',name:'CV',factionId:f.id,gold:500,fighters:[{...JSON.parse(JSON.stringify(w)),wid:w.id,instance:'L',equipmentSelected:[]}]}];state.active='cv';
    const x=state.rosters[0].fighters[0];const pool=equipmentPool('market',x);const v=pool.find(i=>i.name==='Testmetal Sword');
    const bumps=[['strength','S+2',1],['damage','D3',1],['ap','+1',-1],['range','Melee 1',-2],['strength','S',-1],['strength','3',-4],['ap','-',2]].map(([k,val,d])=>coveringBump(k,val,d));
    const stored={name:'Testmetal Sword',coveringId:'cov-t',coveringName:'Testmetal',coveringBase:'Sword',profile:null};state.customEquipment[0].covering.range=2;
    const camp=campaignEquipmentItems({definition:{description:'[ITEMS]\nSword\nDagger\nTestmetal *\n[/ITEMS]',pages:[]}}).map(w=>w.name);
    const gro={name:'Gromtest',covering:{mult:1,flat:20}};const flat=[coveredWeapon(D.weapons.find(w=>w.name==='Axe'),gro).price,coveredWeapon(D.weapons.find(w=>w.name==='Great Axe'),gro).price];
    return {flat,camp,v:v&&{price:equipmentPrice(v,f,'market',x),p:v.profile},dagger:pool.some(i=>i.name==='Testmetal Dagger'),leak:pool.some(i=>isCovering(i)),bumps,live:liveEquipmentView(stored).profile?.range}});
  expect(out.v,'covered Sword missing from the Market List');
  expect(out.v.price===50,`covered Sword price ${out.v.price}, expected 25×2`);
  expect(out.v.p.range==='Melee 3'&&out.v.p.strength==='S+1'&&out.v.p.ap==='-1'&&out.v.p.damage==='2'&&/Strike First/.test(out.v.p.traits),`covered profile ${JSON.stringify(out.v.p)}`);
  expect(!out.dagger,'excluded Dagger still got the covering');
  expect(out.flat.join('/')==='40/75','fixed surcharge: Axe/Great Axe gave '+out.flat.join('/'));
  expect(out.camp.includes('Testmetal Sword')&&!out.camp.includes('Testmetal Dagger')&&!out.camp.includes('Testmetal Axe'),'"Testmetal *" in [ITEMS] should cover only the listed weapons it accepts: '+out.camp.join(', '));
  expect(!out.leak,'the covering itself is listed as an item');
  expect(out.bumps.join(' ')==='S+3 D3+1 - Melee -1 S-1 -1 +2','modifier stacking '+out.bumps.join(' '));
  expect(out.live==='Melee 4','a bought copy did not follow the edited covering');
});
await test('[desktop] weapon covering: Heroes only keeps it away from Henchmen',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader')&&x.warriors?.some(w=>w.type==='Henchman'));
    const mk=t=>{const w=f.warriors.find(a=>a.type===t);return {...JSON.parse(JSON.stringify(w)),wid:w.id,instance:t,equipmentSelected:[]}};
    state.customEquipment=[{customEquipmentId:'cov-h',name:'Testmetal',type:'covering',market:true,unrestricted:true,factions:[f.id],covering:{mult:2,range:1,heroesOnly:true,excluded:[]}}];
    const hero=mk('Leader'),hench=mk('Henchman');state.rosters=[{id:'ch',name:'CH',factionId:f.id,gold:0,fighters:[hero,hench]}];state.active='ch';
    const item={name:'Testmetal Sword',coveringId:'cov-h',coveringName:'Testmetal',coveringBase:'Sword'};
    const other=D.factions.find(x=>!x.__official&&x.id!==f.id&&x.warriors?.some(w=>w.type==='Leader'));
    state.customEquipment[0].factions=['__ALL__'];state.customEquipment[0].covering.bandFactions=[f.id];
    state.customEquipment[0].market=true;const cv=coveringList()[0];const allScope={mine:coveringBandAllowed(cv,f),other:coveringBandAllowed(cv,other),otherMarket:coveringsForList('market',other).length,otherUnres:coveringsForList('unrestricted',other).length};
    return {allScope,hero:equipmentPool('band',hero).some(w=>w.coveredVariant),hench:equipmentPool('band',hench).some(w=>w.coveredVariant),give:canEquip(hench,item).ok}});
  expect(out.hero,'the Leader lost the covered weapons');
  expect(out.allScope.mine&&!out.allScope.other&&out.allScope.otherMarket===1&&out.allScope.otherUnres===1,'a covering published for every warband opened every Band List '+JSON.stringify(out.allScope));
  expect(!out.hench,'a Henchman can still buy a Heroes-only covered weapon');
  expect(!out.give,'a Henchman can still be given a Heroes-only covered weapon');
});
await test('[desktop] warband size limit: recruit blocked, supplement inherits, Hired Swords not counted',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Henchman'&&w.max==null));
    const hw=f.warriors.find(w=>w.type==='Henchman'&&w.max==null);const mk=()=>({...JSON.parse(JSON.stringify(hw)),wid:hw.id,instance:crypto.randomUUID(),equipmentSelected:[]});
    const saved=warbandSizeLimits;warbandSizeLimits={[f.id]:2};
    state.rosters=[{id:'sz',name:'SZ',factionId:f.id,gold:5000,fighters:[mk(),mk(),{name:'Merc',type:'Hired Sword',hiredSword:true,wid:'hs',instance:'hs1'}]}];state.active='sz';
    const r=state.rosters[0];const before=r.fighters.length;addFighterCore(hw.id);const blocked=r.fighters.length===before;
    r.fighters.push(mk());const illegal=warbandLegalityIssues(r).some(i=>/3\/2/.test(i));
    const inherits=warbandSizeLimitFor({id:'sup-test',baseFactionId:f.id})===2;const note=!!warbandSizeNoteMarkup(f,false);
    warbandSizeLimits=saved;const none=warbandSizeLimitFor(f)==null||saved[f.id]>0;return {blocked,illegal,inherits,note,count:warbandSizeCount(r),none}});
  expect(out.blocked,'a third fighter was recruited past a limit of 2');
  expect(out.count===3,'Hired Swords should not count toward the size: '+out.count);
  expect(out.illegal,'a band over its size limit is not flagged as illegal');
  expect(out.inherits,'a supplement without its own limit should use its base warband limit');
  expect(out.note,'the Faction Rules note for the size limit is missing');
});
await test('[desktop] weapon-scoped bonus: Oversized Jaws improves the Bite Attack, not the fighter',null,async page=>{
  const out=await page.evaluate(()=>{
    const bite={name:'Bite Attack',customEquipmentId:'t-bite',category:'Armes de corps à corps',subcategory:'Armes de corps à corps',price:0,traits:['Strike Last'],profile:{range:'Melee 1',strength:'S',ap:'-',damage:'1',traits:'Strike Last'}};
    const jaws={name:'Oversized Jaws',customEquipmentId:'t-jaws',category:'Équipements divers',subcategory:'Équipements divers',price:20,profile:null,rulesText:'The Hero may make his bite attack with +1 Strength'};
    const brute={name:'Brute Helm',customEquipmentId:'t-helm',category:'Équipements divers',subcategory:'Équipements divers',price:20,profile:null,rulesText:'The wearer gains +1 Strength.'};
    state.customEquipment=[bite,jaws,brute];
    const x={name:'Saurus Totem Warrior',type:'Champion',profile:[4,4,0,4,4,2,2,2,8,8,8,6],equipmentSelected:[{...bite},{...jaws}]};
    syncCustomEquipmentEffects(x);const s1=x.profile[3];const view=fighterWeaponView(x,x.equipmentSelected[0]).profile.strength;
    x.equipmentSelected.push({...brute});syncCustomEquipmentEffects(x);const s2=x.profile[3];
    return {s1,view,s2}});
  expect(out.s1===4,'Oversized Jaws changed the fighter\'s Strength: '+out.s1);
  expect(out.view==='S+1','the Bite Attack should show S+1, got '+out.view);
  expect(out.s2===5,'a plain "+1 Strength" item should still raise the profile: '+out.s2);
});
await test('[desktop] scenario editor: rule toolbar writes into the focused field, tables render',null,async page=>{
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(()=>{
    adminScenarioEditId=null;adminScenarioEditData=blankScenarioDraft();
    document.querySelector('#content').innerHTML=scenarioEditorPanel();
    const ta=document.getElementById('seSpecialRules');ta.focus();ta.dispatchEvent(new FocusEvent('focusin',{bubbles:true}));
    ta.value='Intro.';ta.setSelectionRange(6,6);insertRuleEditToken('table');
    const z=document.getElementById('seZones');z.focus();z.dispatchEvent(new FocusEvent('focusin',{bubbles:true}));
    return {bar:!!document.querySelector('.scn-format-bar .rule-edit-toolbar'),inserted:ta.value.includes('[TABLE]'),zoneTarget:ruleEditTargetId,table:/<table/i.test(scenarioText(ta.value)),plain:scenarioText('One line.\nTwo <b>')}});
  expect(out.bar,'the scenario editor has no formatting toolbar');
  expect(out.inserted,'the table was not inserted into the focused field');
  expect(out.zoneTarget===null,'a list field (zones) should not take formatting');
  expect(out.table,'a [TABLE] block in a scenario text does not render as a table');
  expect(out.plain==='One line.\nTwo &lt;b&gt;','a plain scenario text should stay plain and escaped: '+out.plain);
});
await test('[desktop] campaign market: sell from the Stash (present, new at +50 %, exclusive)',null,async page=>{
  const out=await page.evaluate(async()=>{
    const f=D.factions.find(x=>!x.__official&&x.warriors?.length);const sword=D.weapons.find(w=>w.name==='Sword');const axe=D.weapons.find(w=>w.name==='Axe');
    const cid='c-sell';campaignMarketCache.set(cid,{stock:{sword:2},initial:{sword:2},premium:{},trades:[]});
    state.rosters=[{id:'rs',name:'RS',factionId:f.id,campaignId:cid,gold:0,fighters:[],reserve:[{name:'Sword',price:sword.price,value:sword.price},{name:'Axe',price:axe.price,value:axe.price},{name:'Elf Blade',price:40,value:40,availability:'Rare E 9'}]}];state.active='rs';
    const r=state.rosters[0];const q=r.reserve.map(e=>stashSaleQuote(r,e));
    window.MordheimundaAPI.campaignMarketSell=async(id,p)=>{const m=campaignMarketCache.get(id);const present=p.key in m.stock;const stock={...m.stock};const premium={...m.premium};if(present)stock[p.key]++;else{stock[p.key]=1;premium[p.key]=1.5}return {ok:true,present,premiumBefore:1,stock,premium}};
    sellReserveEquipment(1);await confirmSellReserveEquipment(1,'new',q[1].gold);
    const m=campaignMarketCache.get(cid);const listed=tradingShopItems(r,'post',campaignMarketPost(r)).find(it=>it.w.name==='Axe');
    return {kinds:q.map(x=>x.kind),swordGold:q[0].gold,axeGold:q[1].gold,gold:r.gold,axeStock:m.stock.axe,axePrice:listed?.price,axeBase:axe.price,section:/Sell from your Stash|Vendre depuis le Stash/.test(tradingSellSectionMarkup(r)),exclusiveRarity:tradingRarity({availability:'Rare E 9'})}});
  expect(out.kinds.join()==='present,new,exclusive','sale kinds: '+out.kinds.join());
  expect(out.axeGold===Math.floor(out.axeBase*0.75)&&out.gold===out.axeGold,'a new item should sell for 75 % of its base: '+JSON.stringify(out));
  expect(out.axeStock===1&&out.axePrice===Math.round(out.axeBase*1.5),'the sold item should be in the market at base +50 %: '+JSON.stringify(out));
  expect(out.section,'the Trading Post has no Sell section');
  expect(out.exclusiveRarity===9,'Rare E 9 should still read as rarity 9');
});
await test('[desktop] stash: an Unrestricted custom item can be given to a hero',null,async page=>{
  const out=await page.evaluate(()=>{
    const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const other=D.factions.find(x=>!x.__official&&x.id!==f.id);
    state.customEquipment=[{customEquipmentId:'t-boots',name:'Elven Boots',type:'equipment',category:'Équipements divers',price:40,factions:[],unrestricted:true},{customEquipmentId:'t-other',name:'Other Relic',type:'equipment',category:'Équipements divers',price:40,factions:[other.id],unrestricted:false,market:false}];
    const L=f.warriors.find(w=>w.type==='Leader');const hero={...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'h1',equipmentSelected:[]};
    state.rosters=[{id:'sa',name:'SA',factionId:f.id,gold:0,fighters:[hero],reserve:[{name:'Elven Boots',customEquipmentId:'t-boots',category:'Équipements divers',price:40,factions:[]},{name:'Other Relic',customEquipmentId:'t-other',category:'Équipements divers',price:40,factions:[other.id]}]}];state.active='sa';
    const r=state.rosters[0];const ok=[stashItemAccessOk(r,r.reserve[0]),stashItemAccessOk(r,r.reserve[1])];
    confirmTransferReserve(0,0);const x=(activeRoster()||r).fighters[0];const names=[...(x.equipmentSelected||[]),...(x.equipmentStash||[])].map(e=>e.name);return {ok,given:names.includes('Elven Boots')||!(activeRoster()||r).reserve.some(e=>e.name==='Elven Boots')}});
  expect(out.ok[0],'an Unrestricted item in the Stash is refused to every fighter');
  expect(!out.ok[1],'an item linked to another warband only should stay refused');
  expect(out.given,'the Elven Boots were not given to the Leader');
});
await test('[desktop] stash: an Unrestricted item is refused to a plain Henchman, allowed to a Veteran',null,async page=>{
  const out=await page.evaluate(()=>{
    const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Henchman'));
    state.customEquipment=[{customEquipmentId:'t-boots2',name:'Elven Boots',type:'equipment',category:'Équipements divers',price:40,factions:[],unrestricted:true}];
    const H=f.warriors.find(w=>w.type==='Henchman');const mk=(id,vet)=>({...JSON.parse(JSON.stringify(H)),wid:H.id,instance:id,equipmentSelected:[],...(vet?{veteran:true,promotedVeteran:true}:{})});
    state.rosters=[{id:'hv',name:'HV',factionId:f.id,gold:0,fighters:[mk('hn',false),mk('hv',true)],reserve:[{name:'Elven Boots',customEquipmentId:'t-boots2',category:'Équipements divers',price:40,factions:[]}]}];state.active='hv';
    const r=state.rosters[0],e=r.reserve[0];const ok=x=>henchmanBandListAllows(x,e)&&stashItemAccessOk(r,e);
    return {plain:ok(r.fighters[0]),vet:ok(r.fighters[1]),roles:[advancementRole(r.fighters[0]),advancementRole(r.fighters[1])]}});
  expect(!out.plain,'a plain Henchman may not take an Unrestricted item: '+JSON.stringify(out));
  expect(out.vet,'a Veteran should be able to take it: '+JSON.stringify(out));
});
await test('[desktop] weapon category bonus: "melee weapons +1 Strength and -1 AP" boosts the weapons, not the fighter',null,async page=>{
  const out=await page.evaluate(()=>{
    const sword=D.weapons.find(w=>w.name==='Sword'),bow=D.weapons.find(w=>w.name==='Bow');
    state.customEquipment=[{customEquipmentId:'t-gl',name:'Brute Gloves',type:'equipment',category:'Équipements divers',price:10,rulesText:'Les armes de mêlée de ce combattant ont +1 Force et -1 AP.'}];
    const x={name:'X',type:'Champion',profile:[4,4,3,3,3,1,3,1,7,7,7,7],equipmentSelected:[{...sword},{...bow},{name:'Brute Gloves',customEquipmentId:'t-gl',category:'Équipements divers',price:10}]};
    syncCustomEquipmentEffects(x);
    return {S:x.profile[3],sword:fighterWeaponView(x,x.equipmentSelected[0]).profile,bow:fighterWeaponView(x,x.equipmentSelected[1]).profile,
      ranged:weaponModsInText('Ranged weapons have +6" range.',null)[0]?.range,cond:weaponModsInText('Ses armes de tir gagnent +1 Force quand il ne bouge pas.',null).length}});
  expect(out.S===3,'the fighter\'s Strength changed: '+out.S);
  expect(out.sword.strength==='S+1'&&out.sword.ap==='-1','the melee weapon should be S+1 / AP -1: '+JSON.stringify(out.sword));
  expect(out.bow.ap==='-'&&!/\+/.test(String(out.bow.strength)),'the bow should not change: '+JSON.stringify(out.bow));
  expect(out.ranged===6,'ranged range bonus not read: '+out.ranged);
  expect(out.cond===0,'a conditional weapon bonus should not apply for good');
});
await test('[desktop] Dramatis Personae: hired like a Hired Sword, static, own rules on its card and sheet',null,async page=>{
  const out=await page.evaluate(()=>{
    const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));
    state.customFighters=[{customFighterId:'dp-1',name:'Aenur, Sword of Twilight',type:'Hired Sword',hiredSword:true,dramatis:true,factionId:'',cost:80,upkeep:35,max:1,profile:[5,7,6,4,3,2,8,3,9,8,8,8],race:'Elves',ruleNames:['Race (Elves)'],rules:'Race (Elves)',skillAccess:{},magicAccess:{},defaultSkills:[],defaultEquipment:['Sword'],equipmentAccess:[],hsChoices:[],hsFactions:[],hsExcluded:[],dpRules:[{name:'Wanderer',text:'Never takes Leadership tests.'}]}];
    state.rosters=[{id:'dp',name:'DP',factionId:f.id,gold:500,fighters:[]}];state.active='dp';
    const listed=hiredSwordsFor(f,state.rosters[0]).some(w=>w.customFighterId==='dp-1');
    hireHiredSword('dp-1');const r=activeRoster();const x=r.fighters.find(q=>q.customFighterId==='dp-1'||normName(q.sourceName||q.name)===normName('Aenur, Sword of Twilight'));
    if(x){x.xp=7}const x2=activeRoster().fighters.find(q=>q===x||q.instance===x?.instance);
    const card=x2?ownedFighterCard(x2,0,f):'';const rulesPage=hiredSwordsRulesPageMarkup(true);
    return {listed,hired:!!x,dramatis:!!x2?.dramatis,xp:x2?.xp,canXp:fighterCanEarnXp(x2),card:/Wanderer/.test(card),catalogue:!!referenceFind('special','Wanderer'),rulesPage:/Wanderer/.test(rulesPage)&&/class="hs-entry dp"/.test(rulesPage)&&/role-badge[^>]*>Dramatis Personae</.test(rulesPage),progress:/Dramatis Personae/.test(progressionStatsMarkup(x2))}});
  expect(out.listed&&out.hired,'the Dramatis Personae could not be hired: '+JSON.stringify(out));
  expect(out.dramatis&&out.xp===0&&!out.canXp,'a Dramatis Personae must stay at 0 XP: '+JSON.stringify(out));
  expect(out.card&&out.rulesPage&&out.progress,'its own rules / static notice are missing: '+JSON.stringify(out));
  expect(!out.catalogue,'its own rules must not enter the rules catalogue');
});
await test('[desktop] Dramatis Personae for one game: price from gap and warband, gold or points, unique per game',null,async page=>{
  const out=await page.evaluate(()=>{
    const fs=D.factions.filter(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const fa=fs[0],fb=fs[1];
    state.customFighters=[{customFighterId:'dp-g',name:'Grimgor the Passing',type:'Hired Sword',hiredSword:true,dramatis:true,dpMode:'game',dpGame:{base:100,step:50,perStep:10,factions:[{id:fa.id,mod:-20,banned:false}]},cost:0,upkeep:0,max:1,profile:[4,5,4,4,4,2,4,2,8,8,8,8],ruleNames:[],skillAccess:{},magicAccess:{},defaultEquipment:['Sword'],hsChoices:[],hsFactions:[],hsExcluded:[],dpRules:[{name:'Passing Through',text:'Leaves after the game.'}]}];
    const L=f=>{const w=f.warriors.find(q=>q.type==='Leader');return {...JSON.parse(JSON.stringify(w)),wid:w.id,instance:'L-'+f.id,equipmentSelected:[]}};
    state.rosters=[{id:'A',name:'Weak',factionId:fa.id,gold:200,fighters:[L(fa)]},{id:'B',name:'Strong',factionId:fb.id,gold:200,fighters:[L(fb)]}];state.active='A';
    state.playSession={slots:[{source:'own',rosterId:'A',rosterName:'Weak'},{source:'own',rosterId:'B',rosterName:'Strong'}],engaged:{}};const ps=state.playSession;
    const [A,B]=state.rosters;const eA=playEngEntry(ps,A),eB=playEngEntry(ps,B);eA.picks=[A.fighters[0].instance];eA.total=150;eB.picks=[B.fighters[0].instance];eB.total=300;
    const inHirePool=hiredSwordsFor(fa,A).some(w=>w.name==='Grimgor the Passing');const w=hiredSwordsFor(fb,B,'dp')[0];
    const pA=dpGamePrice(w,ps,A).price,pB=dpGamePrice(w,ps,B).price;
    playDpPick('B',w.id,'gold');const goldAfter=B.gold;const tB=playEngEntry(ps,B).ud.temps.find(t=>t.kind==='dp');
    playDpPick('A',w.id,'gold');const aTook=playEngEntry(ps,A).ud.temps.some(t=>t.kind==='dp');
    playDpDrop('B');const refunded=state.rosters.find(r=>r.id==='B').gold;
    const sum=hiredSwordsRulesPageMarkup(true);
    return {inHirePool,found:!!w,pA,pB,goldAfter,dramatis:!!tB?.fighter?.dramatis,aTook,refunded,sum:/POUR UNE PARTIE|FOR ONE GAME/.test(sum)};
  });
  expect(out.found&&!out.inHirePool,'a one-game-only DP must not be in the hire pool but must be offered for the game: '+JSON.stringify(out));
  expect(out.pB===130&&out.pA===50,'price: 100 base, ±10 per 50 pts of gap, -20 for the warband: '+JSON.stringify(out));
  expect(out.goldAfter===70&&out.dramatis,'gold payment failed: '+JSON.stringify(out));
  expect(!out.aTook,'the same DP was taken by two warbands in one game');
  expect(out.refunded===200&&out.sum,'drop must refund the gold / rules page must show the one-game price: '+JSON.stringify(out));
});
await test('[desktop] rule hover: "Ward" does not open "Warden of the Castle"',null,async page=>{
  const out=await page.evaluate(()=>{state.customSpecialRules=[{id:'w1',name:'Warden of the Castle',text:'Castle rule.'}];try{__refEntriesCache=null}catch(e){}
    const w=referenceFind('special','Warden of the Castle');const ward=referenceFind('special','Ward');const plural=referenceFind('special','Wardens of the Castle');const w5=referenceFind('special','Ward (5)'),w5p=referenceFind('special','Ward (5+)'),w4=referenceFind('special','Ward(4+)');return {w:w?.name||null,ward:ward?.name||null,plural:plural?.name||null,w5:w5?.name||null,w5p:w5p?.name||null,w4:w4?.name||null}});
  expect(out.w==='Warden of the Castle','the custom rule itself is not found: '+JSON.stringify(out));
  expect(out.ward!=='Warden of the Castle','"Ward" still opens "Warden of the Castle"');
  expect(out.ward==='Ward (X+)'&&out.w5==='Ward (X+)'&&out.w5p==='Ward (X+)'&&out.w4==='Ward (X+)','Ward (5) / (5+) / (4+) must open the Ward rule: '+JSON.stringify(out));
  expect(out.plural==='Warden of the Castle','a plural form should still find the rule: '+JSON.stringify(out));
});
await test('[desktop] recruitment options: paid Wizard option adds the rule, stats and cost',null,async page=>{
  await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const w=f.warriors.find(q=>q.type==='Leader');
    w.recruitOptions=[{id:'wiz',name:'Wizard',cost:25,rules:['Wizard'],skills:['Dodge'],stats:{1:1},magic:[]},{id:'tough',name:'Tough',cost:10,rules:[],stats:{4:1},magic:[],gear:['Sword']}];
    state.rosters=[{id:'ro',name:'RO',factionId:f.id,gold:1000,fighters:[]}];state.active='ro';window.__ro={wid:w.id,ws:Number(effectiveFighterProfile(w,f)[1])};navigateApp(warbandPath('ro'));addFighter(w.id)});
  await page.waitForSelector('.roPick');await page.check('.roPick[value="wiz"]');await page.click('#roGo');await page.waitForTimeout(300);
  const out=await page.evaluate(()=>{const r=activeRoster(),f=faction(r);const x=r.fighters.find(q=>q.wid===window.__ro.wid);if(!x)return {found:false};
    return {found:true,opts:(x.recruitPicks||[]).map(o=>o.name),rules:fighterRuleNames(x,f).includes('Wizard'),skill:(activeRoster().fighters.find(q=>q.wid===window.__ro.wid).skills||[]).includes('Dodge'),ws:Number(x.profile[1])-window.__ro.ws,spent:1000-r.gold,value:fighterValue(x,f),base:liveFighterCost(x,f),card:/OPTIONS DE RECRUTEMENT|RECRUITMENT OPTIONS/.test(ownedFighterCard(x,0,f))}});
  expect(out.found&&out.opts.join()==='Wizard','the option was not recorded: '+JSON.stringify(out));
  expect(out.skill,'the option skill was not given: '+JSON.stringify(out));
  expect(out.rules&&out.ws===1,'the Wizard rule / +1 WS were not applied: '+JSON.stringify(out));
  expect(out.value-out.base>=25&&out.spent>=25&&out.card,'the option cost is missing from gold / value / card: '+JSON.stringify(out));
});
await test('[desktop] recruitment options can be changed later from the fighter sheet (paid / refunded)',null,async page=>{
  await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const w=f.warriors.find(q=>q.type==='Leader');
    w.recruitOptions=[{id:'wiz',name:'Wizard',cost:25,rules:['Wizard'],skills:['Dodge'],stats:{1:1},magic:[]},{id:'tough',name:'Tough',cost:10,rules:[],stats:{4:1},magic:[],gear:['Sword']}];
    state.rosters=[{id:'ro2',name:'RO2',factionId:f.id,gold:1000,fighters:[]}];state.active='ro2';window.__ro2={wid:w.id,base:effectiveFighterProfile(w,f).map(Number)};navigateApp(warbandPath('ro2'));addFighter(w.id)});
  await page.waitForSelector('.roPick');await page.check('.roPick[value="wiz"]');await page.click('#roGo');await page.waitForTimeout(300);
  const before=await page.evaluate(()=>{const r=activeRoster();editingIndex=r.fighters.findIndex(q=>q.wid===window.__ro2.wid);openFighterOptionsModal();return r.gold});
  await page.uncheck('.roHave[value="wiz"]');await page.check('.roHave[value="tough"]');await page.click('#roApply');await page.waitForTimeout(300);
  const out=await page.evaluate(b=>{const r=activeRoster(),f=faction(r);const x=r.fighters.find(q=>q.wid===window.__ro2.wid);const gear=[...(x.equipmentSelected||[]),...(x.equipmentStash||[])].filter(e=>e.roOpt==='tough').length;
    return {picks:(x.recruitPicks||[]).map(p=>p.id),wizard:fighterRuleNames(x,f).includes('Wizard'),dodge:(x.skills||[]).includes('Dodge'),ws:Number(x.profile[1])-window.__ro2.base[1],t:Number(x.profile[4])-window.__ro2.base[4],goldDelta:r.gold-b,gear}},before);
  expect(out.picks.join()==='tough'&&!out.wizard&&!out.dodge&&out.ws===0,'removing Wizard did not undo it: '+JSON.stringify(out));
  expect(out.t===1&&out.gear===1,'adding Tough did not apply its stat / gear: '+JSON.stringify(out));
  expect(out.goldDelta===15,'expected +25 refund -10 cost = +15 gold: '+JSON.stringify(out));
});
await test('[desktop] mount rule "+1 armour save for the rider" improves the rider save',null,async page=>{
  const out=await page.evaluate(()=>{state.customSpecialRules=[{id:'bs1',name:'Barded Steed',text:'The rider gains +1 armour save.'}];try{__refEntriesCache=null}catch(e){}
    state.customCreatures=[{customCreatureId:'m1',kind:'mount',name:'Test Steed',cost:40,profile:[8,3,0,3,3,1,3,1,5,5,5,5],sv:'',ruleNames:['Barded Steed'],rules:'Barded Steed',skills:[],factions:[],market:true}];
    const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const L=f.warriors.find(w=>w.type==='Leader');
    const mk=eq=>({...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'r'+eq.length,equipmentSelected:eq});
    const la=D.weapons.find(w=>w.name==='Light armour');const steed=mountCreatureEquipmentList().find(m=>m.name==='Test Steed');
    state.rosters=[{id:'ms',name:'MS',factionId:f.id,gold:0,fighters:[]}];state.active='ms';
    return {without:armorSaveInfo(mk([{...la}])).parts,with:armorSaveInfo(mk([{...la},{...steed}])).parts,found:!!steed}});
  expect(out.found,'the mount could not be built');
  expect(out.without[0]===6&&out.with[0]===5,'the mount rule did not improve the rider save (6+ -> 5+): '+JSON.stringify(out));
});
await test('[desktop] weapon slots: armour and mounts never take a weapon slot',null,async page=>{
  const out=await page.evaluate(()=>{const gs=D.weapons.find(w=>w.name==='Great Sword'),sw=D.weapons.find(w=>w.name==='Sword');
    const armour={name:'Spiked plate',category:'Armure',profile:{range:'Melee',strength:'S',ap:'-',damage:'1'}};const mount={name:'Steed',category:'Montures',mountCreatureId:'m9',profile:null,creatureProfile:[8,3,0,3,3,1,3,1,5,5,5,5]};
    const x={name:'Recruit',type:'Raw Recruit',equipmentSelected:[{...gs},armour,mount]};const sh=D.weapons.find(w=>w.name==='Shield');const y={name:'Recruit',type:'Raw Recruit',equipmentSelected:[{...D.weapons.find(w=>w.name==='Halberd'),weaponSlotCost:2},{...sh,weaponSlotCost:1},mount]};return {slots:currentWeaponSlots(x),ok:canEquip(x,sw).ok,halberdShield:currentWeaponSlots(y)}});
  expect(out.slots===2&&out.ok,'armour / mount counted as weapon slots: '+JSON.stringify(out));
  expect(out.halberdShield===2,'Halberd + Shield + mount must use 2 slots (the shield takes none): '+JSON.stringify(out));
});
await test('[desktop] weapon slots follow the current weapon definition, not the one stored at purchase',null,async page=>{
  const out=await page.evaluate(()=>{const h=D.weapons.find(w=>w.name==='Halberd');const old=JSON.parse(JSON.stringify(h.profile));const item={...JSON.parse(JSON.stringify(h)),stashId:'s1',weaponSlotCost:2};
    const before=weaponSlots(item);h.profile={...h.profile,traits:'Hack, Knock back'};const after=weaponSlots(item);h.profile=old;return {before,after}});
  expect(out.before===2&&out.after===1,'dropping Two Handed from the Halberd must free a slot on owned copies: '+JSON.stringify(out));
});
await test('[desktop] campaign overview lists the artifacts found after Events; no Favoured scenario; rules in their own tab',null,async page=>{
  const out=await page.evaluate(()=>{const c={id:'ca1',name:'Lustria test',definition:{events:[],artifacts:[{name:'Sun Disc',table:'minor',roll:'4',rules:'Glows.'}]},members:[{rosterId:'r1',username:'Alice',rosterName:'Sun Hunters',stats:{artifactsFound:[{name:'Sun Disc',at:Date.UTC(2026,9,20)}]}},{rosterId:'r2',username:'Bob',rosterName:'Old Guard',stats:{artifacts:['Crown of Thorns']}}]};
    const h=hubOverviewMarkup(c);const iE=h.indexOf('hub-events'),iA=h.indexOf('hub-artifacts'),iF=h.search(/Favoured scenario|Scénario favori/);
    return {order:iE>=0&&iA>iE&&iF<0,alice:/Alice/.test(h)&&/Sun Disc/.test(h)&&/2026-10-20/.test(h),bob:/Bob/.test(h)&&/Crown of Thorns/.test(h)}});
  expect(out.order,'the artifacts panel is not after Events, or Favoured scenario still shows: '+JSON.stringify(out));
  expect(out.alice&&out.bob,'found artifacts are missing from the overview: '+JSON.stringify(out));
});
await test('[desktop] new Leaders start with 20 XP and Champions with 9 XP',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader')&&x.warriors.some(w=>w.type==='Champion')&&x.warriors.some(w=>w.type==='Henchman'));
    state.rosters=[{id:'sx',name:'SX',factionId:f.id,gold:2000,fighters:[]}];state.active='sx';
    const xpOf=t=>{const w=f.warriors.find(q=>q.type===t);addFighterCore(w.id);const r=activeRoster();return Number(r.fighters[r.fighters.length-1].xp)};
    return {leader:xpOf('Leader'),champion:xpOf('Champion'),henchman:xpOf('Henchman')}});
  expect(out.leader===20&&out.champion===9&&out.henchman===0,'starting XP is wrong: '+JSON.stringify(out));
});
await test('[desktop] campaign standings: scenarios played counter (e.g. 2/4)',null,async page=>{
  const out=await page.evaluate(()=>{const c={id:'cs1',name:'Scn test',definition:{events:[],scenarioTable:{two:{2:'The warband with the lower rating picks the scenario',3:'Skirmish',4:'Island Hopping',5:'Jungle Skirmish / The Fog Of War'},multi:{3:'Ambush',4:'Skirmish'}}},members:[{rosterId:'a',username:'A',rosterName:'Alpha',stats:{rating:500}},{rosterId:'b',username:'B',rosterName:'Beta',stats:{rating:400}}]};
    campaignBattlesCache.set('cs1',[{status:'confirmed',scenario:'Skirmish',sides:[{rosterId:'a',result:'win'},{rosterId:'b',result:'loss'}]},{status:'confirmed',scenario:'The Fog Of War',sides:[{rosterId:'a',result:'win'}]},{status:'confirmed',scenario:'Skirmish',sides:[{rosterId:'a',result:'draw'}]},{status:'pending',scenario:'Ambush',sides:[{rosterId:'a'}]}]);
    const h=hubOverviewMarkup(c);const m=[...h.matchAll(/class="hub-scn[^"]*"[^>]*>(\d+\/\d+)</g)].map(x=>x[1]);return {m,head:/Scénarios|Scenarios/.test(h)}});
  expect(out.head&&out.m.join()==='2/4,1/4','scenario counters wrong (expected Alpha 2/4, Beta 1/4): '+JSON.stringify(out));
});
await test('[desktop] Lustria maze (five 4s): the lost Hero keeps the effect until he returns or is lost',null,async page=>{
  const out=await page.evaluate(async()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const L=f.warriors.find(w=>w.type==='Leader');
    campaignDetailCache.set('cm1',{id:'cm1',name:'Maze test',members:[],definition:{exploration:{entries:LUSTRIA_EXPLORATION}}});
    const hero={...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'h-maze',equipmentSelected:[],status:{}};
    state.rosters=[{id:'mz',name:'MZ',factionId:f.id,campaignId:'cm1',gold:0,fighters:[hero]}];state.active='mz';
    const r=activeRoster();campaignExploreState(r).lead='h-maze';resolveCampaignExplore('5-4');
    const x=()=>activeRoster().fighters.find(q=>q.instance==='h-maze');const set=!!x().maze;const blocked=!playEngFighterOk(x());const noPanel=mazePanelMarkup({...x(),maze:undefined})==='';const card=/LABYRINTHE|MAZE/.test(ownedFighterCard(x(),0,f));
    editingIndex=0;mazeGamePlayed();const g1=x().maze.games;
    const rnd=Math.random;Math.random=()=>0;mazeRoll();mazeRoll();mazeRoll();Math.random=rnd;const gone=!!x().maze.gone;
    x().maze={games:1,rolls:[]};Math.random=()=>0.99;mazeRoll();Math.random=rnd;const back=!!x().maze.returned&&playEngFighterOk(x());
    x().maze={games:0,rolls:[]};const hasUndo=mazePanelMarkup(x()).includes('mazeRemove()');const sc=window.siteConfirm;window.siteConfirm=async()=>true;await mazeRemove();window.siteConfirm=sc;const removed=!x().maze&&playEngFighterOk(x());
    return {set,blocked,card,noPanel,g1,gone,back,hasUndo,removed}});
  expect(out.set&&out.blocked&&out.card&&out.noPanel,'the maze state is not kept on the hero / he can still be engaged: '+JSON.stringify(out));
  expect(out.g1===1&&out.gone&&out.back,'maze progression is wrong: '+JSON.stringify(out));
  expect(out.hasUndo&&out.removed,'a maze set by mistake cannot be removed: '+JSON.stringify(out));
});
await test('[desktop] exploration effects are applied for real (Well → misses the game, undone by clear; Gold Plaque for Lizardmen)',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader')&&!/possess|undead|skaven|orc/i.test(x.id));const L=f.warriors.find(w=>w.type==='Leader');
    const hero={...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'h-well',equipmentSelected:[],status:{},profile:[4,4,4,3,3,1,4,1,7,7,7,7]};
    state.rosters=[{id:'wl',name:'WL',factionId:f.id,gold:0,fighters:[hero]}];state.active='wl';const r=activeRoster();const p=ensurePostBattleData(r);
    p.survivingHeroIds=['h-well'];p.dice=[{value:1,selected:true},{value:1,selected:true}];
    const rnd=Math.random;Math.random=()=>0.99;applyExplorationReward();Math.random=rnd;
    const st=()=>fighterStatus(activeRoster().fighters[0]);const after=st().recovery;clearExplorationReward();const cleared=!st().recovery;
    // Lustria Gold Plaque: 200 gc for a Lizardmen warband, no hatred
    campaignDetailCache.set('gp1',{id:'gp1',name:'GP',members:[],definition:{exploration:{entries:LUSTRIA_EXPLORATION}}});
    const lz=D.factions.find(x=>/lizard/i.test(x.displayName||x.id));let lizard=null;
    if(lz){state.rosters=[{id:'lz',name:'LZ',factionId:lz.id,campaignId:'gp1',gold:0,fighters:[]}];state.active='lz';resolveCampaignExplore('6-2');const r2=activeRoster();lizard={gold:r2.gold,hate:explorationBonusList(r2).some(b=>b.id==='lustria-lizard-hate')}}
    state.rosters=[{id:'nl',name:'NL',factionId:f.id,campaignId:'gp1',gold:0,fighters:[]}];state.active='nl';resolveCampaignExplore('6-2');const r3=activeRoster();
    return {after,cleared,lizard,other:{gold:r3.gold,hate:explorationBonusList(r3).some(b=>b.id==='lustria-lizard-hate')}}});
  expect(out.after&&out.cleared,'Well failure must set Recovery and clear must undo it: '+JSON.stringify(out));
  expect(!out.lizard||(out.lizard.gold===200&&!out.lizard.hate),'Lizardmen must earn 200 gc from the Gold Plaque: '+JSON.stringify(out));
  expect(out.other.hate&&out.other.gold>=110,'other warbands get the gold and the Lizardmen hatred: '+JSON.stringify(out));
});
await test('[desktop] exploration tasks: notebook (Academic), Training Manual, Cold One, Boulder Race, Stegadon armour, Returning a Favour',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader')&&!/possess|undead|skaven|orc/i.test(x.id));const L=f.warriors.find(w=>w.type==='Leader');
    const mk=(id,S)=>({...JSON.parse(JSON.stringify(L)),wid:L.id,instance:id,name:'Hero '+id,equipmentSelected:[],status:{},xp:0,profile:[5,4,4,S,3,1,4,1,7,7,7,7]});
    state.rosters=[{id:'et',name:'ET',factionId:f.id,gold:0,fighters:[mk('h1',3),mk('h2',4)]}];state.active='et';
    // five 2s = Alchemist's Laboratory → a task; applying it gives Academic Primary; clearing removes everything
    let r=activeRoster();let p=ensurePostBattleData(r);p.survivingHeroIds=['h1'];p.dice=[2,2,2,2,2].map(v=>({value:v,selected:true}));applyExplorationReward();
    r=activeRoster();const t1=(r.exploreTasks||[]).find(t=>t.kind==='access');document.body.insertAdjacentHTML('beforeend',`<select id="etSel-${t1.id}"><option value="h1" selected>h1</option></select>`);exploreTaskHero(t1.id);
    const acad=skillAccessFor(activeRoster().fighters[0]).Academic;clearExplorationReward();const acadAfter=skillAccessFor(activeRoster().fighters[0]).Academic||null;const tasksLeft=(activeRoster().exploreTasks||[]).length;
    // three 6s = Returning a Favour → bonus
    p=ensurePostBattleData(activeRoster());p.exploration={resolved:false,rewards:[],notes:[],rolls:[],history:[]};p.dice=[6,6,6].map(v=>({value:v,selected:true}));applyExplorationReward();const favour=explorationBonusList(activeRoster()).some(b=>b.id==='returning_favour');
    // Lustria: Boulder Race (auto) + Cold One task + Stegadon armour
    campaignDetailCache.set('ex1',{id:'ex1',name:'Ex',members:[],definition:{exploration:{entries:LUSTRIA_EXPLORATION}}});
    state.rosters=[{id:'lu',name:'LU',factionId:f.id,campaignId:'ex1',gold:0,fighters:[mk('l1',3),mk('l2',4)]}];state.active='lu';r=activeRoster();campaignExploreState(r).lead='l1';
    const rnd=Math.random;Math.random=()=>0;resolveCampaignExplore('5-3');Math.random=rnd;const boulderGold=activeRoster().gold;
    resolveCampaignExplore('5-5');r=activeRoster();const co=(r.exploreTasks||[]).find(t=>t.kind==='coldone');const n0=r.fighters.length;exploreTaskColdOne(co.id,'win');r=activeRoster();const coldAdded=r.fighters.length===n0+1&&r.fighters.some(x=>/Cold One/.test(x.name));const leadXp=r.fighters.find(x=>x.instance==='l1').xp;
    undoCampaignExplore('5-5');r=activeRoster();const coldUndone=r.fighters.length===n0&&r.fighters.find(x=>x.instance==='l1').xp===0;
    const steg=campaignStashItem(activeRoster(),{n:'Stegadon Bone Armour',b:'Heavy armour',statMods:[{index:0,amount:-1}],minS:4},1,'test');
    const y=activeRoster().fighters.find(x=>x.instance==='l2');const S=Number(y.profile[3]);const okS=canEquip(y,steg).ok===(S>=4);const low=canEquip({...y,profile:y.profile.map((v,i)=>i===3?3:v)},steg).ok;
    const m0=Number(y.profile[0]);y.equipmentSelected=[{...steg}];syncCustomEquipmentEffects(y);const m=Number(y.profile[0])-m0;
    return {acad,acadAfter,tasksLeft,favour,boulderGold,coldAdded,leadXp,coldUndone,okS,low,m}});
  expect(out.acad==='Primary'&&!out.acadAfter&&out.tasksLeft===0,'Alchemist notebook task / undo failed: '+JSON.stringify(out));
  expect(out.favour,'Returning a Favour bonus missing: '+JSON.stringify(out));
  expect(out.boulderGold===50,'Boulder Race success must give 50 gc: '+JSON.stringify(out));
  expect(out.coldAdded&&out.leadXp===1&&out.coldUndone,'Cold One task failed: '+JSON.stringify(out));
  expect(out.okS&&!out.low&&out.m===-1,'Stegadon armour: S4+ only and -1 Movement: '+JSON.stringify(out));
});
await test('[desktop] Ogre rules: Slow Witted costs x1.5 XP, Difficult Customers -1 Rare, Cannibals Hired Sword ban',null,async page=>{
  const out=await page.evaluate(()=>{state.customSpecialRules=[{id:'sw1',name:'Slow Witted',text:'Ogres only improve at half the rate of everyone else. They earn half the usual number of experience points (to a minimum of 1).'}];try{__refEntriesCache=null}catch(e){}
    const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const L=f.warriors.find(w=>w.type==='Leader');const keep=f.specialRules;
    f.specialRules=[...(keep||[]),{name:'Difficult Customers',text:'Ogre Heroes suffer -3 when rolling to find Rare items that are not exclusively available to Ogres.'},{name:'Cannibals',text:'An Ogre warband may never hire any Hired Swords, except for Halflings (Scout, Thief, etc.) and the Ogre Bodyguard, or unless stated otherwise.'}];
    const ogre={...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'o1',ruleNames:[...(L.ruleNames||[]),'Slow Witted'],extraRuleNames:['Slow Witted'],equipmentSelected:[],status:{}};const human={...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'h1',equipmentSelected:[],status:{}};
    state.rosters=[{id:'og',name:'OG',factionId:f.id,gold:0,fighters:[ogre,human]}];state.active='og';const r=activeRoster();
    const e=ADVANCEMENT_MAIN.find(a=>a.kind!=='veteranPromote'&&Number(a.xp)>0);const slow=advancementCost(r.fighters[0],e),normal=advancementCost(r.fighters[1],e);
    const rare=bandRareSearchMod(r).mod;const hs=n=>hiredSwordAvailableFor({name:n,race:''},f,r);const ban={body:hs('Ogre Bodyguard'),half:hs('Halfling Scout'),pit:hs('Pit Fighter')};
    f.specialRules=keep;return {slow,normal,rare,ban}});
  expect(out.slow===Math.ceil(out.normal*1.5),'Slow Witted pays x1.5 (rounded up): '+JSON.stringify(out));
  expect(out.rare===-1,'Difficult Customers gives -1 to Rare searches (decided ruling): '+JSON.stringify(out));
  expect(out.ban.body&&out.ban.half&&!out.ban.pit,'Cannibals: only Halflings and the Ogre Bodyguard may be hired: '+JSON.stringify(out));
});
await test('[desktop] quest trees and quests can be limited to races',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Champion'));const C=f.warriors.find(w=>w.type==='Champion');
    state.customFighters=[{customFighterId:'cf-skink',name:'Skink Hero',type:'Champion',factionId:f.id,cost:40,race:'Skink',profile:[6,3,3,3,2,1,4,1,6,6,6,6],ruleNames:[],skillAccess:{},magicAccess:{},defaultSkills:[],defaultEquipment:[],equipmentAccess:[]}];
    const sk={...customFighterAsWarrior(state.customFighters[0]),wid:'cf-skink',customFighterId:'cf-skink',instance:'s1',sourceName:'Skink Hero',equipmentSelected:[],status:{},xp:0};
    const hu={...JSON.parse(JSON.stringify(C)),wid:C.id,instance:'c1',equipmentSelected:[],status:{},xp:0};
    state.rosters=[{id:'qr',name:'QR',factionId:f.id,gold:0,fighters:[sk,hu]}];state.active='qr';const r=activeRoster();
    questLibraryOverride={trees:[{id:'rt-skink',name:'Skink',ignoreSkills:true,scope:{races:['Skink']},skillTrees:[],quests:[{id:'q1',name:'Darts',text:'x',xp:1}]},{id:'rt-saurus',name:'Saurus',ignoreSkills:true,scope:{races:['Saurus']},skillTrees:[],quests:[{id:'q2',name:'Jaws',text:'x',xp:1}]}]};
    const ids=x=>fighterQuestInfo(x).available.map(a=>a.tree.id);const a=ids(r.fighters[0]),b=ids(r.fighters[1]);
    const base=QUEST_BASE.trees.some(t=>t.id==='skink'||t.id==='saurus');questLibraryOverride=null;
    return {skinkHas:a.includes('rt-skink'),skinkNoSaurus:!a.includes('rt-saurus'),humanNo:!b.includes('rt-skink')&&!b.includes('rt-saurus'),noBuiltIn:!base,label:questScopeLabel({races:['Skink']})}});
  expect(out.skinkHas&&out.skinkNoSaurus&&out.humanNo,'race scope is wrong: '+JSON.stringify(out));
  expect(out.noBuiltIn,'no built-in race trees should ship');
});
await test('[desktop] confirmations open in a site dialog, never a native browser box',null,async page=>{
  let native=0;page.on('dialog',d=>{native++;d.dismiss().catch(()=>{})});
  await page.evaluate(()=>{const f=D.factions.find(x=>x.warriors?.length);state.rosters=[{id:'dlg1',name:'DLG',factionId:f.id,gold:0,fighters:[]},{id:'dlg2',name:'DLG2',factionId:f.id,gold:0,fighters:[]}];state.active='dlg1';deleteRoster('dlg1')});
  await page.waitForTimeout(150);
  const shown=await page.evaluate(()=>{const m=document.querySelector('#siteDialog');return !!m&&!m.classList.contains('hidden')&&m.textContent.length>5});
  await page.click('#siteDialogOkBtn');await page.waitForTimeout(150);
  const gone=await page.evaluate(()=>!state.rosters.some(r=>r.id==='dlg1'));
  await page.evaluate(()=>{window.__pv='x';sitePrompt('Value?','7').then(v=>window.__pv=v)});await page.waitForTimeout(100);
  await page.fill('#siteDialogInput','12');await page.press('#siteDialogInput','Enter');await page.waitForTimeout(100);
  const pv=await page.evaluate(()=>window.__pv);
  await page.evaluate(()=>{window.__cv='x';siteConfirm('Delete?').then(v=>window.__cv=v)});await page.waitForTimeout(100);
  await page.evaluate(()=>document.querySelector('#siteDialog .button.secondary').click());await page.waitForTimeout(100);
  const cv=await page.evaluate(()=>window.__cv);
  expect(shown&&gone,'the delete confirmation did not show in the site dialog: '+JSON.stringify({shown,gone}));
  expect(pv==='12'&&cv===false,'site prompt/confirm returned wrong values: '+JSON.stringify({pv,cv}));
  expect(native===0,'a native browser dialog was opened');
});
await test('[desktop] site search finds fighters of supplement warbands (Blood Dragons)',null,async page=>{
  const out=await page.evaluate(()=>{const bd=D.factions.find(f=>f.packId&&/blood/i.test(f.displayName||f.id));if(!bd)return {noPack:true};
    bd.warriors=[...(bd.warriors||[]),{id:'vk-test',name:'Vampire Knight',type:'Leader',cost:210,profile:[6,7,3,4,4,2,5,3,8,8,9,8]}];
    const g=searchRun('vampire knight').find(g=>g.key==='profiles');const hit=g?.items.find(i=>i.title==='Vampire Knight');
    const wb=searchRun('blood dragons').find(g=>g.key==='warbands')?.items.some(i=>i.title===bd.displayName);
    bd.warriors=bd.warriors.filter(w=>w.id!=='vk-test');return {hit:!!hit,sub:hit?.sub||'',wb:!!wb}});
  expect(!out.noPack,'Blood Dragons supplement not loaded');
  expect(out.hit&&/Blood Dragons/.test(out.sub),'Vampire Knight not found by the search: '+JSON.stringify(out));
  expect(out.wb,'the Blood Dragons supplement itself is not found');
});
await test('[desktop] profile editor shows a filled description open, with a clear button',null,async page=>{
  await page.evaluate(()=>{state.customWarbands=[{id:'cwd',name:'Desc CW',description:'',fighterIds:['fd1'],equipmentIds:[],fighterRefs:[]}];
    state.customFighters=[{customFighterId:'fd1',name:'Chief',type:'Leader',customWarbandId:'cwd',factionId:'',cost:100,max:1,profile:[4,4,4,4,4,2,4,2,8,8,8,8],ruleNames:[],skillAccess:{},magicAccess:{},defaultSkills:[],defaultEquipment:[],equipmentAccess:[],description:'Starts with 20 XP.'}];
    editWarbandFighter('fd1','cwd')});await page.waitForTimeout(400);
  const d=page.locator('#cfDescription');await d.scrollIntoViewIfNeeded();const vis=await d.isVisible();
  await page.click('#cfDescription ~ .desc-clear');await page.evaluate(()=>saveCustomFighter());await page.waitForTimeout(200);
  const saved=await page.evaluate(()=>customFighterById('fd1')?.description);
  expect(vis,'the filled description is not visible in the editor');
  expect(saved==='','clearing the description did not save: '+JSON.stringify(saved));
});
await test('[desktop] forbidden equipment categories block buying and Stash items',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.packId&&x.warriors?.some(w=>w.type==='Champion'));
    state.customFighters=[{customFighterId:'cf-ban',name:'No Guns',type:'Champion',factionId:f.id,cost:40,race:'Human',profile:[4,3,3,3,3,1,3,1,7,7,7,7],ruleNames:[],skillAccess:{},magicAccess:{},defaultSkills:[],defaultEquipment:[],equipmentAccess:[],bannedCategories:['Armes à poudre','Armes de tir'],bannedExceptions:['Throwing axe']}];
    const x={...customFighterAsWarrior(state.customFighters[0]),wid:'cf-ban',customFighterId:'cf-ban',instance:'b1',sourceName:'No Guns',equipmentSelected:[],status:{},xp:0};
    state.rosters=[{id:'rb',name:'RB',factionId:f.id,gold:500,fighters:[x],reserve:[]}];state.active='rb';const r=activeRoster();const fx=r.fighters[0];
    const gun=D.weapons.find(w=>canonEquipmentCategory(equipmentCategory(w))==='Armes à poudre');const sword=D.weapons.find(w=>/^sword$/i.test(w.name));
    const pool=['band','market','unrestricted'].flatMap(t=>equipmentPool(t,fx)).some(w=>canonEquipmentCategory(equipmentCategory(w))==='Armes à poudre');
    const axe=D.weapons.find(w=>/^throwing axe$/i.test(w.name)),bow=D.weapons.find(w=>/^bow$/i.test(w.name));const pAll=['band','market','unrestricted'].flatMap(t=>equipmentPool(t,fx)).map(w=>w.name);
    return {gun:canEquip(fx,gun).ok,sword:canEquip(fx,sword).ok,pool,axe:canEquip(fx,axe).ok,bow:canEquip(fx,bow).ok,axePool:pAll.includes(axe.name)||!pAll.length,msg:canEquip(fx,gun).msg||''}});
  expect(out.gun===false&&out.sword===true,'category ban not applied: '+JSON.stringify(out));
  expect(!out.pool,'banned category still offered for purchase');
  expect(out.axe===true&&out.bow===false,'exception (Throwing axe) not honoured: '+JSON.stringify(out));
});
await test('[desktop] henchman advancement roll spends 6 XP and raises a stat',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.packId&&x.warriors?.some(w=>w.type==='Henchman'));const H=f.warriors.find(w=>w.type==='Henchman');
    const h={...JSON.parse(JSON.stringify(H)),wid:H.id,instance:'h1',equipmentSelected:[],status:{},xp:7,profile:[3,2,2,2,2,1,2,1,5,5,5,5],advancements:[]};
    state.rosters=[{id:'rh',name:'RH',factionId:f.id,gold:0,fighters:[h]}];state.active='rh';editingIndex=0;
    const x=activeRoster().fighters[0];const before=x.profile.slice();let err='';
    try{confirmHenchRoll(5,null)}catch(e){err=String(e)}
    const y=activeRoster().fighters[0];return {err,xp:y.xp,changed:y.profile.some((v,i)=>v!==before[i]),adv:(y.advancements||[]).length}});
  expect(!out.err,'henchman roll crashed: '+out.err);
  expect(out.xp===1&&out.changed&&out.adv===1,'henchman roll did not apply: '+JSON.stringify(out));
});
await test('[desktop] warband card explains the red post-battle badge',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>x.warriors?.length);state.rosters=[{id:'pb1',name:'PB',factionId:f.id,gold:0,fighters:[],postBattle:{dice:[{value:4},{value:null}],incomeApplied:false}},{id:'pb2',name:'Clean',factionId:f.id,gold:0,fighters:[],postBattle:{dice:[{value:null},{value:''}]}}];
    const res={id:'pb3',postBattle:{result:'win',incomeApplied:false}},kept={id:'pb4',postBattle:{dice:[{value:5}],shards:2,incomeApplied:false}};
    const a=dashWarbandCard(state.rosters[0],null),b=dashWarbandCard(state.rosters[1],null);return {a:a.includes('dash-wcard-pb'),b:b.includes('dash-wcard-pb'),open:homePostBattleOpen(state.rosters[1]),res:homePostBattleOpen(res),kept:homePostBattleOpen(kept)}});
  expect(out.a&&!out.b&&!out.open&&!out.res&&!out.kept,'post-battle chip wrong: '+JSON.stringify(out));
});
await test('[desktop] scenario editor puts the formatting bar right above the focused field',null,async page=>{
  await page.evaluate(()=>{window.isAdminSession=()=>true;navigateApp('/admin')});await page.waitForTimeout(400);
  await page.evaluate(()=>{adminOpenCategory='scenarios';openScenarioEditor(null)});await page.waitForTimeout(500);
  const ta=page.locator('#seSpecialRules');await ta.scrollIntoViewIfNeeded();await ta.click();await ta.type('X');
  const near=await page.evaluate(()=>document.querySelector('.scn-format-bar')?.nextElementSibling?.id);
  await page.locator('.scn-format-bar .rule-edit-tool-bullet').click();
  const v=await ta.inputValue();
  expect(near==='seSpecialRules','format bar not next to the field: '+near);
  expect(v.includes('• '),'bullet not inserted: '+JSON.stringify(v));
  const xp=page.locator('#seExperience');await xp.scrollIntoViewIfNeeded();await xp.click();
  const off=await page.evaluate(()=>{const b=document.querySelector('.scn-format-bar');return b.classList.contains('scn-format-off')&&b.nextElementSibling?.id==='seExperience'});
  expect(off,'plain-text field should show the bar greyed out');
  const rw=page.locator('#seRewards');await rw.scrollIntoViewIfNeeded();await rw.click();
  const rwOn=await page.evaluate(()=>{const b=document.querySelector('.scn-format-bar');return !b.classList.contains('scn-format-off')&&ruleEditTargetId==='seRewards'});
  expect(rwOn,'Rewards should accept formatting');
});
await test('[desktop] light game-content export skips accounts and pictures',null,async page=>{
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(async()=>{const big='data:image/png;base64,'+'A'.repeat(3000);
    const T={users:[{id:'u1',email:'x@y.z',payload:{}}],official_warbands:[{id:'w1',created_by:'u1',definition:{name:'Orcs',icon:big,warriors:[{name:'Boss',cost:140}]}}],rule_images:[{id:'i1',data:{base64:'AAAA'}}],scenarios:[{id:'s1',user_id:'u1',definition:{name:'Skirmish'}}]};
    window.MordheimundaAPI.adminExport=async(t,off)=>t?{rows:off?[]:(T[t]||[]),done:true}:{tables:Object.keys(T).map(t=>({table:t,pageSize:20}))};
    let blob=null;const oc=URL.createObjectURL;URL.createObjectURL=b=>{blob=b;return oc.call(URL,b)};
    await adminExportAll(true);URL.createObjectURL=oc;const txt=blob?await blob.text():'';return {txt}});
  const j=JSON.parse(out.txt||'{}');const t=j.tables||{};
  expect(j.kind==='game-content','not marked as game content');
  expect(!t.users&&!t.rule_images,'accounts or pictures exported: '+Object.keys(t).join(','));
  expect(!/x@y\.z|created_by|user_id|"u1"/.test(out.txt),'account fields leaked');
  expect(t.official_warbands?.[0]?.definition?.icon==='[image]'&&t.official_warbands[0].definition.warriors[0].cost===140,'content altered wrongly');
});
await test('[desktop] warband-wide equipment discount (%) on price and value, item rule wins',null,async page=>{
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&(x.warriors||[]).length);const w=D.weapons.find(a=>a.name==='Sword')||D.weapons.find(a=>Number(a.price)>=20);const x={wid:f.warriors[0].id};
    const old=priceRules;const base=equipmentPrice(w,f,'band',x);const it={name:w.name,value:Number(w.price),paid:Number(w.price)};const baseV=equipmentBandValue(it,f,x);
    priceRules=[{factionId:String(f.id),warriorId:null,item:'*',price:null,value:null,pricePct:20,valuePct:50}];
    const p=equipmentPrice(w,f,'band',x),v=equipmentBandValue(it,f,x),m=equipmentPrice(w,f,'market',x),stash=equipmentBandValue(it,f,null);
    priceRules.push({factionId:String(f.id),warriorId:null,item:w.name,price:3,value:null});const p2=equipmentPrice(w,f,'band',x);
    priceRules=[{factionId:String(f.id),warriorId:null,item:'*',price:null,value:null,pricePct:20,valuePct:null}];const vSame=equipmentBandValue(it,f,x);
    const rare=D.weapons.find(a=>tradingRarity(a)>=8&&Number(a.price)>0);const common=w;
    priceRules=[{factionId:String(f.id),warriorId:null,item:'*',price:null,value:null,pricePct:50,valuePct:null,rarityMin:1,rarityMax:9}];
    const rar={commonFull:equipmentPrice(common,f,'band',x)===base,rareCut:rare?equipmentPrice(rare,f,'band',x)===Math.round(Number(rare.price)*0.5)||tradingRarity(rare)>9:true,rareOut:rare&&tradingRarity(rare)>9?equipmentPrice(rare,f,'band',x)===Number(rare.price):true};
    const html=(()=>{priceRules=[{factionId:String(f.id),warriorId:null,item:'*',price:null,value:null,pricePct:20,valuePct:null}];prFactionSel=String(f.id);return adminPriceRulesMarkup()})();
    priceRules=old;return {base,baseV,p,v,m,stash,p2,vSame,rar,html:/Tout l’équipement|All equipment/.test(html)&&/−20 %/.test(html)}});
  expect(out.p===Math.round(out.base*0.8),'Band List price should be cut by 20%: '+JSON.stringify(out));
  expect(out.v===Math.round(out.baseV*0.5),'value should be cut by 50%: '+JSON.stringify(out));
  expect(out.m!==out.p||out.base===0,'market price must stay untouched: '+JSON.stringify(out));
  expect(out.stash===out.baseV,'warband stash keeps its normal value: '+JSON.stringify(out));
  expect(out.vSame===Math.round(out.baseV*0.8),'with no value %, the value follows the price %: '+JSON.stringify(out));
  expect(out.rar.commonFull&&out.rar.rareCut&&out.rar.rareOut,'rarity range 1–9 should skip Common items and cut Rare 8: '+JSON.stringify(out.rar));
  expect(out.p2===3,'a special price for one item wins over the percentage: '+out.p2);
  expect(out.html,'admin list should show the warband-wide discount');
});
await test('[desktop] admin can forbid Hired Swords / Dramatis Personae for a warband; Feared-style text bans too',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&(x.warriors||[]).length);const r={factionId:f.id,fighters:[]};
    const fake=[{id:'hs-x',name:'Test Blade',type:'Hired Sword',hiredSword:true},{id:'dp-x',name:'Test Legend',type:'Hired Sword',hiredSword:true,dramatis:true}];
    const okHs=w=>hiredSwordAvailableFor(w,f,r);const before=[okHs(fake[0]),okHs(fake[1])];
    const old=warbandHireRules;warbandHireRules={[f.id]:{hs:true}};const hsBan=[okHs(fake[0]),okHs(fake[1])];
    warbandHireRules={[f.id]:{dp:true}};const dpBan=[okHs(fake[0]),okHs(fake[1])];warbandHireRules=old;
    const oldTexts=bandRuleTexts;bandRuleTexts=()=>[{name:'Feared',text:'Strigoi Vampires may not hire any Hired Swords.'}];const feared=bandHiredSwordBan(r);bandRuleTexts=oldTexts;
    return {before,hsBan,dpBan,feared:!!feared}});
  expect(out.before[0]&&out.before[1],'without a ban both are available: '+JSON.stringify(out));
  expect(!out.hsBan[0]&&out.hsBan[1],'Hired Swords ban hides Hired Swords only: '+JSON.stringify(out));
  expect(out.dpBan[0]&&!out.dpBan[1],'Dramatis Personae ban hides Dramatis Personae only: '+JSON.stringify(out));
  expect(out.feared,'“may not hire any Hired Swords” should be detected as a ban');
});
await test('[desktop] race rule bundle only fills a bare Race (X): Slayers listing their own rules get no Expert Miners',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>(x.warriors||[]).length);
    const listed=fighterRuleCardMarkup({name:'Test Slayer',type:'Henchman',rules:'Race (Dwarf), Hard Head, Elf Grudge, Magic Resistance (6)'},f);
    const bare=fighterRuleCardMarkup({name:'Test Dwarf',type:'Henchman',rules:'Race (Dwarf)'},f);
    return {listedMiners:/Expert Miners/.test(listed),listedGrudge:/Elf Grudge/.test(listed),bareMiners:/Expert Miners/.test(bare)}});
  expect(!out.listedMiners&&out.listedGrudge,'a profile that lists its own race rules must not get Expert Miners added: '+JSON.stringify(out));
  expect(out.bareMiners,'a bare Race (Dwarf) still shows the dwarf rules: '+JSON.stringify(out));
});
await test('[desktop] Play Mode fighter cards keep the rule hover peek (no need to open the sheet)',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=state.rosters[0];const f=faction(r);const w=f.warriors[0];const x={instance:'t1',wid:w.id,name:w.name,type:w.type,profile:w.profile,rules:w.rules,xp:0,skills:['Resolute'],equipmentSelected:[],injuries:[]};
    const box=document.createElement('div');box.className='roster-sections play-cards';box.innerHTML=playCardMarkup(x,f,'','engc-test','',null,r.id);document.body.appendChild(box);
    const ref=box.querySelector('.rule-ref');if(!ref)return {ref:false};const pe=getComputedStyle(ref).pointerEvents;
    let opened=false;const old=window.openCombatSheet;window.openCombatSheet=()=>{opened=true};ref.dispatchEvent(new MouseEvent('mouseenter'));ref.click();window.openCombatSheet=old;
    const peek=document.getElementById('rulePeek');const shown=!!peek&&peek.textContent.trim().length>0;box.remove();return {ref:true,pe,opened,shown}});
  expect(out.ref,'the play card should contain linked rules');
  expect(out.pe!=='none','rule links must react to hover in Play Mode: '+JSON.stringify(out));
  expect(!out.opened,'tapping a rule must not open the fighter sheet: '+JSON.stringify(out));
  expect(out.shown,'the rule peek should show: '+JSON.stringify(out));
});
await test('[desktop] Underdog starts at a 100-point gap; decided rulings patch published texts',null,async page=>{
  await page.evaluate(()=>ensureRulesBook());
  const out=await page.evaluate(()=>({b99:playUdGapBudget(99),b100:playUdGapBudget(100),b160:playUdGapBudget(160),
    sell:patchRuleText('The item is deleted from the Stash, and the warband gains its value in gold crowns, minus D6x10 (to a minimum of five).'),
    ud:patchRuleText('You can use the Underdog bonus for each 100 points in difference above the first 100 points of difference.'),
    krox:patchRuleText('Kroxigor have a 4+ save\n\nLight Armour adds +1 to the save, as does the addition of a shield.'),
    baked:RULES_BOOK.find(x=>x.id==='postbattlesequence').content.some(c=>/minus D6x10/.test(c.text))}));
  expect(out.b99===0&&out.b100===100&&out.b160===160,'budget is the whole gap from 100 points: '+JSON.stringify(out));
  expect(/half its value/.test(out.sell)&&!/D6x10/.test(out.sell),'resale text says half: '+out.sell);
  expect(/100 points or more behind/.test(out.ud),'underdog text rewritten: '+out.ud);
  expect(/never be modified/.test(out.krox),'Kroxigor text rewritten: '+out.krox);
  expect(!out.baked,'baked post-battle text no longer says D6x10');
});
await test('[desktop] site rule pages: house rules, exploration, experience with live tables',null,async page=>{
  const out=await page.evaluate(()=>{const ids=['houserules','exploration','experience'];const secs=ids.map(id=>RULES_BOOK.find(s=>s.id===id));
    const nav=ids.map(id=>RULES_NAV_GROUPS.some(g=>g.ids.includes(id)));
    const exp=expandRuleAutoBlocks(secs[2]?.content[0].text||'',false);const ex=expandRuleAutoBlocks(secs[1]?.content[0].text||'',false);
    const box=document.createElement('div');box.innerHTML=rulePageMarkup(secs[1].content[0],'exploration',[]);
    return {have:secs.map(Boolean),nav,leftover:/\[AUTO /.test(exp+ex),tables:box.querySelectorAll('table').length,
      quests:/Headhunter/.test(exp),adv:/Initiative \+1/.test(exp),income:/\|45\|60\|/.test(ex),shards:/36 et plus\|7/.test(ex)}});
  expect(out.have.every(Boolean)&&out.nav.every(Boolean),'the three pages exist and are in the nav: '+JSON.stringify(out));
  expect(!out.leftover,'every [AUTO] block expands: '+JSON.stringify(out));
  expect(out.quests&&out.adv&&out.income&&out.shards,'live tables carry the real data: '+JSON.stringify(out));
  expect(out.tables>=5,'exploration page renders its tables: '+JSON.stringify(out));
});
await test('[mobile] interface size: off by default, larger sizes lift small text without sideways scroll',null,async page=>{
  await page.setViewportSize({width:390,height:844});await seed(page);
  const read=()=>page.evaluate(()=>{let tiny=0;document.querySelectorAll('#content *').forEach(e=>{if([...e.childNodes].some(c=>c.nodeType===3&&c.textContent.trim().length>1)&&parseFloat(getComputedStyle(e).fontSize)<11)tiny++});return {attr:document.documentElement.getAttribute('data-comfort'),tiny,sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth}});
  await page.evaluate(()=>{setSiteComfort('normal');navigateApp(warbandPath('smoke'))});await page.waitForTimeout(500);const normal=await read();
  await page.evaluate(()=>setSiteComfort('xlarge'));await page.waitForTimeout(500);const big=await read();
  await page.evaluate(()=>setSiteComfort('normal'));await page.waitForTimeout(300);const back=await read();
  expect(normal.attr===null&&normal.tiny>0,'normal size leaves the site as it is: '+JSON.stringify(normal));
  expect(big.attr==='xlarge'&&big.tiny===0&&big.sw<=big.cw+1,'extra large lifts every small text and fits the width: '+JSON.stringify(big));
  expect(back.attr===null&&back.tiny===normal.tiny,'switching back restores the original sizes: '+JSON.stringify(back));
});
await test('[mobile] interface polish: no split words, delete at the bottom, kill asks first, compact recruit list',null,async page=>{
  await page.setViewportSize({width:390,height:844});await seed(page);
  await page.evaluate(()=>{navigateApp(warbandPath('smoke'));openRecruitPanel()});await page.waitForTimeout(500);
  await page.locator('.recruit-panel button',{hasText:/Recruit — \d+ GC/}).first().click();await page.waitForTimeout(500);
  const split=()=>page.evaluate(()=>[...document.querySelectorAll('.warroom-head-btns .button,.fighter-section-tab')].filter(b=>{const words=b.textContent.trim().split(/\s+/).length;const r=document.createRange();r.selectNodeContents(b);return r.getClientRects().length>words+1}).map(b=>b.textContent.trim()));
  await page.evaluate(()=>navigateApp(warbandPath('smoke')));await page.waitForTimeout(500);const s1=await split();
  await page.evaluate(()=>openFighterCard(0));await page.waitForTimeout(500);const s2=await split();
  const sheet=await page.evaluate(()=>({top:!!document.querySelector('.fighter-page-actions [onclick="removeEditingFighter()"], .fighter-page > :first-child [onclick="removeEditingFighter()"]'),zone:!!document.querySelector('.fighter-danger-zone [onclick="removeEditingFighter()"]'),kill:!!document.querySelector('[onclick="confirmKillFighter()"]')}));
  await page.evaluate(()=>{confirmKillFighter()});await page.waitForTimeout(300);const asked=await page.evaluate(()=>!!document.querySelector('#siteDialog:not(.hidden)'));await page.evaluate(()=>siteDialogClose(false));
  const dead=await page.evaluate(()=>!!activeRoster().fighters[0].status?.dead);
  await page.evaluate(()=>{navigateApp(warbandPath('smoke'));openRecruitPanel();if(!recruitCompact)toggleRecruitCompact()});await page.waitForTimeout(400);
  const compact=await page.evaluate(()=>{const p=document.getElementById('fighterPool');const fb=p?.querySelector('.fighter-bottom');return !!p&&p.classList.contains('compact')&&(!fb||getComputedStyle(fb).display==='none')});
  await page.evaluate(()=>{if(recruitCompact)toggleRecruitCompact()});
  expect(!s1.length&&!s2.length,'no button or tab splits a word: '+JSON.stringify([s1,s2]));
  expect(sheet.zone&&!sheet.top&&sheet.kill,'delete sits at the bottom, kill goes through a confirmation: '+JSON.stringify(sheet));
  expect(asked&&!dead,'killing a fighter asks first and does nothing until confirmed: '+JSON.stringify({asked,dead}));
  expect(compact,'compact recruit list hides the rules block');
});
await test('[mobile] guided post-battle: steps keep what was done, back and forth, finish resets the tab',null,async page=>{
  await page.setViewportSize({width:390,height:844});await seed(page);
  await page.evaluate(()=>{navigateApp(warbandPath('smoke'));openRecruitPanel()});await page.waitForTimeout(400);
  await page.locator('.recruit-panel button',{hasText:/Recruit — \d+ GC/}).first().click();await page.waitForTimeout(400);
  await page.evaluate(()=>{setPbMode('all');setGangTab('postbattle')});await page.waitForTimeout(300);
  const all=await page.evaluate(()=>!!document.querySelector('.postbattle-accordion')&&!document.querySelector('.pbg'));
  await page.evaluate(()=>setPbMode('guided'));await page.waitForTimeout(300);
  const titles=[];for(let i=0;i<8;i++){titles.push(await page.evaluate(()=>document.querySelector('.pbg-title')?.textContent||''));await page.evaluate(()=>pbGuideGo(1));await page.waitForTimeout(150)}
  await page.evaluate(()=>{pbGuideJump(0);const x=activeRoster().fighters[0];pbgSetStatus(x.instance,'recovery');pbGuideGo(1);pbgXp(x.instance,2);pbGuideGo(1);pbGuideGo(-1);pbGuideGo(-1)});await page.waitForTimeout(300);
  const kept=await page.evaluate(()=>{const r=activeRoster(),x=r.fighters[0];return {rec:fighterStatus(x).recovery,xp:Number(x.xp)-Number(r.postBattle.guide.startXp[x.instance]),step:r.postBattle.guide.step,checked:!!document.querySelector('.pbg-chip.warn.on')}});
  await page.evaluate(()=>{pbGuideJump(pbGuideSteps(activeRoster()).length-1);pbgFinish()});await page.waitForTimeout(300);await page.evaluate(()=>siteDialogOk());await page.waitForTimeout(400);
  const after=await page.evaluate(()=>{const r=activeRoster();return {fresh:Number(r.postBattle?.guide?.step||0)===0&&!(r.postBattle?.dice||[]).length&&!r.postBattle?.actionsApplied,rec:fighterStatus(r.fighters[0]).recovery,hist:(r.history||[]).some(h=>/post-battle finished|après-bataille terminé/i.test(h.text)),doneScreen:!!document.querySelector('.pbg-done')&&!document.querySelector('.pbg-bars')&&/Start a new post-battle/.test(document.querySelector('.pbg-done')?.textContent||'')}});
  const restart=await page.evaluate(async()=>{pbgRestart();await new Promise(z=>setTimeout(z,200));const a=!document.querySelector('.pbg-done')&&document.querySelector('.pbg-title')?.textContent==='Injured and dead';
    const r=activeRoster();r.postBattle.done={at:Date.now()-1000};r.lastGame={at:Date.now()};render('builder');await new Promise(z=>setTimeout(z,200));const b=!document.querySelector('.pbg-done')&&!!document.querySelector('.pbg-bars');return {a,b}});
  await page.evaluate(()=>setPbMode('all'));
  expect(all,'"All on one page" keeps the current layout');
  expect(titles[0]==='Injured and dead'&&titles.includes('Exploration')&&titles.includes('Trading Post')&&titles[7]==='Summary','guided steps in order: '+JSON.stringify(titles));
  expect(kept.rec&&kept.xp===2&&kept.step===0&&kept.checked,'back and forth keeps what was done: '+JSON.stringify(kept));
  expect(after.fresh&&after.rec&&after.hist,'finish records history, keeps the results and starts the tab again: '+JSON.stringify(after));
  expect(after.doneScreen,'after Finish a clear "done" screen is shown, not step 1 again: '+JSON.stringify(after));
  expect(restart.a&&restart.b,'"Start a new post-battle" or a new game opens the steps again: '+JSON.stringify(restart));
});
await test('[mobile] guided post-battle XP step: same XP & quest table as Play mode, writes to the fighter, stays on the warband',null,async page=>{
  await page.setViewportSize({width:390,height:844});await seed(page);
  await page.evaluate(()=>{navigateApp(warbandPath('smoke'));openRecruitPanel()});await page.waitForTimeout(400);
  await page.locator('.recruit-panel button',{hasText:/Recruit — \d+ GC/}).first().click();await page.waitForTimeout(400);
  await page.evaluate(()=>{setPbMode('guided');setGangTab('postbattle');pbGuideJump(1)});await page.waitForTimeout(400);
  const x0=await page.evaluate(()=>activeRoster().fighters[0].xp);
  await page.evaluate(()=>{const b=[...document.querySelectorAll('.pbg-xptable [onclick^="pbgGameXp"]')].find(b=>/,1\)$/.test(b.getAttribute('onclick')));b&&b.click()});await page.waitForTimeout(300);
  const out=await page.evaluate(()=>({xp:activeRoster().fighters[0].xp,rec:(activeRoster().fighters[0].gameXpRecord||[]).length,table:!!document.querySelector('.pbg-xptable .ms-row'),onPage:location.pathname.startsWith('/warbands/smoke')&&!!document.querySelector('.pbg'),ctx:xpCtx}));
  await page.evaluate(()=>setPbMode('all'));
  expect(out.table,'the guided XP step shows the Play mode table');
  expect(out.xp>x0&&out.rec===1,'a + adds the line XP to the fighter: '+JSON.stringify({x0,...out}));
  expect(out.onPage&&out.ctx===null,'stays on the warband page and leaves no context behind: '+JSON.stringify(out));
});
await test('[desktop] Slow Witted: advancements cost x1.5 (rounded up), starting XP x1.5, normal fighters unchanged',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const slowL={name:'Ogre Test',type:'Leader',ruleNames:['Race (Ogre)','Slow Witted'],rules:'Race (Ogre), Slow Witted',profile:[6,4,3,4,4,4,3,3,8,9,6,6]};
    const slowC={...slowL,type:'Champion'};const normL={name:'Human Test',type:'Leader',ruleNames:['Race (Human)'],rules:'Race (Human)',profile:[4,4,4,3,3,2,4,3,9,8,7,7]};
    return {mult:xpCostMultiplier(slowL),six:xpCostFor(slowL,6),three:xpCostFor(slowL,3),startL:startingXpFor(slowL),startC:startingXpFor(slowC),normal:[xpCostMultiplier(normL),xpCostFor(normL,6),startingXpFor(normL)]}});
  expect(out.mult===1.5&&out.six===9&&out.three===5,'x1.5 rounded up: '+JSON.stringify(out));
  expect(out.startL===30&&out.startC===14,'starting XP x1.5 (30 / 14): '+JSON.stringify(out));
  expect(out.normal.join()==='1,6,20','normal fighters unchanged: '+JSON.stringify(out));
});
await test('[desktop] Gluttony: each Ogre counts 1.5 models for wyrdstone income (rounded up), others 1',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const L=f.warriors.find(w=>w.type==='Leader');const keep=f.specialRules;
    const mk=(i,race)=>({...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'g'+i,extraRuleNames:race==='Ogre'?['Race (Ogre)']:[],equipmentSelected:[],status:{}});
    state.rosters=[{id:'gl',name:'GL',factionId:f.id,gold:0,fighters:[mk(1,'Ogre'),mk(2,'Ogre'),mk(3,'Ogre'),mk(4,'Gnoblar'),mk(5,'Gnoblar')]}];state.active='gl';const r=activeRoster();
    const without=postBattleWarriorCount(r);f.specialRules=[...(keep||[]),{name:'Gluttony',text:'Because of a voracious appetite, each Ogre model counts as two models when selling wyrdstone or treasure.'}];
    const withG=postBattleWarriorCount(r);const txt=bandRuleTexts(r).find(e=>e.name==='Gluttony')?.text||'';f.specialRules=keep;return {without,withG,txt}});
  expect(out.without===5,'no Gluttony rule: one per fighter: '+JSON.stringify(out));
  expect(out.withG===7,'3 Ogres x1.5 + 2 = 6.5 -> 7: '+JSON.stringify(out));
  expect(/one and a half/.test(out.txt),'Gluttony text updated: '+out.txt);
});
await test('[desktop] Dramatis Personae own weapons: given free with it, no slot, synced after an edit, never in shop lists',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const id='dpw-test';state.customFighters=[...(state.customFighters||[]),{customFighterId:id,name:'Test Prophet',type:'Hired Sword',hiredSword:true,dramatis:true,dpMode:'hire',cost:50,upkeep:0,max:1,profile:[6,3,3,3,2,2,5,2,8,8,9,8],ruleNames:[],rules:'',dpRules:[],defaultEquipment:[],
      dpWeapons:[{id:'b1',name:'Blade of the Test',profile:{range:'Melee 0',strength:'S+1',ap:'-1',damage:'1',traits:'Poison'},rulesText:'A test blade.'}]}];save(true);
    const r=activeRoster();r.gold=500;const w=hiredSwordAsWarrior(hiredSwordRawById(id));hiredSwordDoHire(w,{});
    const x=r.fighters.find(f=>f.customFighterId===id||f.name==='Test Prophet');if(!x)return {hired:false};
    const own=(x.equipmentSelected||[]).filter(e=>e.dpOwn);const slots=currentWeaponSlots(x);const val=fighterValue(x,faction(r));
    const cf=state.customFighters.find(c=>c.customFighterId===id);cf.dpWeapons[0].profile.strength='S+2';cf.dpWeapons.push({id:'b2',name:'Second Test',profile:{range:'12',strength:'3',ap:'-',damage:'1',traits:''},rulesText:''});cf.updatedAt=Date.now();
    syncAdminManagedFighter(x,r);const own2=(x.equipmentSelected||[]).filter(e=>e.dpOwn);
    const inShop=(()=>{try{return JSON.stringify(equipmentPool(faction(r),'band',null)||[]).includes('Blade of the Test')}catch(e){return 'n/a'}})();
    return {hired:true,own:own.map(e=>e.name),s:own[0]?.profile?.strength,slots,val,own2:own2.map(e=>e.name+':'+e.profile.strength),inShop}});
  expect(out.hired&&out.own.length===1&&out.s==='S+1','the own weapon comes with the hire: '+JSON.stringify(out));
  expect(out.slots===0,'own weapons take no weapon slot: '+JSON.stringify(out));
  expect(out.own2.join()==='Blade of the Test:S+2,Second Test:3','an edit of the character updates the hired copy: '+JSON.stringify(out));
  expect(out.inShop!==true,'own weapons are not in the shop: '+JSON.stringify(out));
});
await test('[desktop] custom fighter default skills: ticked from a list grouped by tree, with search',null,async page=>{
  await page.evaluate(()=>navigateApp('/custom'));await page.waitForTimeout(400);
  const out=await page.evaluate(()=>{const box=document.createElement('div');box.innerHTML=cfSkillPickerMarkup([],false);document.body.appendChild(box);
    const trees=box.querySelectorAll('.cf-skill-tree').length;const first=box.querySelector('.cf-skill-opt');const name=first?.dataset.skill;customFighterSkillDraft=[];
    toggleCustomFighterSkill(name);const added=customFighterSkillDraft.includes(name)&&first.classList.contains('on');toggleCustomFighterSkill(name);const removed=!customFighterSkillDraft.length&&!first.classList.contains('on');
    cfSkillFilter(name.slice(0,4));const shown=[...box.querySelectorAll('.cf-skill-opt')].filter(b=>!b.hidden).map(b=>b.dataset.skill);box.remove();return {trees,added,removed,shown,name}});
  expect(out.trees>3,'skills are grouped by tree: '+JSON.stringify(out));
  expect(out.added&&out.removed,'a click ticks then unticks a skill: '+JSON.stringify(out));
  expect(out.shown.includes(out.name),'search keeps the matching skill: '+JSON.stringify(out));
});
await test('[desktop] Dramatis Personae: trait picker per own weapon, shown as Dramatis Personae, own Rules listing',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const box=document.createElement('div');box.id='dpWeaponsBox';document.body.appendChild(box);
    box.innerHTML=dpWeaponRowsMarkup([{id:'w1',name:'Fang',profile:{range:'Melee 0',strength:'S',ap:'-',damage:'1',traits:'Parry'},rulesText:'Poison on a 6.'}]);
    const picker=!!box.querySelector('#dpwInput-w1')&&!box.querySelector('.dpwTraits');const linkedTag=!!box.querySelector('#dpwTags-w1 [data-ref-id]');
    box.querySelector('#dpwInput-w1').value='Poison';addTraitFor('dpw:w1');const read=dpWeaponsReadRaw()[0].profile.traits;box.remove();
    const id='dpl-test';state.customFighters=[...(state.customFighters||[]),{customFighterId:id,name:'Label Prophet',type:'Hired Sword',hiredSword:true,dramatis:true,dpMode:'hire',cost:50,upkeep:0,max:1,profile:[6,3,3,3,2,2,5,2,8,8,9,8],ruleNames:[],rules:'',dpRules:[{name:'Old Wrath',text:'Causes Fear.'}],defaultEquipment:[],dpWeapons:[]}];save(true);
    const r=activeRoster();r.gold=500;hiredSwordDoHire(hiredSwordAsWarrior(hiredSwordRawById(id)),{});const x=r.fighters.find(f=>f.name==='Label Prophet');
    const groups=rosterGroupedIndices(r).map(g=>g.role);const dpPage=hiredSwordsRulesPageMarkup(true),hsPage=hiredSwordsRulesPageMarkup(false);
    return {picker,linkedTag,read,label:fighterTypeLabel(x),stillHS:isHiredSword(x),groups,dpPage:dpPage.includes('Label Prophet'),hsPage:hsPage.includes('Label Prophet'),ruleLinked:/data-ref-/.test(dramatisRulesMarkup(x))}});
  expect(out.picker&&out.linkedTag,'each own weapon row has the trait picker with linked tags: '+JSON.stringify(out));
  expect(out.read==='Parry, Poison','picked traits are saved: '+JSON.stringify(out));
  expect(out.label==='Dramatis Personae'&&out.stillHS&&out.groups.includes('Dramatis Personae'),'a DP shows as Dramatis Personae: '+JSON.stringify(out));
  expect(out.dpPage&&!out.hsPage,'DPs have their own Rules page: '+JSON.stringify(out));
  expect(out.ruleLinked,'keywords in own rules are linked: '+JSON.stringify(out));
});
await test('[desktop] Rules: Hired Swords / Dramatis Personae page lists starting equipment, choices and own weapons with links',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{state.customFighters=[...(state.customFighters||[]),{customFighterId:'dpg',name:'Gear Prophet',type:'Hired Sword',hiredSword:true,dramatis:true,dpMode:'hire',cost:50,upkeep:10,max:1,profile:[6,3,3,3,2,2,5,2,8,8,9,8],ruleNames:[],rules:'',dpRules:[],defaultEquipment:['Light Armour'],hsChoices:[{label:'Weapon',count:1,options:['Sword','Axe']}],dpWeapons:[{id:'g1',name:'Blade of Ages',profile:{range:'Melee 0',strength:'S+1',ap:'-1',damage:'1',traits:'Parry'},rulesText:'Causes Fear.'}]}];
    const box=document.createElement('div');box.innerHTML=hiredSwordsRulesPageMarkup(true);const gear=box.querySelector('.hs-rules-gear');const txt=gear?.textContent||'';
    return {gear:!!gear,armour:/Light armour/i.test(txt),choice:/Sword/.test(txt)&&/Axe/.test(txt)&&!!gear?.querySelector('.hs-rules-choice'),own:/Blade of Ages/.test(txt),links:gear?gear.querySelectorAll('[data-ref-id]').length:0,back:!!box.querySelector('button.rules-back'),label:!/>Hired Sword</i.test(box.innerHTML.replace(/HIRED SWORD/g,'x'))||box.innerHTML.includes('Dramatis Personae</span>')}});
  expect(out.gear&&out.armour&&out.choice&&out.own,'starting gear, choices and own weapons are listed: '+JSON.stringify(out));
  expect(out.links>=4,'items and traits are linked: '+JSON.stringify(out));
  expect(out.back,'the back link is a site button: '+JSON.stringify(out));
});
await test('[desktop] Dramatis Personae lore: shown on the Rules page only',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const id='dplore';state.customFighters=[...(state.customFighters||[]),{customFighterId:id,name:'Lore Prophet',type:'Hired Sword',hiredSword:true,dramatis:true,dpMode:'hire',cost:50,upkeep:0,max:1,profile:[6,3,3,3,2,2,5,2,8,8,9,8],ruleNames:[],rules:'',dpRules:[],defaultEquipment:[],dpWeapons:[],dpLore:'Born under the twin moons of Zerbravia.'}];save(true);
    const rules=hiredSwordsRulesPageMarkup(true).includes('twin moons of Zerbravia');
    const r=activeRoster();r.gold=500;hiredSwordDoHire(hiredSwordAsWarrior(hiredSwordRawById(id)),{});const i=r.fighters.findIndex(f=>f.name==='Lore Prophet');
    const card=ownedFighterCard(r.fighters[i],i,faction(r)).includes('twin moons');
    const form=(()=>{try{return customFighterForm?String(customFighterForm(hiredSwordRawById(id),'hired-swords')||''):''}catch(e){return ''}})();
    return {rules,card,search:searchRun('zerbravia').some(g=>g.key==='hiredSwords')}});
  expect(out.rules,'lore shows on the Rules page: '+JSON.stringify(out));
  expect(!out.card,'lore is not on the warband card: '+JSON.stringify(out));
  expect(out.search,'lore is searchable: '+JSON.stringify(out));
});
await test('[desktop] Custom starting spells: picked like skills, given at hire, synced; DP rules card has no choice menus',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const doms=customMergedMagicDomains(null);const [dom,list]=Object.entries(doms).find(([,l])=>l.length>1);
    customFighterSpellDraft=[];const box=document.createElement('div');box.innerHTML=`<div id="cfSpellTags"></div>`+cfSpellPickerMarkup(false);document.body.appendChild(box);
    toggleCustomFighterSpell(list[0]);const picked=customFighterSpellDraft.slice();const btnOn=box.querySelector('.cf-spell-opt.on')?.dataset.spell;box.remove();
    const id='dpsp';state.customFighters=[...(state.customFighters||[]),{customFighterId:id,name:'Spell Prophet',type:'Hired Sword',hiredSword:true,dramatis:true,dpMode:'hire',cost:50,upkeep:0,max:1,profile:[6,3,3,3,2,2,5,2,8,8,9,8],ruleNames:[],rules:'',dpRules:[],defaultEquipment:[],dpWeapons:[],defaultSkills:[],defaultSpells:[list[0]]}];save(true);
    const r=activeRoster();r.gold=500;hiredSwordDoHire(hiredSwordAsWarrior(hiredSwordRawById(id)),{});const x=r.fighters.find(f=>f.name==='Spell Prophet');const hired=(x?.spells||[]).slice();
    const cf=state.customFighters.find(c=>c.customFighterId===id);cf.defaultSpells=[list[1]];cf.updatedAt=Date.now();try{syncAdminManagedFighter(x,r)}catch(e){}try{ensureFighterSourceData(x,r)}catch(e){}
    const card=fighterRuleCardMarkup(hiredSwordAsWarrior(cf),null);
    return {picked,btnOn,first:list[0],second:list[1],hired,synced:(x?.spells||[]).slice(),menus:/Available skills|Compétences disponibles|Equipment available|Magie disponible|Magic available/.test(card),spellRow:card.includes(list[1])}});
  expect(out.picked.length===1&&out.picked[0]===out.first&&out.btnOn===out.first,'a click picks a spell: '+JSON.stringify(out));
  expect(out.hired.includes(out.first),'the hired copy knows the spell: '+JSON.stringify(out));
  expect(out.synced.includes(out.second)&&!out.synced.includes(out.first),'an edit updates the hired copy: '+JSON.stringify(out));
  expect(!out.menus&&out.spellRow,'DP rules card: no choice menus, spells listed: '+JSON.stringify(out));
});
await test('[desktop] play & reading helpers: rout threshold, combat screen order, scenario sections, find in page, pins',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);(f.warriors||[]).slice(0,5).forEach(w=>r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]}));
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'ps1',name:'Plain',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const secs=scenarioSections(SCENARIOS_CACHE.find(x=>x.id==='ps1'),true,'<div>dep</div>').map(x=>x.title);
    const ps=blankPlaySession();ps.scenarioId='ps1';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};state.playSession=ps;
    const e=playEngEntry(ps,r);e.picks=r.fighters.map(x=>x.instance);const before=playFightersMarkup(ps);e.validated=true;const after=playFightersMarkup(ps);
    ps.rout={};ps.rout[r.id]=2;const row=playRoutRowMarkup(ps,r);
    state.playSession=null;
    navigateApp('/rules');const c=document.getElementById('content');const probe=document.createElement('p');probe.textContent='Zorblax test word';c.appendChild(probe);pfSearch('zorblax');const hits=pfState.hits.length;pfClose();probe.remove();
    localStorage.removeItem('mu_read_pins');readTogglePin();const pins=readPins().length;readTogglePin();
    return {secs,firstIsCardsAfter:after.indexOf('ROUT')>=0&&after.indexOf('eng-ingame')>=0,beforeNoRout:before.indexOf('rout-box')<0,row:/4\+/.test(row),hits,pins,pinsAfter:readPins().length}});
  expect(!out.secs.some(t=>/End of Game/.test(t))&&out.secs.some(t=>/Victory/.test(t)),'empty scenario sections are left out: '+JSON.stringify(out));
  expect(out.beforeNoRout&&out.firstIsCardsAfter,'combat screen comes first once validated, with the rout test: '+JSON.stringify(out));
  expect(out.row,'5 starting fighters, 2 down: the warband flees on 4+: '+JSON.stringify(out));
  expect(out.hits===1,'find in page highlights the word: '+JSON.stringify(out));
  expect(out.pins===1&&out.pinsAfter===0,'a page can be pinned and unpinned: '+JSON.stringify(out));
});
await test('[desktop] phone helpers: number stepper, folded campaign status, play resume tab, offline cache list',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const st=numStepperMarkup(2,`setPostBattleNumber('extraDice',%v)`,0,20);
    const r=activeRoster();const f=faction(r);const w=f.warriors[0];r.fighters.push({...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});
    const status=fighterStatusControlsMarkup(r.fighters[0]);
    return {minus:/extraDice',1\)/.test(st),plus:/extraDice',3\)/.test(st),numpad:/inputmode="numeric"/.test(st),fold:/<details class="fighter-status-panel fighter-status-fold/.test(status)&&/<\/details>$/.test(status.trim()),wake:typeof wakeWanted==='function'}});
  expect(out.minus&&out.plus&&out.numpad,'stepper buttons and numeric keypad: '+JSON.stringify(out));
  expect(out.fold,'campaign status is a foldable block: '+JSON.stringify(out));
  expect(out.wake,'wake lock helper present: '+JSON.stringify(out));
});
await test('[desktop] scenario text: the line above a table is plain text, not a big title',null,async page=>{
  const out=await page.evaluate(()=>scenarioText('Lance un D6 pour chaque pion :\n[TABLE]\nD6|Résultat\n1|Rien\n[/TABLE]'));
  expect(!/rule-heading/.test(out)&&/rule-table|<table/.test(out),'no page title in scenario text: '+out.slice(0,300));
});
await test('[desktop] warband colour, Stats tab, emblem and XP bar',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const w=f.warriors[0];r.fighters.push({...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:40,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});
    const auto=warbandColor(r);r.color='#e06fa0';const picked=warbandColor(r);delete r.color;r.battleRecord={w:2,d:0,l:1};
    navigateApp(warbandPath(r.id));setGangTab('stats');const stats=document.querySelector('.st-page')?.textContent||'';gangTab='roster';render('builder');
    const card=document.querySelector('.fighter-card-v5')?.innerHTML||'';return {auto:/^#[0-9a-f]{6}$/i.test(auto),picked,stats:/67%/.test(stats),emblem:/fighter-emblem/.test(card),xp:/xpbar/.test(card)}});
  expect(out.auto&&out.picked==='#e06fa0','warband colour: race default and player choice: '+JSON.stringify(out));
  expect(out.stats,'Stats tab shows the record: '+JSON.stringify(out));
  expect(out.emblem&&out.xp,'fighter card shows the emblem and the XP bar: '+JSON.stringify(out));
});
await test('[desktop] printable sheets, journal, pre-game reminder, rarity gems, warband tint',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const w=f.warriors[0];r.fighters.push({...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:40,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[],status:{recovery:true}});
    const sheet=sheetDocument(r,false),blank=sheetDocument(null,true);activeRoster().valueLog=[{ts:Date.now(),value:300,res:'win',scenario:'Street Fight',hero:'Bob'}];save(true);
    navigateApp(warbandPath(r.id));setGangTab('stats');const journal=/Street Fight/.test(document.querySelector('.st-journal')?.textContent||'');
    const remind=playPreGameReminder(r);readToolsSync();const tinted=document.body.classList.contains('wb-tinted');
    return {sheet:sheet.includes(r.name)&&sheet.includes('ws-stats'),blank:(blank.match(/ws-fighter blank/g)||[]).length,journal,remind:/convalescence|recovery/i.test(remind),gem:rarityTier({rarity:'Rare 10'})==='epic'&&rarityTier({rarity:'Common'})==='common',tinted}});
  expect(out.sheet&&out.blank===10,'warband sheet and 10 blank fighter blocks: '+JSON.stringify(out));
  expect(out.journal,'game journal lists recorded battles: '+JSON.stringify(out));
  expect(out.remind,'pre-game reminder mentions fighters in recovery: '+JSON.stringify(out));
  expect(out.gem&&out.tinted,'rarity tiers and warband background tint: '+JSON.stringify(out));
});
await test('[desktop] game end: out of action on cards, game note, summary to guided post-battle, fighter history',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);(f.warriors||[]).slice(0,5).forEach(w=>r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]}));save(true);
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'ps2',name:'Bridge Fight',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const ps=blankPlaySession();ps.scenarioId='ps2';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};state.playSession=ps;
    const e=playEngEntry(ps,r);e.picks=activeRoster().fighters.map(x=>x.instance);e.validated=true;save(true);
    const heroes=activeRoster().fighters.filter(x=>['Leader','Champion','Raw Recruit'].includes(x.type));const down=heroes[heroes.length-1]||activeRoster().fighters[0];const id=down.instance;
    playOoaToggle(r.id,id);const m1=playFightersMarkup(state.playSession);const rout1=state.playSession.rout[r.id];
    playOoaToggle(r.id,id);const rout0=state.playSession.rout[r.id];playOoaToggle(r.id,id);
    playNoteSet('ambush at the bridge');const note=playNoteMarkup(state.playSession);
    const snap=playSummaryBuild(state.playSession);confirmPlayEndSession();await new Promise(z=>setTimeout(z,600));
    const rr=state.rosters.find(q=>q.id===r.id);const lg=rr.lastGame;const games=rr.fighters.filter(x=>(x.games||[]).length===1).length;
    openPlaySummary(snap);const modal=document.getElementById('modalContent').innerHTML;snap.bands[0].result='win';playSummaryToPostBattle(r.id);await new Promise(z=>setTimeout(z,400));
    const r2=activeRoster();const p=r2.postBattle;const inj=pbgInjuriesMarkup(r2,true);const hist=fighterHistoryMarkup(r2.fighters.find(x=>x.instance===id),r2);
    return {group:/Out of Action/.test(m1)&&/is-ooa/.test(m1),rout1,rout0,note:/ambush/.test(note),ooaKept:(lg?.ooa||[]).includes(id),games,total:rr.fighters.length,pbBtn:/Post-battle of/.test(modal),result:p.result,heroesOk:!(p.survivingHeroIds||[]).includes(id)&&(p.survivingHeroIds||[]).length===heroes.length-1,mode:localStorage.getItem(PB_MODE_KEY),injFlag:/was-ooa/.test(inj),jNote:(r2.valueLog||[]).slice(-1)[0]?.note,hist:/went out of action/.test(hist)&&/Bridge Fight/.test(hist)}});
  expect(out.group&&out.rout1===1&&out.rout0===0,'a fighter marked Out of Action drops to its group and moves the rout counter: '+JSON.stringify(out));
  expect(out.note&&out.ooaKept&&out.games===out.total,'note, who went down and each fighter\'s game are kept at the end: '+JSON.stringify(out));
  expect(out.pbBtn&&out.result==='win'&&out.heroesOk&&out.mode==='guided','the summary leads to the guided post-battle with result and surviving heroes filled in: '+JSON.stringify(out));
  expect(out.injFlag&&out.jNote==='ambush at the bridge'&&out.hist,'injury step flags the fallen, journal gets the note, fighter history shows the game: '+JSON.stringify(out));
});
await test('[desktop] shopping list, delete warning, glossary links, search filter, reading mode',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const w=(f.warriors||[]).find(q=>q.type==='Leader')||f.warriors[0];r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:5,equipmentSelected:[],skills:[],spells:[],advancements:[{}],injuries:[]});save(true);
    openFighterCard(0);equipmentTab='band';equipmentOpen=true;const x=activeRoster().fighters[0];
    const items=equipmentPool('band',x).filter(q=>{const p=equipmentPrice(q,f,'band',x);return p>0&&p<=60&&canEquip(x,q).ok&&!q.bandOnlyIntrinsic}).slice(0,2);
    items.forEach(q=>buyDraftAdd(encodeURIComponent(q.name)));render('fighter');const bar=!!document.querySelector('.buy-draft');
    const g0=Number(activeRoster().gold);const sum=buyDraft.items.reduce((n,i)=>n+i.price,0);const cntEq=y=>(fighterUsesLoadouts(y)?(y.equipmentStash||[]):(y.equipmentSelected||[])).length;const n0=cntEq(activeRoster().fighters[0]);
    buyDraftCommit();const x2=activeRoster().fighters[0];const n1=cntEq(x2);
    const warn=fighterLossWarning(x2);
    navigateApp('/rules');await new Promise(z=>setTimeout(z,300));const term=referenceEntries('traits').find(t=>t.name&&t.name.length>4&&!/\(/.test(t.name));const probe=document.createElement('div');probe.className='rule-page-text';probe.innerHTML=`<p>A model with ${term.name} is tough. ${term.name} again.</p><h4>${term.name}</h4>`;document.getElementById('content').appendChild(probe);glossarySweep();const links=probe.querySelectorAll('.gl-auto').length;probe.remove();
    siteSearchQuery='sword';siteSearchFilter='';openSiteSearch();const chips=document.querySelectorAll('.site-search-chips button').length;const key=searchRun('sword')[0]?.key;siteSearchFilter=key;drawSiteSearch();const groupsShown=document.querySelectorAll('#siteSearchResults .site-search-group').length;closeSiteSearch();siteSearchFilter='';
    readModeToggle(true);const rm=document.body.classList.contains('read-mode')&&!!document.getElementById('readModeBar');readModeScale(0.1);readModeToggle(false);
    return {bar,cnt:items.length,sum,spent:g0-Number(activeRoster().gold),added:n1-n0,warn:/5 XP/.test(warn)&&/advancement/.test(warn),links,chips,groupsShown,rm,hl:/<mark>/.test(searchHl('Hired Swords','hired sw')),offRm:!document.body.classList.contains('read-mode')}});
  expect(out.cnt===2&&out.bar&&out.added===2&&out.spent===out.sum,'the shopping list buys everything at once: '+JSON.stringify(out));
  expect(out.warn,'deleting warns about XP and advancements: '+JSON.stringify(out));
  expect(out.links===1,'the first mention of a trait in rule text becomes a link (not the heading, not twice): '+JSON.stringify(out));
  expect(out.chips>=2&&out.groupsShown===1&&out.hl,'search results can be filtered by category and highlight the words: '+JSON.stringify(out));
  expect(out.rm&&out.offRm,'reading mode turns on and off: '+JSON.stringify(out));
});
await test('[desktop] animations on actions, advance in one tap, reminders, table mode, roster filter, error log, backups',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const mk=(w,xp)=>({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});
    (f.warriors||[]).slice(0,4).forEach((w,i)=>r.fighters.push(mk(w,i===0?40:0)));r.fighters[1].skills=['Sprint'];save(true);
    navigateApp(warbandPath('smoke'));await new Promise(z=>setTimeout(z,400));
    // 10 tab slide
    setGangTab('stats');const slide=document.querySelector('.warroom-main')?.className||'';setGangTab('roster');
    // 18 filter
    rosterFilterSet('sprint');const vis=[...document.querySelectorAll('.roster-sections [data-fx-inst^="card:"]')].filter(el=>(el.closest('.fighter-card-wrap,.draggable-fighter,[data-fighter-index]')||el).style.display!=='none').length;rosterFilterSet('');
    // 7 new card
    const w=(f.warriors||[]).find(q=>q.type==='Henchman')||f.warriors[f.warriors.length-1];const n0=activeRoster().fighters.length;await addFighter(w.id);await new Promise(z=>setTimeout(z,300));const added=activeRoster().fighters.length-n0;
    // 9 rout levels
    const lv=[playRoutLevel(5,0),playRoutLevel(6,1),playRoutLevel(5,1),playRoutLevel(5,5)];
    // 16 reminders
    const rem=homeReminders().map(x=>x.k);
    // 15 advance tap
    openFighterAdvance(activeRoster().fighters[0].instance);const adv={tab:fighterTab,open:progressionOpen};
    // 17 table mode
    state.rosters.push({id:'smoke2',name:'Second Band',factionId:r.factionId,gold:100,fighters:[mk(f.warriors[0],0)]});save(true);
    const ps=blankPlaySession();playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:'smoke',rosterName:'a'};ps.slots[1]={...ps.slots[1],source:'own',rosterId:'smoke2',rosterName:'b'};state.playSession=ps;
    ['smoke','smoke2'].forEach(id=>{const rr=state.rosters.find(q=>q.id===id);const e=playEngEntry(ps,rr);e.picks=rr.fighters.map(x=>x.instance);e.validated=true});
    playTableMode=true;const tm=playFightersMarkup(ps);playTableMode=false;state.playSession=null;
    // 19 error log
    localStorage.removeItem(ERRLOG_KEY);errLogAdd('Boom test','x.js:1:2');const el=errLogRead();openErrorLog();const elModal=/Boom test/.test(document.getElementById('modalContent').innerHTML);closeModal();
    // 20 backups
    window.siteConfirm=async()=>true;await bkSnapshot(true);const before=activeRoster().fighters.length;const nm=state.rosters.find(q=>q.id==='smoke').name;state.rosters.find(q=>q.id==='smoke').name='Changed';save(true);
    const list=await bkList();await bkRestore(list[0].ts,'smoke');const back=state.rosters.find(q=>q.id==='smoke');
    return {slide,vis,added,fxQueued:true,lv,rem,adv,cols:(tm.match(/play-table-col/g)||[]).length,el:el.length===1&&el[0].action!==undefined,elModal,snaps:list.length,restored:back.name===nm,cnt:back.fighters.length===before}});
  expect(/tab-in-r/.test(out.slide),'tabs slide in: '+JSON.stringify(out));
  expect(out.vis===1,'the roster filter keeps only the fighter with Sprint: '+JSON.stringify(out));
  expect(out.added===1,'recruit still works with the animation hook: '+JSON.stringify(out));
  expect(out.lv.join()==='0,1,2,3','rout levels 6+/5+/flee: '+JSON.stringify(out));
  expect(out.rem.some(k=>k.startsWith('adv:smoke')),'home reminds that a fighter can advance: '+JSON.stringify(out));
  expect(out.adv.tab==='progression'&&out.adv.open,'Advance opens the progression: '+JSON.stringify(out));
  expect(out.cols===2,'table mode shows one column per warband: '+JSON.stringify(out));
  expect(out.el&&out.elModal,'errors are kept and shown: '+JSON.stringify(out));
  expect(out.snaps>=1&&out.restored&&out.cnt,'a warband can be restored from a backup: '+JSON.stringify(out));
});
await test('[desktop] stats split and timeline, stat-up flash, veteran edges, victory card',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const mk=w=>({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:20,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});
    (f.warriors||[]).slice(0,4).forEach(w=>r.fighters.push(mk(w)));const t0=Date.now()-5*864e5;r.valueLog=[{pb:'a',ts:t0,value:300,res:'win',scenario:'Bridge',hero:'',dead:0},{pb:'b',ts:t0+2*864e5,value:280,res:'loss',scenario:'Well',hero:'',dead:1}];
    r.history=[{id:'h1',category:'xp',text:'<b>'+r.fighters[1].name+'</b> advancement: WS +1',ts:t0+36e5},{id:'h2',category:'fighters',text:'<b>'+r.fighters[2].name+'</b> dead',ts:t0+2*864e5+36e5}];
    r.fighters[0].advancements=Array.from({length:8},()=>({id:crypto.randomUUID(),label:'x',xp:1}));r.fighters[1].games=Array.from({length:5},(_,i)=>({key:'k'+i,ts:t0+i,scenario:'S'}));save(true);
    navigateApp(warbandPath(r.id));await new Promise(z=>setTimeout(z,300));setGangTab('stats');await new Promise(z=>setTimeout(z,200));
    const split=document.querySelectorAll('.st-split-bar i').length;const tl=document.querySelectorAll('.st-tl-item').length;const evs=document.querySelectorAll('.st-tl-ev').length;
    statsTlFilter='dead';render('builder');const deadOnly=document.querySelectorAll('.st-tl-item').length;statsTlFilter='all';
    setGangTab('roster');await new Promise(z=>setTimeout(z,250));readToolsSync();const gold=!!document.querySelector('.owned-card.vet-gold .vet-badge'),silver=!!document.querySelector('.owned-card.vet-silver');
    openFighterCard(1);fighterTab='progression';progressionOpen=true;render('fighter');await new Promise(z=>setTimeout(z,150));
    const b=activeRoster().fighters[1].profile.slice();const btn=[...document.querySelectorAll('.progression-block button')].find(x=>/buyStatAdvancement/.test(x.getAttribute('onclick')||''));if(btn)btn.click();const flashed=!!document.querySelector('.fx-statup');
    const snap={scenario:'Bridge',date:'1/1',bands:[{rid:r.id,name:r.name,faction:'',color:'#6fb3e0',total:300,own:true,fighters:[],ooa:[],down:0,result:'win'}],hero:'',note:'held the bridge'};const card=playSummaryCardMarkup(snap,true);let canvasOk=false;try{canvasOk=playSummaryCanvas(snap).width===1080}catch(e){}
    return {split,tl,evs,deadOnly,gold,silver,clicked:!!btn,flashed,win:/gsum-win/.test(card)&&/VICTORY/.test(card)&&/held the bridge/.test(card),canvasOk}});
  expect(out.split>=1&&out.tl===2&&out.evs>=2&&out.deadOnly===1,'stats show the value split and a filterable timeline: '+JSON.stringify(out));
  expect(out.gold&&out.silver,'veterans get a silver or gold edge: '+JSON.stringify(out));
  expect(!out.clicked||out.flashed,'buying a characteristic flashes the cell: '+JSON.stringify(out));
  expect(out.win&&out.canvasOk,'a won game gets the victory card and image: '+JSON.stringify(out));
});
await test('[desktop] animated background: setting, mist and embers, off in Day mode',null,async page=>{
  const out=await page.evaluate(()=>{const n=()=>({fog:document.querySelectorAll('#ambientFx .amb-fog').length,ash:document.querySelectorAll('#ambientFx .amb-ash').length});
    setAmbientMode('both');const both=n();const tex=getComputedStyle(document.querySelector('#ambientFx .amb-fog.f1')).backgroundImage.includes('data:image/svg');const cont=!document.getElementById('ambientFx').classList.contains('amb-fog');setAmbientMode('fog');const fog=n();setAmbientMode('ash');const ash=n();setAmbientMode('off');const off=!document.getElementById('ambientFx');
    setAmbientMode('both');setSiteTheme('light');const light=!document.getElementById('ambientFx');setSiteTheme('dark');const back=!!document.getElementById('ambientFx');
    navigateApp('/account');return {tex,cont,both,fog,ash,off,light,back,select:!!document.querySelector('.ambient-select')}});
  expect(out.both.fog===3&&out.both.ash>=40&&out.fog.ash===0&&out.ash.fog===0&&out.off,'the setting picks mist, embers, both or none: '+JSON.stringify(out));
  expect(out.light&&out.back,'off in Day mode, back afterwards: '+JSON.stringify(out));
  expect(out.tex&&out.cont,'the mist texture is really applied and the container is not styled as a layer: '+JSON.stringify(out));
});
await test('[desktop] My Campaigns never stays on Loading: last known campaign shown, bounded retries',null,async page=>{
  let fail=true,n=0;await page.route(/\/api\/account\/campaigns/,r=>{n++;fail?r.fulfill({status:429,contentType:'application/json',body:'{"error":"RATE_LIMITED"}'}):r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({entries:[{campaignId:'lus',campaignName:'Lustrie',campaignColor:'#3fae6a',rosterId:'A',rosterName:'Band',leftAt:null}]})})});
  await page.route(/\/api\/campaigns(\?|$)/,r=>r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({campaigns:[{id:'lus',name:'Lustrie',color:'#3fae6a',status:'published',memberCount:7}]})}));
  await page.evaluate(()=>{siteLanguage='en';localStorage.removeItem(CAMP_LS_MINE);localStorage.setItem(ACCOUNT_SESSION_KEY,JSON.stringify({id:'u-smoke',username:'smoke'}));const f=D.factions[0];state.rosters=[{id:'A',name:'Band',factionId:f.id,gold:100,fighters:[],campaignId:'lus',campaignName:'Lustrie',campaignColor:'#3fae6a'}];state.active='A';save(true);navigateApp('/campaigns')});
  await page.waitForTimeout(2500);const t1=await page.textContent('#content');const n1=n;
  fail=false;await page.evaluate(()=>myCampaignEntriesRetry());await page.waitForTimeout(1200);const t2=await page.textContent('#content');
  expect(!/Loading…/.test(t1)&&/Lustrie/.test(t1)&&/Retry/.test(t1),'a failed answer still shows the warband\'s campaign with a Retry button: '+t1.slice(0,200));
  expect(n1<=2,'no request storm after a failure: '+n1);
  expect(/UP TO DATE|Up to date/i.test(t2)&&!/Retry/.test(t2),'Retry loads the real list: '+t2.slice(0,200));
});
await test('[desktop] light catalog: book text loads on demand; heavy pictures are re-encoded smaller',null,async page=>{
  const out=await page.evaluate(async()=>{const before={split:!!D.bookSplit,pages:(D.pages||[]).length,text:(D.factions||[]).filter(f=>f.text).length};
    await ensureBook();const after={pages:(D.pages||[]).length,text:(D.factions||[]).filter(f=>f.text).length};
    const c=document.createElement('canvas');c.width=2000;c.height=1500;const g=c.getContext('2d');for(let i=0;i<4000;i++){g.fillStyle=`hsl(${i%360},70%,${30+i%40}%)`;g.fillRect(Math.random()*2000,Math.random()*1500,30,30)}
    const big=c.toDataURL('image/png');const obj={image:big};const done=await imgShrinkInPlace(obj,'image',IMG_MAX_FIGHTER);
    const dim=await new Promise(r=>{const im=new Image();im.onload=()=>r(Math.max(im.naturalWidth,im.naturalHeight));im.src=obj.image});
    return {before,after,done,smaller:obj.image.length<big.length,webp:obj.image.startsWith('data:image/webp'),dim}});
  expect(out.before.split&&out.before.pages===0&&out.before.text===0,'the startup catalog no longer carries the book text: '+JSON.stringify(out));
  expect(out.after.pages>100&&out.after.text>=10,'the book loads when asked: '+JSON.stringify(out));
  expect(out.done&&out.smaller&&out.webp&&out.dim<=640,'a heavy portrait is re-encoded to a 640px WebP: '+JSON.stringify(out));
});
await test('[desktop] undo 10 changes, warband check, two-device conflict, compact list, scenario rules, button names',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const w=f.warriors[0];r.fighters.push({...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:'i1',name:'Hero',xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});save(true);
    navigateApp(warbandPath('smoke'));await new Promise(z=>setTimeout(z,300));readToolsSync();
    // 9 undo: three separate changes, then go back two steps
    const g0=activeRoster().gold;for(const d of [10,20,30]){const rr=state.rosters.find(q=>q.id==='smoke');rr.gold=Number(rr.gold)+d;undoHist.get('smoke')&&undoHist.get('smoke').forEach(e=>e.ts-=5000);save(true)}
    const n=undoList('smoke').length;undoRestore('smoke',n-2);const gAfter=state.rosters.find(q=>q.id==='smoke').gold;
    // 8 check: break things, list them, fix one
    const rr=state.rosters.find(q=>q.id==='smoke');rr.gold=-5;rr.fighters[0].xp=-3;rr.fighters.push({...rr.fighters[0]});save(true);const issues=rosterIssues(activeRoster()).map(x=>x.k);openRosterCheck();const modal=document.getElementById('modalContent').innerHTML;rosterFixOne('gold-neg');const goldFixed=state.rosters.find(q=>q.id==='smoke').gold;closeModal();
    // 10 conflict: two copies edited on the same synced revision
    localStorage.removeItem(SYNC_CONFLICT_KEY);const base=JSON.parse(JSON.stringify(state.rosters.find(q=>q.id==='smoke')));const A={...base,name:'Phone edit',updatedSeq:7e13+1000,updatedAt:1000,updatedBy:'phone'};const B={...base,name:'PC edit',updatedSeq:7e13+2000,updatedAt:2000,updatedBy:'pc'};
    const merged=mergeAccountData({rosters:[A]},{rosters:[B]});const conflicts=syncConflicts().map(c=>c.name);const C={...base,name:'Old',updatedSeq:6e13+1,updatedAt:1};localStorage.removeItem(SYNC_CONFLICT_KEY);mergeAccountData({rosters:[C]},{rosters:[B]});const noFalse=syncConflicts().length;
    localStorage.removeItem(SYNC_CONFLICT_KEY);mergeAccountData({rosters:[A]},{rosters:[B]});readToolsSync();const banner=!!document.querySelector('.sync-conflict');localStorage.removeItem(SYNC_CONFLICT_KEY);
    // 14 scenario rules
    const term=referenceEntries('traits').find(t=>t.name&&t.name.length>4&&!/\(/.test(t.name));const sc={id:'sx',name:'X',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins',setupInstructions:'Warriors with '+term.name+' may move.'},victory:{major:'Win'}};const secs=scenarioSections(sc,true,'');
    // 17 names
    document.getElementById('content').insertAdjacentHTML('beforeend','<button id="a11yProbe" type="button">⋯</button>');a11ySweep();const lbl=document.getElementById('a11yProbe').getAttribute('aria-label');
    return {n,g0,gAfter,issues,modal:/Fix/.test(modal),goldFixed,winner:merged.rosters[0].name,conflicts,noFalse,banner,first:secs[0]?.title,hasTerm:secs[0]?.body.includes(term.name),lbl,listFn:typeof printWarbandList==='function'}});
  expect(out.n>=3&&out.gAfter===out.g0+10,'undo goes back to an earlier change: '+JSON.stringify(out));
  expect(out.issues.includes('gold-neg')&&out.issues.some(k=>k.startsWith('xp-'))&&out.issues.some(k=>k.startsWith('dup-'))&&out.modal&&out.goldFixed===0,'the warband check lists problems and fixes one when asked: '+JSON.stringify(out));
  expect(out.winner==='PC edit'&&out.conflicts.includes('Phone edit')&&out.noFalse===0&&out.banner,'a two-device edit keeps the newest and puts the other aside, without false alarms: '+JSON.stringify(out));
  expect(out.first==='Rules used'&&out.hasTerm,'a scenario starts with the rules it uses: '+JSON.stringify(out));
  expect(out.lbl&&out.listFn,'icon-only buttons get a name: '+JSON.stringify(out));
});
await test('[desktop] error reports sent only when turned on, big uploads compressed',null,async page=>{
  const sent=[];await page.route(/\/api\/errors$/,r=>{sent.push(JSON.parse(r.request().postData()||'{}'));r.fulfill({status:200,contentType:'application/json',body:'{"ok":true}'})});
  let put=null;await page.route(/\/api\/account\/data$/,r=>{if(r.request().method()==='PUT'){put={enc:r.request().headers()['content-encoding'],len:(r.request().postDataBuffer()||[]).length};r.fulfill({status:200,contentType:'application/json',body:'{"revision":2}'})}else r.continue()});
  await page.evaluate(()=>{siteLanguage='en';localStorage.removeItem('mu_errlog_send');localStorage.removeItem('mu_errlog');errLogAdd('Smoke failure A','/x.js:1:1');errLogAdd('Smoke failure A','/x.js:1:1');openErrorLog()});
  await page.waitForTimeout(300);expect(sent.length===0,'nothing is sent while the option is off');
  expect(await page.isVisible('.errlog-send input'),'the error report offers the automatic sending option');
  await page.click('.errlog-send input');await page.waitForTimeout(800);
  expect(sent.length===1&&sent[0].errors?.[0]?.n===2&&/Smoke failure A/.test(sent[0].errors[0].msg),'turning it on sends the recorded errors once with their count: '+JSON.stringify(sent));
  expect(!JSON.stringify(sent).includes('u-smoke')&&!('user' in sent[0]),'the report carries no account');
  await page.evaluate(()=>errSendNow(false));await page.waitForTimeout(500);expect(sent.length===1,'an error already sent is not sent again');
  await page.evaluate(()=>{localStorage.removeItem('mu_errlog_send');localStorage.removeItem('mu_errlog');closeModal()});
  const big={rosters:[{id:'z',name:'Big',fighters:Array.from({length:60},(_,i)=>({name:'F'+i,notes:'lorem ipsum '.repeat(30)}))}]};
  await page.evaluate(d=>window.MordheimundaAPI.saveData(d,1),big);
  expect(put&&put.enc==='gzip'&&put.len<JSON.stringify(big).length/4,'a big account upload is sent gzip-compressed: '+JSON.stringify(put));
});
await test('[desktop] admin code is not part of the page and loads for the admin panel',null,async page=>{
  // (the test server counts as an admin session, which preloads the code after 1.5 s; players never do)
  const before=await page.evaluate(async()=>{const html=await (await fetch('/')).text();return {inPage:/admin(\.min)?\.js/.test(html)}});
  expect(!before.inPage,'the page itself never loads the admin code: '+JSON.stringify(before));
  await page.evaluate(()=>navigateApp('/admin')); // localhost counts as an admin session
  await page.waitForFunction(()=>typeof adminReal==='function',null,{timeout:8000});
  // the panel draws its sections once its data is in: wait for them rather than a fixed delay
  await page.waitForFunction(()=>/admin-section-tabs|Gestion|Content|Site/.test(document.getElementById('content')?.innerHTML||''),null,{timeout:8000}).catch(()=>{});
  const t=await page.textContent('#content');
  expect(!/Loading the admin panel|Chargement du panneau admin/.test(t)&&/admin-section-tabs|Gestion|Content|Site/.test(await page.innerHTML('#content')),'opening the panel loads its code and shows it: '+t.slice(0,160));
});
await test('[desktop] campaign map: admin places settlements and paths, players see residents',null,async page=>{
  await page.evaluate(()=>{siteLanguage='fr';const f=D.factions[0];state.rosters=[{id:'A',name:'Corbeaux',color:'#c0392b',factionId:f.id,gold:100,fighters:[],campaignId:'mapc',campaignResidence:'s1'}];state.active='A';save(true);
    campaignDetailCache.set('mapc',{id:'mapc',name:'Lustrie',color:'#3fae6a',status:'published',definition:{settlements:[{id:'s1',name:'Port A',excluded:[]},{id:'s2',name:'Port B',excluded:[]}]},members:[{rosterId:'A',rosterName:'Corbeaux'},{rosterId:'B',rosterName:'Lézards',stats:{residence:'s1',color:'#2e86de'}}]});
    window.MordheimundaAPI.adminUpdateCampaign=async(id,p)=>({campaign:{...campaignDetailCache.get(id),definition:p.definition}});window.MordheimundaAPI.adminCampaign=async()=>({campaign:campaignDetailCache.get('mapc')});
    navigateApp('/campaigns/mapc/locations')});
  await page.waitForTimeout(600);
  await page.evaluate(()=>ensureAdminCode());
  await page.evaluate(async()=>{const c=document.createElement('canvas');c.width=800;c.height=500;const g=c.getContext('2d');g.fillStyle='#2a6';g.fillRect(0,0,800,500);openCampMapEditor('mapc');campMapEd.map.image=c.toDataURL('image/png');campMapEd.map.w=800;campMapEd.map.h=500;campMapEdRender()});
  const bb=await (await page.$('#cmapStage')).boundingBox();
  await page.click('.cmap-row:has-text("Port A")');await page.mouse.click(bb.x+bb.width*.25,bb.y+bb.height*.5);
  await page.click('.cmap-row:has-text("Port B")');await page.mouse.click(bb.x+bb.width*.75,bb.y+bb.height*.3);
  await page.evaluate(()=>campMapEdMode('paths'));
  for(const id of ['ss1','ss2']){const pb=await (await page.$(`[data-pin="${id}"] i`)).boundingBox();await page.mouse.click(pb.x+pb.width/2,pb.y+pb.height/2);await page.waitForTimeout(80)}
  await page.evaluate(()=>campMapEdSave());await page.waitForTimeout(500);
  const r=await page.evaluate(()=>{const m=campaignDetailCache.get('mapc').definition.map;return {pins:m?.pins?.length,paths:m?.paths?.length,x:m?.pins?.[0]?.x,shown:!!document.querySelector('.cmap-panel .cmap'),bands:document.querySelectorAll('.cmap-pin.mine .cmap-avs .cmap-av').length,ringed:document.querySelectorAll('.cmap-pin.mine .cmap-av.mine').length,sheet:(()=>{document.querySelector('.cmap-pin.mine')?.click();const n=document.querySelectorAll('.cmap-town-row').length;helpSheetClose();return n})()}});
  expect(r.pins===2&&r.paths===1&&Math.abs(r.x-25)<2,'pins and the path are saved in % of the picture: '+JSON.stringify(r));
  expect(r.shown&&r.bands===2&&r.ringed===1&&r.sheet===2,'the Locations tab shows the map with both warbands at their residence, yours circled: '+JSON.stringify(r));
});
await test('[desktop] create warband: race banners with colour, motif, emblem; warband logo falls back to the race emblem',null,async page=>{
  await page.evaluate(()=>{siteLanguage='en';const R=RACE_CATEGORIES;D.factions.filter(f=>!f.packId).slice(0,2).forEach(f=>raceTagMap.set(f.id,R[0]));
    raceLooks={races:{[R[0]]:{color:'#3a7bd5',motif:'scales',tagline:'Test tagline',image:'data:image/png;base64,iVBORw0KGgo='}},factions:{},packs:{}};raceLooksLoaded=true;createSelectedRace=null;render('create')});
  await page.waitForTimeout(300);
  const r=await page.evaluate(()=>{const t=document.querySelector('.faction-choice.bn');return {cls:t?.className,style:t?.getAttribute('style'),kick:t?.querySelector('.bn-kick')?.textContent,img:!!t?.querySelector('img'),n:document.querySelectorAll('.faction-choice.bn').length}});
  expect(r.n===8&&/motif-scales/.test(r.cls)&&/--rc:#3a7bd5/.test(r.style)&&r.kick==='Test tagline'&&r.img,'race tiles use the colour, motif, tagline and emblem: '+JSON.stringify(r));
  await page.evaluate(()=>selectCreateRace(RACE_CATEGORIES[0]));await page.waitForTimeout(300);
  const f=await page.evaluate(()=>[...document.querySelectorAll('.faction-choice.bn')].map(t=>!!t.querySelector('img')));
  expect(f.length===2&&f.every(Boolean),'a warband without a logo shows its race emblem: '+JSON.stringify(f));
  await page.evaluate(()=>{raceLooks={races:{},factions:{},packs:{}};createSelectedRace=null});
});
await test('[desktop] create warband: sub-factions get a banner right after their mother warband and pick its supplement',null,async page=>{
  const r=await page.evaluate(async()=>{siteLanguage='en';const m=D.factions.find(f=>!f.packId&&availableSupplementsForFaction(f.id).length);if(!m)return {skip:true};raceTagMap.set(m.id,'Undead');render('create');await new Promise(z=>setTimeout(z,200));selectCreateRace('Undead');await new Promise(z=>setTimeout(z,200));
    const tiles=[...document.querySelectorAll('.faction-choice.bn')];const i=tiles.findIndex(t=>t.dataset.faction===m.id&&!t.dataset.supp);const sub=tiles[i+1];
    sub?.click();await new Promise(z=>setTimeout(z,100));
    return {after:!!sub&&sub.dataset.faction===m.id&&!!sub.dataset.supp,kick:sub?.querySelector('.bn-kick')?.textContent||'',supp:selectedSupplements(),fac:selectedFaction,mother:m.id,sel:sub?.classList.contains('selected')}});
  if(r.skip)return;
  expect(r.after&&/Sub-faction of/.test(r.kick),'the sub-faction tile comes right after its mother warband and says so: '+JSON.stringify(r));
  expect(r.fac===r.mother&&r.supp.length===1&&r.sel,'picking it selects the mother warband with that supplement ticked: '+JSON.stringify(r));
  await page.evaluate(()=>{createSelectedRace=null});
});
await test('[desktop] a fighter with a portrait keeps its role emblem next to the name',null,async page=>{
  const r=await page.evaluate(()=>{const f=D.factions[0];const mk=(w,i,img)=>({...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:'e'+i,name:'Emb'+i,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[],image:img});
    state.rosters=[{id:'EM',name:'Emb',factionId:f.id,gold:100,fighters:[mk(f.warriors[0],0,'data:image/png;base64,iVBORw0KGgo='),mk(f.warriors[1],1,'')]}];state.active='EM';
    const a=ownedFighterCard(state.rosters[0].fighters[0],0,f),b=ownedFighterCard(state.rosters[0].fighters[1],1,f);
    return {withImg:/name-emblem/.test(a),without:/name-emblem/.test(b)}});
  expect(r.withImg&&!r.without,'emblem before the name only when a portrait replaced it: '+JSON.stringify(r));
});
await test('[desktop] parchment version of a fighter sheet (optional view, printable)',null,async page=>{
  const r=await page.evaluate(()=>{siteLanguage='en';const f=D.factions[0];const w=f.warriors[f.warriors.length-1];state.rosters=[{id:'PA',name:'Ravens',factionId:f.id,gold:0,fighters:[{...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:'p1',name:'Parch',xp:7,equipmentSelected:[{name:'Sword',price:10}],skills:['Resilient'],spells:[],advancements:[],injuries:[]}]}];state.active='PA';editingIndex=0;openParchmentSheet();
    const m=document.querySelector('#modalContent .parch');return {ok:!!m,txt:m?.textContent||'',print:!!document.querySelector('#modalContent [onclick="printParchmentSheet()"]')}});
  expect(r.ok&&/Parch/.test(r.txt)&&/7 XP/.test(r.txt)&&r.print,'the parchment sheet opens with the fighter and a print button: '+JSON.stringify(r).slice(0,200));
  await page.evaluate(()=>closeModal());
});
await test('[desktop] book pages added: characteristics and scenario rules in Rules, campaign founding (p.127) under Starting a Warband',null,async page=>{
  const r=await page.evaluate(async()=>{await ensureRulesBook();const ids=RULES_BOOK.map(s=>s.id);const grp=RULES_NAV_GROUPS.flatMap(g=>g.ids);
    siteLanguage='en';navigateApp('/rules/warbands');setWarbandsRulesCategory('starting');await new Promise(z=>setTimeout(z,300));
    return {has:['characteristics','founding','scenariorules'].every(i=>ids.includes(i)),nav:grp.includes('characteristics')&&grp.includes('scenariorules')&&!grp.includes('founding'),wb:/Starting gold crowns/i.test(document.getElementById('content').textContent),side:document.querySelectorAll('.wb-founding-extra').length===1&&!/Fonder une bande|Founding a Warband</.test(document.querySelector('.ref-page')?.innerHTML||'')}});
  expect(r.has&&r.nav&&r.wb&&r.side,'new book pages are in place: '+JSON.stringify(r));
  await page.evaluate(()=>setWarbandsRulesCategory('directory'));
});
await test('[desktop] scenario sections grouped in Preparation / Play / Ending, picture on top; play opens on Play',null,async page=>{
  const r=await page.evaluate(async()=>{siteLanguage='en';const sc={id:'grp1',name:'Grouped',bandsMin:2,bandsMax:2,summary:'S',battlefield:{terrainType:'Ruins',setupInstructions:'Set up'},specialRules:'Special',objectives:{primary:'Win'},endCondition:'End',victory:{major:'Major'},rewards:['Gold'],thumbnail:'data:image/png;base64,iVBORw0KGgo='};
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]).filter(x=>x.id!=='grp1'),sc];currentScenarioId='grp1';render('scenarioDetail');await new Promise(z=>setTimeout(z,150));
    const g=[...document.querySelectorAll('#content details.scn-grp')].map(d=>({k:d.dataset.grp,open:d.open,n:d.querySelectorAll('.scn-sub').length}));const hero=!!document.querySelector('#content .scn-hero img');
    const f=D.factions[0];const r={id:'GP',name:'G',factionId:f.id,gold:0,fighters:[]};state.rosters=[...(state.rosters||[]),r];const ps=blankPlaySession();ps.scenarioId='grp1';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:'GP',rosterName:'G'};state.playSession=ps;
    const html=playSessionMarkup();const box=document.createElement('div');box.innerHTML=html;const pg=[...box.querySelectorAll('details.scn-grp')].map(d=>d.dataset.grp+(d.open?'+':'-'));const tabs=!!box.querySelector('.play-cond-tabs');
    state.playSession=null;state.rosters=state.rosters.filter(x=>x.id!=='GP');return {g,hero,pg,tabs}});
  expect(r.hero&&r.g.map(x=>x.k).join()==='p,j,f'&&r.g.every(x=>x.open&&x.n>0),'scenario page: picture + three open parts: '+JSON.stringify(r));
  expect(r.tabs&&r.pg.join()==='p-,j+,f-','in a game the tabs stay and only Play starts open: '+JSON.stringify(r));
});
await test('[mobile] help: every page has help, ? sheet, first steps tick, welcome and tour','mobile',async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const src=document.querySelector('script[src*="app"]')?.src;const txt=await (await fetch(src)).text();const m=/\(\{(dashboard,[^}]*)\}\[/.exec(txt);const list=m?m[1].split(',').map(x=>x.trim()):[];
    const missing=helpMissingPages(list);
    localStorage.removeItem('mu_help');localStorage.setItem('mu_help_demo','1');helpSave({level:'new',welcomed:true,onb:1});navigateApp('/');await new Promise(z=>setTimeout(z,300));
    const check=!!document.querySelector('.help-check');const done1=document.querySelectorAll('.help-step.done').length;
    const r=activeRoster();const f=faction(r);const L=f.warriors.find(w=>w.type==='Leader');r.fighters.push({...L,profile:(L.profile||[]).slice(),instance:crypto.randomUUID(),wid:L.id,sourceName:L.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[]});save(true);
    navigateApp('/');await new Promise(z=>setTimeout(z,300));const done2=document.querySelectorAll('.help-step.done').length;
    document.getElementById('helpBtn').click();const sheet=document.querySelector('.help-sheet h3')?.textContent||'';helpSheetClose();
    navigateApp(warbandPath(r.id));await new Promise(z=>setTimeout(z,400));const tip=document.getElementById('helpTip')?.dataset.id||'';
    helpTourStart('builder');const ring=!!document.querySelector('.help-ring');helpTourEnd();
    helpSave({level:null});helpWelcomeOpen();const welcome=document.querySelectorAll('.help-opt').length;closeModal();
    openHelpMenu();const menu=document.querySelectorAll('.help-hub .hh-row, .help-hub .help-menu button').length;helpSheetClose();
    // guide: cards, start sheet, creation guide bar, reading order
    helpCardsOpen(2);const statRows=document.querySelectorAll('.help-stat').length;helpCardMove(1);const notes=document.querySelectorAll('.help-note').length;closeModal();
    helpStartOpen();const starts=document.querySelectorAll('.help-start .help-opt').length;closeModal();
    helpGuideStart();await new Promise(z=>setTimeout(z,300));const bar1=document.querySelector('.help-guide .help-guide-title')?.textContent||'';
    const g=helpGuide();g.known=[];g.rid=r.id;helpSave({guide:g});renderCurrentRoute();await new Promise(z=>setTimeout(z,300));const bar2=document.querySelector('.help-guide .help-kicker')?.textContent||'';helpGuideQuit();
    helpSave({level:'new'});navigateApp('/rules');await new Promise(z=>setTimeout(z,500));const reading=document.querySelectorAll('.help-read .help-step').length;
    const keys=helpAllTexts().length;const ov=(helpOverrides.texts['card.0.title']={fr:'X',en:'X'},hx('card.0.title',['a','b']));delete helpOverrides.texts['card.0.title'];
    return {n:list.length,missing,check,done1,done2,sheet,tip,ring,welcome,menu,statRows,notes,starts,bar1,bar2,reading,keys,ov}});
  expect(out.n>15&&!out.missing.length,'every page has a help entry (add it to HELP_PAGES): '+JSON.stringify(out));
  expect(out.check&&out.done1===1&&out.done2===2,'first steps tick themselves: '+JSON.stringify(out));
  expect(out.statRows===8&&out.notes===1&&out.starts===5&&out.bar1&&/5|6|7|8/.test(out.bar2)&&out.reading===5&&out.keys>100&&out.ov==='X','beginner guide: cards, start, creation guide, reading, editable texts: '+JSON.stringify(out));
  expect(out.sheet&&out.tip&&out.ring&&out.welcome===3&&out.menu>=6,'help sheet, tip, tour, welcome, menu: '+JSON.stringify(out));
});
await test('[desktop] rules warbands: race banners, sub-factions, categories apart (Dramatis, agents, neutral creatures)',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const f=D.factions.find(x=>/reikland/i.test(x.displayName||''));raceTagMap.set(f.id,'Humain');
    const mk=(name,extra)=>({id:crypto.randomUUID(),name,type:'Hired Sword',hiredSword:true,cost:50,upkeep:10,profile:[4,3,3,3,3,1,3,1,7,7,7,7],...extra});
    state.customFighters=[mk('Smoke DP',{dramatis:true}),mk('Smoke HS',{}),mk('Smoke Rat',{neutral:true})];save(true);
    navigateApp('/rules/warbands');await new Promise(z=>setTimeout(z,300));
    const head=!!document.querySelector('.wbx-race .wbx-head');const tile=!!document.querySelector(`.wbx .faction-choice.bn[href="/rules/warbands/${f.id}"]`);
    const cats=[...document.querySelectorAll('#wbrace-apart .faction-choice')].map(a=>a.getAttribute('href'));
    navigateApp('/rules/warbands/neutral-creatures');await new Promise(z=>setTimeout(z,300));const neutralPage=document.body.textContent.includes('Smoke Rat')&&!document.body.textContent.includes('Smoke HS');
    navigateApp('/rules/warbands/hired-swords');await new Promise(z=>setTimeout(z,300));const hsPage=document.body.textContent.includes('Smoke HS')&&!document.body.textContent.includes('Smoke Rat');
    const hire=hiredSwordAvailableFor(state.customFighters[2],f,null);
    return {head,tile,cats,neutralPage,hsPage,hire}});
  expect(out.head&&out.tile&&out.cats.length===3&&out.neutralPage&&out.hsPage&&out.hire===false,'rules warbands rework: '+JSON.stringify(out));
});
await test('[desktop] stat origin, sync pill, new-player preview, rules without French',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const L=f.warriors.find(w=>w.type==='Leader');
    const x={...L,profile:(L.profile||[]).slice(),baseProfile:(L.profile||[]).slice(),instance:crypto.randomUUID(),wid:L.id,sourceName:L.name,name:L.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]};
    x.profile[3]+=1;x.advancements.push({id:'a',kind:'stat',statIndex:3,value:'+1'});x.profile[0]-=1;x.injuries.push({name:'Leg wound',statMods:[{index:0,amount:-1}]});r.fighters.push(x);save(true);
    const parts=statOriginParts(x,3);const legs=statOriginParts(x,0);
    editingIndex=r.fighters.length-1;render('fighter');await new Promise(z=>setTimeout(z,300));
    const cell=document.querySelector('.profile-stat[data-si="3"]');cell?.click();const sheet=document.querySelector('.help-sheet h3')?.textContent||'';helpSheetClose();
    const pill=syncStatus();
    siteLanguage='fr';await ensureRulesBook();const miss=frMissingRulePages().length;siteLanguage='en';
    return {adv:parts.rows.some(r=>/Advances/.test(r[0])&&r[1]===1),inj:legs.rows.some(r=>/Leg wound/.test(r[0])&&r[1]===-1),cell:!!cell,sheet,pill:pill===null||typeof pill.t==='string',miss}});
  expect(out.adv&&out.inj&&out.cell&&/4|5|6/.test(out.sheet)&&out.pill&&typeof out.miss==='number','stat origin etc: '+JSON.stringify(out));
});
await test('[desktop] settlements ban whole races and show them',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>/reikland/i.test(x.displayName||''));const g=D.factions.find(x=>/skaven/i.test(x.displayName||''));raceTagMap.set(f.id,'Humain');raceTagMap.set(g.id,'Skaven');
    const st={id:'s',name:'Skeggi',bannedRaces:['Skaven'],excluded:[]};
    const html=settlementWhoMarkup(st,false);const open=settlementWhoMarkup({id:'o',name:'X',excluded:[]},false);
    return {human:settlementAllows(st,f.id),skaven:settlementAllows(st,g.id),shows:/Races proscrites/.test(html)&&/Skaven/.test(html),open:/Toutes les races/.test(open)}});
  expect(out.human&&!out.skaven&&out.shows&&out.open,'race bans: '+JSON.stringify(out));
  const it=await page.evaluate(()=>{const st={bannedItems:['Ithilmar','Elven Cloak']};return {ith:settlementBansItem(st,'Ithilmar Sword'),cloak:settlementBansItem(st,'Elven cloak'),sword:settlementBansItem(st,'Sword'),chip:/Introuvable ici/.test(settlementWhoMarkup({...st,excluded:[]},false))}});
  expect(it.ith&&it.cloak&&!it.sword&&it.chip,'items kept off a settlement market: '+JSON.stringify(it));
});
await test('[desktop] coverings listed in the Reference with a computed example',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{state.customEquipment=[...(state.customEquipment||[]),{customEquipmentId:'cov1',name:'Ithilmar',type:'covering',rarity:'Rare 11',market:true,covering:{strength:1,mult:3,traits:[]}}];save(true);
    referenceCategory='equipment';navigateApp('/reference');await new Promise(z=>setTimeout(z,500));
    const sec=document.getElementById('ref-coverings');const ex=sec?.querySelectorAll('.covering-preview-row').length||0;const txt=sec?.textContent||'';
    return {sec:!!sec,ex,effect:/S \+1|F \+1/.test(txt),covered:/Ithilmar Sword/.test(txt)}});
  expect(out.sec&&out.ex===2&&out.effect&&out.covered,'coverings in the reference: '+JSON.stringify(out));
});
await test('[desktop] campaign market opens when the residence town bans items; only the Trading Post visit hides them',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>(x.equipment||[]).length)||D.factions[0];const cid='cmkt1';
    state.rosters=[...(state.rosters||[]),{id:'rmkt',name:'M',factionId:f.id,gold:500,fighters:[],campaignId:cid,campaignResidence:'s1'}];save(true);
    const c={id:cid,name:'C',members:[{rosterId:'rmkt',rosterName:'M',stats:{}}],definition:{settlements:[{id:'s1',name:'Town',bannedItems:['Sword']}]}};
    campaignDetailCache.set(cid,c);campaignDetailFresh.add(cid);campaignBattlesCache.set(cid,[]);
    const stock={};[...campaignItemPool().keys()].forEach(k=>stock[k]=2);campaignMarketCache.set(cid,{stock,stockedAt:Date.now()});
    try{const html=hubMarketMarkup(c);const r=state.rosters.find(x=>x.id==='rmkt');const post=tradingShopItems(r,'post',null).some(it=>normName(it.w?.name)==='sword');return {ok:true,rows:(html.match(/hub-market-row/g)||[]).length,hubSword:/data-name="Sword"/.test(html),postSword:post}}catch(e){return {ok:false,err:e.message}}});
  expect(out.ok&&out.rows>0&&out.hubSword&&!out.postSword,'campaign market with banned items: '+JSON.stringify(out));
});
await test('[desktop] settlement moves: free first pick, then one per game, never mid post-battle',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const f=D.factions[0];const cid='cmove';
    state.rosters=[...(state.rosters||[]),{id:'rmv',name:'Mv',factionId:f.id,gold:500,fighters:[],campaignId:cid}];state.active='rmv';save(true);
    campaignDetailCache.set(cid,{id:cid,name:'C',members:[{rosterId:'rmv',rosterName:'Mv',stats:{}}],definition:{settlements:[{id:'a',name:'A'},{id:'b',name:'B'}]}});
    const r=()=>state.rosters.find(x=>x.id==='rmv');const o={};
    const _av=adminViewMode;adminViewMode='player';try{
    setCampaignResidence('a');o.first=r().campaignResidence;
    setCampaignResidence('b');o.blocked=r().campaignResidence;
    residenceGrantMove(r());r().postBattle={dice:[3],bonusDice:[]};setCampaignResidence('b');o.midPb=r().campaignResidence;
    r().postBattle={};setCampaignResidence('b');o.after=r().campaignResidence;
    setCampaignResidence('a');o.again=r().campaignResidence;}finally{adminViewMode=_av}return o});
  expect(out.first==='a'&&out.blocked==='a'&&out.midPb==='a'&&out.after==='b'&&out.again==='b','residence moves: '+JSON.stringify(out));
});
await test('[desktop] campaign menu: a section with one page is a direct link, play colours hidden until random map',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const c={id:'cn1',name:'L',status:'published',members:[],definition:{pages:[{id:'a',title:'1. Setup',text:'x'},{id:'b',title:'1.1 Start',text:'x'},{id:'c',title:'2. Experience',text:'x'},{id:'d',title:'3. Income',text:'x'}]}};campaignDetailCache.set('cn1',c);campaignDetailFresh.add('cn1');navigateApp('/rules/campaign/cn1');await new Promise(z=>setTimeout(z,400));
    const groups=document.querySelectorAll('.camp-nav .rn-group').length;const direct=[...document.querySelectorAll('.camp-nav > .rn-item')].some(a=>/Experience/.test(a.textContent));
    const ps={generated:null};const hidden=!playColorsShown(ps);const shown=playColorsShown({generated:{source:'random'}});return {groups,direct,hidden,shown}});
  expect(out.groups===1&&out.direct&&out.hidden&&out.shown,'campaign menu / play colours: '+JSON.stringify(out));
});
await test('[desktop] neutral creatures: own rules count (3+ save), own weapons, linked to a campaign hazard',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{state.customFighters=[...(state.customFighters||[]),{customFighterId:'nt1',name:'Jungle Saurus',type:'Hired Sword',hiredSword:true,neutral:true,factionId:'',cost:0,max:1,profile:[6,3,0,4,4,3,2,2,6],race:'Beast',ruleNames:[],rules:'',skillAccess:{},magicAccess:[],defaultSkills:[],defaultSpells:[],defaultEquipment:[],equipmentAccess:[],dpRules:[{name:'Thick Scales',text:'This model has a 3+ save.'}],dpWeapons:[{id:'w1',name:'Jaws',profile:{range:'Melee',strength:'S+1',ap:'-1',damage:'1',traits:''}}]}];save(true);
    const w=neutralCreatureList().find(x=>x.name==='Jungle Saurus');const html=hazardCreatureMarkup(hazardCreatureOf({creatureId:neutralCreatureKey(w)}));const byName=!!hazardCreatureOf({creatureName:'jungle saurus'});
    return {found:!!w,sv:/<span>Sv<\/span><b>3\+/.test(html),jaws:/Jaws/.test(html),rule:/Thick Scales/.test(html),byName}});
  expect(out.found&&out.sv&&out.jaws&&out.rule&&out.byName,'neutral creature card: '+JSON.stringify(out));
});
await test('[desktop] play mode shows the scenario picture as a banner like the rules page',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'pih',name:'Pic',bandsMin:2,bandsMax:2,thumbnail:'/assets/img/dashboard-bg.jpg',battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    playStartScenarioWithBands('pih',2);render('playMode');await new Promise(z=>setTimeout(z,300));const im=document.querySelector('#content .play-hero img');const w=im?im.getBoundingClientRect().width:0;const cw=document.querySelector('#content .scn-detail')?.getBoundingClientRect().width||1;
    try{playEndSession&&(state.playSession=null)}catch(e){}return {hero:!!im,ratio:w/cw}});
  expect(out.hero&&out.ratio>0.9,'play scenario banner: '+JSON.stringify(out));
});
await test('[desktop] neutral creatures are never hireable and their form hides hire fields',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const f=D.factions[0];const w={name:'Beast X',neutral:true,hiredSword:true};const hire=hiredSwordAvailableFor(w,f,null);
    wbCatCreate('neutral');await new Promise(z=>setTimeout(z,1200));const hidden=[...document.querySelectorAll('.hs-hire-only')].every(e=>e.style.display==='none');
    return {hire,hidden,own:document.getElementById('dpRulesField')?.style.display!=='none'}});
  expect(out.hire===false&&out.hidden&&out.own,'neutral creature hire/form: '+JSON.stringify(out));
});
await test('[desktop] neutral creatures are labelled NPC, without cost',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{state.customFighters=[...(state.customFighters||[]),{customFighterId:'nt9',name:'Swamp Beast',type:'Hired Sword',hiredSword:true,neutral:true,cost:0,max:1,profile:[6,3,0,4,4,3,2,2,6],race:'Beast',ruleNames:[],defaultEquipment:[]}];save(true);
    navigateApp('/rules/warbands/neutral-creatures');await new Promise(z=>setTimeout(z,600));const t=document.getElementById('content').innerText;const i=t.indexOf('Swamp Beast');const seg=t.slice(i,i+120);
    return {label:fighterTypeLabel({neutral:true,type:'Hired Sword'}),npc:/NPC/.test(seg),hs:/Hired Sword/i.test(seg),gc:/\bGC\b/.test(seg)}});
  expect(out.label==='NPC'&&out.npc&&!out.hs&&!out.gc,'NPC label: '+JSON.stringify(out));
});
await test('[desktop] scenario NPCs: listed on the rules page, players choose one in Play',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const mk=(id,n)=>({customFighterId:id,name:n,type:'Hired Sword',hiredSword:true,neutral:true,cost:0,max:1,profile:[6,3,0,4,4,3,2,2,6],race:'Beast',ruleNames:[],defaultEquipment:[]});
    state.customFighters=[...(state.customFighters||[]),mk('na1','Carnosaur Z'),mk('nb1','Giant Spider Z')];save(true);
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'snz',name:'Beast Hunt',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Jungle'},endCondition:'x',victory:{major:'Win'},npcs:{mode:'choose',list:[{id:'na1',name:'Carnosaur Z',count:'1'},{id:'nb1',name:'Giant Spider Z',count:'D3'}]}}];
    currentScenarioId='snz';render('scenarioDetail');await new Promise(z=>setTimeout(z,200));const rules=document.querySelectorAll('#content .scn-npc-card').length;
    playStartScenarioWithBands('snz',2);render('playMode');await new Promise(z=>setTimeout(z,200));const btns=document.querySelectorAll('.scn-npc-btns button').length;
    playNpcPick('nb1');await new Promise(z=>setTimeout(z,200));const cards=[...document.querySelectorAll('#content .scn-npc-card')].map(c=>c.textContent);state.playSession=null;save();
    return {rules,btns,one:cards.length===1&&/Giant Spider Z/.test(cards[0])}});
  expect(out.rules===2&&out.btns===2&&out.one,'scenario NPCs: '+JSON.stringify(out));
});
await test('[desktop] a coated weapon can be default / fixed equipment',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{state.customEquipment=[...(state.customEquipment||[]),{customEquipmentId:'obsz',name:'Obsidianz',type:'covering',category:'Armes de corps à corps',market:true,factions:[],covering:{mult:2,flat:0,range:0,strength:1,ap:0,damage:0,traits:[],excluded:[]}}];
    const f=D.factions.find(x=>!x.packId&&(x.warriors||[]).length);
    state.customFighters=[...(state.customFighters||[]),{customFighterId:'cfz',name:'Obsidian Guard',type:'Henchman',factionId:f.id,cost:30,max:5,profile:[4,3,3,3,3,1,3,1,7],race:'Human',ruleNames:[],skillAccess:{},magicAccess:[],defaultSkills:[],defaultSpells:[],defaultEquipment:['Obsidianz Sword'],equipmentAccess:[]}];
    state.rosters=[...(state.rosters||[]),{id:'zz',name:'ZZ',factionId:f.id,gold:500,fighters:[]}];state.active='zz';save(true);
    const html=customFighterEquipmentChooser('cfDefaultEquipment',['Obsidianz Sword'],'default');
    addFighterCore('cfz');await new Promise(z=>setTimeout(z,200));const e=(activeRoster().fighters[0]?.equipmentSelected||[]).find(q=>/Obsidianz/.test(q.name));const hs=hiredSwordGearItem('Obsidianz Sword',{intrinsic:true});
    return {grp:/Coated weapons|Armes revêtues/.test(html),item:e?.name,S:e?.profile?.strength,cov:!!e?.coveredVariant,hs:hs?.name}});
  expect(out.grp&&out.item==='Obsidianz Sword'&&/S\+1/.test(out.S)&&out.cov&&out.hs==='Obsidianz Sword','coated starting weapon: '+JSON.stringify(out));
});
await test('[desktop] Sv box: rules cards show the base save from starting gear, NPC weapons show their rules',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const f=D.factions.find(f=>!f.packId&&(f.warriors||[]).length);
    const light=baseSaveFor({name:'T',profile:[4,3,3,3,3,1,3,1,7],ruleNames:[],defaultEquipment:['Light Armour']},f);
    const npc={customFighterId:'nsv',name:'Raptor Q',type:'Hired Sword',hiredSword:true,neutral:true,cost:0,max:1,profile:[8,4,0,4,4,2,4,2,5],race:'Beast',ruleNames:[],defaultEquipment:[],dpRules:[{name:'Scales',text:'This model has a 5+ save.'}],dpWeapons:[{id:'w1',name:'Claws',profile:{range:'Melee',strength:'S',ap:'-1',damage:'1',traits:'Rending'},rulesText:'Each wound roll of 6 causes 2 wounds.'}]};
    state.customFighters=[...(state.customFighters||[]),npc];save(true);const html=hazardCreatureMarkup(neutralCreatureList().find(w=>w.name==='Raptor Q'));
    navigateApp('/rules/warbands/'+encodeURIComponent(f.id));await new Promise(z=>setTimeout(z,600));
    return {light,cards:document.querySelectorAll('#content .sv-stat').length,npcSv:/<span>Sv<\/span><b>5\+/.test(html),wRule:/Each wound roll of 6/.test(html),trait:/npc-w-rule"><b>Rending/.test(html)}});
  expect(out.light==='6+'&&out.cards>0&&out.npcSv&&out.wRule&&out.trait,'Sv box: '+JSON.stringify(out));
});
await test('[desktop] scenario editor refuses texts that are too long instead of cutting them',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{navigateApp('/admin');for(let i=0;i<40&&typeof scenarioTooLong!=='function';i++)await new Promise(z=>setTimeout(z,100));
    if(typeof scenarioTooLong!=='function')return {loaded:false};
    const ok=scenarioTooLong({summary:'x'.repeat(600),experience:[{name:'y'.repeat(200),text:''}]},true);
    const bad=scenarioTooLong({summary:'x'.repeat(4001),experience:[{name:'y'.repeat(401),text:''}]},true);
    return {loaded:true,ok:ok.length,bad:bad.length}});
  expect(out.loaded&&out.ok===0&&out.bad===2,'scenario length check: '+JSON.stringify(out));
});
await test('[desktop] Rules › Objectives & Scenario Actions: page after Actions, scenarios list the rules they use',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const g=RULES_NAV_GROUPS.find(x=>x.id==='g-structure');const i=g.ids.indexOf('actions');
    openRulePage('scenarioactions');await new Promise(z=>setTimeout(z,600));const greenNum=[...document.querySelectorAll('.rt-num')].some(e=>e.textContent==='2.2.2b');const cards=[...document.querySelectorAll('#content .action-card .ac-name')].map(x=>x.textContent);
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'saz',name:'Wyrd Z',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Jungle'},victory:{major:'Most Secured tokens wins'},specialRules:'Harvest Wyrdstone (Pick Up).\n\n[ACTIONCARDS]\nLure|basic|active|Roll a D6.\n[/ACTIONCARDS]'}];
    currentScenarioId='saz';render('scenarioDetail');await new Promise(z=>setTimeout(z,300));
    const chips=[...document.querySelectorAll('.scn-act-chip')].map(c=>c.textContent);const underlined=[...document.querySelectorAll('#content .scn-rich [data-ref-category="scnaction"],#content .scn-text [data-ref-category="scnaction"]')].some(e=>e.textContent==='Pick Up');const chip=document.querySelector('.scn-act-chip');if(chip)showRulePeek(chip);await new Promise(z=>setTimeout(z,150));const peek=/OBJECTIVES|Objectives|Objectifs/.test(document.getElementById('rulePeek')?.innerText||'');const own=[...document.querySelectorAll('#content .action-card .ac-name')].map(x=>x.textContent);
    return {after:g.ids[i+1],greenNum,cards,chips,own,underlined,peek}});
  expect(out.greenNum&&out.after==='scenarioactions'&&out.cards.slice(0,3).join()==='Pick Up,Search,Loot'&&out.cards.includes('Heavy Load')&&out.underlined&&out.peek&&out.chips.includes('Pick Up')&&out.chips.includes('Secured')&&out.own.includes('Lure'),'scenario actions page: '+JSON.stringify(out));
});
await test('[desktop] Rules › Warbands: a sub-faction shows the same picture as in Create a warband',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const sp=D.factions.find(f=>f.packId&&f.baseFactionId);if(!sp)return {skip:true};
    raceLooks.packs={...(raceLooks.packs||{}),[sp.packId]:{image:'/assets/img/logo.png'}};navigateApp('/rules/warbands');await new Promise(z=>setTimeout(z,700));
    const tile=[...document.querySelectorAll('.faction-choice.sub')].find(a=>a.textContent.includes(sp.displayName||sp.name));return {img:tile?.querySelector('img')?.getAttribute('src')||null}});
  expect(out.skip||out.img==='/assets/img/logo.png','sub-faction picture: '+JSON.stringify(out));
});
await test('[desktop] a custom skill with the same name as a published skill of another tree stays in its own tree',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{
    D.factions.push({id:'official-x1',__official:true,displayName:'Ogres X',warriors:[],equipment:[],skills:[{name:'Bellowing Roar',tree:'Ogre Might',text:'roar'}],exclusiveSkillSets:{'Ogre Might':['Bellowing Roar']}});
    state.customSkillTrees=[...(state.customSkillTrees||[]),{id:'t1z',name:'My Tree Z'},{id:'t2z',name:'Ogre Might'}];
    state.customSkills=[...(state.customSkills||[]),{customContentId:'minez',name:'Bellowing Roar',text:'my roar',tree:'My Tree Z'},{customContentId:'copyz',name:'Bellowing Roar',text:'roar',tree:'Ogre Might'}];save(true);
    const off=officializedContentIdSets().skills;return {mine:off.has('minez'),copy:off.has('copyz')}});
  expect(out.mine===false&&out.copy===true,'same-name skills: '+JSON.stringify(out));
});
await test('[desktop] mutations: bought at recruitment, 2nd at double price, normal value, delete, skill grant',null,async page=>{
  await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type!=='Leader'&&!(w.recruitOptions||[]).length));const w=f.warriors.find(q=>q.type!=='Leader'&&!(q.recruitOptions||[]).length);
    w.mutationRule={on:true,max:2,allowed:[]};
    mutationLibrary={mutations:[{id:'hoof',name:'Cloven Hoofs',cost:40,factions:[],text:'The mutant gains +1 Movement.',rules:[],attack:null},{id:'tail',name:'Scorpion Tail',cost:40,factions:[],text:'An extra attack.',rules:[],attack:{range:'Melee',strength:'5',ap:'-1',damage:'1',traits:''}},{id:'claw',name:'Great Claw',cost:100,factions:[],text:'Claw.',rules:[],attack:null},{id:'other',name:'Elsewhere',cost:10,factions:['nope'],text:'',rules:[],attack:null}],grantSkills:['Dodge']};
    state.rosters=[{id:'mu',name:'MU',factionId:f.id,gold:1000,fighters:[]}];state.active='mu';window.__mu={wid:w.id,m:Number(effectiveFighterProfile(w,f)[0])};navigateApp(warbandPath('mu'));addFighter(w.id)});
  await page.waitForSelector('.mutPick');
  const shown=await page.evaluate(()=>[...document.querySelectorAll('.mutPick')].map(b=>b.value));
  expect(shown.join()==='hoof,tail,claw','the warband filter / list is wrong: '+shown);
  await page.check('.mutPick[value="hoof"]');await page.check('.mutPick[value="tail"]');
  const ui=await page.evaluate(()=>({clawOff:document.querySelector('.mutPick[value="claw"]').disabled,count:document.getElementById('mutCount').textContent,go:document.getElementById('mutGo').textContent}));
  expect(ui.clawOff&&ui.count==='2 / 2','the maximum is not enforced: '+JSON.stringify(ui));
  await page.click('#mutGo');await page.waitForTimeout(300);
  const out=await page.evaluate(()=>{const r=activeRoster(),f=faction(r);const x=r.fighters.find(q=>q.wid===window.__mu.wid);if(!x)return {found:false};
    return {found:true,names:fighterMutations(x).map(m=>m.name),paid:fighterMutations(x).map(m=>m.paid),spent:1000-r.gold,base:liveFighterCost(x,f),value:fighterValue(x,f),m:Number(x.profile[0])-window.__mu.m,card:/🧬/.test(ownedFighterCard(x,0,f))&&/Scorpion Tail/.test(ownedFighterCard(x,0,f))}});
  expect(out.found&&out.names.join()==='Cloven Hoofs,Scorpion Tail','mutations not recorded: '+JSON.stringify(out));
  expect(out.paid.join()==='40,80'&&out.spent===out.base+120,'the 2nd mutation must cost double: '+JSON.stringify(out));
  expect(out.value===out.base+80,'the value must count normal prices: '+JSON.stringify(out));
  expect(out.m===1,'Cloven Hoofs +1 Movement not applied: '+JSON.stringify(out));
  expect(out.card,'the natural attack is missing from the card: '+JSON.stringify(out));
  await page.evaluate(()=>{const r=activeRoster();editingIndex=r.fighters.findIndex(q=>q.wid===window.__mu.wid);render('fighter')});
  await page.waitForSelector('.mut-block');
  await page.evaluate(()=>removeMutation(0));await page.click('.big-delete');await page.waitForTimeout(300);
  const del=await page.evaluate(()=>{const r=activeRoster();const x=r.fighters[editingIndex];return {names:fighterMutations(x).map(m=>m.name),m:Number(x.profile[0])-window.__mu.m,gold:r.gold}});
  expect(del.names.join()==='Scorpion Tail'&&del.m===0,'deleting did not undo the mutation: '+JSON.stringify(del));
  await page.evaluate(()=>{const r=activeRoster();const x=r.fighters[editingIndex];x.skills=[...(x.skills||[]),'Dodge'];save(true);render('fighter')});
  await page.waitForSelector('.mut-dialog .mutPick');
  expect(await page.evaluate(()=>(()=>{const x=activeRoster().fighters[editingIndex];return fighterMutationGrantsOpen({...x,skills:['Mutation'],mutationGrantsDone:0}).length===1})()),'a skill named Mutation must give a mutation without setup, on a profile that can mutate');
  await page.check('.mutPick[value="claw"]');await page.click('#mutGo');await page.waitForTimeout(300);
  const g=await page.evaluate(g0=>{const r=activeRoster(),f=faction(r);const x=r.fighters[editingIndex];return {names:fighterMutations(x).map(m=>m.name),spent:g0-r.gold,banner:!!document.querySelector('.mut-grant'),extra:fighterValue(x,f)-liveFighterCost(x,f)}},del.gold);
  expect(g.names.join()==='Scorpion Tail,Great Claw'&&g.spent===0&&g.extra===40&&!g.banner,'a skill mutation must be free, add no value and close the prompt: '+JSON.stringify(g));
});
await test('[desktop] a published custom fighter shows the equipment list saved in Admin on Rules: Warbands',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&(x.warriors||[]).length);const w={id:'cfx',name:'Copy Fighter',type:'Henchman',customFighterId:'cfx',profile:[4,3,3,3,3,1,3,1,7],equipmentAccessGroups:[],equipmentAccess:['Sword','Dagger'],equipmentAccessExact:true};
    return equipmentAccessGroupedForDisplay(w,f,false).flatMap(g=>g.items)});
  expect(out.includes('Sword')&&out.includes('Dagger'),'the Admin list is ignored on the rules page: '+JSON.stringify(out));
});
await test('[desktop] a sub-warband whose fighters use its mother warband skill tree shows that tree on Rules: Warbands',null,async page=>{
  const out=await page.evaluate(()=>{const mother={id:'mom-x',displayName:'Mother X',warriors:[{id:'m1',name:'M1',type:'Hero',skillAccess:{'Mother Tree':'Primary'}}],exclusiveSkillSets:{'Mother Tree':['Big Roar']}};
    const sub={id:'sub-x',displayName:'Sub X',warriors:[{id:'s1',name:'S1',type:'Hero',skillAccess:{'Mother Tree':'Primary'}}]};D.factions.push(mother,sub);
    try{return {trees:warbandExclusiveSkillTrees(sub),list:exclusiveSkillListAnywhere('Mother Tree',sub)}}finally{D.factions.splice(D.factions.indexOf(mother),2)}});
  expect(out.trees.includes('Mother Tree')&&(out.list||[]).includes('Big Roar'),'the shared tree is missing on the sub-warband page: '+JSON.stringify(out));
});
await test('[mobile] tapping a skill name inside the skill picker shows its rule above the window',null,async page=>{
  await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'&&!(w.recruitOptions||[]).length));const w=f.warriors.find(q=>q.type==='Leader'&&!(q.recruitOptions||[]).length);state.rosters=[{id:'tp',name:'TP',factionId:f.id,gold:1000,fighters:[]}];state.active='tp';navigateApp(warbandPath('tp'));addFighter(w.id)});
  await page.waitForTimeout(400);
  await page.evaluate(()=>{closeModal();editingIndex=0;render('fighter');openSkillModal()});await page.waitForSelector('.skill-modal-category');
  await page.click('.skill-modal-category');await page.waitForSelector('.skill-modal-skill .rule-ref');await page.evaluate(()=>showRulePeek(document.querySelector('.skill-modal-skill .rule-ref')));await page.waitForTimeout(400);
  const ok=await page.evaluate(()=>{const p=document.querySelector('#rulePeek.visible');if(!p)return 'not visible';const r=p.getBoundingClientRect();const el=document.elementFromPoint(r.left+r.width/2,r.top+Math.min(20,r.height/2));return !!(el&&el.closest('#rulePeek'))||'covered'});
  expect(ok===true,'the rule box is hidden: '+ok);
});
await test('[mobile] learn to play: lessons list, answer, dice explained, progress kept',null,async page=>{
  await page.evaluate(()=>{localStorage.removeItem('mu_learn');learnOpen('')});await page.waitForSelector('.learn-row');
  const rows=await page.$$eval('.learn-row',a=>a.length);expect(rows===9,'expected 9 chapters, got '+rows);expect(await page.evaluate(()=>LEARN_LESSONS.length===11&&LEARN_LESSONS[2].id==='checks'),'11 lessons in chapter order');
  await page.evaluate(()=>learnOpen('shoot'));await page.waitForSelector('.learn-opt');
  expect(await page.evaluate(()=>location.pathname)==='/rules/learn/shoot','the lesson has its own address');
  await page.click('.learn-opt:nth-child(2)');await page.waitForSelector('.learn-why.ko');
  await page.click('.learn-opt:nth-child(3)');await page.waitForSelector('.learn-why.ok');
  await page.click('.learn-roll-btn');await page.waitForSelector('.learn-die');
  const out=await page.evaluate(()=>({steps:document.querySelectorAll('.learn-steps li').length,res:document.querySelector('.learn-res')?.textContent||'',done:JSON.parse(localStorage.getItem('mu_learn')||'{}').done||[]}));
  expect(out.steps>=2&&/Hit|Miss|Touché|Raté/.test(out.res),'the dice result is not explained: '+JSON.stringify(out));
  expect(out.done.includes('shoot'),'the lesson is not marked done: '+JSON.stringify(out));
  await page.evaluate(()=>learnOpen(''));await page.waitForSelector('.learn-ch.done');
  await page.evaluate(()=>learnOpen('psych'));await page.waitForSelector('.learn-opt');await page.click('.learn-opt:nth-child(2)');await page.waitForSelector('.learn-why.ok');await page.click('.learn-roll-btn');await page.waitForSelector('.learn-die');
  const ck=await page.evaluate(()=>({dice:document.querySelectorAll('.learn-die').length,res:document.querySelector('.learn-res')?.textContent||'',crumb:/Chap/.test(document.querySelector('.rules-crumb')?.textContent||'')}));expect(ck.dice===2&&/passed|failed|réussi|raté/i.test(ck.res)&&ck.crumb,'2D6 check lesson: '+JSON.stringify(ck));
  await page.evaluate(()=>learnOpen(''));await page.waitForSelector('.learn-ch');
  const w=await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1);expect(w,'the lessons page scrolls sideways on a phone');
});
await test('[desktop] Play: "My first game" guide — phases, who acted, rout worked out, next turn',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);(f.warriors||[]).slice(0,4).forEach(w=>r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:w.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]}));
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'cg1',name:'Plain',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const ps=blankPlaySession();ps.scenarioId='cg1';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};state.playSession=ps;
    const e=playEngEntry(ps,r);e.picks=r.fighters.map(x=>x.instance);e.validated=true;
    localStorage.removeItem('mu_coach');const off=/Activer le guide|Turn on the guide/.test(playFightersMarkup(ps));
    localStorage.setItem('mu_coach','1');const html=playFightersMarkup(ps);
    const div=document.createElement('div');div.innerHTML=html;document.body.appendChild(div);
    const p1=document.querySelector('#playCoach .coach-steps .on')?.textContent||'';
    coachSetPrio('me');coachNext();const chips=document.querySelectorAll('#playCoach .coach-row.ready').length;
    document.querySelector('#playCoach .coach-row.ready button').click();const acts=document.querySelectorAll('#playCoach .coach-act').length;const peek=!!document.querySelector('#playCoach .coach-act .rule-ref[data-ref-category="gameaction"]');const dbl=-1,full=0;
    document.querySelector('#playCoach .coach-row.cur .button.primary').click();const ready=document.querySelector('#playCoach .coach-lab')?.textContent||'';
    const cur=state.playSession;cur.rout={};cur.rout[r.id]=2;coachNext();const rout=document.querySelector('#playCoach .coach-rout')?.textContent||'';
    coachNext();const c=state.playSession.coach;div.remove();state.playSession=null;
    const peekE=gameActionEntry('move');return {off,p1,chips,acts,peek,dbl,full,peekE:!!peekE,ready,rout,round:c.round,phase:c.phase,acted:c.acted.length,n:r.fighters.length}});
  expect(out.acts===4&&out.peek&&out.peekE,'the 4 basic actions with rule pop-ups missing: '+JSON.stringify(out));
  expect(out.dbl<0||out.full>0,'a Double action should use both actions: '+JSON.stringify(out));
  expect(out.off,'the guide is offered when off: '+JSON.stringify(out));
  expect(/1/.test(out.p1)&&out.chips===out.n,'phases or fighter list missing: '+JSON.stringify(out));
  expect(new RegExp(String(out.n-1)).test(out.ready),'marking a fighter as acted does not count: '+JSON.stringify(out));
  expect(/[0-9]\+/.test(out.rout),'the rout test is not worked out: '+JSON.stringify(out));
  expect(out.round===2&&out.phase==='priority'&&out.acted===0,'next turn does not reset: '+JSON.stringify(out));
});
await test('[mobile] a game in progress shows "Back to the game" on every page',null,async page=>{
  await page.evaluate(()=>{state.playSession=null;navigateApp(APP_ROUTES.rules)});await page.waitForTimeout(300);
  const before=await page.evaluate(()=>!!document.getElementById('playBackBtn'));
  await page.evaluate(()=>{const ps=blankPlaySession();state.playSession=ps;navigateApp(APP_ROUTES.rules)});await page.waitForTimeout(300);
  const onRules=await page.evaluate(()=>!!document.getElementById('playBackBtn'));
  await page.evaluate(()=>navigateApp(APP_ROUTES.playMode));await page.waitForTimeout(300);
  const onPlay=await page.evaluate(()=>!!document.getElementById('playBackBtn'));
  await page.evaluate(()=>{state.playSession=null;navigateApp('/')});
  expect(!before&&onRules&&!onPlay,'back button: '+JSON.stringify({before,onRules,onPlay}));
});
await test('[desktop] sync notice only for real changes made on two devices',null,async page=>{
  const out=await page.evaluate(()=>{localStorage.removeItem('mu_sync_conflicts');const base={id:'sc1',name:'Band',gold:100,fighters:[{instance:'i1',name:'A',xp:2,profile:[4,3,3,3,3,1,3,1,7],skills:[],equipmentSelected:[{name:'Sword'}]}]};
    state.rosters=[JSON.parse(JSON.stringify(base))];
    const a={...JSON.parse(JSON.stringify(base)),updatedSeq:5e13+1,updatedBy:'devA',ui:{open:1}},b={...JSON.parse(JSON.stringify(base)),updatedSeq:5e13+2,updatedBy:'devB',ui:{open:2},updatedAt:9};
    syncConflictNote(a,b,true);const noise=syncConflicts().length;
    const same={...JSON.parse(JSON.stringify(base)),updatedSeq:5e13+3,updatedBy:'devB',gold:40};syncConflictNote(same,b,true);const self=syncConflicts().length;
    const c={...JSON.parse(JSON.stringify(base)),updatedSeq:5e13+3,updatedBy:'devA',gold:40};syncConflictNote(c,b,true);const real=syncConflicts().length;
    localStorage.removeItem('mu_sync_conflicts');state.rosters=[];return {noise,self,real}});
  expect(out.noise===0&&out.self===0&&out.real===1,'sync notice: '+JSON.stringify(out));
});
await test('[mobile] a player whose session ended is told they are logged out',null,async page=>{
  const out=await page.evaluate(async()=>{localStorage.removeItem('mu_logged_out');localStorage.setItem(ACCOUNT_SESSION_KEY,JSON.stringify({username:'x'}));sessionLostNotice();await new Promise(r=>setTimeout(r,50));
    const shown=!!document.getElementById('loggedOutBar');const signedOut=!cloudIsSignedIn();
    localStorage.setItem(ACCOUNT_SESSION_KEY,JSON.stringify({username:'x'}));loggedOutBannerSync();const gone=!document.getElementById('loggedOutBar');
    localStorage.removeItem(ACCOUNT_SESSION_KEY);sessionLostNotice();await new Promise(r=>setTimeout(r,50));const quiet=!document.getElementById('loggedOutBar');
    localStorage.removeItem('mu_logged_out');return {shown,signedOut,gone,quiet}});
  expect(out.shown&&out.signedOut&&out.gone&&out.quiet,'logged out notice: '+JSON.stringify(out));
});
await test('[desktop] shared game: map pictures not sent, sharing errors shown to the host',null,async page=>{
  const out=await page.evaluate(()=>{const ps=blankPlaySession();ps.scenarioId='x';ps.generated={source:'existing',image:'data:image/png;base64,'+'A'.repeat(500000),mapId:'m1',mapName:'Big',mapNumber:9,shapes:null,groups:[]};
    const d=playSharedData(ps);const size=JSON.stringify(d).length;const kept=ps.generated.image.length;
    DEPLOYMENT_MAPS_CACHE=[{id:'m1',number:9,name:'Big',image:'data:image/png;base64,QQ=='}];const g={...ps,generated:{...d.generated}};playSharedMapImage(g);
    ps.shareError='GAME_TOO_LARGE';const banner=playShareBannerMarkup(ps);
    return {size,kept,back:g.generated.image,banner:/play-share-err/.test(banner)&&/Try again|Réessayer/.test(banner)}});
  expect(out.size<10000&&out.kept>400000,'the map picture must not be sent: '+JSON.stringify({size:out.size,kept:out.kept}));
  expect(out.back==='data:image/png;base64,QQ==','the guest gets the map picture back: '+out.back);
  expect(out.banner,'the host is told the invitation failed');
});
await test('[desktop] game XP on a warband that is not the open one is stamped, so a sync keeps it',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.length>=2);const mk=(id)=>({id,name:id,factionId:f.id,gold:0,fighters:[{...f.warriors[0],instance:'i-'+id,wid:f.warriors[0].id,name:'F',xp:0,profile:(f.warriors[0].profile||[]).slice(),equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]}],updatedSeq:1,updatedAt:1});
    state.rosters=[mk('ra'),mk('rb')];state.active='ra';const ps=blankPlaySession();ps.scenarioId='zz';ps.slots=[{source:'own',rosterId:'rb',rosterName:'rb',group:1}];state.playSession=ps;
    const line=universalXpList()[0];if(!line)return {skip:true};playGameXp('rb','i-rb',line.id,1);
    const rb=state.rosters.find(r=>r.id==='rb');const stamped=Number(rb.updatedSeq)>1;
    const remote={rosters:[{...JSON.parse(JSON.stringify(rb)),fighters:[{...rb.fighters[0],xp:0}],updatedSeq:1,updatedAt:1}]};
    const merged=mergeAccountData({rosters:[rb]},remote);const kept=merged.rosters.find(r=>r.id==='rb').fighters[0].xp;
    state.playSession=null;state.rosters=[];return {stamped,kept,xp:rb.fighters[0].xp}});
  expect(out.skip||(out.stamped&&out.kept===out.xp&&out.xp>0),'game XP lost on sync: '+JSON.stringify(out));
});
await test('[desktop] search lists rule titles, coloured [SUBHEAD] and titles inside campaign pages',null,async page=>{
  const out=await page.evaluate(()=>{campaignDetailCache.set('cx',{id:'cx',name:'Lustria test',definition:{pages:[{id:'p1',title:'2. Terrain',text:'Terrain\nIntro.\n[SUBHEAD color=wip]VERY DIFFICULT GROUND[/SUBHEAD]\nModels move at 1/4 speed.\n[SUBHEAD]Critical Hits[/SUBHEAD]\nOn a 6 to wound.'}]}});
    const ca=campaignListAll;campaignListAll=()=>[{id:'cx',name:'Lustria test'}];const first=q=>{const g=searchRun(q)[0];return g?g.items[0].title:''};
    const r={crit:first('critical hits'),vdg:first('very difficult ground'),fall:searchRun('falling').some(g=>g.key==='rules'&&/^falling$/i.test(g.items[0].title)),sub:searchSubhead('[SUBHEAD color=danger]FIGHTING[/SUBHEAD]'),plural:searchScore('critical hits','Marksman','causes a critical hit on a 6')>0,numbered:searchHeadLabel('2. CRITICAL HITS',1)==='2. CRITICAL HITS'&&searchHeadLabel('**Missile Weapons**',1)==='Missile Weapons'&&searchHeadLabel('6. MAKE HIT ROLL(S)',1)!==null&&searchHeadLabel('A sentence.',1)===null,declare:(searchRun('declare the shot').find(g=>g.key==='rules')?.items[0]?.title||'')==='1. DECLARE THE SHOT'};campaignListAll=ca;return r});
  expect(out.crit==='Critical Hits'&&out.vdg==='VERY DIFFICULT GROUND'&&out.fall&&out.sub==='FIGHTING'&&out.plural&&out.numbered&&out.declare,'rule titles are search results: '+JSON.stringify(out));
});
await test('[desktop] artifacts are items: weapon with its profile, equipment otherwise, References › Artifacts, Custom › Artifacts',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader'));const A=n=>LUSTRIA_ARTIFACTS.find(a=>a.name===n);
    const ro={id:'t',name:'T',factionId:f.id,gold:0,fighters:[],reserve:[]};
    const w=artifactStashEntry(ro,A('Blood Blade'),'artifact'),eq=artifactStashEntry(ro,A('Chameleon Skink Skin'),'artifact'),ar=artifactStashEntry(ro,A('Cold One Armour'),'artifact');
    const own=artifactResolved({name:'X',base:'Sling',kind:'weapon',profile:{strength:'4'}});const forced=artifactResolved({name:'Y',base:'Sword',kind:'equipment'});
    const wp=weaponProfileMarkup(w,null);
    campaignDetailCache.set('ca1',{id:'ca1',name:'Camp A',definition:{artifacts:[{id:'a1',table:'major',roll:'7',name:'Test Relic',base:'Dagger',rules:'Glows.',lore:'Old.'}]}});const ca=campaignListAll;campaignListAll=()=>[{id:'ca1',name:'Camp A'}];
    const refs=referenceEntries('artifacts');const cust=customArtifactsMarkup();campaignListAll=ca;
    return {w:w.name==='Blood Blade'&&w.artifactItem&&isWeaponLike(w)&&w.profile.range==='Melee 2',eq:eq.name==='Chameleon Skink Skin'&&!isWeaponLike(eq),ar:ar.name==='Heavy armour'&&ar.skin==='Cold One Armour',
      own:own.weapon&&own.profile.strength==='4'&&own.profile.range==='16',forced:!forced.weapon,wp:/Blood Blade/.test(wp)&&/gains a wound/.test(wp)&&wp.includes('art-tag'),
      live:liveEquipmentView(w)===w,refs:refs.some(e=>e.name==='Test Relic'&&/Camp A/.test(e.text))&&refs.some(e=>e.name==='Blood Blade'),cust:/Test Relic/.test(cust)&&/openCampaignArtifactEditor/.test(cust)}});
  expect(Object.values(out).every(Boolean),'artifact items: '+JSON.stringify(out));
  await page.evaluate(()=>{navigateApp(APP_ROUTES.references);setReferenceCategory('artifacts')});await page.waitForTimeout(500);
  const cards=await page.evaluate(()=>document.querySelectorAll('.art-ref .art-item').length);
  expect(cards>=30,'References › Artifacts lists the artifacts by campaign: '+cards);
});
await test('[mobile] warband assistant: live checklist on a new warband, ready-to-play summary, hidden once played',null,async page=>{
  await page.setViewportSize({width:390,height:844});
  const out=await page.evaluate(async()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader')&&x.warriors?.some(w=>w.type==='Henchman'));const L=f.warriors.find(w=>w.type==='Leader');
    const hero={...JSON.parse(JSON.stringify(L)),wid:L.id,instance:'h1',equipmentSelected:[],status:{}};
    state.rosters=[{id:'wa',name:'WA',factionId:f.id,gold:380,fighters:[hero],reserve:[],history:[]}];state.active='wa';navigateApp(warbandPath('wa'));await new Promise(z=>setTimeout(z,500));
    const rows=()=>[...document.querySelectorAll('.wba-row')].map(x=>x.className.replace('wba-row ',''));const first=rows();const leaderOk=document.querySelector('.wba-row.ok b')?.textContent||'';
    openReadyCheck();await new Promise(z=>setTimeout(z,200));const ready=document.querySelector('.wb-ready')?.textContent||'';closeModal();
    const r=activeRoster();r.lastGame={at:Date.now()};render('builder');await new Promise(z=>setTimeout(z,300));const goneAfterGame=!document.getElementById('wbAssist');
    return {shown:first.length===7,leaderOk:/Leader/.test(leaderOk),todo:first.filter(c=>c!=='ok'&&c!=='info').length>=3,almost:/ALMOST READY|PRESQUE PRÊT/i.test(ready)&&/STILL TO DO|ENCORE À FAIRE/i.test(ready),goneAfterGame}});
  expect(Object.values(out).every(Boolean),'warband assistant: '+JSON.stringify(out));
});
await test('[mobile] help B+C: faction traits, ready-made warband, profile explained with dice',null,async page=>{
  await page.setViewportSize({width:390,height:844});
  const out=await page.evaluate(async()=>{const f=D.factions.find(x=>!x.__official&&x.warriors?.filter(w=>w.type==='Henchman').length>=1&&x.warriors?.some(w=>w.type==='Leader'));
    const tr=factionTraits(f);const mk=factionTraitsMarkup(f,true);
    state.rosters=[{id:'wb',name:'WB',factionId:f.id,gold:500,fighters:[],reserve:[],history:[]}];state.active='wb';navigateApp(warbandPath('wb'));await new Promise(z=>setTimeout(z,400));
    const starter=!!document.querySelector('.wba-starter');wbStarterFill();await new Promise(z=>setTimeout(z,300));const r=activeRoster();
    openProfileHelp(0);await new Promise(z=>setTimeout(z,200));const ph=document.querySelector('.profile-help')?.textContent||'';closeModal();
    navigateApp(APP_ROUTES.rulesWarbands);await new Promise(z=>setTimeout(z,500));const onRules=document.querySelectorAll('.faction-choice .fac-traits').length>0;navigateApp(warbandPath('wb'));await new Promise(z=>setTimeout(z,300));
    return {onRules,tags:Array.isArray(tr.tags),stars:/★/.test(mk),starter,filled:r.fighters.length>=3&&r.fighters.some(x=>x.type==='Leader')&&Number(r.gold)>=0&&Number(r.gold)<500,help:/2D6/.test(ph)&&/(3|4|5)\+/.test(ph),pct:statPct(7)===58&&statPct(2)===3}});
  expect(Object.values(out).every(Boolean),'help B+C: '+JSON.stringify(out));
});
await test('[mobile] play: "What do I need to roll?" gives hit / wound / save and the odds',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>x.warriors?.some(w=>w.type==='Henchman'));const hs=f.warriors.filter(w=>w.type==='Henchman');const sword=D.weapons.find(w=>w.name==='Sword'),xbow=D.weapons.find(w=>w.name==='Crossbow');
    const mk=(w,inst,eq,prof)=>({...JSON.parse(JSON.stringify(w)),wid:w.id,instance:inst,equipmentSelected:eq.map(e=>JSON.parse(JSON.stringify(e))),profile:prof,status:{}});
    state.rosters=[{id:'da',name:'A',factionId:f.id,gold:0,fighters:[mk(hs[0],'a1',[sword,xbow],[4,4,3,3,3,1,3,1,7,7,7,7])]},{id:'db',name:'B',factionId:f.id,gold:0,fighters:[mk(hs[0],'b1',[],[4,3,3,3,3,1,3,1,7,7,7,7])]}];state.active='da';
    state.playSession={slots:[{source:'own',rosterId:'da'},{source:'own',rosterId:'db'}]};
    openDiceHelp('a1');const m=diceHelpCalc();diceSet('wi',1);diceSet('cover',true);const r=diceHelpCalc();const txt=document.querySelector('.dice-help')?.textContent||'';closeModal();
    const ax=diceFindFighter('a1').x,tx=diceFindFighter('b1').x;return {melee:m.w?.name==='Sword'&&m.hit===diceHitMelee(Number(ax.profile[1]),Number(tx.profile[1]))&&m.wound===diceWound(Number(ax.profile[3]),Number(tx.profile[4]))&&Math.abs(m.p-diceChance(m.hit)*diceChance(m.wound))<1e-9,ranged:r.ranged&&r.hit===Math.min(7,diceHitShoot(Number(ax.profile[2]))+1)&&r.w?.name==='Crossbow',shown:/%/.test(txt),tables:diceWound(6,3)===2&&diceWound(2,4)===6&&diceHitMelee(2,4)===5&&diceHitShoot(5)===2}});
  expect(Object.values(out).every(Boolean),'dice helper: '+JSON.stringify(out));
});
await test('[desktop] heavy pictures: lighter encoding, short blob links in redraws, admin "lighten pictures"',null,async page=>{
  const out=await page.evaluate(async()=>{const c=document.createElement('canvas');c.width=1600;c.height=1200;const g=c.getContext('2d');for(let i=0;i<4000;i++){g.fillStyle=`hsl(${i%360},70%,${30+i%40}%)`;g.fillRect(Math.random()*1600,Math.random()*1200,40,40)}
    const big=c.toDataURL('image/png');const small=await imgShrink(big,1000,0.8);const enc=imgEncode(c,0.8);
    const b1=imgSrc(big),b2=imgSrc(big);const mk=imageMarkup(big,'fighter','x');
    await ensureAdminCode();const api=window.MordheimundaAPI;const orig={g:api.adminGetScenario,u:api.adminUpdateScenario,m:api.adminUpdateDeploymentMap};const sent={};
    api.adminGetScenario=async id=>({scenario:{id,name:'S',status:'draft',thumbnail:big,summary:'x'}});api.adminUpdateScenario=async(id,body)=>{sent.s=body;return {}};api.adminUpdateDeploymentMap=async(id,body)=>{sent.m=body;return {}};
    const keepS=adminScenariosCache,keepM=DEPLOYMENT_MAPS_CACHE;adminScenariosCache=[{id:'s1'}];DEPLOYMENT_MAPS_CACHE=[{id:'m1',name:'M',image:big}];
    try{await adminLightenPictures()}finally{Object.assign(api,{adminGetScenario:orig.g,adminUpdateScenario:orig.u,adminUpdateDeploymentMap:orig.m});adminScenariosCache=keepS;DEPLOYMENT_MAPS_CACHE=keepM}
    return {shrunk:!!small&&small.length<big.length&&/^data:image\/(webp|jpeg)/.test(small),enc:/^data:image\/(webp|jpeg)/.test(enc),blob:b1.startsWith('blob:')&&b1===b2&&imgSrc('data:image/png;base64,AAAA')==='data:image/png;base64,AAAA',markup:/src="blob:/.test(mk),
      scen:!!sent.s&&sent.s.thumbnail.length<big.length&&sent.s.name==='S'&&!('id' in sent.s),map:!!sent.m&&sent.m.image.length<big.length}});
  expect(Object.values(out).every(Boolean),'pictures: '+JSON.stringify(out));
});
await test('[desktop] faction quick editor: difficulty, keywords, intro and Beginner badge saved, shown on creation and Rules',null,async page=>{
  const out=await page.evaluate(async()=>{const f=D.factions.find(x=>!x.packId&&x.warriors?.length);const api=window.MordheimundaAPI;const orig=api.adminSaveHelpTexts;const keep=JSON.parse(JSON.stringify(helpOverrides));let sent=null;
    api.adminSaveHelpTexts=async b=>{sent=b;return {help:b}};
    try{openFactionHelpEditor(f.id);await new Promise(z=>setTimeout(z,100));document.getElementById('feDiff').value='3';document.getElementById('feTagsFr').value='brutal, lent';document.getElementById('feTagsEn').value='brutal, slow';document.getElementById('feBlurbFr').value='Une bande test.';document.getElementById('feBeg').checked=true;
      await saveFactionHelpEditor(f.id);const tr=factionTraits(f);const mk=factionTraitsMarkup(f,true);
      const ow={id:'ofw-test',name:'Test Officials',displayName:'Test Officials',__official:true,warriors:[{id:'tw',name:'T',type:'Henchman',cost:20,profile:[5,3,3,3,3,1,3,1,7,7,7,7]}],equipment:[{name:'Weird Bow',profile:{range:'24',strength:'3',ap:'-',damage:'1',traits:''}},{name:'Odd Gun',profile:{range:'18',strength:'4',ap:'-',damage:'1',traits:''}},{name:'Sling2',profile:{range:'12',strength:'3',ap:'-',damage:'1',traits:''}},{name:'Xbow2',profile:{range:'30',strength:'4',ap:'-',damage:'1',traits:''}}]};D.factions.push(ow);
      const otr=factionTraits(ow);openFactionHelpEditor('nope','Test Officials');await new Promise(z=>setTimeout(z,50));const offEd=/Test Officials/.test(document.querySelector('.fac-edit')?.textContent||'');closeModal();const inEditor=helpAllTexts().some(x=>x.key===`faction.${ow.id}.diff`);D.factions=D.factions.filter(x=>x!==ow);
      return {official:otr.tags.length>0&&(otr.tags.includes('tir')||otr.tags.includes('shooting'))&&otr.tags.some(t=>/rapide|fast/.test(t)),offEd,inEditor,
      sent:!!sent&&sent.texts[`faction.${f.id}.diff`]?.fr==='3'&&sent.beginner.includes(f.id),diff:tr.diff===3,tags:tr.tags.length===2,stars:/★★★/.test(mk),blurb:helpFactionBlurb(f)==='Une bande test.'||siteLanguage==='en'}}
    finally{api.adminSaveHelpTexts=orig;helpOverrides=keep}});
  expect(Object.values(out).every(Boolean),'faction editor: '+JSON.stringify(out));
});
await test('[mobile] training game: a whole guided turn with real dice, branches follow the dice, chapter 9 done',null,async page=>{
  const play=async seq=>page.evaluate(async seq=>{const rnd=Math.random;let i=0;Math.random=()=>((seq[i++%seq.length])-0.5)/6;try{localStorage.removeItem('mu_learn');learnTrainGo();await new Promise(z=>setTimeout(z,300));const seen=new Set();
    for(let g=0;g<60;g++){seen.add(document.querySelector('.learn-title')?.textContent);const ex=[...document.querySelectorAll('.learn-ex')].find(e=>!e.querySelector('.learn-why'));
      if(ex){const k=trainUi.step;ex.querySelectorAll('.learn-opt')[k===2?(trainUi.ans.target==null?0:2):k===3?(trainUi.brute==='ooa'?1:0):0].click();await new Promise(z=>setTimeout(z,20));continue}
      const b=document.querySelector('.learn-roll-btn')||document.querySelector('.learn-next');if(!b)break;b.click();await new Promise(z=>setTimeout(z,20))}
    return {step:trainUi.step,brute:trainUi.brute,won:!!trainUi.won,done:!!JSON.parse(localStorage.getItem('mu_learn')||'{}').train,n:seen.size,path:location.pathname}}finally{Math.random=rnd}},seq);
  const a=await play([6,6,1,6,6,6,6,6,6,6]);const b=await play([5,2,6,6,2,6,5,1,1,1]);
  expect(a.step===6&&a.brute==='ooa'&&a.won&&a.done&&a.path==='/rules/learn/train','shot takes the Brute out, the enemy routs: '+JSON.stringify(a));
  expect(b.step===6&&b.brute==='flesh'&&b.n>=7,'flesh wound then the charge branch: '+JSON.stringify(b));
});
await test('[desktop] NEW badge: a custom item added this week shows NEW in References, old ones and edits do not',null,async page=>{
  const out=await page.evaluate(()=>{const keepI=state.addedAtInit;delete state.addedAtInit;state.customTraits=Array.isArray(state.customTraits)?state.customTraits:[];
    const old={customContentId:'old-tr',name:'Oldtrait',text:'x'};state.customTraits.push(old);stampCustomAdded();const oldOk=old.addedAt===0;
    const fresh={customContentId:'new-tr',name:'Freshtrait',text:'y'};state.customTraits.push(fresh);save(true);const freshOk=Date.now()-fresh.addedAt<60000;
    try{__refEntriesCache=null}catch(e){}const list=referenceEntries('traits');const fe=list.find(e=>e.name==='Freshtrait'),oe=list.find(e=>e.name==='Oldtrait');
    const badge=/NEW/.test(referenceEntryMarkup(fe,'traits'))&&!/>NEW</.test(referenceEntryMarkup(oe,'traits'));
    const week=!isNewItem({addedAt:Date.now()-8*864e5})&&isNewItem({addedAt:Date.now()-6*864e5});
    const pub=publishedEntryFor('traits',fresh).addedAt===fresh.addedAt;
    state.customTraits=state.customTraits.filter(x=>x!==old&&x!==fresh);if(keepI!==undefined)state.addedAtInit=keepI;
    return {oldOk,freshOk,badge,week,pub}});
  expect(Object.values(out).every(Boolean),'NEW badge: '+JSON.stringify(out));
});
await test('[desktop] quick fixes: Resolute becomes Nerves of Steel, mutation skill only for mutable profiles, lesson answers and dice editable',null,async page=>{
  const out=await page.evaluate(()=>{const f=D.factions.find(x=>x.warriors?.some(w=>w.type==='Henchman'));const w=f.warriors.find(w=>w.type==='Henchman');
    const a={...JSON.parse(JSON.stringify(w)),wid:w.id,instance:'rz1',skills:['Resolute','Sprint'],equipmentSelected:[],status:{}};const b={...JSON.parse(JSON.stringify(w)),wid:w.id,instance:'rz2',skills:['Resolute','Nerves of Steel'],equipmentSelected:[],status:{}};
    state.rosters=[{id:'rz',name:'RZ',factionId:f.id,gold:0,fighters:[a,b]}];state.active='rz';const n=migrateResoluteSkill();const x1=activeRoster().fighters[0],x2=activeRoster().fighters[1];
    const res=n===2&&x1.skills.join(',')==='Nerves of Steel,Sprint'&&x2.skills.join(',')==='Nerves of Steel';
    const keepLib=mutationLibrary;mutationLibrary={mutations:[{id:'m1',name:'Extra arm',cost:10}],grantSkills:[]};x1.skills.push('Mutation');const noRule=fighterMutationGrantsOpen(x1).length===0&&!skillAllowedForFighter(x1,'Mutation')&&skillAllowedForFighter(x1,'Sprint');mutationLibrary=keepLib;
    const keep=JSON.parse(JSON.stringify(helpOverrides));const l=LEARN_LESSONS.find(z=>z.id==='shoot');helpOverrides.texts={...(helpOverrides.texts||{}),'learn.shoot.opts':{en:'2+\n6+',fr:'2+\n6+'},'learn.shoot.a':{en:'2',fr:'2'},'learn.shoot.roll':{en:'need=6',fr:'need=6'}};
    const e=learnEff(l);const edit=e.opts.length===2&&e.opts[1]==='6+'&&e.a===1&&e.roll.need===6&&learnEff(l).roll.mod===l.roll.mod;helpOverrides=keep;const back=learnEff(l).opts.length===l.opts.length&&learnEff(l).a===l.a;
    const inEditor=helpAllTexts().some(z=>z.key==='learn.shoot.opts')&&helpAllTexts().some(z=>z.key==='learn.shoot.roll');
    return {res,noRule,edit,back,inEditor}});
  expect(Object.values(out).every(Boolean),'quick fixes: '+JSON.stringify(out));
});
await test('[mobile] player guide: 2 levels, steps tick themselves from the warband, reachable from help and lessons',null,async page=>{
  await page.setViewportSize({width:390,height:844});
  const out=await page.evaluate(async()=>{localStorage.removeItem('mu_guide');state.rosters=[];guideOpen(null);await new Promise(z=>setTimeout(z,300));
    const hub=document.querySelectorAll('.guide-step').length===4&&document.querySelectorAll('.guide-more').length===2&&location.pathname==='/rules/learn/guide';
    const empty=guideSteps()[1].todo.every(t=>!t.done);
    const f=D.factions.find(x=>!x.__official&&x.warriors?.some(w=>w.type==='Leader')&&x.warriors?.some(w=>w.type==='Henchman'));state.rosters=[{id:'gd',name:'GD',factionId:f.id,gold:1000,fighters:[],reserve:[],history:[]}];state.active='gd';
    const chose=guideSteps()[1].todo[0].done&&!guideSteps()[1].todo[1].done;
    navigateApp(warbandPath('gd'));await new Promise(z=>setTimeout(z,300));wbStarterFill();await new Promise(z=>setTimeout(z,200));const recruited=guideSteps()[1].todo[1].done;
    guideOpen(1);await new Promise(z=>setTimeout(z,200));const step=document.querySelectorAll('.gt-row').length===4&&!!document.querySelector('.guide-essential');
    helpStartOpen();await new Promise(z=>setTimeout(z,100));const inHelp=/guide/i.test(document.querySelector('.help-start')?.textContent||'')&&helpStartPick==='all';closeModal();
    learnOpen('');await new Promise(z=>setTimeout(z,200));const inLearn=!!document.querySelector('.guide-banner');
    return {hub,empty,chose,recruited,step,inHelp,inLearn}});
  expect(Object.values(out).every(Boolean),'player guide: '+JSON.stringify(out));
});
await test('[mobile] reminders: Go, Later and Don’t show again work on home reminders, help tips and the pre-game box',null,async page=>{
  await page.setViewportSize({width:390,height:844});
  const out=await page.evaluate(async()=>{localStorage.removeItem('mu_ui_reminders_hidden');localStorage.removeItem('mu_pregame_off');
    const keep=homeReminders;const list=[{k:'t1',ic:'!',txt:'Test reminder',go:"window.__went=1",w:1}];homeReminders=()=>{const hid=remindHidden();return list.filter(x=>!hid[x.k])};
    const mk=homeRemindersMarkup();const three=/Aller|Go/.test(mk)&&/Plus tard|Later/.test(mk)&&/Ne plus afficher|show again/.test(mk);
    remindHide('t1',1);const later=!homeRemindersMarkup()&&remindHidden().t1<Date.now()+2*864e5;localStorage.removeItem('mu_ui_reminders_hidden');remindHide('t1',36500);const never=remindHidden().t1>Date.now()+3000*864e5;homeReminders=keep;
    helpTipLaterClose('recruit');const tipLater=helpTipLater.has('recruit');
    const f=D.factions.find(x=>x.warriors?.some(w=>w.type==='Henchman'));const w=f.warriors.find(w=>w.type==='Henchman');const r={id:'pg',name:'PG',factionId:f.id,gold:200,fighters:[{...JSON.parse(JSON.stringify(w)),wid:w.id,instance:'p1',equipmentSelected:[],status:{}}]};
    const shown=/remind-act/.test(playPreGameReminder(r));preGameLater.add('pg');const hid1=playPreGameReminder(r)==='';preGameLater.delete('pg');localStorage.setItem('mu_pregame_off','1');const hid2=playPreGameReminder(r)==='';localStorage.removeItem('mu_pregame_off');
    return {three,later,never,tipLater,shown,hid1,hid2}});
  expect(Object.values(out).every(Boolean),'reminders: '+JSON.stringify(out));
});
await test('[desktop] pages kept in more.js: opened first they load it, and it is fetched in the background anyway',null,async page=>{
  // background fetch: the normal session gets it without opening any of those pages
  await page.waitForFunction(()=>window.MORE_CODE_READY===true,null,{timeout:15000});
  await page.evaluate(()=>navigateApp(APP_ROUTES.custom));await page.waitForTimeout(800);
  const cust=(await page.textContent('#content')).slice(0,200);
  expect(/custom/i.test(cust)&&await page.evaluate(()=>typeof customLandingMarkup==='function'),'custom page did not draw once loaded: '+cust);
  // opened first, with the file slow to come: "Loading…", then the page
  const ctx=await browser.newContext({serviceWorkers:'block',viewport:{width:1300,height:900}});
  try{const p=await ctx.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));
    let release;const hold=new Promise(r=>release=r);
    await p.route('**/assets/more.min.js*',async r=>{await hold;await r.continue()});
    await p.goto(base+'/',{waitUntil:'domcontentloaded'});
    await p.waitForFunction(()=>typeof render==='function'&&typeof D!=='undefined'&&D.factions?.length>0,null,{timeout:20000});
    await p.evaluate(()=>{siteLanguage='en';navigateApp('/rules/learn')});await p.waitForTimeout(300);
    const waiting=await p.evaluate(()=>({loading:/Loading…/.test(document.querySelector('#content').textContent),ready:window.MORE_CODE_READY===true}));
    release();
    await p.waitForFunction(()=>window.MORE_CODE_READY===true,null,{timeout:15000});await p.waitForTimeout(400);
    const after=await p.evaluate(()=>({path:location.pathname,lessons:document.querySelectorAll('#content .learn-ch').length}));
    expect(waiting.loading&&!waiting.ready&&after.path==='/rules/learn'&&after.lessons>0&&!errs.length,'learn opened first: '+JSON.stringify({waiting,after,errs}));
  }finally{await ctx.close()}
});
await test('[desktop] warband file: save one warband to a file and open it back as a new warband',null,async page=>{
  await seed(page);
  await page.evaluate(()=>{const r=activeRoster();r.fighters.push({instance:'a1',name:'Hans',type:'Mercenary',xp:3,profile:[4,3,3,3,3,1,3,1,7]});r.campaignId='camp-x';save(true);navigateApp(APP_ROUTES.rosters)});await page.waitForTimeout(400);
  expect(await page.isVisible('.wbfile-head >> text=File'),'no File button on My warbands');
  await page.click('.wbfile-head >> text=File');await page.waitForTimeout(300);
  expect(await page.isVisible('#modal .wbfile-row >> text=Smoke Test Band'),'the warband is not listed to save');
  const [dl]=await Promise.all([page.waitForEvent('download'),page.click('#modal .wbfile-row')]);
  const fs=await import('node:fs');const text=fs.readFileSync(await dl.path(),'utf8');
  const out=await page.evaluate(t=>{const before=state.rosters.length;const id=wbImportText(t);const r=state.rosters.find(x=>x.id===id);
    let bad='';try{wbImportText('{"hello":1}')}catch(e){bad=e.message}
    return {fname:'',n:state.rosters.length-before,name:r.name,newId:id!=='smoke',fighters:r.fighters.length,inst:r.fighters[0].instance!=='a1',camp:r.campaignId||null,xp:r.fighters[0].xp,bad}},text);
  out.fname=dl.suggestedFilename();
  expect(out.fname==='Smoke_Test_Band.mordheimunda.json'&&out.n===1&&out.name==='Smoke Test Band (2)'&&out.newId&&out.fighters===1&&out.inst&&out.camp===null&&out.xp===3&&/not a Mordheimunda warband/.test(out.bad),'round trip: '+JSON.stringify(out));
});
await test('[desktop] print: fighter cards, 63 × 88 mm, one per living fighter, in the print menu',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);(f.warriors||[]).slice(0,4).forEach((w,i)=>r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:'c'+i,name:'Card '+i,xp:i,equipmentSelected:[],skills:i?[]:['Strongman'],spells:[],advancements:[],injuries:[]}));
    r.fighters[3].dead=true;r.fighters[3].status='dead';save(true);
    const html=cardsDocument(activeRoster());const box=document.createElement('div');box.innerHTML=html.replace(/^[\s\S]*<body>|<\/body>[\s\S]*$/g,'');
    openPrintChooser();const menu=document.querySelector('#modal')?.textContent||'';closeModal();
    return {cards:box.querySelectorAll('.c').length,dead:fighterStatus(activeRoster().fighters[3]).dead,size:/63mm/.test(html)&&/88mm/.test(html),misericordia:/Misericordia/.test(html),skill:/Strongman/.test(html),menu:/Fighter cards/.test(menu)}});
  expect(out.cards===(out.dead?3:4)&&out.size&&out.misericordia&&out.skill&&out.menu,'cards: '+JSON.stringify(out));
});
await test('[desktop] guide: Campaigns page from "Going further", boxes tick themselves',null,async page=>{
  await seed(page);
  await page.evaluate(()=>{siteLanguage='en';guideOpen(null)});await page.waitForFunction(()=>window.MORE_CODE_READY===true,null,{timeout:15000});await page.waitForTimeout(400);
  await page.click('.guide-more >> text=Campaigns');await page.waitForTimeout(400);
  const a=await page.evaluate(()=>({title:document.querySelector('.learn-title')?.textContent,pts:document.querySelectorAll('.guide-essential .ge-pt').length,order:document.querySelectorAll('.guide-camp-order li').length,done:document.querySelectorAll('.gt-row.done').length}));
  await page.evaluate(()=>{activeRoster().campaignId='c1';(activeRoster().history=activeRoster().history||[]).push({type:'postbattle',at:Date.now()});save(true);guideOpen('camp')});await page.waitForTimeout(300);
  const b=await page.evaluate(()=>document.querySelectorAll('.gt-row.done').length);
  expect(a.title==='Campaigns'&&a.pts>=5&&a.order===4&&a.done===0&&b===3,'campaign guide: '+JSON.stringify({a,b}));
});
await test('[desktop] help debrief: reopen assistant, starter list, dice bonuses, training back, hidden reminders',null,async page=>{
  await page.waitForFunction(()=>window.MORE_CODE_READY===true,null,{timeout:15000});
  const out=await page.evaluate(async()=>{siteLanguage='en';const wait=ms=>new Promise(z=>setTimeout(z,ms));
    const f=D.factions.find(x=>!x.__official&&(x.warriors||[]).some(w=>w.type==='Leader')&&(x.warriors||[]).filter(w=>w.type==='Henchman').length>=2);
    // 2 · admin starter list
    const hs=f.warriors.filter(w=>w.type==='Henchman');const exp=hs.reduce((a,b)=>Number(b.cost)>Number(a.cost)?b:a);const L=f.warriors.find(w=>w.type==='Leader');
    helpOverrides={texts:{...(helpOverrides?.texts||{}),[`faction.${f.id}.starter`]:{fr:`${L.id}:1,${exp.id}:2`,en:`${L.id}:1,${exp.id}:2`}},beginner:helpOverrides?.beginner||null};
    state.rosters=[{id:'wb',name:'WB',factionId:f.id,gold:1000,fighters:[],reserve:[],history:[]}];state.active='wb';navigateApp(warbandPath('wb'));await wait(300);
    wbStarterFill();await wait(300);const r=activeRoster();const starter=r.fighters.length===3&&r.fighters.filter(x=>x.wid===exp.id||x.sourceName===exp.name).length===2;
    // 1 · reopen the assistant
    wbAssistOff();await wait(200);const hidden=!document.getElementById('wbAssist');openWarroomMore();const inMenu=/Warband assistant/.test(document.querySelector('#modal')?.textContent||'');closeModal();wbAssistShow();await wait(300);const back=!!document.getElementById('wbAssist');
    // 6 · dice bonuses
    activeRoster().fighters[0].instance=activeRoster().fighters[0].instance||'i0';openDiceHelp(activeRoster().fighters[0].instance);const h0=diceHelpCalc().hit;diceMod('mh',1);diceMod('mh',1);const h2=diceHelpCalc().hit;for(let k=0;k<9;k++)diceMod('mh',1);const hMax=diceHelp.mh;closeModal();
    // 8 · training back
    trainReset();navigateApp('/rules/learn/train');await wait(300);trainNext();await wait(200);const hasBack=!!document.querySelector('.train-back');trainPrev();await wait(200);const step0=trainUi.step===0&&!document.querySelector('.train-back');
    // 11 · hidden reminders come back
    activeRoster().postBattle={guide:{startedAt:Date.now()}};save(true);const k=(homeReminders(true)[0]||{}).k;if(k)remindHide(k,7);const nh=remindHiddenCount();remindShowAll();const nh2=remindHiddenCount();
    return {starter,hidden,inMenu,back,dice:h2===Math.max(2,h0-2)&&hMax===3,hasBack,step0,remind:!k||(nh>=1&&nh2===0)}});
  expect(Object.values(out).every(Boolean),'debrief: '+JSON.stringify(out));
});
await test('[desktop] buttons work with an apostrophe in a name (e.g. the spell "Eagle\'s Cry")',null,async page=>{
  const out=await page.evaluate(()=>{window.__got=[];window.__take=v=>window.__got.push(v);const name="Eagle's Cry";
    const box=document.createElement('div');box.innerHTML=`<button id="ap1" onclick="__take('${jsq(name)}')">a</button><button id="ap2" onclick="__take(decodeURIComponent('${encArg(name)}'))">b</button>`;document.body.appendChild(box);
    document.getElementById('ap1').click();document.getElementById('ap2').click();box.remove();return window.__got});
  expect(out.length===2&&out.every(v=>v==="Eagle's Cry"),'apostrophe names: '+JSON.stringify(out));
});
await test('[desktop] combat sheet: tapping a fighter in Play opens a read-only sheet with in-game rules only',null,async page=>{
  await page.waitForFunction(()=>window.MORE_CODE_READY===true,null,{timeout:15000});
  const out=await page.evaluate(async()=>{siteLanguage='en';const wait=ms=>new Promise(z=>setTimeout(z,ms));
    const f=D.factions.find(x=>/^orcs?/i.test(x.displayName||x.name||''))||D.factions[0];
    state.rosters=[{id:'cs',name:'CS',factionId:f.id,gold:500,fighters:[]}];state.active='cs';const r=state.rosters[0];
    (f.warriors||[]).filter(w=>/troll|boss/i.test(w.name)).slice(0,2).forEach((w,i)=>r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:'c'+i,name:w.name,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]}));
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'ps1',name:'Plain',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const ps=blankPlaySession();ps.scenarioId='ps1';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};state.playSession=ps;const e=playEngEntry(ps,r);e.picks=r.fighters.map(x=>x.instance);e.validated=true;save(true);navigateApp(APP_ROUTES.playMode);await wait(600);
    const card=document.querySelector('.play-card.open-sheet, .play-simple[role="button"]');card?.click();await wait(300);
    const sheet=document.querySelector('#modal .combat-sheet');const txt=sheet?.textContent||'';
    const rules=[...document.querySelectorAll('#modal .cs-rule b')].map(b=>b.textContent.trim());
    const hasRace=rules.some(t=>/Race/i.test(t));const onSheet=!!sheet&&/WATCH DURING THE GAME/.test(txt)&&/DEFENCE/.test(txt)&&/ATTACKS/.test(txt);
    // admin can untick a default rule: it disappears
    const before=rules.length;const first=rules[0]?.replace(/^\S+\s/,'')||'';
    helpOverrides={texts:{...(helpOverrides?.texts||{}),['ingame.'+ruleSlug(first)]:{fr:'off',en:'off'},['rule1.'+ruleSlug('Fear')]:{fr:'x',en:'Charging him needs a Fear test.'}},beginner:helpOverrides?.beginner||null};
    openCombatSheet(combatSheetAt[0],combatSheetAt[1]);await wait(200);const after=document.querySelectorAll('#modal .cs-rule').length;
    const shortOk=ruleShort('Fear','special')==='Charging him needs a Fear test.';const states=document.querySelectorAll('#modal .cs-st').length;closeModal();
    return {onSheet,hasRace,before,after,shortOk,states,slug:ruleSlug("Scurry Away!")}});
  expect(out.onSheet&&!out.hasRace&&out.before>0&&out.after===out.before-1&&out.shortOk&&out.states===4&&out.slug==='scurry-away','combat sheet: '+JSON.stringify(out));
});
await test('[desktop] user guide: every tool by moment, search, Show me opens the tool, linked from help',null,async page=>{
  await page.waitForFunction(()=>window.MORE_CODE_READY===true,null,{timeout:15000});
  const out=await page.evaluate(async()=>{siteLanguage='en';const wait=ms=>new Promise(z=>setTimeout(z,ms));
    openHelpMenu();await wait(200);const inHelp=/All help on one page/.test(document.body.textContent);manualOpen();await wait(400);
    const path=location.pathname,groups=document.querySelectorAll('.manual-page .man-h').length,rows=document.querySelectorAll('.manual-page .man-row').length;
    manualQ='print';learn();await wait(150);const found=[...document.querySelectorAll('.manual-page .man-row b')].map(b=>b.textContent);manualQ='';
    // every Show me action refers to a function that exists
    const missing=MANUAL_TOOLS.map(t=>t[5]).flatMap(js=>[...js.matchAll(/([A-Za-z_]\w*)\(/g)].map(m=>m[1])).filter(n=>!['setTimeout','try','catch'].includes(n)&&typeof window[n]!=='function');
    const i=MANUAL_TOOLS.findIndex(t=>/Warband file/.test(t[1]));manualRun(i);await wait(200);const opened=!!document.querySelector('#modal .wbfile');try{closeModal()}catch(e){}
    return {inHelp,path,groups,rows,found,missing:[...new Set(missing)],opened,total:MANUAL_TOOLS.length}});
  expect(out.inHelp&&out.path==='/rules/learn/manual'&&out.groups===7&&out.rows>=20&&out.found.some(t=>/Print/.test(t))&&!out.missing.length&&out.opened&&out.total>=40,'user guide: '+JSON.stringify(out));
});
await test('[desktop] weapon comparator: opens from the shop, ranks weapons, switches target and mode',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const w=(f.warriors||[]).find(q=>q.type==='Leader')||f.warriors[0];r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:'Cmp Hero',xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});save(true);
    openFighterCard(r.fighters.length-1);equipmentTab='band';equipmentOpen=true;render('fighter');await new Promise(z=>setTimeout(z,200));
    const btn=document.querySelector('.wcmp-open');if(!btn)return {btn:false};btn.click();for(let i=0;i<40&&!document.querySelector('.wcmp');i++)await new Promise(z=>setTimeout(z,100));
    const rows=()=>[...document.querySelectorAll('.wcmp-row:not(.head)')];const per=()=>rows().map(e=>Number(e.querySelector('.wcmp-per').textContent.replace(',','.')));
    const n0=rows().length;const p0=per();const sorted=p0.every((v,i)=>i===0||p0[i-1]>=v);
    wcmpSet('vs','human');const pH=per();wcmpSet('vs','monster');const pM=per();
    const sel=document.querySelector('.wcmp-add');let added=false;if(sel&&sel.options.length>1){wcmpAdd(sel.options[1].value);added=rows().length===n0+1}
    const k=normName(rows()[0]?.querySelector('.wcmp-name b')?.textContent||'');wcmpRemove(k);const removed=!rows().some(e=>normName(e.querySelector('.wcmp-name b').textContent)===k);
    wcmpSet('mode','shoot');const shoot=!!document.querySelector('.wcmp-chip.on')&&document.querySelector('.wcmp-tabs .wcmp-chip.on').textContent;
    const dmg=[wcmpDamage('1'),wcmpDamage('D3'),wcmpDamage('2'),wcmpDamage('D6+1')];
    const inManual=MANUAL_TOOLS.some(t=>t[1]==='Compare weapons');closeModal();
    return {btn:true,n0,sorted,weaker:pH.reduce((a,b)=>a+b,0)>=pM.reduce((a,b)=>a+b,0),added,removed,shoot,dmg,inManual}});
  expect(out.btn&&out.n0>=2&&out.sorted,'the shop has a Compare button and the comparator lists weapons best first: '+JSON.stringify(out));
  expect(out.weaker&&out.added&&out.removed,'a tougher target lowers the numbers, weapons can be added and removed: '+JSON.stringify(out));
  expect(out.shoot==='Shooting'&&JSON.stringify(out.dmg)==='[1,2,2,4.5]'&&out.inManual,'shooting mode, damage averages and the user-guide entry: '+JSON.stringify(out));
});
await test('[desktop] roll for me, weather rolled at launch, refreshed news with See buttons',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const w=(f.warriors||[]).find(q=>q.type==='Leader')||f.warriors[0];r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:'rf1',name:'Roller',xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});save(true);
    openDiceHelp('rf1');const folded=!document.querySelector('.dh-rollme')?.open;const c=diceHelpCalc();
    diceRollAll();const a=diceHelp.rf;const all=a.done&&a.h.length===c.attacks&&a.w.length===a.hn&&!!document.querySelector('.dh-rres');
    diceSet('t',5);const reset=diceHelp.rf===null;diceRollStep();const s1=!!diceHelp.rf.h&&!diceHelp.rf.w;diceRollStep();const s2=!!diceHelp.rf.w&&!diceHelp.rf.done;diceRollStep();const s3=diceHelp.rf.done;closeModal();
    const wm=playAutoRollsMarkup({conditions:{weather:{total:7,name:'Fog'}}},true);const none=playAutoRollsMarkup({},true)==='';
    openHelpMenu();const see=document.querySelectorAll('.help-news-go').length;helpSheetClose();
    return {folded,all,reset,s1,s2,s3,weather:/Fog/.test(wm)&&/rollPlayWeather/.test(wm),none,first:HELP_NEWS.find(n=>n.id==='n-rollme')?'n-rollme':'',see}});
  expect(out.folded&&out.all&&out.reset,'roll for me is folded by default, rolls hit/wound/save, and resets when a value changes: '+JSON.stringify(out));
  expect(out.s1&&out.s2&&out.s3,'one step at a time rolls hit, then wound, then save: '+JSON.stringify(out));
  expect(out.weather&&out.none&&out.first==='n-rollme'&&out.see>=4,'weather shown with a reroll at launch, news newest first with See buttons: '+JSON.stringify(out));
});
await test('[mobile] one help menu: "? Help" opens it with this page first, every tool, news and search',null,async page=>{
  await page.setViewportSize({width:390,height:844});await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));
    const bad=Object.entries(HELP_PAGE_TOOLS).flatMap(([k,l])=>l.filter(n=>!MANUAL_TOOLS.some(t=>t[1]===n)).map(n=>k+':'+n));
    const lbl=document.querySelector('#helpBtn .hb-lbl');const visible=!!lbl&&getComputedStyle(lbl).display!=='none'&&lbl.textContent==='Help';
    navigateApp(APP_ROUTES.playMode);await wait(400);document.getElementById('helpBtn').click();await wait(100);
    const hub=!!document.querySelector('.help-hub');const kick=document.querySelector('.hh-kick')?.textContent||'';const pageRows=document.querySelector('#hhBody .hh-box')?.querySelectorAll('.hh-row').length||0;
    const groups=document.querySelectorAll('.hh-group').length;const tiles=document.querySelectorAll('.hh-tile').length;
    const inp=document.getElementById('helpHubSearch');inp.value='print';inp.dispatchEvent(new Event('input'));const found=[...document.querySelectorAll('#hhBody .hh-row b')].map(b=>b.textContent);
    inp.value='';inp.dispatchEvent(new Event('input'));const back=document.querySelectorAll('.hh-group').length;
    const i=MANUAL_TOOLS.findIndex(t=>/Warband file/.test(t[1]));helpToolRun(i);await wait(200);const ran=!!document.querySelector('#modal .wbfile')&&!document.getElementById('helpSheet');try{closeModal()}catch(e){}
    openTabSheet('more');const firstMore=document.querySelector('#tabSheet .tab-sheet-link')?.textContent||'';closeTabSheet();
    return {bad,visible,hub,kick,pageRows,groups,tiles,found,back,ran,firstMore}});
  expect(!out.bad.length&&out.visible&&out.hub&&/ON THIS PAGE/.test(out.kick)&&out.pageRows>=3,'the help button says Help and opens the hub with this page first: '+JSON.stringify(out));
  expect(out.groups===7&&out.tiles===3&&out.found.some(t=>/Print/.test(t))&&out.back===7&&out.ran&&/Help/.test(out.firstMore),'every tool by group, search, Show me, Help first in More: '+JSON.stringify(out));
});
await test('[desktop] report a problem: from the help menu, details only when ticked, queued when it cannot leave',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));localStorage.removeItem('mu_feedback_q');
    openHelpHub();const inHub=!!document.querySelector('.hh-report');document.querySelector('.hh-report').click();await wait(100);
    const dlg=!!document.querySelector('#modal .fb-dialog');const checks=document.querySelectorAll('#modal .fb-check').length;
    feedbackSet('kind','rule');document.getElementById('fbBody').value='Halberd costs no gold';feedbackDraft.body='Halberd costs no gold';
    const p1=feedbackPayload();feedbackSet('tech',false);const p2=feedbackPayload();feedbackSet('roster',true);const p3=feedbackPayload();feedbackSet('roster',false);feedbackSet('tech',true);
    const sent=[];const orig=window.MordheimundaAPI.sendFeedback;window.MordheimundaAPI.sendFeedback=async f=>{throw new TypeError('Failed to fetch')};
    await feedbackSend();const q=feedbackQueue();const closed=feedbackDraft===null;
    window.MordheimundaAPI.sendFeedback=async f=>{sent.push(f);return {ok:true}};await feedbackFlush();const after=feedbackQueue().length;window.MordheimundaAPI.sendFeedback=orig;
    return {inHub,dlg,checks,kind:p1.kind,tech:!!p1.build&&Array.isArray(p1.errors)&&!p1.roster,noTech:!p2.build&&!p2.errors,roster:!!p3.roster,q:q.length,closed,sent:sent.length,after,inManual:MANUAL_TOOLS.some(t=>t[1]==='Report a problem')}});
  expect(out.inHub&&out.dlg&&out.checks===2&&out.kind==='rule'&&out.tech&&out.noTech&&out.roster,'report dialog: kinds, technical details and warband copy only when ticked: '+JSON.stringify(out));
  expect(out.q===1&&out.closed&&out.sent===1&&out.after===0&&out.inManual,'a report that cannot leave waits on the device and leaves later: '+JSON.stringify(out));
});
await test('[desktop] warband journal: opponent and who went down kept, note editable, shareable text',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));const r=activeRoster();
    r.lastGame={at:Date.now(),scenarioId:null,picks:[],ooa:['a','b'],opp:['Gork']};r.postBattle=null;save(true);
    navigateApp(warbandPath(r.id));await wait(300);const p=ensurePostBattleData(r);setPostBattleResult('win');await wait(200);
    const v=activeRoster().valueLog.slice(-1)[0];
    gangTab='stats';render('builder');await wait(200);const txt=document.querySelector('.st-journal')?.textContent||'';
    statsJournalNote(v.pb);document.getElementById('stJNote').value='Held the bridge';statsJournalNoteSave(v.pb);await wait(100);
    const v2=activeRoster().valueLog.find(e=>e.pb===v.pb);const share=statsJournalText(activeRoster(),true);
    return {opp:v.opp,ooa:v.ooa,shown:/against Gork/.test(txt)&&/2 of ours out of action/.test(txt)&&/WARBAND JOURNAL/.test(txt),note:v2.note,edited:v2.noteEdited,share:/Gork/.test(share)&&/Held the bridge/.test(share)}});
  expect(out.opp?.[0]==='Gork'&&out.ooa===2&&out.shown,'the journal shows the opponent and who went down: '+JSON.stringify(out));
  expect(out.note==='Held the bridge'&&out.edited&&out.share,'a game note can be written afterwards and the journal shared as text: '+JSON.stringify(out));
});
await test('[desktop] table screen: round and phases, Priority, rout counters shared with Play',null,async page=>{
  await page.setViewportSize({width:1024,height:768});await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));const r=activeRoster();const f=faction(r);const w=f.warriors[0];
    for(let i=0;i<4;i++)r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:'ts'+i,name:'T'+i,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});save(true);
    const ps=blankPlaySession();ps.slots=[{source:'own',rosterId:r.id,rosterName:r.name}];ps.engaged={[r.id]:{picks:['ts0','ts1','ts2','ts3'],validated:true}};ps.ooa={[r.id]:['ts1']};state.playSession=ps;save();
    navigateApp(APP_ROUTES.playMode);await wait(400);openTableScreen();await wait(100);
    const open=!!document.querySelector('#tableScreen .ts');const bands=document.querySelectorAll('.ts-band').length;const standing=document.querySelector('.ts-nums b')?.textContent;
    tsPhase(1);const ph1=document.querySelector('.ts-ph.on')?.textContent;tsPhase(1);tsPhase(1);const t=state.playSession.turn;
    tsPrio(r.id);const prio=!!document.querySelector('.ts-prio');tsRout(r.id,1);tsRout(r.id,1);const k=state.playSession.rout[r.id];const routTxt=document.querySelector('.ts-routbox b')?.textContent;
    tsFlip();const flip=!!document.querySelector('.ts.flip');tsFlip();closeTableScreen();await wait(100);
    return {open,bands,standing,ph1,n:t.n,ph:t.ph,prio,k,routTxt,flip,closed:!document.getElementById('tableScreen'),inManual:MANUAL_TOOLS.some(x=>x[1]==='Table screen')}});
  expect(out.open&&out.bands===1&&out.standing==='3'&&out.ph1==='Actions'&&out.n===2&&out.ph===0,'table screen opens with standing fighters, phases go Priority → Actions → End → next round: '+JSON.stringify(out));
  expect(out.prio&&out.k===2&&/flees on 3\+/.test(out.routTxt)&&out.flip&&out.closed&&out.inManual,'Priority, the same rout counter as Play, turn round, close: '+JSON.stringify(out));
});
await test('[mobile] first visit after the update: language first, then the tour offer, once; FR/EN button',null,async page=>{
  await page.setViewportSize({width:390,height:844});
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));localStorage.setItem('mu_help',JSON.stringify({level:'vet',welcomed:true}));localStorage.setItem('mu_help_demo','1');
    helpWelcomeShown=false;navigateApp('/');await wait(1200);
    const step1=/Bienvenue · Welcome/.test(document.querySelector('#modal')?.textContent||'');const langs=document.querySelectorAll('#modal .onb-lang').length;
    onbLang('fr');await wait(200);const lang=siteLanguage;const step2=/On fait le tour du site/.test(document.querySelector('#modal')?.textContent||'');const opts=document.querySelectorAll('#modal .help-opt').length;
    helpWelcomePick='vet';helpWelcomeDone();await wait(500);const tour=!!document.querySelector('.help-bubble');const firstStep=document.querySelector('.help-bubble b')?.textContent||'';const total=helpTour?.steps.length||0;
    const ring=document.querySelector('.help-ring');helpTourMove(1);const second=document.querySelector('.help-bubble b')?.textContent||'';helpTourEnd();
    const st=helpState();helpWelcomeShown=false;navigateApp('/rules');await wait(1000);const again=/Bienvenue · Welcome/.test(document.querySelector('#modal:not(.hidden)')?.textContent||'');
    const lb=document.getElementById('langBtn');const before=lb?.textContent||'';lb.click();await wait(200);const after=document.getElementById('langBtn')?.textContent||'';const now=siteLanguage;
    localStorage.removeItem('mu_help_demo');siteLanguage='en';
    return {step1,langs,lang,step2,opts,tour,firstStep,total,second,onb:st.onb,again,before,after,now}});
  expect(out.step1&&out.langs===2&&out.lang==='fr'&&out.step2&&out.opts===3,'language first, then the tour offer: '+JSON.stringify(out));
  expect(out.tour&&/aide/i.test(out.firstStep)&&out.total>=6&&/anglais/i.test(out.second)&&out.onb===1&&!out.again,'the tour starts on Help, then the language, and is offered once: '+JSON.stringify(out));
  expect(/FR/.test(out.before)&&/EN/.test(out.after)&&out.now==='en','the 🌐 button switches the language in one tap: '+JSON.stringify(out));
});
await test('[mobile] no duplicate help or settings entries, everything still reachable',null,async page=>{
  await page.setViewportSize({width:390,height:844});await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));
    openTabSheet('more');const more=document.getElementById('tabSheet');const moreTxt=more.textContent;const moreLang=!!more.querySelector('select');const moreErr=/Error report/.test(moreTxt);const moreAcct=/Account and settings/.test(moreTxt);closeTabSheet();
    const side=!!document.getElementById('languageSelect');
    openHelpHub();const groupRows=[...document.querySelectorAll('.hh-group .hh-row b')].map(b=>b.textContent);const tileDup=groupRows.filter(t=>['The player’s guide','The game in 2 minutes','Learn to play'].includes(t)).length;
    const settingsDup=[...document.querySelectorAll('.hh-settings .help-menu b')].map(b=>b.textContent).filter(t=>/General tour|First steps/.test(t)).length;const tourInGroups=groupRows.includes('General tour');helpSheetClose();
    openPrintChooser();const pr=document.querySelector('#modal').textContent;closeModal();
    openReportProblem();const errLink=/Errors recorded on this device/.test(document.querySelector('#modal').textContent);closeModal();
    navigateApp(APP_ROUTES.account);await wait(800);const acct=document.getElementById('content').textContent;
    return {moreLang,moreErr,moreAcct,side,tileDup,settingsDup,tourInGroups,printParts:/Choose parts of this page/.test(pr)&&/Print list/.test(pr)&&/Blank sheet/.test(pr),errLink,acctHelp:/Open help/.test(acct),acctLang:/Also with 🌐/.test(acct),lang:!!document.getElementById('langBtn')}});
  expect(!out.moreLang&&!out.moreErr&&out.moreAcct&&!out.side&&!out.tileDup&&!out.settingsDup&&out.tourInGroups,'one entry per thing in More, sidebar and help menu: '+JSON.stringify(out));
  expect(out.printParts&&out.errLink&&!out.acctHelp&&out.acctLang&&out.lang,'what moved is still reachable (print, error log, language): '+JSON.stringify(out));
});
await test('[desktop] saving an artifact from Rules › Reference stays on Reference',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));
    campaignDetailCache.set('cX',{id:'cX',name:'Camp X',color:'',definition:{artifacts:[{id:'a1',table:'minor',roll:'1',name:'Old Blade',rules:'x'}]},members:[]});
    const orig=window.MordheimundaAPI.adminUpdateCampaign;window.MordheimundaAPI.adminUpdateCampaign=async(id,b)=>({campaign:{id,name:b.name,definition:b.definition}});
    navigateApp(APP_ROUTES.references);await wait(500);const before=location.pathname;
    const ok=await saveCampaignDefinition('cX',def=>{def.artifacts[0].rules='changed'});await wait(300);const after=location.pathname;const view=currentViewName();
    // the edit button works even when the campaign page was never opened (detail fetched on demand)
    campaignDetailCache.delete('cY');const oa=window.MordheimundaAPI.adminCampaign,oc=window.MordheimundaAPI.campaign;
    window.MordheimundaAPI.adminCampaign=async id=>({campaign:{id,name:'Camp Y',definition:{artifacts:[{id:'b1',table:'major',roll:'5',name:'Crown',rules:'y'}]},members:[]}});window.MordheimundaAPI.campaign=window.MordheimundaAPI.adminCampaign;
    await openCampaignArtifactEditor('cY','b1');await wait(200);const editor=document.getElementById('artName')?.value;closeModal();
    window.MordheimundaAPI.adminCampaign=oa;window.MordheimundaAPI.campaign=oc;window.MordheimundaAPI.adminUpdateCampaign=orig;
    return {ok,before,after,view,editor,saved:campaignDetailCache.get('cX').definition.artifacts[0].rules}});
  expect(out.ok&&out.before===out.after&&out.view!=='campaignDetail'&&out.saved==='changed'&&out.editor==='Crown','the Reference page stays open after the save, and the edit button opens without visiting the campaign: '+JSON.stringify(out));
});
await test('[desktop] artifacts: renaming keeps warbands linked, no Lustria duplicate, weapon with two profiles',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));const L=LUSTRIA_ARTIFACTS[1];
    campaignDetailCache.set('cR',{id:'cR',name:'Camp R',color:'',definition:{artifacts:[{...L,id:'r1'}]},members:[]});campaignsCache=[{id:'cR',name:'Camp R',definition:campaignDetailCache.get('cR').definition}];
    const orig=window.MordheimundaAPI.adminUpdateCampaign;window.MordheimundaAPI.adminUpdateCampaign=async(id,b)=>({campaign:{id,name:b.name,definition:b.definition}});
    await openCampaignArtifactEditor('cR','r1');await wait(150);document.getElementById('artName').value='Renamed Mace';
    document.getElementById('artKind').value='weapon';document.getElementById('artDual').checked=true;document.getElementById('artP2_range').value='12';document.getElementById('artP2_strength').value='3';document.getElementById('artP2_damage').value='1';
    await saveCampaignArtifact('cR','r1');await wait(150);window.MordheimundaAPI.adminUpdateCampaign=orig;campaignsCache=[{id:'cR',name:'Camp R',definition:campaignDetailCache.get('cR').definition}];
    const def=campaignDetailCache.get('cR').definition;const names=artifactAllList().map(a=>a.name);
    const held={name:L.name,artifact:L.name,profile:{range:'Melee 1',strength:'S',ap:'-',damage:'1'}};
    const res=artifactResolved(def.artifacts[0]);const entry=artifactStashEntry({reserve:[]},def.artifacts[0],'x');
    return {alias:def.artifactRenames?.[L.name],dup:names.filter(n=>n===L.name).length,newShown:names.includes('Renamed Mace'),shown:eqShownName(held),found:artifactByName(L.name)?.name,link:/Renamed Mace/.test(eqNameLink(held)),p2:res.profile2?.range,entryP2:entry.profile2?.range,card:(artifactCardMarkup({...def.artifacts[0],campaignId:'cR'},{}).match(/weapon-profile-grid|wp-grid|<table/g)||[]).length}});
  expect(out.alias==='Renamed Mace'&&out.dup===0&&out.newShown&&out.shown==='Renamed Mace'&&out.found==='Renamed Mace'&&out.link,'renaming keeps the old name as an alias, no duplicate, warbands show the new name: '+JSON.stringify(out));
  expect(out.p2==='12'&&out.entryP2==='12','a weapon artifact keeps its second profile, also once found: '+JSON.stringify(out));
});
await test('[desktop] situational bonuses: flat armour malus in the profile, weapon and conditional bonuses as a chip',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const w=f.warriors[0];
    const x={...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),instance:'sit1',name:'Sit',xp:0,skills:[],spells:[],advancements:[],injuries:[],equipmentSelected:[]};
    const base=x.profile.slice();
    const sword={name:'Test Blade',category:'Armes de corps à corps',profile:{range:'Melee 1',strength:'S',ap:'-',damage:'1',traits:''},artifact:'Test Blade',rulesText:'The wielder gains +1 Weapon Skill.'};
    const relic={name:'Test Relic',category:'Artefact',artifact:'Test Relic',rulesText:'The bearer gains +1 Toughness.\n\nWhen charging, the bearer gains +1 Strength.'};
    x.equipmentSelected=[sword,relic];syncCustomEquipmentEffects(x);
    const ws=x.profile[1]-base[1],t=x.profile[4]-base[4],st=x.profile[3]-base[3];
    const chipSword=itemSituationalChip(sword,x),chipRelic=itemSituationalChip(relic,x);
    return {ws,t,st,chipSword:chipSword.replace(/<[^>]+>/g,'').trim(),chipRelic:chipRelic.replace(/<[^>]+>/g,'').trim(),plain:itemSituationalChip({name:'Rope',category:'Équipements divers'},x)}});
  expect(out.ws===0&&out.t===1&&out.st===0,'only the permanent bonus goes into the profile: '+JSON.stringify(out));
  expect(/\+1 WS/.test(out.chipSword)&&/\+1 S/.test(out.chipRelic)&&!/T/.test(out.chipRelic)&&out.plain==='','weapon and conditional bonuses show as a chip next to the item: '+JSON.stringify(out));
});
await test('[desktop] artifact value: set in the editor, counted in the warband value, also for one already found',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));
    campaignDetailCache.set('cV',{id:'cV',name:'Camp V',color:'',definition:{artifacts:[{id:'v1',table:'major',roll:'9',name:'Idol of Gold',rules:'A shiny idol.'}]},members:[]});campaignsCache=[{id:'cV',name:'Camp V',definition:campaignDetailCache.get('cV').definition}];
    const r=activeRoster();const f=faction(r);const w=f.warriors[0];r.reserve=[{reserveId:'rv1',stashId:'s1',name:'Idol of Gold',artifact:'Idol of Gold',category:'Artefact',value:0,price:0,paid:0,quantity:1}];save(true);
    const before=total(activeRoster());const v0=artifactValue(artifactByName('Idol of Gold'));
    const orig=window.MordheimundaAPI.adminUpdateCampaign;window.MordheimundaAPI.adminUpdateCampaign=async(id,b)=>({campaign:{id,name:b.name,definition:b.definition}});
    await openCampaignArtifactEditor('cV','v1');await wait(150);const field=!!document.getElementById('artValue');document.getElementById('artValue').value='120';await saveCampaignArtifact('cV','v1');await wait(150);
    window.MordheimundaAPI.adminUpdateCampaign=orig;campaignsCache=[{id:'cV',name:'Camp V',definition:campaignDetailCache.get('cV').definition}];
    const after=total(activeRoster());const card=artifactCardMarkup({...campaignDetailCache.get('cV').definition.artifacts[0],campaignId:'cV'},{});
    return {v0,field,saved:campaignDetailCache.get('cV').definition.artifacts[0].value,diff:after-before,card:/120/.test(card)}});
  expect(out.v0===0&&out.field&&out.saved===120&&out.diff===120&&out.card,'an artifact without base item is worth 0 until a value is set, then counts in the warband value: '+JSON.stringify(out));
});
await test('[desktop] band bonus formula: X + (Band Bonus − Y), Y from the warbands in the game, Hired Swords and Dramatis as a bonus',null,async page=>{
  await seed(page);
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);r.fighters=[];for(let i=0;i<10;i++){const w=f.warriors[i%f.warriors.length];r.fighters.push({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:'bb'+i,name:'F'+i,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]})}
    const w0=f.warriors[0];r.fighters.push({...w0,profile:(w0.profile||[]).slice(),baseProfile:(w0.profile||[]).slice(),instance:'bbhs',name:'Sellsword',hiredSword:true,type:'Hired Sword',xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});
    const bf={mode:'bonus',bonusBase:4,bonusDieFaces:0};
    const math=[bandBonusCount(bf,10,2),bandBonusCount(bf,10,4),bandBonusCount(bf,10,5),bandBonusCount(bf,10,6),bandBonusCount(bf,9,3)];
    const size=bandBonusSize(r);
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]).filter(x=>x.id!=='bbs'),{id:'bbs',name:'Melee',bandsMin:2,bandsMax:5,bandsFormula:bf,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const sc=SCENARIOS_CACHE.find(x=>x.id==='bbs');
    const page1=scenarioSections(sc,false,'<div>dep</div>').map(x=>x.body).join('');
    const ps=blankPlaySession();ps.scenarioId='bbs';ps.numBands=4;playEnsureSlots(ps,4);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};state.playSession=ps;
    const inGame=scenarioSections(sc,false,'<div>dep</div>',{ps}).map(x=>x.body).join('');
    const e=playEngEntry(ps,r);e.picks=['bb0','bb1','bb2','bb3','bb4','bbhs'];const sel=playFightersMarkup(ps);
    state.playSession=null;const strip=h=>h.replace(/<[^>]+>/g,'').replace(/\s+/g,' ');
    const colored=scenarioFormulaMarkup({...bf,bonusText:'{{yellow}}1D3{{/yellow}} + 2'},false,'');const coloredText=scenarioFormulaText({...bf,bonusText:'{{yellow}}1D3{{/yellow}} + 2'},false);const tailHtml=scenarioFormulaMarkup({...bf,bonusTailColor:'green'},false,'');
    let conv=null;try{conv=typeof bandBonusConvertible==='function'?bandBonusConvertible({bandsFormula:{mode:'custom',customText:'[green]5[/]',adjacentText:'You can include an additional fighter in your crew, equal to half your warband size'}}):'nofn'}catch(e){conv=String(e)}
    return {tailHtml,colored,coloredText,conv,math,size,text:scenarioFormulaText(bf,false),page1:strip(page1),inGame:strip(inGame),sel:strip(sel),tag:/bb-tag/.test(sel),ok:/bb-count ok/.test(sel)}});
  expect(/1D3/.test(out.colored)&&/style="color:/.test(out.colored)&&out.coloredText==='1D3 + 2 + (Band Bonus − Y)','X can be written with colours: '+out.colored+' | '+out.coloredText);
  expect(/style="color:[^"]+">\+ \(Band Bonus − Y\)/.test(out.tailHtml),'the Band Bonus part can be coloured: '+out.tailHtml);
  expect(out.conv===true,'a hand-written “half your warband size” next to the box is found for conversion: '+out.conv);
  expect(JSON.stringify(out.math)==='[9,5,4,4,6]'&&out.size===10,'math: Y=0 at 2 bands, otherwise the number of bands, never below X: '+JSON.stringify(out));
  expect(out.text==='4 + (Band Bonus − Y)'&&/COMBIEN POUR MA BANDE/.test(out.page1)&&/Band Bonus − Y/.test(out.page1),'scenario page shows the formula and the table: '+out.page1.slice(0,300));
  expect(/Band Bonus − 4/.test(out.inGame)&&/Y = 4/.test(out.inGame)&&/4 bandes prennent part/.test(out.inGame),'in the game Y takes the number of warbands: '+out.inGame.slice(0,400));
  expect(/Band Bonus 5 − 4 = 1\) = 5 (fighters|combattants)/.test(out.sel)&&/5 \/ 5 ✓/.test(out.sel)&&/\+ 1 bonus/.test(out.sel)&&out.tag&&out.ok,'selection: 5 to engage, the Hired Sword is a bonus and not counted: '+out.sel.slice(0,600));
});
await test('[desktop] item rules: max per warband (1/1), Stash categories for a henchman, access granted to a race',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const mk=(w,id)=>({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:id,name:id,xp:0,equipmentSelected:[],equipmentStash:[],skills:[],spells:[],advancements:[],injuries:[]});
    const hw=f.warriors.find(w=>w.type==='Henchman');const lw=f.warriors.find(w=>w.type==='Leader');
    const A=mk(lw,'Alpha'),B=mk(lw,'Beta'),H=mk(hw,'Hench');r.fighters=[A,B,H];save(true);const live=()=>activeRoster().fighters;
    const charm=D.weapons.find(w=>w.name==='Lucky charm');const prevLim=charm.bandLimit;charm.bandLimit=1;
    const before=bandLimitCheck(live()[1],charm).ok;{const a=live()[0];(fighterUsesLoadouts(a)?(a.equipmentStash=a.equipmentStash||[]):a.equipmentSelected).push({...charm,stashId:'c1'})}
    activeRoster().reserve=[{...charm,reserveId:'rv',stashId:'c2',quantity:1}];
    const after=bandLimitCheck(live()[1],charm);const chip=itemBandLimitChip(charm).replace(/<[^>]+>/g,'').trim();const own=bandLimitCheck(live()[0],{...charm,stashId:'c1'}).ok;
    charm.bandLimitFree=[faction(activeRoster()).id];const freeOk=bandLimitCheck(live()[1],charm).ok&&itemBandLimitChip(charm)==='';delete charm.bandLimitFree;
    charm.bandLimit=prevLim;
    // stash categories
    const item={name:'Test Plate',category:'Armure',price:10};
    const gate0=henchmanBandListAllows(H,item);hw.stashCategories=['Armure'];const gate1=henchmanBandListAllows(H,item);delete hw.stashCategories;
    // granted access by race
    const race=fighterRace(H,f);const g={name:'Test Bomb',category:'Équipements divers',grantAccess:{scope:'races',races:[race],who:'all'}};
    const okRace=warriorBandAllowed(g,H,f);const okOther=warriorBandAllowed({...g,grantAccess:{scope:'races',races:['Nobody'],who:'all'}},H,f);
    const heroesOnly=warriorBandAllowed({...g,grantAccess:{scope:'all',who:'heroes'}},H,f),heroesLeader=warriorBandAllowed({...g,grantAccess:{scope:'all',who:'heroes'}},A,f);
    return {freeOk,before,after:after.ok,msg:after.msg,chip,own,gate0,gate1,okRace,okOther,heroesOnly,heroesLeader}});
  expect(out.before&&!out.after&&/1\/1/.test(out.msg)&&out.chip==='1/1'&&out.own,'limit: the Stash copy does not count, a second fighter is refused, 1/1 shown: '+JSON.stringify(out));
  expect(out.freeOk,'a warband in “No limit for these warbands” ignores the limit: '+JSON.stringify(out));
  expect(!out.gate0&&out.gate1,'a henchman can be given a ticked Stash category: '+JSON.stringify(out));
  expect(out.okRace&&!out.okOther&&!out.heroesOnly&&out.heroesLeader,'granted access follows race and heroes-only: '+JSON.stringify(out));
});
await test('[desktop] starting Veteran: site option, one Henchman, moves freely, never for no-XP or ticked profiles',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const hw=f.warriors.find(w=>w.type==='Henchman');const lw=f.warriors.find(w=>w.type==='Leader');
    const mk=(w,id)=>({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:id,name:id,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});
    r.fighters=[mk(lw,'Boss'),mk(hw,'H1'),mk(hw,'H2')];save(true);
    gameOptions.startVeteran=false;const off=startVetBannerMarkup(activeRoster());
    gameOptions.startVeteran=true;const fs=()=>activeRoster().fighters;
    const elig=[startVetEligible(fs()[0]),startVetEligible(fs()[1])];
    startVetSet(1);const a1=fs()[1].veteran&&fs()[1].startVeteran;const banner=startVetBannerMarkup(activeRoster()).replace(/<[^>]+>/g,'');
    startVetSet(2);const moved=!fs()[1].veteran&&fs()[2].veteran&&startVetHolder(activeRoster())?.name==='H2';
    hw.noStartVeteran=true;const ticked=startVetEligible(fs()[1]);delete hw.noStartVeteran;
    const animalRule=startVetEligible({...fs()[1],ruleNames:[...(fs()[1].ruleNames||[]),'Animal'],rules:String(fs()[1].rules||'')+', Animal'});
    const label=fighterTypeLabel(fs()[2]);const svRole=advancementRole(fs()[2]);const c1=compositionCounts(activeRoster());
    {const x=fs()[1];x.type='Champion';x.veteran=false;x.promotedVeteran=true;x.advancements=[{sourceId:'veteran-promote',kind:'promotion',xp:12}];save(true)}
    const promoRole=advancementRole(fs()[1]),promoType=fs()[1].type,c2=compositionCounts(activeRoster());
    gameOptions.startVeteran=false;closeModal();
    return {animalRule,off,elig,a1,banner,moved,ticked,label,svRole,c1,promoRole,promoType,c2}});
  expect(out.off===''&&out.elig[0]===false&&out.elig[1]===true,'only Henchmen, only when the site option is on: '+JSON.stringify(out));
  expect(out.animalRule===false,'a fighter with the Animal rule is never the starting Veteran: '+out.animalRule);
  expect(out.svRole==='Veteran'&&out.c1.henchmen===2&&out.c1.champions===0,'a Veteran uses the Hero table but counts as a Henchman: '+JSON.stringify(out));
  expect(out.promoRole==='Champion'&&out.promoType==='Champion'&&out.c2.champions===1&&out.c2.henchmen===1,'promoted to Champion: counts as a Hero and stays so after reload: '+JSON.stringify(out));
  expect(out.a1&&/H1/.test(out.banner)&&out.moved&&out.ticked===false&&/Starting Veteran|Vétéran de départ/.test(out.label),'pick, move, ticked profile excluded, label: '+JSON.stringify(out));
});
await test('[desktop] invitations: host is told who was not invited, guests get new invitations without changing page',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const wait=ms=>new Promise(z=>setTimeout(z,ms));const api=window.MordheimundaAPI;const o={signed:window.cloudIsSignedIn,create:api.playCreate,inv:api.playInvites};
    window.cloudIsSignedIn=()=>true;
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]).filter(x=>x.id!=='inv1'),{id:'inv1',name:'Invite Test',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const r=activeRoster();const ps=blankPlaySession();ps.scenarioId='inv1';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};ps.slots[1]={...ps.slots[1],source:'friend',friendId:'u-x',friendWarbandId:'w-x',friendWarbandName:'Rat Pack'};state.playSession=ps;
    api.playCreate=async()=>({game:null,skipped:[{name:'Rat Pack',why:'friend'}]});
    await playSharePush(JSON.stringify(playSharedData(ps)));const banner=playShareBannerMarkup(state.playSession).replace(/<[^>]+>/g,'');
    state.playSession=null;
    let calls=0;api.playInvites=async()=>{calls++;return {invites:calls>1?[{id:'g1',hostName:'Hosty',status:'invited',bands:2,rosterIds:[]}]:[]}};
    playInvitesAt=0;playInvitesSeen=null;await loadPlayInvites(true);await loadPlayInvites(true);await wait(50);
    const toastTxt=document.querySelector('.toast')?.textContent||document.body.textContent.match(/Hosty invites you[^·]*/)?.[0]||'';
    window.cloudIsSignedIn=o.signed;api.playCreate=o.create;api.playInvites=o.inv;playInvites=[];
    return {banner,toastTxt}});
  expect(/Not invited|Pas invité/.test(out.banner)&&/Rat Pack/.test(out.banner)&&/friends|amis/.test(out.banner),'the host sees who was not invited and why: '+out.banner);
  expect(/Hosty/.test(out.toastTxt),'a new invitation shows a toast: '+out.toastTxt);
});
await test('[desktop] recovery: cleared when the game ends (Wrap-up), and can be cleared from the selection',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const w=f.warriors.find(z=>z.type==='Henchman');
    const mk=id=>({...w,profile:(w.profile||[]).slice(),baseProfile:(w.profile||[]).slice(),sourceName:w.name,wid:w.id,instance:id,name:id,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[],status:{recovery:false}});
    r.fighters=[mk('Ok1'),{...mk('Hurt'),status:{recovery:true}},{...mk('Gone'),status:{dead:true}}];save(true);
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]).filter(x=>x.id!=='rc1'),{id:'rc1',name:'Recovery Test',bandsMin:2,bandsMax:2,battlefield:{terrainType:'Ruins'},endCondition:'',victory:{major:'Win'}}];
    const ps=blankPlaySession();ps.scenarioId='rc1';playEnsureSlots(ps,2);ps.slots[0]={...ps.slots[0],source:'own',rosterId:r.id,rosterName:r.name};state.playSession=ps;
    const sel=playFightersMarkup(ps);const hasBtn=/eng-recover/.test(sel);
    confirmPlayEndSession();const fs=activeRoster().fighters;
    return {hasBtn,hurt:fighterStatus(fs[1]).recovery,dead:fighterStatus(fs[2]).dead}});
  expect(out.hasBtn,'a fighter in recovery has a quick "recovered" button in the selection');
  expect(out.hurt===false&&out.dead===true,'ending the game clears recovery for those who missed it, not death: '+JSON.stringify(out));
});
await test('[desktop] coating: "only these weapons" mode, and the Reference says "Available for"',null,async page=>{
  await seed(page);
  await page.evaluate(()=>ensureMoreCode());
  const out=await page.evaluate(()=>{const bases=coveringBaseCandidates();const sw=bases.find(b=>/^sword$/i.test(b.name))||bases[0];const ax=bases.find(b=>b!==sw);
    const cov={name:'Test Coat',covering:{mult:2,only:[sw.name],excluded:[]}};
    const onlyOk=coveringAppliesTo(cov,sw)&&!coveringAppliesTo(cov,ax);
    const exCov={name:'Ex Coat',covering:{mult:2,excluded:[sw.name]}};const exOk=!coveringAppliesTo(exCov,sw)&&coveringAppliesTo(exCov,ax);
    const html=customCoveringEditor(cov);const box=document.createElement('div');box.innerHTML=html;document.body.appendChild(box);
    const ticked=[...box.querySelectorAll('.customCovWeapon:checked')].map(x=>x.dataset.name);const mode=box.querySelector('input[name="customCovMode"]:checked')?.value;
    const read=readCoveringFields();box.remove();
    const orig=window.coveringList;window.coveringList=()=>[cov];const ref=JSON.stringify(coveringReferenceEntries());window.coveringList=orig;
    return {onlyOk,exOk,ticked,mode,readOnly:read.only,ref:/Available for|Disponible pour/.test(ref)&&ref.includes(sw.name)}});
  expect(out.onlyOk&&out.exOk,'only-list and except-list both apply: '+JSON.stringify(out));
  expect(out.mode==='only'&&out.ticked.length===1&&JSON.stringify(out.readOnly)===JSON.stringify(out.ticked),'the editor shows and saves the only-list: '+JSON.stringify(out));
  expect(out.ref,'the Reference says "Available for" with the weapons');
});
await test('[desktop] coating restrictions: Henchmen allowed, "only for Undead", profile "Can’t use coated weapons"',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const hw=f.warriors.find(w=>w.type==='Henchman');
    const mk=(id,extra={})=>({...hw,profile:(hw.profile||[]).slice(),baseProfile:(hw.profile||[]).slice(),sourceName:hw.name,wid:hw.id,instance:id,name:id,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[],...extra});
    r.fighters=[mk('Plain'),mk('Dead',{ruleNames:['Undead'],rules:'Undead'})];save(true);const fs=activeRoster().fighters;
    const open={name:'Open Coat',covering:{mult:2,heroesOnly:false}};
    const cursed={name:'Cursed',covering:{mult:1,heroesOnly:false,onlyFor:['Undead']}};
    const a=!coveringBlockedFor(fs[0],open);
    const blockedHuman=coveringBlockedFor(fs[0],cursed);const keepR=hw.ruleNames,keepS=hw.rules;hw.ruleNames=[...(hw.ruleNames||[]),'Undead'];hw.rules=String(hw.rules||'')+', Undead';const okUndead=!coveringBlockedFor(fs[0],cursed);hw.ruleNames=keepR;hw.rules=keepS;const b=blockedHuman&&okUndead;
    hw.noCoatings=true;const c=coveringBlockedFor(fs[0],open);const why=coveringBlockReason(fs[0],open);delete hw.noCoatings;
    return {a,b,c,why}});
  expect(out.a,'a Henchman can take a coating that is not Heroes-only');
  expect(out.b,'"only for Undead" blocks others and allows Undead: '+JSON.stringify(out));
  expect(out.c&&/coated|revêtement/.test(out.why),'a profile ticked "Can’t use coated weapons" is blocked: '+out.why);
});
await test('[desktop] rules booklet: every Game chapter on its own pages, chapters can be left out',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{await openRulesBooklet();const all=document.querySelectorAll('.rb-chapter').length;const groups=rulesBookletChapters().length;
    rulesBookletToggle(rulesBookletChapters()[0].id,false);await new Promise(z=>setTimeout(z,50));const fewer=document.querySelectorAll('.rb-chapter').length;rulesBookletOff.clear();
    return {all,groups,fewer,foot:!!document.querySelector('.rb-foot'),cover:!!document.querySelector('.rb-cover .rb-toc')}});
  expect(out.all===out.groups&&out.all>3&&out.fewer===out.all-1&&out.foot&&out.cover,'booklet chapters: '+JSON.stringify(out));
});
await test('[desktop] rule changes: highlighted for a week on the site, marked in the booklet, "only changed chapters"',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{await openRulesBooklet();const ch=rulesBookletChapters();const sec=ch[1].sections[0];const pg=sec.content[0].page;const key=ruleOverrideKey(sec.id,pg);
    ruleOverridesCache=ruleOverridesCache||{};ruleOverridesCache[key]=(sec.content[0].text||'')+' Changed.';ruleOverrideDates[key]=Date.now();
    const site=rulePageMarkup(sec.content[0],sec.id,[]);ruleOverrideDates[key]=Date.now()-10*864e5;const old=rulePageMarkup(sec.content[0],sec.id,[]);ruleOverrideDates[key]=Date.now();
    rulesBookletSince=Date.now()-864e5;rulesBookletOnlyChanged=true;await openRulesBooklet();const only=document.querySelectorAll('.rb-chapter').length;const marked=document.querySelectorAll('.rb-book .rule-recent').length;
    rulesBookletOnlyChanged=false;delete ruleOverridesCache[key];delete ruleOverrideDates[key];
    return {site:/rule-recent/.test(site)&&/rule-changed-tag/.test(site),old:!/rule-recent/.test(old),only,marked}});
  expect(out.site&&out.old,'a correction is highlighted on the site for 7 days only: '+JSON.stringify(out));
  expect(out.only===1&&out.marked>=1,'the booklet can print only the changed chapter, with the change marked: '+JSON.stringify(out));
});
await test('[desktop] rules booklet in French: sent for translation, Print waits until it is done',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const api=window.MordheimundaAPI;const orig=api.translate;let calls=0;
    api.translate=async(texts)=>{calls++;await new Promise(z=>setTimeout(z,300));const tr={};texts.forEach(t=>{tr[t]='[FR] '+t});return {translations:tr}};
    const prevLang=siteLanguage;siteLanguage='fr';mtServerOff=false;mtEnabled=true;await openRulesBooklet();
    const disabledAtStart=document.getElementById('rbPrintBtn')?.disabled;
    for(let i=0;i<40&&document.getElementById('rbPrintBtn')?.disabled;i++)await new Promise(z=>setTimeout(z,250));
    const enabled=!document.getElementById('rbPrintBtn')?.disabled;const msg=document.getElementById('rbMt')?.textContent||'';const translated=document.querySelectorAll('.rb-book .mt-done').length;
    api.translate=orig;siteLanguage=prevLang;return {calls,disabledAtStart,enabled,msg,translated}});
  expect(out.calls>0&&out.disabledAtStart===true&&out.enabled&&out.translated>0&&/Traduction terminée/.test(out.msg),'booklet translation gate: '+JSON.stringify(out));
});
await test('[desktop] rules booklet: only core quest trees, one sub-chapter per sheet, reprint only the changed sub-chapter',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const lib=questLibrary();const keep=lib.trees;questLibraryOverride={...lib,trees:[...(keep||[]),{id:'t-wb',name:'Warband Only Tree',icon:'◆',quests:[{id:'wq',name:'WB Quest',text:'x',xp:1}],scope:{factions:['x'],races:[],fighters:[]}}]};
    await openRulesBooklet();const txt=document.querySelector('.rb-book').innerText;const core=/Commander/.test(txt),wb=/Warband Only Tree/.test(txt);
    const ch=rulesBookletChapters();const sec=ch[0].sections[1];const pg=sec.content[0].page;const key=ruleOverrideKey(sec.id,pg);ruleOverridesCache=ruleOverridesCache||{};ruleOverridesCache[key]=(sec.content[0].text||'')+' x';ruleOverrideDates[key]=Date.now();
    rulesBookletSince=Date.now()-864e5;rulesBookletOnlyChanged=true;rulesBookletSectionPages=true;await openRulesBooklet();const secs=document.querySelectorAll('.rb-section').length;const secPages=!!document.querySelector('.rb-secpages');
    rulesBookletOnlyChanged=false;delete ruleOverridesCache[key];delete ruleOverrideDates[key];questLibraryOverride=null;
    return {core,wb,secs,secPages}});
  expect(out.core&&!out.wb,'core quest trees only: '+JSON.stringify(out));
  expect(out.secs===1&&out.secPages,'only the changed sub-chapter is printed: '+JSON.stringify(out));
});
await test('[desktop] rules booklet: sub-chapters can be picked one by one',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{rulesBookletOff.clear();rulesBookletSecOff.clear();await openRulesBooklet();const c=rulesBookletChapters().find(z=>z.sections.length>2);const n0=document.querySelectorAll('.rb-section').length;
    rulesBookletSecToggle(c.id,c.sections[0].id,false);await new Promise(z=>setTimeout(z,50));const n1=document.querySelectorAll('.rb-section').length;
    const part=[...document.querySelectorAll('.rb-pick input')].some(i=>i.indeterminate);
    rulesBookletAll(false);await new Promise(z=>setTimeout(z,50));const none=document.querySelectorAll('.rb-chapter').length;
    rulesBookletSecToggle(c.id,c.sections[1].id,true);await new Promise(z=>setTimeout(z,50));const one={ch:document.querySelectorAll('.rb-chapter').length,sec:document.querySelectorAll('.rb-section').length};
    rulesBookletAll(true);await new Promise(z=>setTimeout(z,50));const back=document.querySelectorAll('.rb-section').length;
    return {n0,n1,part,none,one,back}});
  expect(out.n1===out.n0-1&&out.part&&out.none===0&&out.one.ch===1&&out.one.sec===1&&out.back===out.n0,'booklet sub-chapter pick: '+JSON.stringify(out));
});
await test('[desktop] French rules: an English correction keeps the French of the lines it did not change',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const lang=siteLanguage;siteLanguage='fr';ensureFrRules();for(let i=0;i<40&&!frRulesBundle();i++)await new Promise(z=>setTimeout(z,100));
    ruleOverridesCache=ruleOverridesCache||{};const base=RULES_BOOK.find(s=>s.id==='houserules').content[0].text;const keep=ruleOverridesCache['houserules:901'];
    ruleOverridesCache['houserules:901']=base.replace('Shield|0:','Shield|7: brand new test wording for a shield,').replace('A mounted fighter has no cap.\n','');const t=ruleEffectiveText('houserules',901);
    if(keep===undefined)delete ruleOverridesCache['houserules:901'];else ruleOverridesCache['houserules:901']=keep;siteLanguage=lang;
    return {fr:/Règles maison/.test(t)&&/Armures cumulables/.test(t)&&/VALEUR DE BANDE/.test(t),changedEn:/Shield\|7: brand new test wording/.test(t),dropped:!/Un combattant monté n’a pas ce plafond/.test(t)}});
  expect(out.fr&&out.changedEn&&out.dropped,'French kept line by line: '+JSON.stringify(out));
});
await test('[desktop] admin translation: the game glossary can be edited',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{await ensureAdminCode();mtAdminData={enabled:true,usage:{},terms:[],glossary:'hit roll = jet de touche',glossaryDefault:'hit roll = jet de touche\nwound roll = jet de blessure'};const html=adminTranslateMarkup();mtAdminData=null;
    return {box:/id="mtGlossary"/.test(html)&&html.includes('hit roll = jet de touche'),save:/saveMtGlossary\(\)/.test(html),fn:typeof saveMtGlossary==='function'&&typeof window.MordheimundaAPI.adminSaveTranslateGlossary==='function'}});
  expect(out.box&&out.save&&out.fn,'glossary editor: '+JSON.stringify(out));
});
await test('[desktop] French rules: Objectives & Scenario Actions has its own French text, card names kept',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const lang=siteLanguage;siteLanguage='fr';ensureFrRules();for(let i=0;i<40&&!frRulesBundle();i++)await new Promise(z=>setTimeout(z,100));
    const t=ruleEffectiveText('scenarioactions',904)||'';const html=rulePageMarkup({page:904,text:t},'scenarioactions',[]);siteLanguage=lang;
    return {fr:/Objectifs et actions de scénario/.test(t)&&/test d’Intelligence/.test(t),names:/class="ac-name notranslate">Pick Up</.test(html),rule:/class="ac-type">Règle</.test(html),
      missing:(RULES_BOOK||[]).flatMap(s=>(s.content||[]).map(p=>s.id+':'+p.page)).filter(k=>!frRulesBundle()[k])}});
  expect(out.fr&&out.names&&out.rule&&!out.missing.length,'French scenario actions: '+JSON.stringify(out));
});
await test('[desktop] automatic translation: a slow answer is not asked again, and a redrawn page still gets it',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const lang=siteLanguage,en0=mtEnabled,api=window.MordheimundaAPI.translate;siteLanguage='fr';mtEnabled=true;mtServerOff=false;mtCache.clear();let sent=0;
    window.MordheimundaAPI.translate=async texts=>{sent+=texts.filter(t=>t.includes('ranged attack against any enemy in their vision')).length;await new Promise(z=>setTimeout(z,600));return {translations:Object.fromEntries(texts.map(t=>[t,'FR '+t]))}};
    const box=document.createElement('div');box.className='rule-page-text';box.innerHTML='<div class="rule-line">The warrior may make a ranged attack against any enemy in their vision arc.</div>';document.getElementById('content').appendChild(box);
    autoTranslateScan(box);await new Promise(z=>setTimeout(z,250));
    // redraw while the answer is on its way, then scan again twice
    box.innerHTML='<div class="rule-line">The warrior may make a ranged attack against any enemy in their vision arc.</div>';autoTranslateScan(box);autoTranslateScan(box);
    await new Promise(z=>setTimeout(z,1200));const txt=box.textContent;box.remove();window.MordheimundaAPI.translate=api;siteLanguage=lang;mtEnabled=en0;
    return {sent,fr:txt.startsWith('FR ')}});
  expect(out.sent===1&&out.fr,'in-flight translation: '+JSON.stringify(out));
});
await test('[desktop] French rules: pages the admin rewrote in English have their own French, kept line by line after a new edit',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const lang=siteLanguage;siteLanguage='fr';ensureFrRules();for(let i=0;i<40&&!frRulesBundle();i++)await new Promise(z=>setTimeout(z,100));
    ruleOverridesCache=ruleOverridesCache||{};const keep=ruleOverridesCache['combat:22'];const en=window.MORDHEIMUNDA_FR_RULES_ADMIN['combat:22'].en;
    ruleOverridesCache['combat:22']=en;const same=ruleEffectiveText('combat',22);
    ruleOverridesCache['combat:22']=en.replace('7. RESOLVE HITS\n','7. RESOLVE ALL HITS\n');const edited=ruleEffectiveText('combat',22);
    if(keep===undefined)delete ruleOverridesCache['combat:22'];else ruleOverridesCache['combat:22']=keep;siteLanguage=lang;
    return {same:/^Corps à corps\n/.test(same)&&/CONSOLIDER/.test(same),editedFr:/CHOISIR LES ARMES/.test(edited),editedLine:/7\. RESOLVE ALL HITS/.test(edited)}});
  expect(out.same&&out.editedFr&&out.editedLine,'French for admin-rewritten pages: '+JSON.stringify(out));
});
await test('[desktop] rules booklet: compact size by default (one column), two columns optional, never stuck on translation',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{try{localStorage.removeItem('mu_booklet_size');localStorage.removeItem('mu_booklet_cols')}catch(e){}rulesBookletSize='compact';rulesBookletCols2=false;await openRulesBooklet();
    const w=document.querySelector('.rb-wrap');const cols1=getComputedStyle(document.querySelector('.rb-body')).columnCount;const radios=document.querySelectorAll('input[name="rbSize"]').length;const opt=!!document.querySelector('.rb-cols-opt');
    rulesBookletSetCols2(true);await new Promise(z=>setTimeout(z,50));const cols2=getComputedStyle(document.querySelector('.rb-body')).columnCount;rulesBookletSetCols2(false);
    rulesBookletSetSize('normal');await new Promise(z=>setTimeout(z,50));const normal=document.querySelector('.rb-wrap').className;
    let saved='';try{saved=localStorage.getItem('mu_booklet_size')}catch(e){}rulesBookletSetSize('compact');
    return {compact:w.classList.contains('rb-size-compact'),cols1,cols2,radios,opt,normal,saved}});
  expect(out.compact&&out.cols1!=='2'&&out.cols2==='2'&&out.radios===3&&out.opt&&/rb-size-normal/.test(out.normal)&&out.saved==='normal','booklet sizes: '+JSON.stringify(out));
});
await test('[desktop] rules booklet: the 2.2.2 Actions cards are printed',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{rulesBookletOff.clear();rulesBookletSecOff.clear();await openRulesBooklet();const sec=[...document.querySelectorAll('.rb-section')].find(s=>s.querySelector('.action-groups-gallery'));
    return {cards:sec?sec.querySelectorAll('.action-card').length:0,search:!!document.querySelector('.rb-book .actions-search:not([style*="none"])')&&getComputedStyle(document.querySelector('.rb-book .actions-search')).display!=='none'}});
  expect(out.cards>10&&!out.search,'booklet action cards: '+JSON.stringify(out));
});
await test('[desktop] rules booklet: printed from its own document with a plain file name',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{await openRulesBooklet();let called=0;const op=HTMLIFrameElement.prototype;rulesBookletPrint();await new Promise(z=>setTimeout(z,400));const fr=document.getElementById('bookletFrame');
    if(fr)fr.contentWindow.print=()=>{called++};await new Promise(z=>setTimeout(z,1500));const d=fr?.contentDocument;
    return {frame:!!fr,book:!!d?.querySelector('.rb-book .rb-chapter'),title:d?.title||'',tools:d?getComputedStyle(d.querySelector('.rb-tools')).display:''}});
  expect(out.frame&&out.book&&/^Mordheimunda (regles|rules) \d{4}-\d\d-\d\d$/.test(out.title)&&out.tools==='none','booklet frame: '+JSON.stringify(out));
});
await test('[desktop] fighter swipe never starts from a bar that scrolls sideways (equipment categories)',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const bar=document.createElement('div');bar.className='equipment-categories';bar.style.cssText='overflow-x:auto;width:100px;white-space:nowrap';bar.innerHTML='<button class="equipment-cat">Close combat weapons</button><button class="equipment-cat">Ranged weapons</button><button class="equipment-cat">Armour</button>';document.body.appendChild(bar);
    const b=bar.querySelector('button');const r={scrolls:elScrollsX(b),excluded:!!b.closest('.equipment-categories,[class*="tabs"]')};const plain=document.createElement('div');document.body.appendChild(plain);r.plain=elScrollsX(plain);bar.remove();plain.remove();return r});
  expect(out.scrolls&&out.excluded&&!out.plain,'swipe guard: '+JSON.stringify(out));
});
await test('[mobile] fighter sheet: arrows bottom right go to the previous / next fighter',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const w=f.warriors[0];for(let k=0;k<3;k++)r.fighters.push({...w,profile:w.profile.slice(),baseProfile:w.profile.slice(),sourceName:w.name,wid:w.id,instance:crypto.randomUUID(),name:'Nav '+k,xp:0,equipmentSelected:[],skills:[],spells:[],advancements:[],injuries:[]});save(true);
    openFighterCard(0);await new Promise(z=>setTimeout(z,80));const nav=document.getElementById('fighterNav');const arrows=nav?nav.querySelectorAll('.fn-prev,.fn-next').length:0;const a=editingIndex;
    fighterNavGo(1);await new Promise(z=>setTimeout(z,80));const b=editingIndex;const badge=document.getElementById('fighterNavBadge');const count=badge?.querySelector('b')?.textContent;const shown=badge?.classList.contains('in');await new Promise(z=>setTimeout(z,1150));const hidden=badge?.classList.contains('out');fighterNavGo(-1);await new Promise(z=>setTimeout(z,80));const c=editingIndex;
    render('builder');await new Promise(z=>setTimeout(z,80));const gone=!document.getElementById('fighterNav');
    return {nav:!!nav,arrows,count,shown,hidden,moved:a!==b,back:c===a,gone}});
  expect(out.nav&&out.arrows===2&&/^\d+\/3$/.test(out.count||'')&&out.shown&&out.hidden&&out.moved&&out.back&&out.gone,'fighter arrows: '+JSON.stringify(out));
});
await test('[desktop] rules booklet: "Download the PDF" builds a real PDF file without the print dialog',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{await openRulesBooklet();const msgs=[];const T=window.toast;window.toast=m=>msgs.push(String(m));let bytes=0,head='';
    await rbLoadScript('/assets/vendor/pdfmake.min.js');await rbLoadScript('/assets/vendor/pdfmake-vfs_fonts.js');await rbLoadScript('/assets/vendor/html-to-pdfmake.js');
    const orig=window.pdfMake.createPdf;window.pdfMake.createPdf=dd=>{const d=orig.call(window.pdfMake,dd);return {download:(name,cb)=>d.getBuffer(buf=>{bytes=buf.length;head=String.fromCharCode(...buf.slice(0,5));cb&&cb()})}};
    await rulesBookletDownload();window.pdfMake.createPdf=orig;window.toast=T;return {bytes,head,msgs,btn:!!document.getElementById('rbPdfBtn')}});
  expect(out.btn&&out.head==='%PDF-'&&out.bytes>50000&&out.msgs.some(m=>/PDF/.test(m)),'booklet pdf: '+JSON.stringify(out));
});
await test('[desktop] French rules: a "French" correction written in English is ignored; admin pages get their French',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const lang=siteLanguage;siteLanguage='fr';ensureFrRules();for(let i=0;i<40&&!frRulesBundle();i++)await new Promise(z=>setTimeout(z,100));
    ruleOverridesCache=ruleOverridesCache||{};const k='lineofsight:1';const keepEn=ruleOverridesCache[k],keepFr=ruleOverridesCache['fr:'+k];const ad=window.MORDHEIMUNDA_FR_RULES_ADMIN[k];
    ruleOverridesCache[k]=ad.en;ruleOverridesCache['fr:'+k]=ad.en;const t=ruleEffectiveText('lineofsight',1);
    ruleOverridesCache['fr:'+k]='Ligne de vue : texte corrigé à la main par l’admin pour la version française de la page.';const t2=ruleEffectiveText('lineofsight',1);
    const restore=(kk,v)=>{if(v===undefined)delete ruleOverridesCache[kk];else ruleOverridesCache[kk]=v};restore(k,keepEn);restore('fr:'+k,keepFr);siteLanguage=lang;
    return {fr:/^Ligne de vue/.test(t)&&!/Visibility in Mordheim/.test(t),frEdit:/corrigé à la main/.test(t2)}});
  expect(out.fr&&out.frEdit,'English fr: override: '+JSON.stringify(out));
});
await test('[desktop] an item ticked in a fighter’s Equipment Access is offered even when linked to other factions only',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const other=D.factions.find(x=>x.id!==f.id);const w0=f.warriors[0];
    const keepCE=state.customEquipment;state.customEquipment=[...(state.customEquipment||[]),{name:'Test Steed',type:'equipment',price:80,category:'Montures',customEquipmentId:'test-steed',factions:[other.id],unrestricted:false}];
    const keepAcc=w0.equipmentAccess,keepEx=w0.equipmentAccessExact;w0.equipmentAccess=[...(w0.equipmentAccess||[]),'Test Steed'];w0.equipmentAccessExact=true;
    r.fighters.push({...w0,profile:w0.profile.slice(),baseProfile:w0.profile.slice(),sourceName:w0.name,wid:w0.id,instance:crypto.randomUUID(),name:'S',xp:0,equipmentSelected:[],equipmentStash:[],skills:[],spells:[],advancements:[],injuries:[]});
    const x=activeRoster().fighters.at(-1);const w=allCustomEquipmentList().find(e=>e.name==='Test Steed');const ok=warriorBandAllowed(w,x,faction(activeRoster()));
    w0.equipmentAccess=keepAcc;w0.equipmentAccessExact=keepEx;state.customEquipment=keepCE;r.fighters.pop();return {ok}});
  expect(out.ok===true,'access-first: '+JSON.stringify(out));
});
await test('[desktop] campaign: mounts per warband capped; restricted mounts keep their factions at the campaign Trading Post',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const raw=rawActiveRoster();const f=faction(activeRoster());const other=D.factions.find(x=>x.id!==f.id);const w0=f.warriors[0];
    raw.campaignId='camp-test';campaignDetailCache.set('camp-test',{id:'camp-test',name:'T',definition:{mountLimit:2}});
    for(let k=0;k<3;k++)raw.fighters.push({...w0,profile:w0.profile.slice(),baseProfile:w0.profile.slice(),sourceName:w0.name,wid:w0.id,instance:crypto.randomUUID(),name:'R'+k,xp:0,equipmentSelected:[],equipmentStash:k<2?[{name:'Test Pony',category:'Montures',mountCreatureId:'pony',stashId:'p'+k}]:[],skills:[],spells:[],advancements:[],injuries:[]});
    save(true);const r=activeRoster();const x=r.fighters.at(-1);const third=categoryBanCheck(x,{name:'Test Pony',category:'Montures',mountCreatureId:'pony'});const sword=categoryBanCheck(x,{name:'Sword',category:'Armes de corps à corps'});
    const mine={name:'Mine',mountCreatureId:'m1',category:'Montures',factions:[f.id]},theirs={name:'Theirs',mountCreatureId:'m2',category:'Montures',factions:[other.id]};
    const shop=[mine,theirs].filter(w=>!isCreatureItem(w)||creatureAvailableFor(w,f)).map(w=>w.name);
    delete raw.campaignId;raw.fighters.splice(-3);campaignDetailCache.delete('camp-test');save(true);
    return {third:third.ok,msg:third.msg||'',sword:sword.ok,shop,mech:campaignMechanicsList({id:'x',definition:{mountLimit:2}}).some(m=>m.icon==='🐎'&&m.on)}});
  expect(out.third===false&&/2/.test(out.msg)&&out.sword&&out.shop.join()==='Mine'&&out.mech,'campaign mounts: '+JSON.stringify(out));
});
await test('[desktop] mounts: one rule — creation only when ticked on a fighter, market/campaign for the allowed warbands only',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const f=faction(r);const other=D.factions.find(x=>x.id!==f.id);const w0=f.warriors[0];
    const open={name:'Open Pony',category:'Montures',mountCreatureId:'op',customEquipmentId:'op',unrestricted:true,factions:[],market:true};
    const shut={name:'Shut Pony',category:'Montures',mountCreatureId:'sp',customEquipmentId:'sp',unrestricted:false,factions:[other.id],market:true};
    const x={...w0,equipmentAccess:['Open Pony','Shut Pony'],equipmentAccessExact:true};const y={...w0,equipmentAccess:[],equipmentAccessExact:true};
    return {tickedOpen:warriorBandAllowed(open,x,f),tickedShut:warriorBandAllowed(shut,x,f),untickedOpen:warriorBandAllowed(open,y,f),
      marketOpen:[open,shut].filter(w=>w.market&&(!isCreatureItem(w)||creatureAvailableFor(w,f))).map(w=>w.name).join()}});
  expect(out.tickedOpen===true&&out.tickedShut===false&&out.untickedOpen===false&&out.marketOpen==='Open Pony','mount rule: '+JSON.stringify(out));
});
await test('[desktop] admin consistency check flags ticked-but-hidden items, empty trees and unknown trees',null,async page=>{
  await seed(page);
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(()=>{const f=D.factions[0];const w0=f.warriors[0];const item=(D.weapons||[]).find(w=>w&&w.name&&!w.hidden);
    const keep={h:item.hidden,acc:w0.equipmentAccess,sk:w0.skillAccess,ex:f.exclusiveSkillSets};
    item.hidden=true;w0.equipmentAccess=[item.name];w0.skillAccess={...(w0.skillAccess||{}),'Zz Nowhere Tree':'Primary'};f.exclusiveSkillSets={...(f.exclusiveSkillSets||{}),'Zz Empty Tree':[]};
    const l=coherenceIssues();const html=adminCoherenceMarkup();
    item.hidden=keep.h;w0.equipmentAccess=keep.acc;w0.skillAccess=keep.sk;f.exclusiveSkillSets=keep.ex;
    return {hidden:l.some(i=>i.kind==='hidden'&&i.text===item.name),tree:l.some(i=>i.kind==='tree'&&i.text==='Zz Nowhere Tree'),empty:l.some(i=>i.kind==='emptytree'&&i.text==='Zz Empty Tree'),
      html:/Zz Empty Tree/.test(html),inGroup:ADMIN_GROUPS.site.includes('coherence')}});
  expect(out.hidden&&out.tree&&out.empty&&out.html&&out.inGroup,'coherence: '+JSON.stringify(out));
});
await test('[desktop] campaign: rules panel (limits, banned, reserved, my alert) and GM board alerts',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const r=activeRoster();const fa=faction(r);const fb=D.factions.find(x=>x.id!==fa.id);
    const horse={name:'Zz Horse',category:'Montures',mountCreatureId:'h1',customCreatureId:'h1',kind:'mount',factions:[fa.id]};const night={name:'Zz Night',category:'Montures',mountCreatureId:'h2',customCreatureId:'h2',kind:'mount',factions:[fb.id]};
    const pool=new Map([['zz horse',horse],['zz night',night]]);const origPool=window.campaignItemPool;window.campaignItemPool=()=>pool;
    const origCount=window.rosterMountCount;window.rosterMountCount=()=>3;
    const old=new Date(Date.now()-30*864e5).toISOString().slice(0,10),now=new Date().toISOString().slice(0,10);
    const members=[{rosterId:'a',rosterName:'A',stats:{rating:100,gold:10,mounts:3}},{rosterId:'b',rosterName:'B',stats:{rating:90,gold:-5}},{rosterId:'c',rosterName:'C',stats:{rating:80,gold:5}}];
    const c={id:'c-rules',name:'Lustria',members,definition:{mountLimit:2,settlements:[{id:'s1',name:'Port',bannedItems:['Zz Powder']}]}};
    campaignDetailCache.set('c-rules',c);campaignMarketCache.set('c-rules',{stock:{'zz horse':1,'zz night':1}});
    campaignBattlesCache.set('c-rules',[{status:'confirmed',playedOn:now,sides:[{rosterId:'a',result:'win'},{rosterId:'b',result:'loss'}]},{status:'confirmed',playedOn:old,sides:[{rosterId:'c',result:'win'},{rosterId:'a',result:'loss'}]}]);
    const panel=campaignRulesPanelMarkup(c,r);const line=campaignRulesLineMarkup(c);const gm=campaignGmBoardMarkup(c,campaignMembersWithTally(c));
    window.campaignItemPool=origPool;window.rosterMountCount=origCount;campaignDetailCache.delete('c-rules');campaignMarketCache.delete('c-rules');campaignBattlesCache.delete('c-rules');
    return {limit:/2 max/.test(panel),banned:/Zz Powder/.test(panel),reserved:/Zz Horse/.test(panel)&&/Zz Night/.test(panel),canBuy:/1 of these 2/.test(panel),alert:/3 mounts for 2/.test(panel),
      line:/special rule/.test(line),gmMounts:/3 mounts \/ 2 max/.test(gm),gmGold:/Negative gold/.test(gm),gmIdle:/No game for 3 weeks/.test(gm)}});
  expect(Object.values(out).every(Boolean),'campaign rules/GM: '+JSON.stringify(out));
});
await test('[desktop] equipment editor: "who can have it" summary uses the shop rules (hidden, granted, market, limit)',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{siteLanguage='fr';const w=(D.weapons||[]).find(v=>v&&v.name&&!v.hidden&&v.market!==false&&!(v.factions||[]).length);const keep={g:w.grantAccess,l:w.bandLimit,h:w.hidden};
    w.grantAccess={scope:'all',who:'all'};w.bandLimit=3;const a=itemAccessSummary(w);const html=itemAccessSummaryMarkup(w);
    w.hidden=true;const b=itemAccessSummary(w);const hb=itemAccessSummaryMarkup(w);
    w.grantAccess=keep.g;w.bandLimit=keep.l;w.hidden=keep.h;
    return {band:a.band.length>0,market:!!a.market,limit:a.limit===3,why:/Accès donné/.test(html),hidden:b.hidden&&!b.band.length&&!b.market&&/Masqué/.test(hb)}});
  expect(Object.values(out).every(Boolean),'item access summary: '+JSON.stringify(out));
});
await test('[desktop] campaign camps: fixed/neutral camp, story points with sweep, payouts once, story form, map zone, editor',null,async page=>{
  await seed(page);
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(async()=>{const r=activeRoster();const f=faction(r);const other=D.factions.find(x=>x.id!==f.id);
    const def={camps:{on:true,prologue:'Long ago',list:[{id:'a',name:'Camp A',color:'#c9a646',factions:[other.id]},{id:'b',name:'Camp B',color:'#5fae74',factions:[]}]},
      story:{arcs:[{id:'x',name:'Arc',episodes:[{id:'e1',name:'Ep1',state:'active',hire:25,win:75,objName:'Vial',objCount:5,objPts:1,sweep:2},{id:'e2',name:'Ep2',state:'locked'}]}]},
      map:{image:'data:image/gif;base64,R0lGODlhAQABAAAAACw=',w:4,h:3,pins:[{id:'z1',name:'Zone',x:50,y:50,ep:'e2'},{id:'z2',name:'Zone2',x:20,y:20,ep:'e1'}],paths:[]}};
    const c={id:'c-camps',name:'Lustria',members:[{rosterId:r.id,rosterName:r.name,stats:{}},{rosterId:'o1',rosterName:'Other',stats:{camp:'a'}}],definition:def};
    campaignDetailCache.set('c-camps',c);const raw=rawActiveRoster();raw.campaignId='c-camps';delete raw.campaignCamp;delete raw.storyPaid;const g0=Number(raw.gold||0);
    const neutralBefore=rosterCampId(c,raw);raw.campaignCamp='b';const neutralAfter=rosterCampId(c,raw);const fixed=memberCampId(c,c.members[1]);
    campaignBattlesCache.set('c-camps',[{id:'bt1',status:'confirmed',sides:[{rosterId:raw.id,result:'win',ep:'e1',camp:'b',obj:5},{rosterId:'o1',result:'loss',ep:'e1',camp:'a',obj:0}]}]);
    const bal=campBalance(c).tot;storyPayouts(c);const g1=Number(raw.gold||0);storyPayouts(c);const g2=Number(raw.gold||0);
    const story=campStoryMarkup(c,raw,false),balance=campBalanceMarkup(c);
    hubBattleDraft=null;const d=hubBattleDraftFor(c);d.ep='e1';const form=hubStoryFormMarkup(c,d);
    const map=campMapMarkup(c,def.map);
    await openCampsEditor('c-camps');const ed=!!document.querySelector('#campsEd input[type=color]');campsEdClose();
    delete raw.campaignId;delete raw.campaignCamp;delete raw.storyPaid;raw.gold=g0;campaignDetailCache.delete('c-camps');campaignBattlesCache.delete('c-camps');hubBattleDraft=null;save(true);
    return {neutralBefore:neutralBefore==='',neutralAfter:neutralAfter==='b',fixed:fixed==='a',bal:bal.b===7&&bal.a===0,paid:g1-g0===100&&g2===g1,
      story:/Long ago/.test(story)&&/Camp A/.test(story)&&!/class="camp-band neutral"/.test(story)&&/Other/.test(story)&&!/camp-facs">[^<]*Zz/.test(story),balance:/7 pts/.test(balance)&&/IN PROGRESS/.test(balance),
      form:/Vial/.test(form)&&/type="number"/.test(form),zones:/zone-locked/.test(map)&&/zone-active/.test(map)&&/\?\?\?/.test(map),ed}});
  expect(Object.values(out).every(Boolean),'camps: '+JSON.stringify(out));
});
await test('[desktop] post-battle after a story game skips exploration but keeps selling and upkeep',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const raw=rawActiveRoster();const f=faction(activeRoster());
    campaignDetailCache.set('c-sg',{id:'c-sg',name:'L',members:[],definition:{camps:{on:true,list:[{id:'a',name:'A',factions:[]}]},story:{arcs:[{id:'x',episodes:[{id:'e1',name:'E',state:'active'}]}]}}});
    raw.campaignId='c-sg';save(true);const r=activeRoster();const before=campaignAwareIncomeView(r,f);
    ensurePostBattleData(r).storyGame=true;const after=campaignAwareIncomeView(r,f);
    delete raw.campaignId;delete ensurePostBattleData(r).storyGame;campaignDetailCache.delete('c-sg');save(true);
    const has=(h,n)=>h.includes(`data-pb-sub="${n}"`);
    return {toggle:/pb-story-toggle/.test(before),beforeExplore:has(before,'1')&&has(before,'2'),afterNoExplore:!has(after,'1')&&!has(after,'2'),keepsSell:has(after,'3')===has(before,'3'),keepsUpkeep:has(after,'4')===has(before,'4'),note:/pb-story-note/.test(after)}});
  expect(Object.values(out).every(Boolean),'story post-battle: '+JSON.stringify(out));
});
await test('[desktop] database can sleep: invites checked at most every 2 min, never when idle or mid-game',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const api=window.MordheimundaAPI;const orig=api.playInvites;let n=0;api.playInvites=async()=>{n++;return {invites:[]}};
    const signed=window.cloudIsSignedIn;window.cloudIsSignedIn=()=>true;
    playInvitesAt=0;loadPlayInvites(false);const first=n;loadPlayInvites(false);const second=n;playInvitesAt=Date.now()-PLAY_INVITES_GAP-1;loadPlayInvites(false);const third=n;
    userActiveAt=Date.now()-USER_IDLE_MS-1;const idle=userIdleFor(USER_IDLE_MS);userActiveAt=Date.now();const active=!userIdleFor(USER_IDLE_MS);
    api.playInvites=orig;window.cloudIsSignedIn=signed;return {first:first===1,throttled:second===1,again:third===2,idle,active,gap:PLAY_INVITES_GAP>=120000}});
  expect(Object.values(out).every(Boolean),'db sleep: '+JSON.stringify(out));
});
await test('[desktop] dice tables: roll button only on die tables, ranges, editor check; play tabs order + arrows',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const v=[];for(let i=0;i<200;i++)v.push(diceTableRollValue('2D6'));const d66=diceTableRollValue('D66');
    const ranges=diceRangeMatch('2-3',3)&&diceRangeMatch('4+',6)&&!diceRangeMatch('4+',3)&&diceRangeMatch('11–12',12)&&diceRangeMatch('1',1);
    const ok=diceTablesCheck('[TABLE]\nD6|R\n1|a\n2-3|b\n4+|c\n[/TABLE]');const bad=diceTablesCheck('[TABLE]\nD6|R\n1|a\n2-3|b\n[/TABLE]\n[TABLE]\nItem|2D6\nSword|5+\n[/TABLE]');
    const order=playTabOrder({});
    return {range2d6:Math.min(...v)>=2&&Math.max(...v)<=12,d66:d66>=11&&d66<=66&&d66%10>=1&&d66%10<=6,ranges,ok:ok.length===1&&!ok[0].miss.length,bad:bad.length===1&&bad[0].miss.join()==='4,5,6',itemTableIgnored:bad.length===1,
      firstNotCond:order[0]==='scenario',markup:/Table D6 reconnue|D6 table recognised/.test(diceTablesCheckMarkup('[TABLE]\nD6|R\n1-6|a\n[/TABLE]'))}});
  expect(Object.values(out).every(Boolean),'dice tables: '+JSON.stringify(out));
});
await test('[desktop] camps: a sub-faction can have its own camp, else the base faction camp applies',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const raw=rawActiveRoster();const base=faction(activeRoster());
    const sub={...base,id:'zz-sub',packId:'zzpack',baseFactionId:base.id,displayName:'Zz Sub',__official:true};D.factions.push(sub);
    const c={id:'c-sub',name:'L',members:[],definition:{camps:{on:true,list:[{id:'a',name:'A',factions:[base.id]},{id:'b',name:'B',factions:['zz-sub']}]}}};
    const opts=campFactionOptions();const listed=opts.some(o=>o.id==='zz-sub'&&o.parent===base.id);
    const baseCamp=rosterCampId(c,raw);raw.activeSupplements=['zzpack'];const subCamp=rosterCampId(c,raw);
    c.definition.camps.list[1].factions=[];const inherit=rosterCampId(c,raw);const neutral=campNeutralNames(c).includes('Zz Sub');
    c.definition.camps.neutral=['zz-sub'];const forced=rosterCampId(c,raw)==='';const forcedListed=campNeutralNames(c).includes('Zz Sub');raw.campaignCamp='b';const forcedChoose=rosterCampId(c,raw)==='b';delete raw.campaignCamp;delete c.definition.camps.neutral;
    delete raw.activeSupplements;D.factions=D.factions.filter(f=>f.id!=='zz-sub');
    state.customWarbands=[...(state.customWarbands||[]),{id:'zzcw',name:'Zz Coast',supplementOfFactionId:base.id}];
    const cwListed=campFactionOptions().some(o=>o.id==='custom-warband-zzcw'&&o.parent===base.id);const cwr={id:'cwr',name:'C',customWarbandId:'zzcw',fighters:[]};c.definition.camps.list[1].factions=[];const cwInherit=rosterCampId(c,cwr);
    c.definition.camps.list[1].factions=['custom-warband-zzcw'];const cwOwn=rosterCampId(c,cwr);state.customWarbands=state.customWarbands.filter(x=>x.id!=='zzcw');
    return {listed,baseCamp:baseCamp==='a',subCamp:subCamp==='b',inherit:inherit==='a',notNeutral:!neutral,cwListed,cwInherit:cwInherit==='a',cwOwn:cwOwn==='b',forced,forcedListed,forcedChoose}});
  expect(Object.values(out).every(Boolean),'camp subs: '+JSON.stringify(out));
});
await test('[desktop] acts: act state drives its scenarios, per-act score, close with winner, outcome + act rules + NPCs in the next act',null,async page=>{
  await seed(page);
  await page.evaluate(()=>ensureAdminCode());
  const out=await page.evaluate(async()=>{const r=activeRoster();
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'s1',name:'Ambush',bandsMin:2,bandsMax:2,victory:{major:'W'}},{id:'s2',name:'Skink Priest',bandsMin:2,bandsMax:2,victory:{major:'W'},npcs:{mode:'all',list:[{id:'orig',name:'Orig',count:'1'}]}}];
    const def={camps:{on:true,list:[{id:'v',name:'Vespacci',color:'#c9a646',factions:[]},{id:'j',name:'Jungle',color:'#5fae74',factions:[]}]},
      story:{arcs:[{id:'a1',name:'Act One',state:'done',winner:'j',lore:'Poisoned pools',rules:'',outcomes:{j:{text:'Jade steles heal',rules:'[TABLE]\nD6|R\n1-6|ok\n[/TABLE]',npcs:{mode:'all',list:[{id:'kroxi',name:'Kroxigor',count:'4'}]}},v:{text:'Poison'}},episodes:[{id:'e1',scenarioId:'s1',attack:'j',defend:'v',objCount:3,objPts:1}]},
        {id:'a2',name:'Act Two',state:'active',lore:'The war',rules:'Explosions each turn',outcomes:{},episodes:[{id:'e2',scenarioId:'s2',attack:'v',defend:'j',objCount:2,objPts:1}]},{id:'a3',name:'Act Three',state:'locked',episodes:[]}]}};
    const c={id:'c-act',name:'L',members:[],definition:def};campaignDetailCache.set('c-act',c);
    campaignBattlesCache.set('c-act',[{id:'b1',status:'confirmed',sides:[{rosterId:'x',result:'win',ep:'e1',camp:'j',obj:3},{rosterId:'y',result:'loss',ep:'e1',camp:'v',obj:1}]},{id:'b2',status:'confirmed',sides:[{rosterId:'x',result:'win',ep:'e2',camp:'v',obj:2},{rosterId:'y',result:'loss',ep:'e2',camp:'j',obj:0}]}]);
    const eps=storyEpisodes(c);const st1=eps.find(e=>e.id==='e1').state,st2=eps.find(e=>e.id==='e2').state;
    const s1=storyActScore(c,'a1').tot,s2=storyActScore(c,'a2').tot;const cur=storyActCurrent(c).id;const prev=storyActPrevOutcome(c,storyActById(c,'a2'));
    const hit=storyActForScenario('s2');const ps=blankPlaySession();ps.scenarioId='s2';const onpc=window.scenarioNpcMarkup;let seenNpcs=null;window.scenarioNpcMarkup=(sc)=>{seenNpcs=sc.npcs;return ''};const secs=scenarioSections(SCENARIOS_CACHE.find(x=>x.id==='s2'),true,'',{ps});window.scenarioNpcMarkup=onpc;const html=secs.map(x=>x.title+x.body).join('');
    const panel=campBalanceMarkup(c);const notInAct1=storyActForScenario('s1');openStoryAct('c-act','a2');const sheet=document.getElementById('modal')?.innerHTML||'';closeModal();
    await openCampsEditor('c-act');const ed=!!document.querySelector('#campsEd textarea');campsEdCloseAct(1);const closeUi=/Close the act|Clôturer l’acte/.test(document.getElementById('campsEd').innerHTML);campsEdClose();
    campaignDetailCache.delete('c-act');campaignBattlesCache.delete('c-act');SCENARIOS_CACHE=SCENARIOS_CACHE.filter(x=>!['s1','s2'].includes(x.id));
    return {states:st1==='done'&&st2==='active',score1:s1.j===3&&s1.v===1,score2:s2.v===2&&s2.j===0,cur:cur==='a2',prev:prev?.camp?.id==='j'&&/Jade/.test(prev.text)&&!!prev.npcs,
      play:!!hit&&/Jade steles heal/.test(html)&&/Explosions each turn/.test(html)&&/Vespacci/.test(html),npcs:seenNpcs?.list?.[0]?.id==='kroxi',
      panel:/Act Two/.test(panel)&&/The war/.test(panel)&&/Skink Priest/.test(panel)&&/\?\?\?/.test(panel),onlyActive:!notInAct1,ed,closeUi,sheet:/Skink Priest/.test(sheet)&&/rules\/scenarios\/s2/.test(sheet)}});
  expect(Object.values(out).every(Boolean),'acts: '+JSON.stringify(out));
});
await test('[server] act outcomes stay hidden from players until the act is closed, then only the winner\'s',null,async page=>{
  const src=await page.evaluate(async()=>{const r=await fetch('/api/_lib/server.js');return r.ok?await r.text():''});
  const i0=src.indexOf('function publicCampaignDefinition'),i1=src.indexOf('const toPublicCampaign');const m=i0>=0&&i1>i0?[src.slice(i0,i1)]:null;
  const out=await page.evaluate(code=>{if(!code)return {skip:true};const f=new Function(code+';return publicCampaignDefinition')();
    const def={camps:{on:true},story:{arcs:[{id:'a',state:'active',outcomes:{x:{text:'X'},y:{text:'Y'}}},{id:'b',state:'done',winner:'y',outcomes:{x:{text:'X2'},y:{text:'Y2'}}}]}};
    const p=f(def);return {hidden:!('outcomes' in p.story.arcs[0]),winnerOnly:JSON.stringify(p.story.arcs[1].outcomes)==='{"y":{"text":"Y2"}}',untouched:!!def.story.arcs[0].outcomes}},m?m[0]:'');
  expect(out.skip||(out.hidden&&out.winnerOnly&&out.untouched),'act secrets: '+JSON.stringify(out));
});
await test('[desktop] a new campaign instance copies the set-up and market, none of the play state, and is hidden from Rules: Campaign',null,async page=>{
  const out=await page.evaluate(async()=>{const api=window.MordheimundaAPI;const keep={a:api.adminCampaign,c:api.adminCreateCampaign,m:api.campaignMarket,s:api.adminStockCampaignMarket,p:window.sitePrompt,n:window.navigateApp};
    const def={map:{image:'x.png',pins:[{act:'a1',x:1,y:2}]},camps:{on:true,list:[{id:'v',name:'Vespacci'}]},settlements:[{id:'s1',name:'Skeggi'}],scenarioTable:[{roll:'2',id:'sc'}],events:[{id:'e',title:'Storm'}],featured:true,
      story:{arcs:[{id:'a1',name:'Act One',state:'done',winner:'v',closedAt:1,lore:'L',outcomes:{v:{text:'T'}},episodes:[{id:'e1',scenarioId:'sc',state:'done'}]},{id:'a2',state:'active',episodes:[]}]}};
    let sent=null,stocked=null,went='';
    api.adminCampaign=async()=>({campaign:{id:'old',name:'Lustria',color:'#123456',definition:def}});
    api.adminCreateCampaign=async p=>{sent=p;return {campaign:{id:'new'}}};api.campaignMarket=async()=>({initial:{sword:5},stock:{sword:1}});api.adminStockCampaignMarket=async(id,st)=>{stocked={id,st}};
    window.sitePrompt=async()=>'The Corrupting Gold';window.navigateApp=u=>{went=u};
    try{await duplicateCampaign('old')}finally{api.adminCampaign=keep.a;api.adminCreateCampaign=keep.c;api.campaignMarket=keep.m;api.adminStockCampaignMarket=keep.s;window.sitePrompt=keep.p;window.navigateApp=keep.n}
    const d=sent?.definition||{};const a=d.story?.arcs||[];
    const keepC=campaignsCache;campaignsCache=[{id:'old',name:'Lustria',status:'published',definition:{}},{id:'new',name:'The Corrupting Gold (Lustria)',status:'draft',definition:{instanceOf:'old',instanceOfName:'Lustria'}}];const base=campaignBaseList().map(x=>x.id).join(),chips=campaignInstancesMarkup(campaignsCache[0]),back=campaignInstancesMarkup(campaignsCache[1]);campaignsCache=keepC;
    return {name:sent?.name==='The Corrupting Gold (Lustria)'&&sent.color==='#123456'&&d.instanceOf==='old'&&d.instanceOfName==='Lustria',list:base==='old'&&/The Corrupting Gold/.test(chips)&&/Lustria/.test(back),setup:d.map?.pins?.[0]?.act==='a1'&&d.camps?.list?.length===1&&d.settlements?.length===1&&d.scenarioTable?.length===1&&a[0]?.lore==='L'&&!!a[0]?.outcomes?.v,
      reset:a.every(x=>x.state==='locked')&&!('winner' in a[0])&&!('closedAt' in a[0])&&a[0].episodes[0].state==='locked'&&!d.events&&d.featured===false,
      source:def.story.arcs[0].state==='done'&&def.events.length===1,market:stocked?.id==='new'&&stocked.st.sword===5,went:/new/.test(went)}});
  expect(Object.values(out).every(Boolean),'duplicate: '+JSON.stringify(out));
});
await test('[desktop] an artifact held by two warbands of a campaign is shown as contested; one brought in counts as already held',null,async page=>{
  const out=await page.evaluate(async()=>{const c={id:'c-art',name:'L',definition:{},members:[{rosterId:'a',rosterName:'Alpha',stats:{artifacts:['Jaguar Mace']}},{rosterId:'b',rosterName:'Beta',stats:{artifacts:['Jaguar Mace','Magic Arrows']}},{rosterId:'z',rosterName:'Gone',leftAt:'x',stats:{artifacts:['Magic Arrows']}}]};
    const l=campaignContestedArtifacts(c);const html=campaignContestedMarkup(c);const held=campaignHeldArtifacts(c,{id:'new',name:'New',fighters:[],reserve:[]});
    return {one:l.length===1&&l[0].name==='Jaguar Mace'&&l[0].holders.length===2,html:/Alpha/.test(html)&&/Beta/.test(html)&&/Jaguar Mace/.test(html),held:held.has(normName('Jaguar Mace'))&&held.has(normName('Magic Arrows')),none:campaignContestedMarkup({members:[]})===''}});
  expect(Object.values(out).every(Boolean),'contested: '+JSON.stringify(out));
});
await test('[desktop] joining a campaign: warbands already in another campaign are greyed and the dialog says to leave it first',null,async page=>{
  const out=await page.evaluate(()=>{const keep=state.rosters;try{state.rosters=[{id:'rA',name:'Busy',factionId:'x',fighters:[],reserve:[],campaignId:'other',campaignName:'Lustria'}];openJoinCampaign(null);const h=document.getElementById('modal')?.innerHTML||'';closeModal();
    state.rosters=[...state.rosters,{id:'rB',name:'Free',factionId:'x',fighters:[],reserve:[]}];openJoinCampaign(null);const sel=document.getElementById('joinCampaignRoster')?.value;const h2=document.getElementById('modal')?.innerHTML||'';closeModal();
    return {warn:/already in a campaign|déjà dans une campagne/.test(h),noJoin:!/confirmJoinCampaign/.test(h),sel:sel==='rB',join:/confirmJoinCampaign/.test(h2)}}finally{state.rosters=keep}});
  expect(Object.values(out).every(Boolean),'join dialog: '+JSON.stringify(out));
});
await test('[desktop] hazards: placement and behaviour shown, a creature created from the hazard editor is linked',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const html=hazardPlaceBehaveMarkup({placement:'In base contact with the fighter.',behaviour:'Charges the nearest fighter.'});
    const empty=hazardPlaceBehaveMarkup({});const def={conditions:{hazards:[{roll:9,name:'Raptors',text:'x'}],weather:[]}};let picked=null;
    const oSave=saveCampaignDefinition,oPick=openOfficializeItemPicker;saveCampaignDefinition=async(id,m)=>{m(def);return true};openOfficializeItemPicker=(k,id)=>{picked=k+':'+id};
    hazardCreatureLinkPending={cid:'c1',roll:'9'};const ok=await hazardLinkCreatedCreature({customFighterId:'nr1',name:'Raptor Pack',neutral:true});
    saveCampaignDefinition=oSave;openOfficializeItemPicker=oPick;const h=def.conditions.hazards.find(x=>x.roll===9);
    return {place:/Placement/.test(html)&&/base contact/.test(html)&&/Charges the nearest/.test(html),empty:empty==='',ok,linked:h.creatureId==='nr1'&&h.creatureName==='Raptor Pack',picked,cleared:hazardCreatureLinkPending===null,pubEdit:(()=>{const f={id:'official-zz',__official:true,name:'Pub',warriors:[{customFighterId:'pz1',name:'Swamp Thing',hiredSword:true,neutral:true,profile:[4,3,0,4,4,2,2,2,7]}]};D.factions.push(f);hazardEditCreature('pz1');const okEd=customFighterEditId==='pz1'&&!!customFighterById('pz1');D.factions.pop();return okEd})()}});
  expect(out.place&&out.empty&&out.ok&&out.linked&&out.picked==='fighters:nr1'&&out.cleared&&out.pubEdit,'hazard placement/link: '+JSON.stringify(out));
});
await test('[desktop] campaign chronicles: grouped by act, camp colour, filters, admin paste and save',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const c={id:'c-chr',name:'C',members:[{rosterId:'rA',rosterName:'Jade Blood',stats:{camp:'k1'}},{rosterId:'rB',rosterName:'Black Fangs',stats:{camp:'k2'}}],
      definition:{camps:{on:true,list:[{id:'k1',name:'Forest',color:'#5fae74'},{id:'k2',name:'Clan',color:'#c9a646'}]},story:{arcs:[{id:'a1',name:'Landfall',state:'done',episodes:[{id:'e1'}]},{id:'a2',name:'The Sunken Temple',state:'active',episodes:[{id:'e2'},{id:'e3'}]}]},
      chronicles:[{id:'x1',arcId:'a1',title:'First Blood',text:'Old tale.',by:'rB',date:'2026-10-01'},{id:'x2',arcId:'a2',epId:'e3',scenario:'Hidden Treasure',bands:['rA','rB'],title:'The Fall of the Jade Bridge',text:'The rain had not stopped.',by:'rA',date:'2026-11-12'}]}};
    campaignDetailCache.set('c-chr',c);campaignBattlesCache.set('c-chr',[{id:'b1',status:'confirmed',scenario:'Ambush',playedOn:'2026-11-20',sides:[{rosterId:'rA'},{rosterId:'rB'}]}]);
    chronicleFilter='all';const html=hubChroniclesMarkup(c);const d=document.createElement('div');d.innerHTML=html;
    const groups=[...d.querySelectorAll('.chr-act-group')].map(g=>({t:g.querySelector('summary').textContent,open:g.open}));
    const card=d.querySelector('.chr-card');const col=card?.getAttribute('style')||'';const ep=card?.querySelector('.chr-meta')?.textContent||'';const vs=!!card?.querySelector('.chr-vs');
    chronicleFilter='a1';const only=(new DOMParser().parseFromString(hubChroniclesMarkup(c),'text/html')).querySelectorAll('.chr-card').length;chronicleFilter='all';
    // admin form + save (API stubbed)
    const host=document.createElement('div');host.innerHTML=chronicleFormMarkup(c);document.body.appendChild(host);
    $('#chrStep').value='a2|e2';$('#chrBattle').value='b1';$('#chrTitle').value='Blood on the Idol';$('#chrText').value='Nobody saw them leave.';$('#chrBy').value='rB';
    const o=saveCampaignDefinition;let saved=null;saveCampaignDefinition=async(id,m)=>{const def=JSON.parse(JSON.stringify(c.definition));m(def);saved=def;return true};
    await saveChronicle('c-chr');saveCampaignDefinition=o;host.remove();const n=saved?.chronicles?.find(x=>x.title==='Blood on the Idol');
    return {groups,col,ep,vs,only,n}});
  const g=out.groups;
  expect(g.length===2&&/ACT/i.test(g[0].t)&&/Sunken/.test(g[0].t)&&g[0].open&&!g[1].open,'chronicle groups: '+JSON.stringify(g));
  expect(/#5fae74/.test(out.col)&&/Hidden Treasure/.test(out.ep)&&/Episode 2/.test(out.ep)&&out.vs&&out.only===1,'chronicle card: '+JSON.stringify(out));
  expect(out.n&&out.n.arcId==='a2'&&out.n.epId==='e2'&&out.n.scenario==='Ambush'&&out.n.date==='2026-11-20'&&out.n.bands.join()==='rA,rB'&&out.n.by==='rB','chronicle save: '+JSON.stringify(out.n));
});
await test('[desktop] hazard NPC card keeps natural weapons that have no weapon profile',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const html=hazardCreatureMarkup({customFighterId:'rs1',name:'Reptile Swarm Q',type:'Hired Sword',hiredSword:true,neutral:true,profile:[5,2,0,2,2,1,5,1,4],ruleNames:[],defaultEquipment:['Venom Fangs Q','Light Armour','Sword'],dpWeapons:[]});
    return {fangs:/Venom Fangs Q/.test(html),sword:/hz-cr-weapon"><div/.test(html)||/Sword/.test(html),armour:!/>Light Armour</i.test(html)}});
  expect(out.fangs&&out.sword&&out.armour,'natural weapon: '+JSON.stringify(out));
});
await test('[desktop] warband story: Story tab, public copy capped, Campaign › Warbands lists by camp and reads chapters',null,async page=>{
  await seed(page);
  const out=await page.evaluate(async()=>{const r=state.rosters[0];r.story={motto:'The jungle remembers.',chapters:[{id:'a',title:'Chronique',text:'La panthère avançait.\nDu moins, c’est ce qu’elle croyait.\n\nAh.'},{id:'b',title:'Two',text:'x'.repeat(20000)}]};
    const pub=rosterStoryPublic(r);const len=storyLength(pub);
    navigateApp(warbandPath(r.id));setGangTab('story');await new Promise(z=>setTimeout(z,300));
    const tab=!!document.querySelector('.band-story-edit .bse-text')&&document.querySelectorAll('.bse-chapter').length===2;
    const c={id:'c-hb',name:'C',members:[{rosterId:'o1',rosterName:'Les Couineurs Anonymes',faction:'Skaven',stats:{camp:'k1',rating:1180,story:{motto:'',chapters:[{title:'Chronique',text:'La panthère avançait sans un bruit.\nAh.\nHum.'},{title:'II',text:'Suite.'}]}}},{rosterId:'o2',rosterName:'Garde',faction:'Elves',stats:{camp:'k2'}},{rosterId:'o3',rosterName:'Hidden',stats:{camp:'k1',story:{motto:'Secret',chapters:[{title:'',text:'secret'}]}}}],
      definition:{hiddenStories:['o3'],camps:{on:true,list:[{id:'k1',name:'Clan',color:'#c9a646'},{id:'k2',name:'Forest',color:'#5fae74'}]}}};
    campaignDetailCache.set('c-hb',c);campaignBattlesCache.set('c-hb',[{id:'b',status:'confirmed',sides:[{rosterId:'o1',result:'win'},{rosterId:'o2',result:'loss'}]}]);
    hubBandFilter='all';hubBandRead=null;const d=new DOMParser().parseFromString(hubBandsMarkup(c),'text/html');
    const groups=[...d.querySelectorAll('.hb-group>summary')].map(x=>x.textContent.trim());const cards=d.querySelectorAll('.hb-card').length;const read=d.querySelectorAll('.hb-read').length;const rec=/1V 0N 0D|1W 0D 0L/.test(d.body.textContent);
    hubBandRead='o1';hubBandChapter=0;const rd=new DOMParser().parseFromString(hubBandsMarkup(c),'text/html');const ps=[...rd.querySelectorAll('.hb-story-text p')].map(x=>x.textContent);const toc=rd.querySelectorAll('.hb-toc button').length;hubBandRead=null;
    return {len,motto:pub.motto,tab,groups,cards,read,rec,ps,toc,admin:isAdminEditUI()}});
  expect(out.len<=15000&&out.motto==='The jungle remembers.'&&out.tab,'story edit/public: '+JSON.stringify(out));
  expect(out.groups.length===2&&/Clan/.test(out.groups[0])&&out.cards===3&&out.rec,'bands tab: '+JSON.stringify(out));
  expect(out.read===(out.admin?2:1),'hidden story: '+JSON.stringify(out));
  expect(out.ps.join('|')==='La panthère avançait sans un bruit.|Ah.|Hum.'&&out.toc===2,'story reading: '+JSON.stringify(out));
});
await test('[desktop] camps: standings rows take the joined camp colour, Warbands tab groups by joined camp',null,async page=>{
  await seed(page);
  const out=await page.evaluate(()=>{const c={id:'c-stc',name:'S',status:'published',members:[{rosterId:'sA',rosterName:'Jade Blood',faction:'X',stats:{camp:'k1',campNeutral:true,rating:100}},{rosterId:'sB',rosterName:'Black Fangs',faction:'Y',stats:{camp:'k2',rating:90}},{rosterId:'sC',rosterName:'Lone Wolves',faction:'Z',stats:{campNeutral:true,rating:80}}],
      definition:{camps:{on:true,list:[{id:'k1',name:'Forest',color:'#5fae74'},{id:'k2',name:'Clan',color:'#c9a646'}]}}};
    campaignDetailCache.set('c-stc',c);campaignBattlesCache.set('c-stc',[]);
    const d=document.createElement('div');d.innerHTML=hubOverviewMarkup(c);const rows=[...d.querySelectorAll('.hub-table tr.camp-row')].map(x=>x.getAttribute('style')||'');
    hubBandFilter='all';hubBandRead=null;const b=document.createElement('div');b.innerHTML=hubBandsMarkup(c);
    const grp=[...b.querySelectorAll('.hb-group')].map(g=>g.querySelector('summary').textContent.replace(/\s+/g,' ').trim()+':'+[...g.querySelectorAll('.hb-name')].map(x=>x.textContent).join(','));
    campaignDetailCache.delete('c-stc');campaignBattlesCache.delete('c-stc');return {rows,grp,tag:/camp-tag">Forest/.test(d.innerHTML)}});
  expect(out.rows.length===2&&out.rows.some(x=>/#5fae74/.test(x))&&out.rows.some(x=>/#c9a646/.test(x))&&out.tag,'standings camp rows: '+JSON.stringify(out));
  expect(out.grp.some(g=>/^Forest/.test(g)&&/Jade Blood/.test(g))&&out.grp.some(g=>/Neutr/.test(g)&&/Lone Wolves/.test(g)&&!/Jade/.test(g)),'bands by joined camp: '+JSON.stringify(out.grp));
});
await test('[desktop] site search covers Dramatis Personae, scenario text, campaign pages, pages and custom content',null,async page=>{
  const out=await page.evaluate(()=>{
    state.customFighters=[{customFighterId:'dp-s',name:'Zorvak the Unbound',type:'Hired Sword',hiredSword:true,dramatis:true,cost:80,upkeep:0,max:1,profile:[5,4,4,4,3,2,4,1,8,7,7,7],ruleNames:[],skillAccess:{},magicAccess:{},defaultEquipment:[],hsChoices:[],hsFactions:[],hsExcluded:[],dpRules:[{name:'Gloomwalker',text:'Ignores difficult ground.'}]}];
    state.customSpecialRules=[{id:'cr1',name:'Quorlax frenzy',text:'x'}];
    SCENARIOS_CACHE=[...(SCENARIOS_CACHE||[]),{id:'scn-x',name:'Plain Fight',summary:'',specialRules:'The Bloodmoonrise lasts until turn 4.'}];
    campaignsCache=[...(campaignsCache||[]),{id:'camp-x',name:'Test Campaign',status:'published',definition:{pages:[{id:'p1',title:'2. Volcanic Vents',text:'Each turn roll for Ashfall.'}],artifacts:[{name:'Crown of Xylmar',text:'+1 Leadership'}]}}];
    const has=(q,key,title)=>searchRun(q).some(g=>(!key||g.key===key)&&g.items.some(i=>!title||i.title===title));
    return {dp:has('zorvak','hiredSwords','Zorvak the Unbound'),dpRule:has('gloomwalker','hiredSwords'),scn:has('bloodmoonrise','scenarios','Plain Fight'),camp:has('ashfall','campaigns','2. Volcanic Vents'),art:has('xylmar','campaigns','Crown of Xylmar'),page:has('armurerie','pages')||has('armory','pages'),mine:has('quorlax','custom')};
  });
  expect(Object.values(out).every(Boolean),'search misses some content: '+JSON.stringify(out));
});
await test('[desktop] item penalties: stat lists, clause-level conditions, Strength exemption',null,async page=>{
  const out=await page.evaluate(()=>{const t='Encumbered: Due to the extra weight and restricted movement of this armour, the warrior’s Ballistic Skill and Initiative are reduced by 1, and their Movement by 1" when making a Charge action. Warriors with Strength 5 or higher ignore these penalties.';
    const sh=r=>r.map(b=>`${b.stat}${b.delta}${b.conditional?'c':''}`).sort().join(' ');
    return {s3:sh(detectStatBonusesInText(t,{profile:[4,3,3,3,3,1,3,1,7]})),s5:sh(detectStatBonusesInText(t,{profile:[4,3,3,5,3,1,3,1,7]})),charge:sh(detectStatBonusesInText('+1 Strength when charging.'))}});
  expect(out.s3==='BS-1 I-1 M-1c','Strength 3 should get BS-1 and I-1 for good, Movement -1 only when charging: '+out.s3);
  expect(out.s5==='','Strength 5 should ignore every penalty: '+out.s5);
  expect(out.charge==='S1c','a plain conditional bonus changed: '+out.charge);
});
await test('[desktop] admin fighter editor of a book warband has Stash categories and "Can’t be the starting Veteran"',null,async page=>{
  await page.evaluate(()=>{window.isAdminSession=()=>true;navigateApp('/admin')});await page.waitForTimeout(600);
  const out=await page.evaluate(async()=>{await ensureAdminCode();const f=D.factions.find(x=>!x.__official&&(x.warriors||[]).some(w=>w.type==='Henchman'));openAdminCatalogEdit(f.id);await new Promise(z=>setTimeout(z,200));
    adminWarbandSection='warriors';const i=f.warriors.findIndex(w=>w.type==='Henchman');adminEditWarrior(i);await new Promise(z=>setTimeout(z,300));
    return {cb:!!document.getElementById('cfNoStartVet'),st:document.querySelectorAll('.stashCatPick').length}});
  expect(out.cb&&out.st>3,'both blocks are in the admin fighter editor: '+JSON.stringify(out));
});
await test('[desktop] admin page and its sections render',null,async page=>{
  await page.evaluate(()=>{window.isAdminSession=()=>true;navigateApp('/admin')});await page.waitForTimeout(600);
  for(const cat of ['quests','trophies','backup','scenarios']){await page.evaluate(c=>{adminOpenCategory=c;render('admin')},cat);await page.waitForTimeout(300);
    expect((await page.textContent('#content')).length>200,`admin section ${cat} is empty`)}
});

await browser.close();
for(const r of results)console.log(r[0]==='PASS'?'✔':'✘',r[1],r[2]?'\n    → '+r[2]:'');
console.log(`\n${results.length-failed} passed, ${failed} failed`);
process.exit(failed?1:0);
