// Dependency-free sanity checks for the static front end. Run with: npm run check
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
const problems=[];
const need=(ok,msg)=>{if(!ok)problems.push(msg);};

const html=read('index.html'),js=read('assets/app.js');
for(const f of ['index.html','assets/style.css','assets/app.js','assets/legal.css','privacy.html','terms.html','support.html','404.html'])need(fs.existsSync(path.join(root,f)),'missing file: '+f);
need(html.includes('href="assets/style.css"'),'index.html does not link assets/style.css');
need(html.includes('src="assets/app.js"'),'index.html does not load assets/app.js');
try{new vm.Script(js,{filename:'assets/app.js'});}catch(e){problems.push('assets/app.js has a syntax error: '+e.message);}
for(const bad of ['pravatar','__lastWithdrawalDiagnostic','lastErrorDetail','diagnosticCode'])need(!html.includes(bad)&&!js.includes(bad),'front end still contains "'+bad+'"');
for(const tag of html.match(/<img\b[^>]*>/g)||[])need(/loading=/.test(tag),'image without loading attribute: '+tag.slice(0,80));
need(/privacy\.html/.test(html)&&/terms\.html/.test(html),'index.html must link the privacy policy and terms');
need(/<meta name="description"/.test(html),'index.html is missing a meta description');

// Secret scan over every text file in the repo (tests use obviously fake values).
const botToken=/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,privateKey=/-----BEGIN (?:RSA )?PRIVATE KEY-----[A-Za-z0-9+/=\\n\s]{200,}/;
const skip=new Set(['.git','node_modules']);
(function walk(dir){
 for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
  if(skip.has(entry.name))continue;
  const full=path.join(dir,entry.name);
  if(entry.isDirectory()){walk(full);continue;}
  if(!/\.(html|js|mjs|cjs|css|json|md|yml|yaml|txt)$/.test(entry.name))continue;
  const text=fs.readFileSync(full,'utf8');
  if(botToken.test(text))problems.push('possible Telegram bot token in '+path.relative(root,full));
  if(privateKey.test(text))problems.push('possible private key in '+path.relative(root,full));
 }
})(root);

if(problems.length){console.error('Front-end check FAILED:\n - '+problems.join('\n - '));process.exit(1);}
console.log('Front-end check passed.');
