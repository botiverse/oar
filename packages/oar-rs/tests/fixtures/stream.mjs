// Offline worker. No network, models or credentials.
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const mode = process.env.TEST_OAR_ENGINE;
let args=process.argv.slice(2), id, requestDir;
function parseArgs(){
  id=args.find(s=>s.startsWith('--session-id='))?.split('=')[1]??args.find(s=>s.startsWith('--resume='))?.split('=')[1];
  let config=args.indexOf('--mcp-config');
  if(config>=0){
    const filename=args[config+1]; JSON.parse(readFileSync(filename));
    writeFileSync('seen-path',filename);
  }
  const settings=args.indexOf('--settings');
  if(settings>=0)requestDir=JSON.parse(args[settings+1]).env?.OTEL_LOG_RAW_API_BODIES?.slice(5);
}
parseArgs();
const send=(type,more)=>process.stdout.write(JSON.stringify({type,session_id:id,...more})+'\n');
const system=()=>send('system',{subtype:'init',model:'offline',capabilities:['interrupt_cancel_queued_v1']});
let held;
function respond(uuid,word){
  const body={id:'message-1',role:'assistant',model:'offline',content:[{type:'text',text:word}]};
  if(requestDir){
    writeFileSync(requestDir+'/r.request.json',JSON.stringify({model:'offline',messages:[{role:'user',content:'offline'}]}));
    appendFileSync(requestDir+'/index.jsonl',JSON.stringify({message_id:body.id,query_source:'sdk',session_id:id,request_file:'r.request.json',response_file:'r.response.json'})+'\n');
  }
  send('stream_event',{event:{type:'message_start',message:{id:body.id}}});
  send('stream_event',{event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:word}}});
  send('assistant',{message:body,uuid:'anchor'});
  send('result',{subtype:'success',user_message_uuid:uuid,usage:{input_tokens:2,output_tokens:1}});
  send('command_lifecycle',{command_uuid:uuid,state:'completed'});
}
for await(const line of createInterface({input:process.stdin})){
  const msg=JSON.parse(line), r=msg.request;
  if(msg.type==='control_request'){
    const ok=(response={})=>send('control_response',{response:{subtype:'success',request_id:msg.request_id,response}});
    switch(r.type??r.subtype){
      case 'daemon.initialize':ok({daemon_protocol_version:2,capabilities:['multi_session_v2','daemon_queries_v1']});break;
      case 'daemon.open_session':args=r.worker_args;parseArgs();ok();break;
      case 'initialize':if(mode==='qoder')system();
        ok({session_id:id,account:{apiProvider:'offline'},commands:[{name:'compact',builtin:true}],fast_mode_state:'off',capabilities:{can_get_context_usage:true},effort_status:{applied:true,override:null,effort:'high'}});break;
      case 'get_status':ok({sections:[{rows:[{label:'Session ID',value:id}]}]});break;
      case 'get_usage':ok({session:{model_usage:{}}});break;
      case 'get_settings':ok({applied:{effort:'high'},private:'must-never-publish',effective:{env:{OTEL_LOG_RAW_API_BODIES:requestDir?'file:'+requestDir:undefined}}});break;
      case 'get_context_usage':ok({subtype:'get_context_usage',categories:[],totalTokens:11,contextWindowSize:1000,isEstimated:false,maxTokens:1000});break;
      case 'interrupt':ok();send('result',{terminal_reason:'aborted_streaming',user_message_uuid:held});break;
      default:ok();
    }
  }else if(msg.type==='control_response'){
    respond(held,msg.response.response.updatedInput.answers['Pick a color']);
  }else if(msg.type==='user'){
    const word=msg.message.content[0]?.text;held=msg.uuid;
    if(mode!=='qoder') system();
    send('command_lifecycle',{command_uuid:msg.uuid,state:'started'});
    if(word==='ask') send('control_request',{request_id:'question',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[{question:'Pick a color',multiSelect:false,options:[{label:'blue'}]}]}}});
    else if(word==='/compact'){
      send('system',{subtype:'status',status:'compacting'});
      send('system',{subtype:'compact_boundary',compact_metadata:{trigger:'manual'}});
      send('result',{subtype:'success'});
      send('command_lifecycle',{command_uuid:held,state:'completed'});
    }else if(word!=='hold')respond(held,'echo '+word);
  }
}
