// In-process ACP peer for terminal ownership and cleanup races. All commands
// are bounded test processes, invoked with explicit argv unless testing shell mode.
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,renameSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
if (process.argv[2] === 'orphan-worker') {
  const child = spawn('/bin/sleep',['12'],{detached:true,stdio:'ignore'});
  await once(child,'spawn');
  child.unref();
  const fallback=setTimeout(()=>process.exit(0),12000);
  process.on('message',()=>{clearTimeout(fallback);process.exit(0)});
  process.send(child.pid);
  await new Promise(()=>{});
}
const send = body => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n');
const pending = new Map();
const sessions = new Map();
// The host reads a marker as soon as it exists. Publish only complete JSON.
function publish(name, value) {
  const tmp = name + '.tmp';
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, name);
}
let seq=0;
let unblock;
const cancel = new Promise(resolve=>{unblock=resolve});
const call = (method,params) => new Promise((resolve,reject)=>{
  const id = 'host-'+(++seq);
  pending.set(id,{resolve,reject});
  send({method:'terminal/'+method,params,id});
});
async function start(label,sessionId='root'){
  const {terminalId} = await call('create',{sessionId,command:'/bin/sleep',args:['12']});
  sessions.set(label,{terminalId,sessionId});
}
async function inspect(){
  const state={};
  for(const [name,term] of sessions){
    const result=await call('output',term);
    state[name]=result.exitStatus?.signal??(result.exitStatus?'exited':'running');
  }
  return state;
}
function text(data){
  send({method:'session/update',params:{sessionId:'root',update:{
    sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(data)}
  }}});
}
async function handle({method,id,params,result,error}){
  if(!method){
    const receiver=pending.get(id);
    pending.delete(id);
    if(error)receiver.reject(error);
    else receiver.resolve(result);
    return;
  }
  const reply=result=>send({id,result});
  if(method==='initialize'){reply({protocolVersion:1,agentCapabilities:{}});return;}
  if(method==='session/new'){reply({sessionId:'root'});return;}
  if(method==='session/cancel'){unblock();return;}
  if(method!=='session/prompt'){if(id!==undefined)reply({});return;}
  const action=params.prompt[0].text;
  if(action==='detach'){
    const worker = spawn(process.execPath,[process.argv[1],'orphan-worker'],{
      detached:true,stdio:['ignore','ignore','ignore','ipc']
    });
    const [pid]=await once(worker,'message');
    publish('descendants.json', [worker.pid,pid]);
    await cancel;
    const exited=once(worker,'exit');
    worker.send('stop');
    await exited;
    reply({stopReason:'cancelled'});
    return;
  }
  if(action==='first'){
    await start('first');
  }else if(action==='inspect'){
    text(await inspect());
  }else if(action==='terminal'){
    let invalid;
    try {await call('create',{sessionId:'root',cwd:'not-absolute',command:'/bin/true',args:[]});}
    catch(e){invalid=e.code}
    const term={sessionId:'root',...await call('create',{sessionId:'root',command:'printf "%s:αβγ" "$OAR_TEST_TERMINAL"',env:[{name:'OAR_TEST_TERMINAL',value:'ok'}],outputByteLimit:7})};
    const exit=await call('wait_for_exit',term);
    const output=await call('output',term);
    let foreign;
    try {await call('output',{...term,sessionId:'wrong'});}catch(e){foreign=e.code}
    await call('release',term);
    let removed;
    try {await call('output',term);}catch(e){removed=e.code}
    text({invalid,exit,output,foreign,removed});
  }else{
    await start('current');
    await start('child','nested');
    writeFileSync('ready','');
    await cancel;
    publish('before.json', await inspect());
    while(!existsSync('release'))await delay(5);
    if(action==='exit')process.exit(1);
    if(action==='late'){
      // The terminal answer may follow turn_ended.
      const created=start('late');
      reply({stopReason:'cancelled'});
      await created;
      return;
    }
    if(action!=='completed'){reply({stopReason:'cancelled'});return;}
  }
  reply({stopReason:'end_turn'});
}
createInterface({input:process.stdin}).on('line',line=>{
  handle(JSON.parse(line)).catch(error=>{console.error(error);process.exit(1)});
});
