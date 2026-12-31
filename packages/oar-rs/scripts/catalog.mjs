// Extract upstream public *data* at development time. No JS is linked into Rust.
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const base=resolve(process.env.OAR_REFERENCE_DIR || '.work/reference','git');
const dir=resolve(process.env.OAR_REFERENCE_SOURCE || '../oar','src');
const load=p=>import(pathToFileURL(resolve(base,'dist',p+'.js')));
const read=path=>readFileSync(path,'utf8');
const version=JSON.parse(read(resolve(base,'package.json'))).version;
if(version!=='0.155.4') throw new Error('Expected OAR 0.155.4');
const o=await load('index'), com=await load('community/index');
const {configForms}=await load('forms/index');
const {verifiedPlatforms}=await load('platforms');
const refusals=Object.fromEntries([...read(dir+'/runtimes/pi-durable/options.ts').matchAll(/^  (\w+): "([^"]+)",$/gm)].map(m=>[m[1],m[2]]));
const durable={
  id:'pi-durable',execution:'in_process',brand:o.runtimeBrands['pi-durable'],verifiedPlatforms:verifiedPlatforms['pi-durable'],
  credentials:{scope:'per_provider',management:'external',env:[],stores:[]},
  refusedSessionOptions:refusals,resumedSessionOptions:{appendSystemPrompt:{provided:'immediate',omitted:'saved'}},
  sessionCapabilities:()=>({taskEventTypes:[],steer:true,images:false,contextUsage:{tokens:false,contextWindow:false},mcpTransports:[],stopTask:false,refusedSessionOptions:refusals})
};
// DSH needs a host-supplied bridge. It is never started by default.
const defaults=o.defaultRuntimes.list().map(r=>r.id).filter(id=>id!=='dsh');
const runtimes=o.defaultRuntimes.list().map(r=>r.id==='pi'?o.createPiRuntime({execution:'subprocess',command:'pi'}):r);
const peers=[o.createCursorRuntime({sdk:async()=>({})}),durable];
const community=Object.values(com).map(make=>make({baseUrl:'https://example.invalid',apiKey:'unused'}));
const brands={},catalog={};
const semver=(a,b)=>{
  const p=a.split(/[.-]/),q=b.split(/[.-]/);
  for(let i=0;i<3;i++){const d=Number(p[i])-Number(q[i]);if(d)return d}
  if(p.length===3||q.length===3)return q.length-p.length;
  return a.localeCompare(b,'en',{numeric:true});
};
for(const r of [...runtimes,...peers,...community]){
  const root=dir+'/'+(community.includes(r)?'community':'runtimes')+'/'+r.id;
  const versions=new Set(['0.0.0','1.0.0','2.0.0','3.0.0']);
  for(const f of readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.ts'))){
    for(const m of read(root+'/'+f).matchAll(/["'](\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)["']/g)){versions.add(m[1])}
  }
  const snapshot=version=>r.sessionCapabilities({kind:'available',via:'executable',command:r.id,version});
  const capabilities=snapshot(undefined);
  let previous=JSON.stringify(capabilities);
  const versionsOf=[];
  for(const v of [...versions].sort(semver)){
    const cap=snapshot(v),next=JSON.stringify(cap);
    if(previous!==next){
      versionsOf.push({min:v,capabilities:cap});previous=next;
    }
  }
  brands[r.id]=r.brand.name;
  const {id,minVersion,execution,credentials,verifiedPlatforms,refusedSessionOptions,resumedSessionOptions,mcpToolsListChanged,installLines}=r;
  const operations=r===durable?['installation','listModels','session']:Object.keys(r).filter(k=>typeof r[k]==='function'&&!['sessionCapabilities','withPlacement'].includes(k));
  if(r.dictation)operations.push('dictation');
  catalog[id]={id,minVersion,execution,credentials,verifiedPlatforms,refusedSessionOptions,resumedSessionOptions,mcpToolsListChanged,installLines,operations,capabilities,versions:versionsOf};
}
const write=(name,data)=>writeFileSync('assets/'+name+'.json',JSON.stringify(data,null,2)+'\n');
// The Rust adapter speaks Pi CLI RPC directly. It ships no Pi SDK or JS extension.
const pi=catalog.pi;
pi.operations=pi.operations.filter(op=>op!=='providers');
delete pi.mcpToolsListChanged;
for(const cap of [pi.capabilities,...pi.versions.map(v=>v.capabilities)]) {
  cap.mcpTransports=[];
  cap.refusedSessionOptions={...cap.refusedSessionOptions,
    mcpServers:'Pi CLI RPC has no host MCP registration without an SDK extension',
    userConfiguration:'Pi CLI RPC cannot exclude selected user configuration',
    modelRequests:'Pi CLI RPC does not expose the provider request',
    outputSchema:'Pi CLI RPC exposes no final-output schema option'};
}
pi.refusedSessionOptions=pi.capabilities.refusedSessionOptions;
for (const [id,effort] of Object.entries({
  morph:'morph has no reasoning effort control',
  oi:'oi does not confirm reasoning effort over ACP',
})) {
  const runtime = catalog[id];
  for (const declaration of [runtime,runtime.capabilities,...runtime.versions.map(v=>v.capabilities)]) {
    declaration.refusedSessionOptions={...declaration.refusedSessionOptions,effort};
  }
}
write('catalog',{version,defaults,community:community.map(r=>r.id),runtimes:catalog});
write('runtime-brands',brands);
write('forms',configForms);
// Only the upstream DSH test peer needs the sample plugin. It is not shipped.
const {dshBridgeSource}=await load('runtimes/dsh/bridge');
writeFileSync('tests/fixtures/dsh-bridge.mjs',dshBridgeSource);

// Reuse the public English labels and the recorded names. Extract the names
// only, then ask the upstream public API to classify each one.
const activity=read(dir+'/observe/tool-activity.ts');
const table=activity.split('const BY_RUNTIME:')[1].split('};')[0];
const tools={};
const words=new Set(['mcp','other']);
for (const [,id,entries] of table.matchAll(/^  ([a-z]+): \{([^}]*)\}/gm)){
  const mapping={};
  for(const [,tool] of entries.matchAll(/(\w+): "\w+"/g)){
    const {kind}=o.classifyTool(id,tool);
    mapping[tool]=kind;
    words.add(kind);
  }
  tools[id]=mapping;
}
const labels={};
for(const kind of words){
  const phrase=count=>o.toolGroupSummary([{kind,count}],'done');
  labels[kind]={
    ...Object.fromEntries(['writing','running','done','failed'].map(state=>[state,o.toolActionLabel(kind,state)])),
    singular:phrase(1),plural:phrase(42).replace('42','{}')
  };
}
write('tool-actions',{tools,labels});

// Only official, fixed installer parameters are data. Resolve paths, executable
// availability and write permissions on the Rust host at planning time.
const methods={};
for(const [id,definition] of Object.entries(catalog)){
  if(!definition.operations.includes('installPlan'))continue;
  const path=(community.some(r=>r.id===id)?'community/':'runtimes/')+id+'/install';
  const mod=await load(path);
  const key=Object.keys(mod).find(k=>k.endsWith('InstallMethod')||k.endsWith('InstallMethods'));
  if(!key)throw new Error('No install method for '+id);
  const entries=id==='opencode'?Object.entries(mod[key]):[['',mod[key]]];
  for(const [line,v] of entries){
    const data={source:v.source,packageName:v.packageName,ignoreScripts:v.ignoreScripts,windows:v.windows};
    if(v.line){
      const [,url,env,shell,args]=/^curl -fsSL (https:\/\/\S+) \| ((?:[A-Z_]+=\\?[\w-]+ )*)(sh|bash)(?: (.+))?$/.exec(v.line);
      Object.assign(data,{url,shell,args:args?.split(' ')??[],env:Object.fromEntries(env.split(' ').filter(Boolean).map(pair=>pair.split('='))),display:v.line});
    }
    methods[id+(line?'/'+line:'')]=data;
  }
}
write('install',methods);
// Unknown vendor methods are discarded by the native ACP SDK.
const extensions={};
for(const [runtime,profile] of Object.entries({grok:'grokAcpProfile',codebuddy:'codebuddyAcpProfile',devin:'devinAcpProfile',opencode:'opencodeBackgroundChildProfile'})){
  const config=(await load('runtimes/'+runtime+'/session'))[profile];
  if(!Array.isArray(config?.extensionNotifications))throw new Error('No notification list for '+runtime);
  extensions[runtime]=config.extensionNotifications;
}
write('acp-notifications',extensions);
