import { markSyncEdit, SYNC_EDIT } from './sync-edits';
import { checkTarget, type SyncTarget } from '@/sync/settings';
import { PaperDatabase } from './database';
import { TRANSLATION_BATCH_CACHE_PREFIX } from './translation-store';
import { imageReferences } from '@/transfer/assets';
import { isSyncedMeta, redactResearch, recordPayload as payload } from '@/transfer/records';
import { stable, sameContent, mergeEntities, contentAt, replaceContent, type MergeVersion } from '@/sync/merge';
import { savedVersion, type SavedVersion } from '@/sync/versions';
import type { TransferAsset, TransferSnapshot, TransferRecord, TransferResult } from '@/contracts/transfer';
import { canonical, flatten } from '@/sync/manifest';

/** Days a paper or folder stays in the trash before it is deleted for good. */
export const TRASH_DAYS=30;
/** Sync keys of permanently deleted records not yet written to the sync document. */
export const PURGED_KEY='transfer-sync-purged';
export const TRANSFER_STORES=['documents','libraryItems','libraryFolders','libraryTags','libraryPreferences','annotations','annotationLayouts','meta'] as const;
const request=<T>(r:IDBRequest<T>)=>new Promise<T>((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
const done=(tx:IDBTransaction)=>new Promise<void>((ok,no)=>{tx.oncomplete=()=>ok();tx.onabort=()=>no(tx.error??new Error('存储事务失败'));});
/** Explicit durable-key allowlist. Never copy device IDs, runtime locks or credential stores. */
export function portableMeta(row:TransferRecord):TransferRecord|undefined{
  const key=String(row.key??'');
  if (key === 'modelSettings-v1' || key === 'overview-template-v1') return;
  if (key.startsWith('transfer-version:')) {
    const version = row.value as SavedVersion;
    if (version?.store === 'meta' && (!isSyncedMeta(version.key) || version.key === 'overview-template-v1' ||
      (version.key.startsWith('translation:') && (!version.path?.length || version.path.includes('profile'))) ||
      (version.key.startsWith('ai-v1:') && (!version.path?.length || version.path.some(k => ['cards', 'signature', 'prompt'].includes(k))
        || version.path.at(-1) === 'overviews' || (version.path.at(-2) === 'overviews' && version.path.at(-1)?.startsWith('@')))))) return;
  }
  if(key==='readerPreferences'||isSyncedMeta(key))return redactResearch(structuredClone(row));
  return undefined;
}
const equal=(a:unknown,b:unknown)=>stable(a)===stable(b);
function durable(name:string,row:TransferRecord){
  const value=structuredClone(row),now=new Date().toISOString();
  if(name!=='meta'&&name!=='libraryPreferences'){value.revision=crypto.randomUUID();value.createdAt??=now;value.updatedAt=now;if(name==='documents'||name==='annotations')value.save={local:'saved',sync:'pending'};}
  if(name==='annotations'||name==='annotationLayouts'){
    const ref=(name==='annotations'?value.anchor:value.document) as {documentId?:string;fileVersion?:string}|undefined;
    if(!ref?.documentId||!ref.fileVersion)throw new Error('批注缺少论文定位');
    value.documentKey=[ref.documentId,ref.fileVersion];
  }
  if(name==='meta'&&String(value.key).startsWith('notes:v1:')){
    const note=value.value as any;
    if(!note?.version?.content||!Array.isArray(note.history))throw new Error('笔记记录无效');
    note.version.revision=crypto.randomUUID();note.version.updatedAt=now;
  }
  if(name==='meta'&&value.value&&typeof value.value==='object'&&(String(value.key).startsWith('ai-v1:')||'revision' in value.value))(value.value as TransferRecord).revision=crypto.randomUUID();return value;
}
function remap(value:unknown,mapping:Map<string,string>):any{
  if(typeof value==='string'){if(mapping.has(value))return mapping.get(value);return value.split(':').map(p=>mapping.get(p)??p).join(':').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi,id=>mapping.get(id)??id);}
  if(Array.isArray(value))return value.map(v=>remap(v,mapping));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,remap(v,mapping)]));
  return value;
}
export interface TransferConflict {id:string;store:string;key:string;local:TransferRecord;remote:TransferRecord;snapshotId:string;external?:{mappingKey:string;version:number;original?:unknown;slots?:{id:string;key:string}[]}}
/** Re-read local edits before applying a prepared merge, especially before permanent removals. */
export class LocalEdit extends Error {}
export interface RestoreGuard extends SyncTarget {
  edit?: string;
  remoteFiles?: ReadonlySet<string>;
}

/** Read the final transaction view. Another note or saved version, including
 * one received in this round, may still refer to the same image. */
async function removeUnusedImages(tx: IDBTransaction, removed: TransferRecord[]) {
  const candidates = imageReferences(removed);
  if (!candidates.size) return;
  const remaining = await request(tx.objectStore('meta').getAll());
  const used = imageReferences(remaining.filter(row => isSyncedMeta(row.key)));
  const assets = tx.objectStore('assets');
  for (const hash of candidates) if (!used.has(hash)) assets.delete('note-image:' + hash);
}

export class TransferStore extends PaperDatabase {
  async snapshot(complete=true):Promise<TransferSnapshot>{
    await this.migrateConflicts();
    const db=await this.open();
    const names=[...db.objectStoreNames].filter(n=>!['assets','changes','cache'].includes(n));
    if(names.some(n=>!TRANSFER_STORES.includes(n as any)))throw new Error('备份来自更新的版本，请先更新纸间');
    const scope=complete?[...names,'assets']:names;
    const tx=db.transaction(scope,'readonly'),completion=done(tx);
    const values=await Promise.all(scope.map(n=>request(tx.objectStore(n).getAll())));await completion;
    return this.makeSnapshot(db, Object.fromEntries(names.map((n,i)=>[n,values[i]??[]])), complete ? values.at(-1)??[] : [], complete);
  }
  private makeSnapshot(db:IDBDatabase,rows:Record<string,TransferRecord[]>,files:any[],complete:boolean):TransferSnapshot{
    const stores:Record<string,TransferRecord[]>={...rows,meta:(rows.meta??[]).flatMap(row=>{const portable=portableMeta(row);return portable?[portable]:[];})};
    const wanted=new Set((stores.documents??[]).map(r=>(r.file as any)?.assetId).filter(Boolean));
    for(const hash of imageReferences(stores))wanted.add('note-image:'+hash);
    const assets=files.filter(r=>wanted.has(r.id)).map(r=>({...r,database:db.name,mimeType:r.id.startsWith('note-image:')?'image/png' as const:'application/pdf' as const}));
    return {format:'paperpane-backup',version:3,id:crypto.randomUUID(),createdAt:new Date().toISOString(),complete,databases:[{name:db.name,version:db.version,stores}],assets,preferences:{}};
  }
  /** Commit one verified file at a time. Never resurrect a PDF purged during its download. */
  async installFile(asset: TransferAsset, target: SyncTarget, source: string, edit?: string) {
    const db = await this.open();
    const tx = db.transaction(['documents', 'assets', 'meta'], 'readwrite', { durability: 'strict' });
    const completion = done(tx);
    void completion.catch(() => {});
    try {
      const meta = tx.objectStore('meta');
      checkTarget((await request(meta.get('transfer-connections')))?.value, target);
      if ((await request(meta.get('transfer-sync-source')))?.value !== source) throw new Error('同步目录已更改');
      const image = asset.id.startsWith('note-image:');
      if (image) {
        if ((await request(meta.get(SYNC_EDIT)))?.value !== edit) throw new LocalEdit();
      } else {
        const documents = tx.objectStore('documents');
        const doc = await request(documents.index('byHash').get(asset.sha256));
        if (!doc || doc.file.assetId !== asset.id || doc.syncScope !== 'record-and-file') throw new LocalEdit();
        doc.file.availability = 'local';
        documents.put(doc);
      }
      target.signal?.throwIfAborted();
      this.files.putInTransaction(tx, { id: asset.id, blob: asset.blob, sha256: asset.sha256, createdAt: asset.createdAt });
      await completion;
      const channel = new BroadcastChannel(image ? 'paperpane-notes' : 'paperpane-documents');
      channel.postMessage({ type: 'restored' });
      channel.close();
    } catch (error) {
      try { tx.abort(); } catch {}
      await completion.catch(() => {});
      throw error;
    }
  }

  /** Snapshot comparison and status writes share a transaction with every content writer. */
  async updateTransferState(update:(snapshot:TransferSnapshot,meta:TransferRecord[])=>Record<string,unknown>){
    const db=await this.open(),tx=db.transaction([...TRANSFER_STORES],'readwrite',{durability:'strict'}),completion=done(tx);void completion.catch(()=>{});
    try{
      const rows=Object.fromEntries(await Promise.all(TRANSFER_STORES.map(async name=>[name,await request(tx.objectStore(name).getAll())])));
      const entries=update(this.makeSnapshot(db,rows,[],false),rows.meta??[]);
      for(const [key,value] of Object.entries(entries))tx.objectStore('meta').put({key,value});
      await completion;
      if(Object.keys(entries).length){const channel=new BroadcastChannel('paperpane-transfer');channel.postMessage({type:'status'});channel.close();}
    }catch(error){try{tx.abort();}catch{}await completion.catch(()=>{});throw error;}
  }
  /** `state` meta rows are written in the same transaction, so sync bookkeeping never runs ahead of or behind the data. */
  async restore(snapshot:TransferSnapshot,expected?:TransferSnapshot,external?:TransferConflict['external'],state?:Record<string,unknown>,remove:readonly string[]=[],guard?:RestoreGuard):Promise<TransferResult>{
    const db=await this.open();
    if(snapshot.databases.length!==1||snapshot.databases[0]?.name!==db.name||snapshot.databases[0].version>db.version)throw new Error('备份数据库版本不兼容');
    const incoming=snapshot.databases[0].stores;
    if(Object.keys(incoming).some(n=>!TRANSFER_STORES.includes(n as any)))throw new Error('备份包含未知数据表');
    const tx=db.transaction([...TRANSFER_STORES,'assets'],'readwrite',{durability:'strict'}),completion=done(tx);void completion.catch(()=>{});
    const abort = () => { try { tx.abort(); } catch {} };
    guard?.signal?.addEventListener('abort', abort, { once: true });
    try{
      guard?.signal?.throwIfAborted();
      const current=Object.fromEntries(await Promise.all(TRANSFER_STORES.map(async name=>[name,await request(tx.objectStore(name).getAll())] as const))) as Record<typeof TRANSFER_STORES[number], any[]>;
      if (guard) {
        checkTarget(current.meta.find(row => row.key === 'transfer-connections')?.value, guard);
        if (current.meta.find(row => row.key === SYNC_EDIT)?.value !== guard.edit) throw new LocalEdit();
      }
      const available=new Set(await request(tx.objectStore('assets').getAllKeys()));
      for(const asset of snapshot.assets)available.add(asset.id);
      const mapping = new Map<string, string>();
      const documents = new Map(current.documents.map(doc => [doc.id, doc]));
      const byHash = new Map(current.documents.filter(doc => doc.file?.sha256).map(doc => [doc.file.sha256, doc.id]));
      const byDocument = new Map(current.libraryItems.filter(item => item.documentId).map(item => [item.documentId, item.id]));
      const byTag = new Map(current.libraryTags.map(tag => [tag.normalized, tag.id]));
      for (const [hash, id] of byHash) mapping.set('d-' + hash, id);
      for (const [id, item] of byDocument) {
        const hash = documents.get(id)?.file?.sha256;
        if (hash) mapping.set('i-' + hash, item);
      }
      for (const [name, id] of byTag) mapping.set('t-' + encodeURIComponent(name), id);

      for (const doc of incoming.documents ?? []) {
        const id = byHash.get((doc.file as { sha256?: string })?.sha256);
        if (id) mapping.set(String(doc.id), id);
      }
      for (const tag of incoming.libraryTags ?? []) {
        const id = byTag.get(tag.normalized);
        if (id) mapping.set(String(tag.id), id);
      }
      for (const item of incoming.libraryItems ?? []) {
        const id = byDocument.get(mapping.get(String(item.documentId)) ?? item.documentId);
        if (id) mapping.set(String(item.id), id);
      }
      const result:TransferResult={imported:0,unchanged:0,conflicts:0,preserved:0,warnings:[]};
      // Rows by key: a large library would otherwise compare every row against every other.
      const keyOf=(name:string,r:any)=>String(name==='meta'||name==='libraryPreferences'?r.key:r.id);
      const index=(name:string,rows:any[]|undefined)=>{const map=new Map<string,any>();for(const r of rows??[])map.set(keyOf(name,r),r);return map;};
      const currentBy=new Map<string,Map<string,any>>(),expectedBy=new Map<string,Map<string,any>>();
      const currentOf=(name:string)=>currentBy.get(name)??currentBy.set(name,index(name,current[name as keyof typeof current])).get(name)!;
      const expectedOf=(name:string)=>expectedBy.get(name)??expectedBy.set(name,index(name,expected?.databases[0]?.stores[name]?.map(r=>remap(r,mapping)))).get(name)!;
      let changed = false;
      for(const [name,rows] of Object.entries(incoming))for(const original of rows){
        const portable=name==='meta'?portableMeta(original):original;if(!portable)continue;
        const row=remap(portable,mapping) as TransferRecord;
        if(name==='documents'&&row.file){const file=row.file as any;file.availability=available.has(file.assetId)?'local':guard?.remoteFiles?.has(file.assetId)?'remote':'local-missing';}
        const key=String(name==='meta'||name==='libraryPreferences'?row.key:row.id);
        if(!key||key==='undefined')throw new Error('恢复记录缺少标识');
        if(name==='meta'&&key.startsWith('transfer-version:')){const existing=currentOf('meta').get(key);if(!existing||String((row.value as any)?.savedAt)<String(existing.value?.savedAt)){tx.objectStore('meta').put(row);changed=true;}continue;}
        const old=currentOf(name).get(key);
        if(!old){tx.objectStore(name).put(durable(name,row));result.imported++;}
        else if(equal(payload(old),payload(row))){
          if (name === 'documents' && old.file?.availability !== (row.file as any)?.availability) {
            // A later descriptor may make an earlier record readable. Keep the
            // content revision intact and refresh any open library windows.
            tx.objectStore(name).put({ ...old, file: row.file });
            changed = true;
          }
          result.unchanged++;
        }
        else if(expectedOf(name).has(key)&&equal(payload(expectedOf(name).get(key)),payload(old))){tx.objectStore(name).put(durable(name,row));result.imported++;}
        else{
          const base=expectedOf(name).get(key);
          const entity=[db.name,name,key].map(encodeURIComponent).join('/');
          const merged=mergeEntities(base?{[entity]:payload(base)}:{},{[entity]:payload(old)},{[entity]:payload(row)});
          const next=merged.records[entity]!;
          if(name==='documents'&&next.file)(next.file as any).availability=(row.file as any)?.availability;
          tx.objectStore(name).put(durable(name,next));
          result.preserved!+=this.keepVersions(tx,name,key,merged.versions,current.meta,snapshot.createdAt);
          result.imported++;
        }
      }
      if(external)await this.updateExternal(tx,external);
      if (!guard && !state) markSyncEdit(tx);
      for(const [key,value] of Object.entries(state??{}))tx.objectStore('meta').put({key,value});
      // Records another device deleted for good (sync keys, canonical ids), with their stored files.
      const removedMeta: TransferRecord[] = [];
      for(const entity of remove){
        const [database,name,key]=entity.split('/').map(decodeURIComponent);
        if(database!==db.name||!name||!key||!TRANSFER_STORES.includes(name as any))continue;
        const local=remap(key,mapping) as string;
        if (name === 'meta' && local === 'overview-template-v1') continue;
        if (name === 'meta' && !isSyncedMeta(local)) throw new Error('云端记录不能删除本机设置');
        const old = currentOf(name).get(local);
        if(!old)continue;
        if (name === 'meta') removedMeta.push(old);
        tx.objectStore(name).delete(local);
        changed = true;
        if(name==='documents'&&old.file?.assetId&&byHash.get(old.file.sha256)===old.id)tx.objectStore('assets').delete(old.file.assetId);
      }
      if (removedMeta.length) await removeUnusedImages(tx, removedMeta);
      for(const asset of snapshot.assets){if(asset.database!==db.name)throw new Error('文件来源数据库无效');const {database,...data}=asset;tx.objectStore('assets').put(data);}
      if(!snapshot.complete)result.warnings.push('这份备份不含 PDF 和图片');
      if(snapshot.version===1)result.warnings.push('旧版备份，可能缺少部分笔记');
      guard?.signal?.throwIfAborted();
      await completion;
      if (!guard || result.imported || changed || snapshot.assets.length) this.notify();
      return result;
    }catch(error){abort();await completion.catch(()=>{});throw error;}
    finally { guard?.signal?.removeEventListener('abort', abort); }
  }
  async trash():Promise<{store:string;key:string;record:TransferRecord}[]>{const db=await this.open(),names=['libraryItems','libraryFolders','libraryTags','annotations'];const tx=db.transaction(names,'readonly');return (await Promise.all(names.map(async name=>(await request(tx.objectStore(name).getAll())).filter(r=>r.deletedAt||(name==='libraryItems'&&r.inLibrary===false)).map(record=>({store:name,key:String(record.id),record}))))).flat();}
  async restoreTrash(item:{store:string;key:string;record:TransferRecord}){const db=await this.open();if(!['libraryItems','libraryFolders','libraryTags','annotations'].includes(item.store))throw new Error('回收站记录无效');const tx=db.transaction([item.store,'meta'],'readwrite',{durability:'strict'}),completion=done(tx);try{const current=await request(tx.objectStore(item.store).get(item.key));if(!equal(current,item.record))throw new Error('记录已改变，请重新读取');const value={...current,deletedAt:undefined,trashBatch:undefined,...(item.store==='libraryItems'?{inLibrary:true,trashedAt:undefined}:{})};markSyncEdit(tx);tx.objectStore(item.store).put(durable(item.store,value));await completion;this.notify();}catch(e){try{tx.abort();}catch{}await completion.catch(()=>{});throw e;}}
  private async updateExternal(tx:IDBTransaction,info:NonNullable<TransferConflict['external']>){
    const entry=await request(tx.objectStore('meta').get(info.mappingKey));if(!entry)return;
    if(info.slots){entry.value.annotationKeys??={};for(const slot of info.slots){const old=entry.value.annotationKeys[slot.id];if((old?.version??0)<=info.version)entry.value.annotationKeys[slot.id]={...old,key:slot.key,version:info.version};}}
    else if((entry.value.version??0)<=info.version){entry.value.version=info.version;if(info.original)entry.value.original=info.original;}
    tx.objectStore('meta').put(entry);
  }
  /**
   * Permanently deletes papers from the trash, and deleted folders with everything that
   * went to the trash with them: the library records, PDF record and file stored here,
   * annotations, notes (and their images), AI conversations and translations. The records'
   * sync keys are queued so other devices delete them too.
   */
  async purge(target:{papers?:readonly string[];folders?:readonly string[]}):Promise<number>{
    const db=await this.open();
    const tx=db.transaction([...TRANSFER_STORES,'assets','cache'],'readwrite',{durability:'strict'}),completion=done(tx);void completion.catch(()=>{});
    try{
      const rows=Object.fromEntries(await Promise.all(TRANSFER_STORES.map(async name=>[name,await request(tx.objectStore(name).getAll())] as const))) as Record<typeof TRANSFER_STORES[number],any[]>;
      const doomed:Record<string,any[]>={};
      const drop=(store:string,row:any)=>{if(!(doomed[store]??=[]).includes(row))doomed[store]!.push(row);};
      const batches=new Set(rows.libraryFolders.filter(f=>target.folders?.includes(f.id)&&f.deletedAt&&f.trashBatch).map(f=>f.trashBatch));
      for(const f of rows.libraryFolders)if(f.deletedAt&&batches.has(f.trashBatch))drop('libraryFolders',f);
      const items=rows.libraryItems.filter(i=>i.trashedAt&&(target.papers?.includes(i.id)||(i.trashBatch&&batches.has(i.trashBatch))));
      for(const item of items){
        drop('libraryItems',item);
        const doc=item.documentId?rows.documents.find(d=>d.id===item.documentId):undefined;
        if(!doc)continue;
        drop('documents',doc);
        for(const a of rows.annotations)if(a.anchor?.documentId===doc.id)drop('annotations',a);
        for(const l of rows.annotationLayouts)if(l.document?.documentId===doc.id)drop('annotationLayouts',l);
        const owned=new RegExp(`^(notes:v1|ai-v1|translation|translation-wal|formula-plan:v1|auto-translate-import):${doc.id.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}:`);
        for(const m of rows.meta)if(owned.test(String(m.key))||String(m.key).startsWith(`element-copy:v1:${doc.fileVersion}:`))drop('meta',m);
      }
      // Saved versions of anything deleted go with it.
      const gone=new Set(Object.entries(doomed).flatMap(([store,list])=>list.map(r=>store+'\u0000'+String(store==='meta'?r.key:r.id))));
      for(const m of rows.meta)if(String(m.key).startsWith('transfer-version:')&&gone.has(m.value?.store+'\u0000'+m.value?.key))drop('meta',m);
      const count=Object.values(doomed).reduce((n,list)=>n+list.length,0);
      if(!count){await completion;return 0;}
      // Sync keys use the same canonical identities as the sync document.
      const keys=Object.keys(flatten(canonical({format:'paperpane-backup',version:3,id:'purge',createdAt:'',complete:false,databases:[{name:db.name,version:db.version,stores:doomed}],assets:[],preferences:{}} as TransferSnapshot)));
      if(doomed.documents?.length){
        const deletedIds=new Set(doomed.documents.map(doc=>doc.id));
        const cache=tx.objectStore('cache'), prefix=TRANSLATION_BATCH_CACHE_PREFIX;
        const cached=await request(cache.getAll(IDBKeyRange.bound(prefix,prefix+'\uffff')));
        for(const row of cached)if(deletedIds.has(row.documentId))cache.delete(row.key);
      }
      for(const [store,list] of Object.entries(doomed))for(const r of list)tx.objectStore(store).delete(store==='meta'?r.key:r.id);
      for(const doc of doomed.documents??[])if(doc.file?.assetId)tx.objectStore('assets').delete(doc.file.assetId);
      if (doomed.meta) await removeUnusedImages(tx, doomed.meta);
      const queued=(rows.meta.find(m=>m.key===PURGED_KEY)?.value as string[]|undefined)??[];
      markSyncEdit(tx);
      tx.objectStore('meta').put({key:PURGED_KEY,value:[...new Set([...queued,...keys])]});
      await completion;this.notify();return count;
    }catch(error){try{tx.abort();}catch{}await completion.catch(()=>{});throw error;}
  }
  /** Everything in the trash longer than TRASH_DAYS, or all of it. */
  async purgeTrash(olderThanDays?:number):Promise<number>{
    const db=await this.open(),tx=db.transaction(['libraryItems','libraryFolders'],'readonly');
    const [items,folders]=await Promise.all([request(tx.objectStore('libraryItems').getAll()),request(tx.objectStore('libraryFolders').getAll())]) as [any[],any[]];
    const before=olderThanDays===undefined?Infinity:Date.now()-olderThanDays*86400000;
    const old=(at?:string)=>!!at&&Date.parse(at)<before;
    return this.purge({papers:items.filter(i=>old(i.trashedAt)).map(i=>i.id),folders:folders.filter(f=>f.trashBatch&&old(f.deletedAt)).map(f=>f.id)});
  }
  private keepVersions(tx:IDBTransaction,store:string,key:string,versions:MergeVersion[],meta:any[],at=new Date().toISOString()){
    let count=0;
    for(const entry of versions){
      const version=savedVersion(store,key,entry.path,entry.value,at);
      if(meta.some(r=>r.key.startsWith('transfer-version:')&&equal({store:r.value.store,key:r.value.key,path:r.value.path},{store,key,path:entry.path})&&sameContent(r.value.value,entry.value)))continue;
      const existing=meta.find(r=>r.key===version.id);
      if(existing&&equal({store:existing.value.store,key:existing.value.key,path:existing.value.path,value:existing.value.value},{store,key,path:entry.path,value:entry.value}))continue;
      if(existing)version.id+=':'+crypto.randomUUID();
      const row={key:version.id,value:version};tx.objectStore('meta').put(row);meta.push(row);count++;
    }
    return count;
  }
  /** Convert old blocking conflicts against the latest content, without overwriting later edits. */
  async migrateConflicts(){
    const db = await this.open();
    const prefix = 'transfer-conflict:';
    if (!await request(db.transaction('meta').objectStore('meta').count(IDBKeyRange.bound(prefix, prefix + '\uffff')))) return;
    const tx=db.transaction([...TRANSFER_STORES],'readwrite',{durability:'strict'}),completion=done(tx);void completion.catch(()=>{});
    try{
      const meta=await request(tx.objectStore('meta').getAll());let changed=false;
      for(const entry of meta.filter(r=>r.key.startsWith('transfer-conflict:'))){
        const conflict=entry.value as TransferConflict;
        if(!TRANSFER_STORES.includes(conflict.store as any))continue;
        const current=await request(tx.objectStore(conflict.store).get(conflict.key));
        // No common ancestor is assumed for an old backup conflict: retain every differing value.
        const merged=mergeEntities({}, {record:payload(current??conflict.local)}, {record:payload(conflict.remote)});
        this.keepVersions(tx,conflict.store,conflict.key,merged.versions,meta);
        // Earlier local content may have changed again while the old dialog was open.
        const prior=mergeEntities({}, {record:payload(current??conflict.local)}, {record:payload(conflict.local)});
        this.keepVersions(tx,conflict.store,conflict.key,prior.versions,meta);
        if(current){const next=merged.records.record!;if(conflict.store==='documents'&&next.file)(next.file as any).availability=current.file?.availability;tx.objectStore(conflict.store).put(durable(conflict.store,next));}
        if(conflict.external)await this.updateExternal(tx,conflict.external);
        tx.objectStore('meta').delete(entry.key);changed=true;
      }
      if(changed){markSyncEdit(tx);const state=meta.find(r=>r.key==='transfer-sync-state')?.value;if(state?.phase==='conflicts')tx.objectStore('meta').put({key:'transfer-sync-state',value:{...state,phase:'idle',message:'已同步，有另存的版本'}});}
      await completion;if(changed)this.notify();
    }catch(e){try{tx.abort();}catch{}await completion.catch(()=>{});throw e;}
  }
  async versions():Promise<(SavedVersion&{current:unknown;paper:string;context:string})[]>{
    await this.migrateConflicts();
    const db = await this.open();
    const prefix = 'transfer-version:';
    if (!await request(db.transaction('meta').objectStore('meta').count(IDBKeyRange.bound(prefix, prefix + '\uffff')))) return [];
    const tx=db.transaction([...TRANSFER_STORES]),completion=done(tx);
    const rows:Record<string,any[]>=Object.fromEntries(await Promise.all(TRANSFER_STORES.map(async n=>[n,await request(tx.objectStore(n).getAll())])));await completion;
    return rows.meta!.filter(r=>r.key.startsWith('transfer-version:')).flatMap(r=>{
      const v=r.value as SavedVersion;if(!v||typeof v.key!=='string'||typeof v.savedAt!=='string'||!TRANSFER_STORES.includes(v.store as any)||!Array.isArray(v.path)||v.path.some(p=>typeof p!=='string'||['__proto__','constructor','prototype'].includes(p))||(v.store==='meta'&&(!isSyncedMeta(v.key)||v.key.startsWith('transfer-version:'))))return [];
      const record=rows[v.store]?.find(x=>String(v.store==='meta'||v.store==='libraryPreferences'?x.key:x.id)===v.key);
      const docId=record?.anchor?.documentId??record?.document?.documentId??record?.documentId??(v.key.startsWith('ai-v1:')?v.key.split(':')[1]:v.key.startsWith('notes:v1:')?v.key.split(':')[2]:undefined);
      const doc=rows.documents!.find(x=>x.id===docId);
      const sessionIndex=v.path.indexOf('sessions'),sessionId=sessionIndex>=0?v.path[sessionIndex+1]?.slice(1):undefined;
      const session=record?.value?.sessions?.find((x:any)=>x.id===sessionId);
      return [{...v,current:contentAt(record,v.path),paper:doc?.title??record?.title??record?.name??'资料库',context:session?.title??(v.key.startsWith('notes:v1:')?'论文笔记':v.store==='annotations'?'批注':v.key.startsWith('ai-v1:')?'AI 对话与概览':v.store==='libraryFolders'?'文件夹':'文献信息')}];
    }).sort((a,b)=>b.savedAt.localeCompare(a.savedAt));
  }
  /** Only replace the selected content, never the containing conversation or paper. */
  async useVersion(id:string,expected:unknown):Promise<'applied'|'changed'>{
    const db=await this.open(),tx=db.transaction([...TRANSFER_STORES],'readwrite',{durability:'strict'}),completion=done(tx);void completion.catch(()=>{});
    try{
      const meta=await request(tx.objectStore('meta').getAll()),v=meta.find(r=>r.key===id)?.value as SavedVersion|undefined;
      if(!v||!TRANSFER_STORES.includes(v.store as any)||(v.store==='meta'&&(!isSyncedMeta(v.key)||v.key.startsWith('transfer-version:'))))throw new Error('此版本不可恢复');
      const record=await request(tx.objectStore(v.store).get(v.key));
      const current=contentAt(record,v.path);
      if(!sameContent(current,expected)){await completion;return 'changed';}
      this.keepVersions(tx,v.store,v.key,[{entity:v.key,path:v.path,value:current}],meta);
      const next=replaceContent(record,v.path,v.value);
      // Removed records remain in history; using a version does not hard-delete data.
      if(next===undefined)throw new Error('已另存移除前的版本');
      markSyncEdit(tx);
      tx.objectStore(v.store).put(durable(v.store,next));
      await completion;this.notify();return 'applied';
    }catch(e){try{tx.abort();}catch{}await completion.catch(()=>{});throw e;}
  }
  private notify(){for(const name of ['paperpane-notes','paperpane-documents','paperpane-annotations','paperpane-ai','paperpane-model-settings','paperpane-preferences','paperpane-transfer']){const c=new BroadcastChannel(name);c.postMessage({type:'restored'});c.close();}}
}
