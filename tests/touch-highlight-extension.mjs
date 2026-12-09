import assert from 'node:assert/strict';
import {mkdir,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PDFDocument,StandardFonts} from 'pdf-lib';
const {chromium}=await import(pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href);
const out=resolve('backups/touch-highlight');await mkdir(out,{recursive:true});
const pdf=await PDFDocument.create();const font=await pdf.embedFont(StandardFonts.Helvetica);
for(let i=0;i<3;i++){const page=pdf.addPage([400,500]);for(let j=0;j<24;j++)page.drawText(`Line ${i*24+j} of the ordinary body text for a research paper.`,{x:30,y:460-j*18,size:10,font});}
const profile=resolve('browser-profiles/touch-highlight-'+Date.now());
const context=await chromium.launchPersistentContext(profile,{executablePath:process.env.PAPERPANE_CHROMIUM,headless:true,hasTouch:true,viewport:{width:1400,height:900},ignoreDefaultArgs:['--disable-extensions'],args:[`--disable-extensions-except=${resolve('.output/chrome-mv3')}`,`--load-extension=${resolve('.output/chrome-mv3')}`]});
const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
try{
 const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');const root=`chrome-extension://${new URL(worker.url()).host}`;
 await worker.evaluate(()=>chrome.storage.local.set({onboarding:{welcomed:true,guided:true}}));
 const bytes=Buffer.from(await pdf.save());await context.route('https://papers.test/touch.pdf',r=>r.fulfill({contentType:'application/pdf',body:bytes}));
 const page=await context.newPage();await page.goto(`${root}/reader.html?import=${encodeURIComponent('https://papers.test/touch.pdf')}`);
 await page.locator('.textLayer span',{hasText:'Line 2 of'}).waitFor();
 const cdp=await context.newCDPSession(page);
 const touch=(type,points)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points.map(([x,y],id)=>({x,y,id}))});
 const tap=async p=>{await touch('touchStart',[p]);await touch('touchEnd',[]);await page.waitForTimeout(150);};
 async function drag(from,to,steps=8){await touch('touchStart',[from]);for(let i=1;i<=steps;i++){await touch('touchMove',[[from[0]+(to[0]-from[0])*i/steps,from[1]+(to[1]-from[1])*i/steps]]);await page.waitForTimeout(20);}await touch('touchEnd',[]);}
 const line=async(n,at=0.5)=>{const box=await page.locator('.textLayer span',{hasText:`Line ${n} of`}).boundingBox();return[box.x+Math.max(1,box.width*at),box.y+box.height/2];};
 const notes=()=>page.evaluate(async()=>{const db=await new Promise((res,rej)=>{const r=indexedDB.open('paperpane');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});try{return await new Promise(res=>{const r=db.transaction('annotations').objectStore('annotations').getAll();r.onsuccess=()=>res(r.result.filter(a=>!a.deletedAt).map(a=>({kind:a.kind,quote:a.quote})));});}finally{db.close();}});
 async function until(fn,label,timeout=5000){const end=Date.now()+timeout;for(;;){const v=await fn();if(v)return v;if(Date.now()>end)throw new Error('Timed out: '+label);await page.waitForTimeout(100);}}
 const menu=page.locator('.pp-reader__selmenu');
 const touchStarts=async()=>{const {result}=await cdp.send('Runtime.evaluate',{expression:"document.querySelector('.pp-pdf-surface')"});const {listeners}=await cdp.send('DOMDebugger.getEventListeners',{objectId:result.objectId});await cdp.send('Runtime.releaseObject',{objectId:result.objectId});return listeners.filter(l=>l.type==='touchstart').map(l=>l.passive);};
 const scroller=(to)=>page.evaluate(to=>{let e=document.querySelector('.pp-pdf-surface');while(e&&!(e.scrollHeight>e.clientHeight&&/(auto|scroll)/.test(getComputedStyle(e).overflowY)))e=e.parentElement;if(e&&to!==undefined)e.scrollTop=to;return e?.scrollTop??-1;},to);
 await page.evaluate(()=>{window.__clicks=0;document.addEventListener('click',()=>window.__clicks++,true);});const clicks=()=>page.evaluate(()=>window.__clicks);
 // A pen that the browser delivers as mouse input (the only pen CDP can emulate): pen pointer events plus compatibility mouse events.
 const pen=(type,[x,y],buttons)=>cdp.send('Input.dispatchMouseEvent',{type,x,y,buttons,button:buttons||type!=='mouseMoved'?'left':'none',clickCount:type==='mouseMoved'?0:1,pointerType:'pen',force:buttons?0.5:0});
 async function penDrag(from,to,steps=8){await pen('mouseMoved',from,0);await pen('mousePressed',from,1);for(let i=1;i<=steps;i++){await pen('mouseMoved',[from[0]+(to[0]-from[0])*i/steps,from[1]+(to[1]-from[1])*i/steps],1);await page.waitForTimeout(20);}await pen('mouseReleased',to,0);}
 const penTap=async p=>{await pen('mouseMoved',p,0);await pen('mousePressed',p,1);await pen('mouseReleased',p,0);await page.waitForTimeout(150);};
 // A pen that the browser delivers as touch input (Chrome/Edge on Windows): pen pointer events plus touch events of type 'stylus'.
 // CDP cannot send it, so the page receives the same event sequence from script; select picks characters of the first span while the pen is down.
 const stylus=(points,select)=>page.evaluate(async([points,select])=>{
  const id=41,[x0,y0]=points[0],[x1,y1]=points.at(-1),target=document.elementFromPoint(x0,y0);
  const pointer=(type,x,y,button,buttons)=>target.dispatchEvent(new PointerEvent(type,{pointerId:id,pointerType:'pen',isPrimary:true,button,buttons,pressure:buttons?0.5:0,clientX:x,clientY:y,bubbles:true,cancelable:true,composed:true,view:window}));
  pointer('pointerdown',x0,y0,0,1);
  const touch=new Touch({identifier:id,target,clientX:x0,clientY:y0,touchType:'stylus'});
  const start=new TouchEvent('touchstart',{touches:[touch],targetTouches:[touch],changedTouches:[touch],bubbles:true,cancelable:true,composed:true});target.dispatchEvent(start);
  if(select){const text=target.firstChild;window.getSelection().setBaseAndExtent(text,select[0],text,select[1]);}
  const before=window.__clicks;
  for(const [x,y] of points.slice(1)){pointer('pointermove',x,y,-1,1);await new Promise(r=>requestAnimationFrame(r));}
  pointer('pointerup',x1,y1,0,0);
  return {prevented:start.defaultPrevented,clicks:window.__clicks-before};
 },[points,select]);
 const zoomBox=page.getByRole('textbox',{name:'缩放比例（%）'});const zoom=async()=>parseFloat(await zoomBox.inputValue());
 // The browser's own pinch-zoom magnifies the visual viewport, without re-scaling (or re-rendering) the paper.
 const pageScale=()=>page.evaluate(()=>visualViewport.scale);
 // Two fingers placed around a point move apart from `from` to `to` px each, along x.
 async function pinch([x,y],from,to,steps=8){
  const at=d=>[[x-d,y],[x+d,y]];
  await touch('touchStart',[at(from)[0]]);await touch('touchStart',at(from));
  for(let i=1;i<=steps;i++){await touch('touchMove',at(from+(to-from)*i/steps));await page.waitForTimeout(30);}
  await touch('touchEnd',[]);await page.waitForTimeout(400);
 }
 async function nativePinch(at,label){
  const count=(await notes()).length,paper=await zoom();await pinch(at,40,160,12);
  const scale=await pageScale();assert.ok(scale>=1.5,`${label}: two fingers pinch-zoom the page natively (scale ${scale})`);
  assert.equal(await zoom(),paper,`${label}: the paper itself is not re-scaled`);
  // Pinching back in, around the same point, returns to the page's own scale.
  await pinch(at,160,40,12);assert.equal(await pageScale(),1,`${label}: pinching in restores the page scale`);
  assert.equal((await notes()).length,count,`${label}: a pinch never highlights`);assert.ok(await page.evaluate(()=>window.getSelection().isCollapsed),`${label}: a pinch selects nothing`);
 }
 async function fingerScroll(at,label){const top=await scroller(),z=await zoom(),count=(await notes()).length;await drag(at,[at[0],at[1]-200],10);await page.waitForTimeout(400);
  const moved=await scroller()-top;assert.ok(moved>=100,`${label}: one finger scrolls natively (${moved}px)`);assert.equal(await zoom(),z);assert.equal((await notes()).length,count);await scroller(0);}
 async function toggleMarker(on){
  const button=page.getByRole('button',{name:'自动高亮',exact:true});
  if(await button.isVisible())await button.click();else{await page.getByRole('button',{name:'更多工具',exact:true}).click();await page.getByRole('menuitemcheckbox',{name:'自动高亮'}).or(page.getByRole('menuitem',{name:'自动高亮'})).click();}
  await page.locator(`.pp-pdf-surface[data-pp-tool="${on?'auto-highlight':'select'}"]`).waitFor();
 }

 assert.deepEqual(await touchStarts(),[],'select mode adds no touchstart listener, so long-press stays native');
 assert.equal(await page.locator('.pp-reader__paper').evaluate(e=>getComputedStyle(e).touchAction),'auto','the paper keeps native panning and pinch-zoom');
 await toggleMarker(true);
 assert.deepEqual(await touchStarts(),[false],'auto-highlight mode adds one non-passive touchstart listener');
 assert.equal(await page.locator('.textLayer span',{hasText:'Line 2 of'}).evaluate(e=>getComputedStyle(e).touchAction),'pinch-zoom','text spans stop native panning, not pinch-zoom, in auto-highlight mode');
 await drag(await line(2,0),await line(4,0.6));
 const first=await until(async()=>{const rows=await notes();return rows.length===1&&rows;},'touch marker highlight');
 assert.equal(first[0].kind,'highlight');assert.match(first[0].quote,/^Line 2 of[\s\S]*Line 3 of[\s\S]*Line 4/,'the highlight spans the dragged lines');
 await menu.waitFor();assert.ok(await page.evaluate(()=>window.getSelection().isCollapsed),'the native range is cleared once highlighted');
 await page.screenshot({path:resolve(out,'marker.png')});
 console.log('PASS one-finger drag over text creates a highlight');

 const touchClicks=await clicks();
 await tap(await line(10));await until(async()=>!(await menu.isVisible()),'tap on plain text dismisses the menu');
 await tap(await line(3,0.3));await menu.waitFor();
 assert.equal((await notes()).length,1,'taps never create highlights');
 assert.equal(await clicks()-touchClicks,2,'each finger tap clicks exactly once');
 console.log('PASS taps dismiss the menu and reopen an existing highlight');

 const before=await scroller(),zoomBefore=await zoom();assert.ok(before>=0,'paper scroller found');
 const [x,y]=await line(8);await touch('touchStart',[[x,y]]);await touch('touchStart',[[x,y],[x+60,y]]);
 for(let i=1;i<=5;i++){await touch('touchMove',[[x,y-30*i],[x+60,y-30*i]]);await page.waitForTimeout(20);}await touch('touchEnd',[]);
 const after=await scroller();assert.ok(after-before>=100,`two fingers on text scroll the paper (${before} -> ${after})`);
 assert.equal((await notes()).length,1,'a two-finger pan never highlights');assert.ok(await page.evaluate(()=>window.getSelection().isCollapsed));
 assert.equal(await zoom(),zoomBefore,'fingers moving in parallel do not zoom');
 console.log('PASS two-finger pan scrolls instead of highlighting');

 const pageBox=await page.locator('.page').first().boundingBox(),blank=[pageBox.x+pageBox.width*0.93,pageBox.y+pageBox.height*0.4];
 const textRight=await page.locator('.page').first().locator('.textLayer span').evaluateAll(spans=>Math.max(...spans.map(s=>s.getBoundingClientRect().right)));
 assert.ok(blank[0]-textRight>15,`a blank column right of the text (${textRight} < ${blank[0]})`);
 await nativePinch(await line(8,0.4),'auto-highlight, on text');
 await nativePinch(blank,'auto-highlight, blank page space');
 await fingerScroll(blank,'auto-highlight, blank page space');
 console.log('PASS two-finger pinch is the browser zoom in auto-highlight mode, on text too');

 await toggleMarker(false);
 assert.deepEqual(await touchStarts(),[],'leaving auto-highlight removes the blocking touch listener');
 assert.equal(await page.locator('.textLayer span',{hasText:'Line 12 of'}).evaluate(e=>getComputedStyle(e).touchAction),'auto','select mode keeps native touch panning');
 await fingerScroll(await line(10,0.4),'select mode, on text');
 await nativePinch(await line(6,0.4),'select mode, on text');
 console.log('PASS two-finger pinch is the browser zoom in select mode');
 await tap(await line(12));
 // Stand-in for long-press plus native handles, which emulated touch cannot produce: the page only sees selectionchange.
 await page.locator('.textLayer span',{hasText:'Line 12 of'}).evaluate(span=>{const text=span.firstChild;window.getSelection().setBaseAndExtent(text,0,text,7);});
 await menu.waitFor();assert.equal((await notes()).length,1,'select mode shows the menu instead of highlighting');
 const color=menu.locator('button[aria-label]').first();const box=await color.boundingBox();await tap([box.x+box.width/2,box.y+box.height/2]);
 const second=await until(async()=>{const rows=await notes();return rows.length===2&&rows;},'highlight from the touch selection menu');
 assert.ok(second.some(row=>row.quote==='Line 12'),'the menu highlights the touch selection');
 console.log('PASS touch selection in select mode opens the selection menu');

 await page.mouse.click(...await line(20));await until(async()=>!(await menu.isVisible()),'a mouse click clears the selection menu');
 const [sx,sy]=await line(14,0),[tx]=await line(14,0.5);await page.mouse.move(sx,sy);await page.mouse.down();await page.mouse.move(tx,sy,{steps:6});await page.mouse.up();
 await menu.waitFor();assert.equal((await notes()).length,2,'a mouse selection in select mode only opens the menu');
 await page.mouse.click(...await line(20));await until(async()=>!(await menu.isVisible()),'a mouse click clears the selection menu');
 console.log('PASS mouse selection in select mode opens the selection menu');

 await toggleMarker(true);
 const [mx,my]=await line(16,0),[ex]=await line(16,0.5);await page.mouse.move(mx,my);await page.mouse.down();await page.mouse.move(ex,my,{steps:6});await page.mouse.up();
 await until(async()=>(await notes()).length===3,'mouse selection still auto-highlights');
 console.log('PASS mouse selection still auto-highlights');

 await scroller(0);await page.mouse.click(...await line(11));await until(async()=>!(await menu.isVisible()),'menu closed before the pen');
 await penDrag(await line(5,0),await line(5,0.5));
 const penRows=await until(async()=>{const rows=await notes();return rows.length===4&&rows;},'pen (mouse input) marker highlight');
 assert.ok(penRows.some(row=>/^Line 5 of/.test(row.quote)),'the pen highlight starts where the pen landed');await menu.waitFor();
 const penClicks=await clicks();
 await penTap(await line(11));await until(async()=>!(await menu.isVisible()),'pen tap on plain text dismisses the menu');
 await penTap(await line(5,0.2));await menu.waitFor();
 assert.equal((await notes()).length,4,'pen taps never create highlights');assert.equal(await clicks()-penClicks,2,'each pen tap clicks exactly once');
 console.log('PASS pen delivered as mouse input draws highlights and taps');

 const [ax,ay]=await line(7,0),[bx]=await line(7,0.5);
 const stroke=await stylus(Array.from({length:9},(_,i)=>[ax+(bx-ax)*i/8,ay]));
 assert.ok(stroke.prevented,'a stylus stroke on text cancels the browser touch actions');
 const stylusRows=await until(async()=>{const rows=await notes();return rows.length===5&&rows;},'pen (touch input) marker highlight');
 assert.ok(stylusRows.some(row=>/^Line 7 of/.test(row.quote)),'the stylus highlight starts where the pen landed');await menu.waitFor();
 const dismiss=await stylus([await line(11)]);await until(async()=>!(await menu.isVisible()),'stylus tap on plain text dismisses the menu');
 const reopen=await stylus([await line(7,0.2)]);await menu.waitFor();
 assert.deepEqual([dismiss.clicks,reopen.clicks],[1,1],'a stylus tap whose touchstart was cancelled still clicks once');
 assert.equal((await notes()).length,5,'stylus taps never create highlights');
 console.log('PASS pen delivered as touch input draws highlights and taps');

 await page.mouse.click(...await line(11));await until(async()=>!(await menu.isVisible()),'menu closed before the palm');
 const top=await scroller(),[px,py]=await line(9,0.8);await touch('touchStart',[[px,py]]);
 await pen('mouseMoved',await line(13,0),0);await pen('mousePressed',await line(13,0),1);
 const [cx,cy]=await line(13,0),[dx]=await line(13,0.5);
 for(let i=1;i<=8;i++){await pen('mouseMoved',[cx+(dx-cx)*i/8,cy],1);await touch('touchMove',[[px+i,py+2*i]]);await page.waitForTimeout(20);}
 await pen('mouseReleased',[dx,cy],0);await page.waitForTimeout(100);await touch('touchEnd',[]);
 const palmRows=await until(async()=>{const rows=await notes();return rows.length===6&&rows;},'pen highlight with a resting palm');
 assert.ok(palmRows.some(row=>/^Line 13 of/.test(row.quote)),'the pen draws while a palm rests on text');assert.ok(!palmRows.some(row=>/Line 9/.test(row.quote)),'the palm never highlights');
 assert.equal(await scroller(),top,'a resting palm does not scroll the paper');
 await page.waitForTimeout(400);assert.equal((await notes()).length,6);
 console.log('PASS a palm resting on text does not disturb the pen');

 await toggleMarker(false);await page.mouse.click(...await line(11));await until(async()=>!(await menu.isVisible()),'menu closed in select mode');
 // Chromium never drag-selects text with a pen, even on a plain page; select mode keeps the browser's own pen behavior,
 // so the selection is made while the pen is down, as the browser's long-press does.
 const p15=await line(15,0.1);await pen('mouseMoved',p15,0);await pen('mousePressed',p15,1);
 await page.locator('.textLayer span',{hasText:'Line 15 of'}).evaluate(span=>{const text=span.firstChild;window.getSelection().setBaseAndExtent(text,0,text,7);});
 await pen('mouseReleased',p15,0);await menu.waitFor();
 assert.equal(await page.evaluate(()=>window.getSelection().toString()),'Line 15');assert.equal((await notes()).length,6,'select mode: a pen (mouse input) selection opens the menu');
 await page.mouse.click(...await line(11));await until(async()=>!(await menu.isVisible()),'menu closed');
 await stylus([await line(17,0.1)],[0,7]);await menu.waitFor();
 assert.equal(await page.evaluate(()=>window.getSelection().toString()),'Line 17');assert.equal((await notes()).length,6,'select mode: a pen (touch input) selection opens the menu');
 console.log('PASS pen selections in select mode open the selection menu');
 assert.deepEqual(errors,[]);
}finally{await context.close();await rm(profile,{recursive:true,force:true});}
