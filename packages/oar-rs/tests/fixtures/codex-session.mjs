#!/usr/bin/env node
// Local deterministic app-server peer. No model calls, config, or credentials.
import {createInterface} from 'node:readline';
import {appendFileSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const mode=process.env.OAR_TEST_MODE??'';
const log=m=>appendFileSync('wire.jsonl',JSON.stringify(m)+'\n');
const send=m=>process.stdout.write(JSON.stringify(m)+'\n');
let threadId='root',turnId='',n=0,goal=null,queued=[];
let releaseSettings,settings;
const note=(method,params={})=>send({method,params:{threadId,...params}});
const item=(type,extra={},kind='completed')=>note('item/'+kind,{turnId,item:{type,...extra}});
const begin=()=>{turnId='t'+(++n);note('turn/started',{turn:{id:turnId}})};
const end=(status='completed')=>note('turn/completed',{turn:{id:turnId,status}});
const message=(p)=>item('userMessage',{id:'user',clientId:p.clientUserMessageId,content:p.input},'started');
const text=()=>{item('agentMessage',{id:'reply',phase:'final_answer',text:'pong'});end()};
function ask(id,secret=false) {
  const questions = [{id:'a',header:'input',question:'Value?',isSecret:secret},{id:'b',question:'Choice?'}];
  if(secret) questions.push({id:'c',question:'Continue?',isSecret:true,options:[{label:'Continue now'},{label:'No'}]});
  send({method:'item/tool/requestUserInput',id,params:{threadId,turnId,itemId:'q'+id,questions}});
}
log({args:process.argv.slice(2)});
for await(const line of createInterface({input:process.stdin})){
  const m=JSON.parse(line);
  if(!m.method){
    if(m.id===88){
      const output=JSON.stringify({...m.result,secretField:'omit all unrecognized data'});
      note('rawResponseItem/completed',{turnId,item:{type:'function_call_output',call_id:'q88',output}});
      note('public/label',{label:'Continue now'});
      text();
    } else if(m.id===99){
      note('approval/answered',m);text();
    }
    continue;
  }
  log(m);
  const p=m.params??{},ok=(result={})=>send({id:m.id,result}),err=(code,message,data)=>send({id:m.id,error:{code,message,data}});
  switch(m.method){
    case 'initialize':
      if(mode==='unreported'){ok();break}
      ok({userAgent:'codex/'+(mode==='old'?'0.120.0':'0.174.0')+' (fixture)'});
      break;
    case 'initialized': break;
    case 'thread/loaded/list':
      ok({data:[{id:threadId,turns:[]}],nextCursor:null,backwardsCursor:null});
      note('future/notice');
      break;
    case 'oar/test/nativeError': err(-32600,'native refusal '+process.env.OPENAI_API_KEY,{value:process.env.OPENAI_API_KEY});break;
    case 'oar/test/nativeExit': process.exit(17); break;
    case 'config/read':ok({config:{features:{goals:true},developer_instructions:mode==='badconfig'?{}:'native',mcp_servers:{existing:{disabled_tools:['old']}}}});break;
    case 'thread/resume':
    case 'thread/fork':
    case 'thread/start':
      if(mode==='missing'){err(-32600,'no rollout found for thread id '+p.threadId);break}
      if(mode==='config'){err(-32600,'failed to load configuration: bad profile');break}
      threadId=m.method==='thread/fork'?'forked':p.threadId??threadId;
      if(mode==='early')note('mcpServer/startupStatus/updated',{name:'x',status:'starting'});
      writeFileSync('session.jsonl','');
      settings={model:mode==='other-model'?'other':p.model??'initial',effort:p.config?.model_reasoning_effort??'low'};
      ok({thread:{id:threadId,name:mode==='named'?'existing':'',ephemeral:p.ephemeral===true,path:process.cwd()+'/session.jsonl'},
        serviceTier:mode==='other-tier'?'flex':mode==='tier-default'?null:p.serviceTier??null,
        model:settings.model,reasoningEffort:settings.effort,runtimeWorkspaceRoots:mode==='no-roots'?[]:p.runtimeWorkspaceRoots});
      if(mode==='early')note('mcpServer/startupStatus/updated',{name:'x',status:'ready'});
      break;
    case 'thread/settings/update': {
      note('thread/settings/updated',{threadId:'foreign',threadSettings:{effort:'bad'}});
      if(mode==='settings-error'){err(-32600,'thread not loaded');break}
      if(mode==='settings-exit'){ok();process.stdout.write('',()=>process.exit(17));break}
      if(mode==='settings-silent'){ok();break}
      if(p.model!==undefined)settings.model=p.model;
      if(p.effort!==undefined)settings.effort=p.effort;
      if(mode==='bad-effort')settings.effort='low';
      if(mode==='bad-model')settings.model='other';
      if(mode==='missing-effort')delete settings.effort;
      const push=()=>note('thread/settings/updated',{threadSettings:settings});
      if(mode==='settings-defer'){
        ok();
        releaseSettings=push;
        note('settings/pending');
      }else if(mode==='settings-late'){ok();push()}
      else {push();ok()}
      break;
    }
    case 'oar/test/releaseSettings':releaseSettings();ok();break;
    case 'thread/name/set':ok();break;
    case 'thread/goal/set':goal={...p,status:p.status??'active',tokensUsed:1};ok({goal:mode==='empty-goal'?null:goal});break;
    case 'thread/goal/get':ok({goal});break;
    case 'thread/goal/clear':goal=null;ok({cleared:true});break;
    case 'turn/start':{
      const input=p.input[0]?.text;
      if(input==='crash'){process.stderr.write('worker terminated unexpectedly\n',()=>process.exit(23));break}
      if(input==='refuse'){err(-32602,'runtime exited last time');break}
      if(input==='too-large'){err(-32602,'refused',{input_error_code:'input_too_large'});break}
      if(input==='overload'){err(-32001,'retry');break}
      if(input==='missing'){err(-32600,'thread not found: '+threadId);break}
      begin();
      ok({turn:{id:turnId}});
      message(p);
      if(input==='tasks'){
        for(const [parent,child,path] of [[threadId,'child','/root/sub'],['child','nested','/root/sub/nested']]){
          note('item/completed',{threadId:parent,item:{type:'subAgentActivity',agentThreadId:child,agentPath:path,kind:'started',id:'spawn-'+child}});
          note('turn/started',{threadId:child,turn:{id:'turn-'+child}});
        }
        note('item/completed',{threadId:'child',item:{type:'subAgentActivity',kind:'interacted',agentPath:'/root',agentThreadId:threadId}});
        note('children/started');
      }else if(input==='question'){ask(77);note('serverRequest/resolved',{requestId:77});ask(88,true)}
      else if(input==='approval')send({method:'item/commandExecution/requestApproval',id:99,params:{threadId}});
      else if(input==='process'){
        // Make the baseline deterministic without delaying app-server admission.
        await new Promise(resolve=>setTimeout(resolve,400));
        const worker=spawn(process.execPath,['-e','setTimeout(()=>{}, 20000)'],{detached:true,stdio:'ignore'});
        worker.on('exit',()=>note('worker/exited'));worker.unref();note('worker/ready',{pid:worker.pid});
      }else if(input!=='hold'){text()}
      break;
    }
    case 'turn/steer':
      if(mode==='stuck-interrupt')break;
      if(p.input[0]?.text==='echo')message(p);
      ok({});if(p.input[0]?.text==='race')end('interrupted');break;
    case 'thread/queue/add':queued.push(p);ok();break;
    case 'turn/interrupt':
      if(mode==='stuck-interrupt')break;
      if(mode==='refuse-interrupt'){err(-32600,'cannot interrupt');break}
      ok();
      if(p.threadId===threadId){end('interrupted')}
      else note('turn/completed',{threadId:p.threadId,turn:{id:p.turnId,status:'interrupted'}});
      break;
    case 'thread/compact/start':
      ok();begin();
      item('contextCompaction',{id:'compact'},'started');
      if(mode==='pause')break;
      item('contextCompaction',{id:mode==='mismatch'?'other':'compact'});
      end(mode==='failed'?'failed':'completed');
      break;
    default:err(-32601,'unknown method');
  }
}
