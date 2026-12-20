import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const base=resolve(process.env.OAR_REFERENCE_DIR||'.work/reference','git/dist');
const load=name=>import(pathToFileURL(resolve(base,name+'.js')));
const {foldStreamJsonStdout}=await load('shared/stream-json/projection');
const {streamJsonPrompted}=await load('shared/stream-json/input-lifecycle');
const {initialQwenProjection,qwenProjectionProfile}=await load('runtimes/qwen/projection');
const {initialQoderProjection,qoderProjectionProfile}=await load('runtimes/qoder/projection');
const read=name=>JSON.parse(readFileSync('../../'+name));
const matrix=[];
function add(runtime,scenario,frames,{prompt,at=0,resume=false,expose=true,file,field}={}){
  const qwen=runtime==='qwen';
  let state=qwen?initialQwenProjection(resume):initialQoderProjection(expose);
  const profile=qwen?qwenProjectionProfile:qoderProjectionProfile;
  const expected=frames.map((native,i)=>{
    if(prompt && i===at)state=streamJsonPrompted(state,prompt,true,!qwen);
    const folded=foldStreamJsonStdout(profile,state,native);
    state=folded.state;
    return folded.commands.map(c=>{
      if(c.kind==='toApp')delete c.native;
      else delete c.body.native;
      return c;
    });
  });
  matrix.push({runtime,scenario,expected,prompt,at,resume,expose,...(file?{file,field}:{frames})});
}
for(const name of ['native-turns','cancelled-input','quota']){
  const file='tests/fixtures/qoder-'+name+'.json';
  const frames=read(file);
  add('qoder',name,frames,{file,prompt:name==='cancelled-input'?frames[0].command_uuid:undefined,expose:name!=='quota'});
}
for(const [runtime,version,field] of [['qoder','1.1.83','evidence'],['qwen','0.26.8','frames']]){
  const file='experiments/task-controls/evidence/'+runtime+'-'+version+'.json';
  add(runtime,'tasks',read(file)[field],{file,field});
}
const init={type:'system',subtype:'init',model:'active'};
const result={type:'result',subtype:'success'};
const life=state=>({type:'command_lifecycle',command_uuid:'host',state});
add('qoder','overlap',[init,init,life('queued'),result,init,life('started'),{...result,user_message_uuid:'host'}],{prompt:'host',at:1});
const stream=event=>({type:'stream_event',event});
const start=id=>stream({type:'message_start',message:{id,role:'assistant',content:[]}});
const block=type=>stream({type:'content_block_start',index:0,content_block:{type,[type]:''}});
const delta=(type,text)=>stream({type:'content_block_delta',index:0,delta:{type:type+'_delta',[type]:text}});
const stop=stream({type:'content_block_stop',index:0});
const done=stream({type:'message_stop'});
const final=(id,type,text)=>({type:'assistant',message:{id,role:'assistant',content:[{type,[type]:text}]}});
for(const runtime of ['qwen','qoder']){
  add(runtime,'snapshots',[init,start('stream'),block('thinking'),delta('thinking','x'),stop,final('stream','thinking','x'),
    block('text'),delta('text','yes'),delta('text','yes'),stop,final('answer','text','yesyes'),done,result,
    start('s'),block('text'),delta('text','same'),stop,final('snapshot','text','different'),final('next','text','same'),
    done,final('last','text','same'),result,start('s'),block('text'),stop,final('different','text','only'),
    start('stream'),block('text'),delta('text','same'),stop,{...final('child','text','same'),parent_tool_use_id:'child-call'},
    block('text'),final('new-block','text','same'),done,result],{prompt:'host'});
  const usage={input_tokens:100,output_tokens:20,cache_read_input_tokens:50,cache_creation_input_tokens:10};
  const set=[{...result,usage,structured_result:false,structured_output:null},
    {...result,usage,structured_result:0,structured_output:''},
    {...result,usage,parent_tool_use_id:'child'},
    {...result,subtype:'error_max_turns',is_error:true,error:{message:'bad'}},
    {...result,subtype:'error',is_error:true,error_code:118,errors:['one','two']},
    {...result,subtype:'error',is_error:true,errors:[''],result:'other'},
    {...result,terminal_reason:'aborted_streaming',stop_reason:'refusal'}];
  add(runtime,'outcome',set);
  add(runtime,'resumed',set,{resume:true});
  add(runtime,'tasks-extra',[
    ...['local_agent','remote_agent','local_bash'].map(task_type=>({type:'system',subtype:'task_started',task_id:'id',task_type,ambient:true,is_backgrounded:false,data:{task_id:'id',task_type,description:'',tool_use_id:''}})),
    {type:'system',subtype:'task_progress',task_id:'id',description:'new',status:'failed'},
    {type:'system',subtype:'task_progress',task_id:'id',description:'new',status:'running'},
    {type:'system',subtype:'task_updated',task_id:'id',patch:{status:'killed',error:'',is_backgrounded:true}},
    ...['killed','invalid','done','completed'].map(status=>({type:'system',subtype:'task_notification',task_id:'id',status,summary:'',data:{task_id:'id',status}}))
  ]);
  add(runtime,'control',[
    {type:'control_request',request_id:'q',request:{subtype:'can_use_tool'}},
    {type:'control_response',response:{request_id:'q',subtype:'error',error:'denied'}},
    {type:'control_cancel_request',request_id:'q'},
    {type:'control_request',request_id:'sub',parent_tool_use_id:'child',request:{subtype:'can_use_tool',tool_name:'Read'}},
    ...['compacting','compacting',null].map(status=>({type:'system',subtype:'status',status})),
    {type:'system',subtype:'compact_boundary',compact_metadata:{trigger:'manual'}}
  ]);
}
writeFileSync('tests/fixtures/stream-replay.json',JSON.stringify(matrix,null,2)+'\n');
