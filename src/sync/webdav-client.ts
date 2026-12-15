export interface DavConnection {url:string;username:string;password:string}
export class DavError extends Error {
  readonly status: number;
  readonly retryAt?: number;
  constructor(status: number, message: string, retryAt?: number) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }
}

function responseError(response: Response) {
  const { status, headers } = response;
  const retry = headers.get('Retry-After');
  const time = retry && (/^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry));
  const messages: Record<number, string> = {
    401: '请检查用户名和应用密码',
    403: '没有此目录的访问权限',
    404: '未找到云端文件',
    412: '云端有更新，请重新同步',
    413: '文件超过服务器限制',
    429: '请求过于频繁，请稍后再试',
    503: '服务暂时不可用（503）',
    507: 'WebDAV 存储空间不足',
  };
  return new DavError(status, messages[status] ?? `WebDAV 请求失败（${status}）`, time && Number.isFinite(time) ? time : undefined);
}

export function syncError(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return '连接超时，请稍后重试';
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) return '无法连接 WebDAV，请检查网络';
  return error instanceof Error ? error.message : '同步失败';
}
export class WebDavClient {
  readonly base:URL;
  private authorization:string;
  private fetcher:typeof fetch;
  constructor(connection:DavConnection,fetcher:typeof fetch=fetch){
    this.fetcher=fetcher.bind(globalThis);
    const url=new URL(connection.url);
    if(url.username||url.password||url.search||url.hash||!['https:','http:'].includes(url.protocol)||(url.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw new Error('地址需要以 https:// 开头');
    url.pathname=url.pathname.replace(/\/*$/,'/');this.base=url;
    this.authorization='Basic '+btoa(Array.from(new TextEncoder().encode(connection.username+':'+connection.password),b=>String.fromCharCode(b)).join(''));
  }
  private path(path:string){if(path==='')return this.base.href;if(path.startsWith('/')||path.split('/').some(p=>!p||p==='.'||p==='..'||p.includes('\\')))throw new Error('远程路径无效');return new URL(path.split('/').map(encodeURIComponent).join('/'),this.base).href;}
  private async request(method:string,path:string,headers:HeadersInit={},body?:BodyInit,signal?:AbortSignal){
    const h=new Headers(headers);h.set('Authorization',this.authorization);
    // Apache canonicalizes existing collections with a 301. Avoid that
    // redirect without permitting a write to follow an arbitrary Location.
    const collection = method === 'MKCOL' || (method === 'PROPFIND' && h.get('Depth') === '1');
    const url = this.path(path) + (collection && path ? '/' : '');
    const timeout = AbortSignal.timeout(120000);
    const response = await this.fetcher(url, {
      method, headers: h, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: method === 'GET' ? 'follow' : 'error', credentials: 'omit', cache: 'no-store',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw responseError(response);
    }
    return response;
  }
  private async originEtag(path:string,signal?:AbortSignal):Promise<string|null>{
    try {
      const r=await this.request('PROPFIND',path,{Depth:'0','Content-Type':'application/xml'},'<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',signal);
      const xml=await r.text();
      for(const block of xml.matchAll(/<(?:[\w-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?propstat>/g)){
        if(!/<(?:[\w-]+:)?status\b[^>]*>HTTP\/\S+ 200(?:\s|<)/.test(block[1]!))continue;
        const value=block[1]!.match(/<(?:[\w-]+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?getetag>/)?.[1]?.trim();
        if(value)return value.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
      }
      return null;
    }catch(e){
      if(!(e instanceof DavError)||![405,500,501].includes(e.status))throw e;
      // Some DAV bridges try to list a file as a folder for Depth:0. The
      // parent's Depth:1 listing can still provide its validator. Missing
      // validators permit downloads/backups, never conditional synchronization.
      const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
      const name=path.slice(path.lastIndexOf('/')+1);
      try{
        const response=await this.request('PROPFIND',parent,{Depth:'1','Content-Type':'application/xml'},'<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',signal);
        const xml=await response.text();
        for(const block of xml.matchAll(/<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/g)){
          const href=block[1]!.match(/<(?:[\w-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/)?.[1]?.trim();
          if(!href)continue;
          let filename;try{filename=decodeURIComponent(new URL(href,this.base).pathname.split('/').at(-1)!);}catch{continue;}
          if(filename!==name)continue;
          for(const prop of block[1]!.matchAll(/<(?:[\w-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?propstat>/g)){
            if(!/<(?:[\w-]+:)?status\b[^>]*>HTTP\/\S+ 200(?:\s|<)/.test(prop[1]!))continue;
            const value=prop[1]!.match(/<(?:[\w-]+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?getetag>/)?.[1]?.trim();
            if(value)return value.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
          }
        }
        return null;
      }catch(error){if(error instanceof DavError&&[405,500,501].includes(error.status))return null;throw error;}
    }
  }
  async get(path:string,signal?:AbortSignal,range?:string){
    let r=await this.request('GET',path,range?{Range:range}:{},undefined,signal);
    if(!r.redirected)return {response:r,etag:r.headers.get('ETag')};
    // Signed storage URLs have their own validators. Only the DAV origin's ETag
    // may guard a later PUT. Bracket a fresh read so a concurrent write cannot
    // pair stale downloaded bytes with a newer origin validator.
    for(let attempt=0;attempt<3;attempt++){
      const before=await this.originEtag(path,signal);
      if(!before)return {response:r,etag:null};
      await r.body?.cancel();
      r=await this.request('GET',path,range?{Range:range}:{},undefined,signal);
      const after=await this.originEtag(path,signal);
      if(before===after)return {response:r,etag:after};
    }
    await r.body?.cancel();
    throw new DavError(412,'云端有更新，请重新同步');
  }
  async put(path:string,body:BodyInit,etag?:string|null,signal?:AbortSignal){const headers:Record<string,string>={};if(etag===null)headers['If-None-Match']='*';else if(etag)headers['If-Match']=etag;const r=await this.request('PUT',path,headers,body,signal);return r.headers.get('ETag');}
  async move(source: string, destination: string, overwrite: boolean, signal?: AbortSignal) {
    const result = await this.request('MOVE', source, { Destination: this.path(destination), Overwrite: overwrite ? 'T' : 'F' }, undefined, signal);
    await result.body?.cancel();
  }
  async mkdir(path:string,signal?:AbortSignal){try{await this.request('MKCOL',path,{},undefined,signal);}catch(e){if(!(e instanceof DavError)||e.status!==405)throw e;}}
  async remove(path:string,signal?:AbortSignal){try{await this.request('DELETE',path,{},undefined,signal);}catch(e){if(!(e instanceof DavError)||e.status!==404)throw e;}}
  /** Depth-0 lookup; 404 means absent. Use '' for the base so collections need no redirect. */
  async exists(path:string,signal?:AbortSignal){try{const r=await this.request('PROPFIND',path,{Depth:'0','Content-Type':'application/xml'},'<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',signal);await r.body?.cancel();return true;}catch(e){if(e instanceof DavError&&e.status===404)return false;throw e;}}
  /** A stale directory listing alone must never trigger a re-upload. */
  async hasFile(path: string, signal: AbortSignal) {
    try {
      const response = await this.request('GET', path, { Range: 'bytes=0-0' }, undefined, signal);
      await response.body?.cancel();
      return true;
    } catch (error) {
      if (error instanceof DavError && error.status === 404) return false;
      throw error;
    }
  }
  async download(path:string,signal?:AbortSignal){return this.request('GET',path,{},undefined,signal);}
  /** Names of the files directly inside a collection; a missing collection is empty. */
  async names(path:string,signal?:AbortSignal):Promise<string[]>{
    let xml:string;
    try{const r=await this.request('PROPFIND',path,{Depth:'1','Content-Type':'application/xml'},'<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',signal);xml=await r.text();}
    catch(e){if(e instanceof DavError&&e.status===404)return [];throw e;}
    if(xml.length>32*1024*1024||/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<(?:[\w.-]+:)?multistatus\b(?:[^>]*\/>|[^>]*>[\s\S]*<\/(?:[\w.-]+:)?multistatus\s*>)/i.test(xml))throw new Error('WebDAV 目录响应无效');
    const unescape=(v:string)=>v.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
    const decoded=(v:string)=>{try{return decodeURIComponent(v);}catch{return undefined;}};
    const dir=decoded(new URL(path.split('/').map(encodeURIComponent).join('/')+'/',this.base).pathname)!;
    const out:string[]=[];
    for(const m of xml.matchAll(/<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi)){
      const block=m[1]!;if(/<(?:[\w.-]+:)?collection\b/i.test(block))continue;
      const href=block.match(/<(?:[\w.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href\s*>/i)?.[1]?.trim();if(!href)continue;
      let url:URL;try{url=new URL(unescape(href),this.base);}catch{continue;}
      const full=decoded(url.pathname.replace(/\/$/,''));if(url.origin!==this.base.origin||!full?.startsWith(dir))continue;
      const name=full.slice(dir.length);if(name&&!name.includes('/'))out.push(name);
    }
    return out;
  }
  async list(path:string,signal?:AbortSignal){const r=await this.request('PROPFIND',path,{Depth:'1','Content-Type':'application/xml'},'<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>',signal);return r.text();}
  async probe(signal?:AbortSignal, checkConditional = true){
    await this.mkdir('paperpane',signal);const path=`paperpane/probe-${crypto.randomUUID()}.txt`;
    let conditional=false;
    try{
      // V2 publishes immutable changes. Requiring legacy preconditions here
      // would reject perfectly usable DAV bridges.
      if (!checkConditional) {
        await this.put(path, 'paperpane-connection-test', undefined, signal);
        const response = await this.download(path, signal);
        if (await response.text() !== 'paperpane-connection-test') throw new Error('WebDAV 读写校验失败');
        return { readable: true, writable: true, conditional: false };
      }
      await this.put(path,'paperpane-connection-test',null,signal);const {response,etag}=await this.get(path,signal);if(await response.text()!=='paperpane-connection-test')throw new Error('WebDAV 读写校验失败');
      if(etag&&!etag.startsWith('W/')){
        let rejectsStale=false,rejectsExisting=false;
        try{await this.put(path,'conditional-test','"paperpane-never-matches"',signal);}catch(e){if(e instanceof DavError&&e.status===412)rejectsStale=true;else if(!(e instanceof DavError)||![400,405,501].includes(e.status))throw e;}
        if(rejectsStale){
          try{await this.put(path,'conditional-create-test',null,signal);}catch(e){if(e instanceof DavError&&e.status===412)rejectsExisting=true;else if(!(e instanceof DavError)||![400,405,501].includes(e.status))throw e;}
          if(rejectsExisting){try{await this.put(path,'paperpane-connection-test',etag,signal);conditional=true;}catch(e){if(!(e instanceof DavError)||![400,405,412,501].includes(e.status))throw e;}}
        }
      }
      return {readable:true,writable:true,conditional};
    }finally{await this.remove(path,signal).catch(()=>{});}
  }
}
