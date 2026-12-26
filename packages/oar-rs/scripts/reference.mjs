// Regenerate the test oracle using the pinned upstream library. No agent is launched.
import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const oar=await import(pathToFileURL(resolve(process.env.OAR_REFERENCE_DIR || ".work/reference","git/dist/index.js")));
const input=readFileSync('../../tests/replay/fixtures/codex-steer-order.records.jsonl','utf8');
const records=input.trim().split('\n').map(line=>JSON.parse(line));
const id=records[0].sessionId;
const expected={
  usage:oar.usageOf(records,id),graph:oar.graphOf(records),context:oar.contextUsageOf(records,id),
  status:records.map((_,i)=>oar.statusOf(records.slice(0,i+1),id)),
};
mkdirSync('tests/fixtures',{recursive:true});
writeFileSync('tests/fixtures/codex.records.jsonl',input);
writeFileSync('tests/fixtures/codex.expected.json',JSON.stringify(expected,null,2)+'\n');

// Include public UI fields (excluding TS Map checkpoints) from the same log.
const {viewOf}=await import(pathToFileURL(resolve(process.env.OAR_REFERENCE_DIR || ".work/reference","git/dist/observe/session-view.js")));
function visible(records,stream='test'){
  const {messages,pendingInputs,openTurn,status,model,effort,serviceTier,context,usage,pendingRequests,exited,sessionGraph,usageTotal,rootSessionId}=viewOf(records,stream);
  return {messages,pendingInputs,openTurn,status,model,effort,serviceTier,context,usage,pendingRequests,exited,sessionGraph,usageTotal,rootSessionId};
}
function save(name,rows){
  const result={view:visible(rows),tasks:oar.tasksOf(rows),groups:[]};
  for(const m of result.view.messages) for(const s of m.sections??[])result.groups.push(oar.groupToolActivity('codex',s.parts));
  writeFileSync('tests/fixtures/'+name+'.view.json',JSON.stringify(result,null,2)+'\n');
}
save('codex',records);
const rows=[];
const record=(data,sessionId='r',agentPath=[])=>rows.push({sessionId,agentPath,seq:rows.length,receivedAt:rows.length*5,...data});
const frame=(events,session,agentPath)=>record({kind:'frame',body:{type:'test',events,native:{}}},session,agentPath);
const request=(id,kind,body={})=>record({kind:'request',direction:'toRuntime',id,body:{kind,...body}});
const response=(requestId,kind='accepted',rest={})=>record({kind:'response',requestId,body:{kind,...rest}});
const tool=(kind,rest={})=>({kind:'tool_call_'+kind,callId:'call',...rest});
const words=text=>({kind:'text_delta',messageId:'msg',text});
const completed={kind:'turn_ended',outcome:{kind:'completed'}};
frame([words('prefix'),{kind:'model',model:'a'}]);
request('p','prompt',{input:'hello',inputId:'i'});response('p');
frame([{kind:'user_message',input:'hello',inputId:'i',evidence:'conversation'},words('a'),tool('input_delta',{delta:'raw'})]);
frame([words('child'),{kind:'usage',usage:{tokens:{input:3,output:2}}},completed],'sub');
frame([tool('started',{tool:'commandExecution'}),tool('input',{input:'echo ok'}),tool('progress',{output:'part'}),words('b'),
  {kind:'usage',usage:{tokens:{input:12,output:6}}},{kind:'session_linked',parent:'r',child:'sub',via:'tool_call'}]);
request('s','steer',{inputId:'j',input:'Please check'});response('s');
record({kind:'request',direction:'toApp',id:'ask',body:{kind:'native',type:'can_use_tool',native:{request:{tool_name:'Read'}}}});
response('ask','answered',{native:{}});
frame([{kind:'user_message',input:'Please check',inputId:'j',evidence:'acknowledged'},words('c'),{kind:'retry',attempt:1,maxAttempts:4,delayMs:300}]);
frame([{kind:'task_started',taskType:'agent',taskId:'a',model:'a'}, {kind:'task_updated',taskId:'b',description:'orphan'},completed]);
frame([tool('ended',{result:'ok',exitCode:null,content:[{type:'text',text:'ok'}]})]);
request('q','queue',{input:'waiting',inputId:'later'});response('q','accepted',{queued:'adapter'});
request('w','withdraw',{inputId:'later'});response('w');
request('p2','prompt',{input:'another',inputId:'k'});response('p2');
response('','exited',{code:1});
frame([{kind:'task_ended',taskId:'a',status:'completed',output:'ok'}]);
writeFileSync('tests/fixtures/mixed.records.jsonl',rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
save('mixed',rows);
