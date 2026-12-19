// Regenerate event-level expectations against the current TS checkout and
// the corresponding Pi AI SDK. The Rust tests use the saved expectations.
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const base=resolve(process.env.OAR_REFERENCE_DIR||'.work/reference','git/dist');
const {initialPiProjection,foldPiEvent}=await import(pathToFileURL(resolve(base,'runtimes/pi/projection.js')));
const sdk=resolve(process.env.OAR_PI_TEST_SDK||'.work/pi-sdk','node_modules/@earendil-works/pi-ai');
const {isContextOverflow}=await import(pathToFileURL(resolve(sdk,'dist/utils/overflow.js')));
const matrix={};
function fold(events){
  let state=initialPiProjection;
  return events.map(event=>{
    const error=event.type==='turn_end'?event.message:event.assistantMessageEvent?.error;
    const folded=foldPiEvent(state,event,{overflow:!!error&&isContextOverflow(error)});
    state=folded.state;
    return folded.commands.flatMap(c=>c.body.events);
  });
}
for(const name of ['pi-mcp-echo','pi-tool-round']){
  const events=readFileSync('../../tests/replay/fixtures/'+name+'.raw.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s));
  matrix[name]=fold(events);
}
const failures=[];
for(const errorMessage of [
  '429 {"error":{"code":"insufficient_quota"}}',
  '400 {"error":{"type":"invalid_request_error","message":"credit balance is too low"}}',
  '400 {"error":{"type":"invalid_request_error","message":"Prompt too long"}}',
  '401 {"error":{"code":"invalid_api_key"}}',
  '404 unavailable','403 forbidden','503 unexpected','529 overloaded',
  '429 rate limit: too many tokens','429 too many requests: too many tokens',
  'Throttling error: input too long','413 payload too large','413: invalid','request_too_large','not_request_too_large',
  'API error: no route','400 status code (no body)', 'input token count exceeds the maximum',
  '400 Prompt exceeds max length','input (999 tokens) is longer than the model’s context length (900 tokens)',
  "input (999 tokens) is longer than the model's context length (900 tokens)",
  "exceeds the model's maximum context length of 2,000 tokens", 'model_context_window_exceeded',
  'context_length_exceeded','too many tokens', 'Service unavailable: context window exceeded',
  'OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.',
  '{"error":{"type":"authentication_error"}}','unknown model','invalid api key','network timeout'
]){
  const message={role:'assistant',stopReason:'error',provider:errorMessage.includes('no body')?'cerebras':'test',errorMessage};
  for(const event of [{type:'message_update',assistantMessageEvent:{type:'error',reason:'error',error:message}},{type:'turn_end',message}]){
    const steps=fold([{type:'agent_start'},event,{type:'agent_settled'}]);
    failures.push({event,expected:steps.at(-1)});
  }
}
matrix.failures=failures;
const events=[
  {type:'agent_start'},
  {type:'message_start',message:{role:'user',content:[{type:'text',text:'a'},{type:'image',data:'abc'},{type:'text',text:'b'}]}},
  {type:'message_update',assistantMessageEvent:{type:'thinking_start'}},
  {type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:''}},
  {type:'message_update',assistantMessageEvent:{type:'thinking_end'}},
  {type:'message_end',message:{role:'assistant',usage:{input:1,output:2,cacheRead:5,cacheWrite:4,cacheWrite1h:2,reasoning:1}}},
  {type:'tool_execution_start',toolCallId:'tc',toolName:'test',args:{a:'yes'}},
  {type:'tool_execution_update',toolCallId:'tc',partialResult:{progress:1}},
  {type:'tool_execution_end',toolCallId:'tc',result:{content:[{type:'image',mimeType:'image/png',data:'AA=='},{type:'text',text:'ok'}],structuredContent:{exit_code:0}},isError:false},
  {type:'auto_retry_start',attempt:1,maxAttempts:3,delayMs:150,errorMessage:'slow'},
  {type:'compaction_start',reason:'overflow'},
  {type:'compaction_end',reason:'overflow',errorMessage:'error'},
  {type:'agent_settled',aborted:true},
  {type:'agent_start'},
  {type:'message_end',message:{role:'assistant',usage:{input:2,output:1}}},
  {type:'thinking_level_changed',level:'high'},
  {type:'agent_settled'},
  {type:'agent_settled'}
];
matrix.lifecycle={events,expected:fold(events)};
writeFileSync('tests/fixtures/pi-replay.json',JSON.stringify(matrix,null,2)+'\n');
