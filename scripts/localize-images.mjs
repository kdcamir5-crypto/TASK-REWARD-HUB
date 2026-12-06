#!/usr/bin/env node
/*
 * Downloads every externally hosted image (default: i.ibb.co / i.ibb.co.com) into assets/img/
 * and rewrites index.html, assets/app.js and assets/style.css to use the local copies.
 * Run it from GitHub: Actions -> "Localize images" -> Run workflow (no local setup needed).
 * Images that fail to download keep their original URL, so nothing breaks.
 *
 * Options: --root <dir>   project folder (default: current directory)
 *          --strict       exit with an error if any image could not be downloaded
 * Env:     LOCALIZE_HOSTS comma separated host list (default "i.ibb.co,i.ibb.co.com")
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const args=process.argv.slice(2);
const opt=name=>{const i=args.indexOf(name);return i>=0?args[i+1]:undefined;};
const root=path.resolve(opt('--root')||process.cwd());
const strict=args.includes('--strict');
const hosts=(process.env.LOCALIZE_HOSTS||'i.ibb.co,i.ibb.co.com').split(',').map(h=>h.trim()).filter(Boolean);
const escapeRe=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const urlRe=new RegExp('https?:\\/\\/(?:'+hosts.map(escapeRe).join('|')+')\\/[^\\s"\'()<>\\\\]+','g');
const MAX_BYTES=2*1024*1024;
const EXT={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','image/svg+xml':'svg'};

const files=[{file:'index.html',prefix:'assets/img/'},{file:'assets/app.js',prefix:'assets/img/'},{file:'assets/style.css',prefix:'img/'}];
const contents=new Map();
const urls=new Set();
for(const {file} of files){
 let text;try{text=await fs.readFile(path.join(root,file),'utf8');}catch(_){continue;}
 contents.set(file,text);
 for(const m of text.matchAll(urlRe))urls.add(m[0]);
}
if(!urls.size){console.log('No external images found. Nothing to do.');process.exit(0);}

await fs.mkdir(path.join(root,'assets','img'),{recursive:true});
const mapping=new Map(),failed=[];
for(const url of urls){
 try{
  const res=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0 (compatible; TaskRewardHub-localize)'},redirect:'follow',signal:AbortSignal.timeout(30000)});
  const type=(res.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
  if(!res.ok||!EXT[type])throw new Error('HTTP '+res.status+' '+type);
  const buf=Buffer.from(await res.arrayBuffer());
  if(!buf.length||buf.length>MAX_BYTES)throw new Error('bad size '+buf.length);
  const u=new URL(url);
  const base=u.pathname.split('/').filter(Boolean).join('-').replace(/[^A-Za-z0-9._-]/g,'_').replace(/\.[A-Za-z0-9]+$/,'');
  const name=(base||'image').slice(0,80)+'.'+EXT[type];
  await fs.writeFile(path.join(root,'assets','img',name),buf);
  mapping.set(url,name);
  console.log('OK   ',url,'->','assets/img/'+name,'('+buf.length+' bytes)');
 }catch(error){failed.push(url);console.log('FAIL ',url,'-',error.message);}
}
for(const {file,prefix} of files){
 let text=contents.get(file);if(text===undefined)continue;
 for(const [url,name] of mapping)text=text.split(url).join(prefix+name);
 await fs.writeFile(path.join(root,file),text);
}
console.log('\nDownloaded '+mapping.size+' of '+urls.size+' images.'+(failed.length?' '+failed.length+' failed and keep their original URL.':''));
if(strict&&failed.length)process.exit(1);
