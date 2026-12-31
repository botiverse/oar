import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const base=resolve(process.env.OAR_REFERENCE_DIR||'.work/reference','git/dist');
const load=name=>import(pathToFileURL(resolve(base,name+'.js')));
const {createSessionKernel}=await load('shared/session-kernel');
const {createUsageUpdateGate}=await load('shared/acp/usage-wait');
const {createAcpRecorder}=await load('shared/acp/records');
const {opencodeChildAttribution}=await load('runtimes/opencode/attribution');
const {grokPromptOutcome}=await load('runtimes/grok/failure');
const fixtures='../../tests/replay/fixtures/';
const read=name=>JSON.parse(readFileSync(fixtures+name,'utf8'));
const result={};
for(const kind of ['child','mcp']){
  const name='opencode-acp-v2-'+kind+'.json';
  const kernel=createSessionKernel('root');
  const recorder=createAcpRecorder(createUsageUpdateGate(),opencodeChildAttribution);
  recorder.bind(kernel);
  for(const entry of read(name).notifications)recorder.update(entry);
  result[name]=kernel.records().map(r=>[r.sessionId,r.body.type,r.body.events]);
}
for(const kind of ['valid','invalid','bad-schema']){
  const name='grok-structured-output-'+kind+'.raw.jsonl';
  result[name]=grokPromptOutcome(read(name));
}
const {acpFailureOutcome}=await load('shared/acp/failure');
const {defaultAcpPromptOutcome}=await load('shared/acp/projection');
const {antigravityQuotaError,antigravityQuotaNotice}=await load('runtimes/antigravity/quota');
const {fxPromptOutcome}=await load('community/fx/failure');
const {codebuddyPromptOutcome}=await load('runtimes/codebuddy/failure');
const readers={antigravity:(error,_,at)=>antigravityQuotaError(error,at)};
for(const [runtime,file] of Object.entries({
  opencode:'runtimes/opencode/failure', grok:'runtimes/grok/failure', devin:'runtimes/devin/session',
  codebuddy:'runtimes/codebuddy/failure', bub:'community/bub/failure', dim:'community/dim/session',
  oi:'community/oi/failure', vibe:'community/vibe/failure',
})){
  readers[runtime]=(await load(file))[runtime+'FailureOutcome'];
  if(!readers[runtime]) throw Error('missing reader for '+runtime);
}
const at=1789912345678;
const cases=[];
function fail(runtime,code,message,data,frames=[]){
  const error=Object.assign(new Error(message),{code,data});
  const expected=acpFailureOutcome(error,frames,readers[runtime],at);
  cases.push({runtime,frames,error:true,native:{message,code,data},expected});
}
function prompt(runtime,native,frames=[]){
  const reader={fx:fxPromptOutcome,antigravity:antigravityQuotaNotice,codebuddy:codebuddyPromptOutcome}[runtime];
  const expected=reader(native,()=>frames.map(body=>({kind:'frame',body,receivedAt:at})))??defaultAcpPromptOutcome(native);
  cases.push({runtime,frames,error:false,native,expected});
}
for(const name of ['free-limit','go-limit','budget-limit','model-budget-limit','quota','rate-limit','other']){
  fail('opencode',-32603,'Internal error',{errorName:'provider.'+name});
}
fail('opencode',-32602,'Internal error',{errorName:'provider.quota'});
fail('opencode',-32000,'Please renew','expired');
for (const message of ['subscription:free-usage-exhausted','API error (status 429): credit_balance_exhausted: denied',
   'API error (status 429): insufficient_quota: denied','usage limit','Internal error']){
  fail('grok',-32003,message);
}
for(const [error_type,http_status] of [['auth',429],['api',503],['context_length',400],['rate_limited',500],['other',402],['other',418],['api',undefined]]){
  const frames=['auth',error_type].map((t,i)=>({type:'_x.ai/session_notification',native:{sessionId:'root',update:{sessionUpdate:'retry_state',type:i?'exhausted':'failed',error_type:t}},events:[]}));
  fail('grok',-32603,'oops',{http_status},frames);
}
for (const data of [{category:'custom_model_auth'},{category:'network',details:'offline'}, {category:'context_overflow'}, {category:'cancelled'}, {category:'quota',code:'billing_error'}, {category:'quota',type:'rate_limit_error'}, {category:'quota',type:'authentication_error'}, {category:'empty_model_response'}, {statusCode:503}, {other:42}]){
  fail('codebuddy',-32603,'Internal error',data);
  prompt('codebuddy',{stopReason:'end_turn',_meta:{'codebuddy.ai/outcome':'FAILED_REQUEST','codebuddy.ai/errorMessage':JSON.stringify({error:{message:'Internal error',data}})}});
}
prompt('codebuddy',{stopReason:'refusal',_meta:{'codebuddy.ai/errorMessage':'raw details'}});
prompt('codebuddy',{stopReason:'refusal'});
fail('devin',-32001,'Authentication required');
fail('dim',-32603,'Missing credential environment variable: FAKE_KEY');
fail('dim',-32603,'The provider rejected the credentials: denied');
fail('vibe',-31001,'Try again');
for(const details of ['Provider returned HTTP 401: {"error":{"code":"insufficient_quota"}}',
  'Provider returned HTTP 429: {"error":{"code":"insufficient_quota"}}','Provider returned HTTP 502: nope','billing disabled']){
  fail('bub',-32603,'Internal error',{details});
}
for(const message of ['HTTP 400: Prompt is too long.', 'HTTP 401: quota', 'HTTP 404: model disabled', 'HTTP 429: usage limit', 'HTTP 402: nope']){
  fail('oi',-32603,message);
}
const frame=(sessionUpdate,text,messageId)=>({type:sessionUpdate,native:{sessionId:'root',update:{sessionUpdate,...(text?{content:{type:'text',text},messageId}:{})}},events:text?[{kind:'text_delta',text}]:[]});
const msg=(s,id)=>frame('agent_message_chunk',s,id);
for(const frames of [[],[msg('hello','a'),msg('HTTP 503','b')],[msg('Blocked by the content filter. Change your request and send it again.')],
   [msg('error'),frame('agent_thought_chunk'),msg('HTTP 429: '),msg('{"error":{"code":"insufficient_quota"}}')]]){
  prompt('fx',{stopReason:'refusal'},frames);
}
const quota='Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h1m8s.';
const notice=[msg('\n⚠ '),msg(quota+'\n')];
fail('antigravity',-32603,'Request failed: '+quota);
for(const frames of [notice,[...notice,frame('usage_update')],[msg(quota)],[frame('agent_thought_chunk'),...notice],[frame('tool_call'),...notice]]){
  prompt('antigravity',{stopReason:'end_turn'},frames);
  prompt('antigravity',{stopReason:'end_turn',usage:{}},frames);
}
for(const message of ['429 quota', 'API error 401: credit balance is too low', 'Your credit balance is too low',
  'You reached your specified API usage limits','Prompt too long: 4321','unknown model','unavailable', 'error', 'oauth', '4290', 'Too many requests', '400', '503', 'HTTP 404', 'Internal error: Your input exceeds the context window of this model.']){
  fail('kimi',-32603,message);
}
result.failures={at,cases};

const {createAcpProjectionState,projectAcpUpdate}=await load('shared/acp/projection');
const {grokRawToolOutput}=await load('runtimes/grok/session');
const {opencodeRetryEvents}=await load('runtimes/opencode/retry');
const {opencodeCompactionEvents}=await load('runtimes/opencode/compaction');
const {toolContent}=await load('shared/tool-output');
const wrapped={type:'content',content:{type:'text',text:'inside'}};
const image={type:'image',source:{type:'base64'},data:'abc',mimeType:'image/png'};
const variants=[null,0,false,'',[],{},[image,wrapped],[{type:'text',text:''},null,{type:'unrecognized',x:1}]];
result.content=variants.map(value=>[value,toolContent(value)??null]);
const config=configOptions=>({sessionUpdate:'config_option_update',configOptions});
const call=(toolCallId,extra)=>({sessionUpdate:'tool_call_update',toolCallId,...extra});
const toolUpdates=[
  config([]),config([null,0]),config([{id:'model', currentValue:'first'}]),
  config([{category:'thought_level',currentValue:'high'}]),
  config([{category:'thought_level',currentValue:''}]),
  {sessionUpdate:'model_update',_meta:{model:'m'}},
  {sessionUpdate:'usage_update',size:0,used:14},
  {sessionUpdate:'agent_message_chunk',content:{...wrapped,text:'outer'}},
  {sessionUpdate:'agent_thought_chunk',content:[wrapped,{text:'next'}]},
  call('a',{title:'not a name',name:'',kind:'read',rawInput:{a:42}}),
  call('a',{rawInput:{a:42},rawOutput:null}),
  call('a',{rawInput:{a:43},rawOutput:[wrapped]}),
  call('a',{status:'completed',content:[image,wrapped],rawOutput:{exit_code:null,exitCode:4}}),
  call('a',{status:'failed',rawInput:'late'}),
  call('b',{status:'completed',content:[],rawOutput:[wrapped]}),
  call('c',{status:'cancelled',rawOutput:false}),
  call('d',{status:'completed',rawOutput:{type:'MCP',output:{OkayOutput:'ok'}}}),
  call('e',{status:'failed',rawOutput:{type:'MCP',output:{Error:'bad'}}}),
  call('f',{status:'completed',rawOutput:{type:'MCP',output:{OkayOutput:'ok',Error:'bad'}}}),
];
const info=(name,value,sessionUpdate='session_info_update')=>({sessionUpdate,_meta:{['opencode/'+name]:value}});
const scheduled={attempt:2, nextRetryAt:new Date(at+2281).toISOString(),error:{type:'provider.internal',message:'private'},reason:'private',delayMs:3,maxAttempts:100};
const markers=[
  info('retry',scheduled),info('retry',scheduled,'agent_message_chunk'),info('retry',null),
  info('retry',{...scheduled,nextRetryAt:new Date(at-100).toISOString()}),
  ...[0,-1,3.1,2**32,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1].map(attempt=>info('retry',{attempt})),
  ...['','Provider','error-429.a-1','a.b.c','private reason','not_a_category','bad.','1'].map(type=>info('retry',{attempt:1,nextRetryAt:'invalid',error:{type}})),
  ...['started','completed','failed'].map(status=>info('compaction',{status,messageId:'mid',reason:'manual'})),
  info('compaction',{status:'failed',error:{type:'compaction.interrupted'}}),
];
result.updates=[];
for (const [runtime,version] of [['grok','1.0.100'],['opencode','1.19.5'],['opencode','2.0.0-beta.1'],['opencode','2.3.0']]) {
  const state=createAcpProjectionState();
  const frames=(runtime==='grok'?toolUpdates:markers).map(update=>{
    const events=projectAcpUpdate(state,update,runtime==='grok'?grokRawToolOutput:undefined);
    if(runtime==='opencode'&&version.startsWith('2.'))events.push(...opencodeCompactionEvents(update),...opencodeRetryEvents(update,at));
    return [update,events];
  });
  result.updates.push({runtime,version,at,frames});
}
writeFileSync('tests/fixtures/acp-replay.json',JSON.stringify(result,null,2)+'\n');
