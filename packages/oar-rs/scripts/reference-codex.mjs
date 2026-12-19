// Compare frame-by-frame with the TypeScript fold, including the session's
// link de-duplication. The fixture logs themselves stay in tests/replay.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const base=resolve(process.env.OAR_REFERENCE_DIR || '.work/reference','git/dist/runtimes/codex');
const {foldCodexNotification,initialCodexProjection}=await import(pathToFileURL(base+'/projection.js'));
const root='thread-root';
const inputDir='../../tests/replay/fixtures';
const cases={};
for(const name of readdirSync(inputDir).sort().filter(n=>/^codex-.*\.raw\.jsonl$/.test(n))) {
  const frames=readFileSync(inputDir+'/'+name,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  cases[name]=project(frames);
}
function project(frames) {
  const edges=new Set();
  let state=initialCodexProjection(root);
  return frames.map(({method,...params})=>{
    if(method==='thread/resume')state=initialCodexProjection(root,method);
    const folded=foldCodexNotification(state,method,params);
    state=folded.state;
    const [frame,...links]=folded.commands;
    const events=[...frame.body.events];
    for(const {edge} of links){
      const id=JSON.stringify(edge);
      if(edges.has(id))continue;
      edges.add(id);
      events.push({kind:'session_linked',...edge});
    }
    return [frame.sessionId??null,frame.spanId??null,events];
  });
}
const extras=[];
const append=(method,params={})=>extras.push({method,...params});
const turn=(id)=>append('turn/started',{turn:{id}});
const failed=(id,codexErrorInfo,message)=>append('turn/completed',{turn:{id,status:'failed',error:{codexErrorInfo,message}}});
const quota=(primary,secondary)=>append('account/rateLimits/updated',{rateLimits:{limitId:'codex',primary,secondary}});
const exhausted={usedPercent:100,resetsAt:1793933600};
turn('a');
quota(exhausted);
append('error',{willRetry:true,turnId:'a',error:{message:'retry',additionalDetails:'after timeout'}});
append('error',{willRetry:false,turnId:'a',error:{message:'over quota'}});
quota({});
failed('a','usageLimitExceeded');
turn('b');quota(exhausted,{...exhausted,resetsAt:1794000000});failed('b','usageLimitExceeded');
turn('c');failed('c','other','Error running remote compact task: '+JSON.stringify({error:{code:'insufficient_quota',resets_at:1793933610}}));
for(const info of ['unauthorized','serverOverloaded','rateLimitExceeded','modelNotFound','contextWindowExceeded','internalServerError','other',{responseStreamConnectionFailed:{httpStatusCode:503}},{httpConnectionFailed:{httpStatusCode:402}}]){
  turn('e');failed('e',info,'untrusted text: 401, 400, quota, billing');
}
append('thread/settings/updated',{threadSettings:{serviceTier:null,effort:null,model:'x'}});
append('thread/settings/updated',{threadSettings:{serviceTier:'priority',effort:'high',model:'y'}});
append('thread/goal/updated',{goal:{objective:'o',status:'paused',tokenBudget:null,updatedAt:70}});
append('thread/goal/cleared');
append('thread/started',{thread:{id:'child',model:'new',reasoningEffort:null}});
turn('after');quota(exhausted);failed('after','usageLimitExceeded');
for(const kind of ['started','completed','interacted','interrupted']) {
  append('item/completed',{item:{type:'subAgentActivity',id:'activity',agentThreadId:'c',agentPath:'/root/c',model:'test',kind}});
  append('turn/started',{threadId:'c',turn:{id:'again'}});
}
for(const item of [{summary:[{text:'test'}],content:[{text:'two'}]},{encrypted_content:'secret'},{}]){
  append('rawResponseItem/completed',{item:{type:'reasoning',...item}});
}
writeFileSync('tests/fixtures/codex-replay.json',JSON.stringify({cases,extras,expected:project(extras)})+'\n');
