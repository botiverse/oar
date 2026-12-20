// Optional end-to-end oracle for tests/reference_views.rs. Each line contains
// one record stream and the results of observing it with this checkout's TS.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const base = resolve(process.env.OAR_REFERENCE_DIR || '.work/reference', 'git/dist/observe');
const load = name => import(pathToFileURL(resolve(base, name + '.js')));
const oar = await load('index');
const { viewOf } = await load('session-view');
const { statusValue } = await load('status-state');
const { modelOf, effortOf, serviceTierOf } = await load('usage');

function inspect(name, records, id = records[0]?.sessionId ?? 'root') {
  const root = viewOf(records, 'test');
  const view = Object.fromEntries([
    'messages', 'pendingInputs', 'openTurn', 'status', 'model', 'effort', 'serviceTier',
    'context', 'usage', 'pendingRequests', 'exited', 'sessionGraph', 'usageTotal', 'rootSessionId',
  ].map(k => [k, root[k]]));
  let status = oar.initialStatus;
  let conversation = oar.initialConversation();
  const statuses = [];
  const changes = [];
  for (const record of records) {
    status = oar.reduceStatus(status, record, id);
    statuses.push(statusValue(status));
    conversation = oar.reduceConversation(conversation, record);
    changes.push(conversation.updates);
  }
  const turns = records.filter(r => r.kind === 'request' && r.direction === 'toRuntime'
    && 'input' in r.body && r.agentPath.length === 0 && r.sessionId === id).map(r =>
      oar.turnEndAfter(records, r.seq, id, r.body.inputId));
  const expected = { turns,
    statuses, changes, inputs: [...conversation.inputs.values()], view,
    tasks: oar.tasksOf(records, id), graph: oar.graphOf(records), usage: oar.usageOf(records, id),
    model: modelOf(records, id), effort: effortOf(records, id), serviceTier: serviceTierOf(records, id),
    context: oar.contextUsageOf(records, id), mcp: Object.fromEntries(oar.mcpStartupOf(records, id)),
  };
  if (typeof oar.approvalOf === 'function') {
    expected.approvals = records.filter(r => r.kind === 'request' && r.direction === 'toApp' && r.body.kind === 'native')
      .map(r => oar.approvalOf(r.body.type, r.body.native));
    expected.hostRequests = records.filter(r => r.kind === 'request' && r.direction === 'toApp' && r.body.kind === 'native')
      .map(({body}) => [oar.appRequestKind(body.type, body.native), oar.appRequestText(body.type, body.native)]);
  }
  process.stdout.write(JSON.stringify({ name, records, id, expected }) + '\n');
}

function stream(name, payloads) {
  inspect(name, payloads.map((payload, seq) => ({
    sessionId: 'root', agentPath: [], seq, receivedAt: seq * 10 + 1, ...payload,
  })), 'root');
}
const read = name => readFileSync(name, 'utf8').trim();
const lines = name => read(name).split('\n').map(line => JSON.parse(line));
const fixture = name => JSON.parse(read('tests/fixtures/' + name + '-replay.json'));
const request = (id, kind, rest = {}) => ({kind:'request', direction:'toRuntime', id, body:{kind,...rest}});
const reply = (requestId, kind = 'accepted', rest = {}) => ({kind:'response', requestId, body:{kind,...rest}});
const frame = (events, type = 'test', rest = {}) => ({kind:'frame', body:{type,native:null,events},...rest});
const prompt = (id, rest = {}) => request(id, 'prompt', { input:'hello', inputId:id, ...rest });
const completed = frame([{kind:'turn_ended', outcome:{kind:'completed'}}]);
const start = [prompt('a'), reply('a')];
if (existsSync(resolve(base, '../runtimes/codex/configure.js'))) {
  const configure = request('cfg', 'configure', {configuration:{model:'next',effort:'high'}});
  stream('configure-confirmed', [
    ...start, completed, configure,
    frame([{kind:'model',model:'child'}], 'thread/settings/updated', {sessionId:'other'}),
    frame([{kind:'model',model:'next'}, {kind:'effort',effort:'high'}], 'thread/settings/updated'),
    reply('cfg', 'accepted', {native:{}}), prompt('b'), reply('b'), completed,
  ]);
  stream('configure-busy', [...start, configure, reply('cfg','rejected',{code:'busy',reason:'busy'}), completed]);
  stream('configure-clear', [
    request('clear','configure',{configuration:{effort:null}}),
    reply('clear','rejected',{code:'unsupported',reason:'cannot clear effort'}),
  ]);
}
// Approval prompts are open-ended. Compare both the projection and the
// visible pending request before and after native settlement.
for (const [i, toolCall] of [
  { toolCallId: 'call', title: 'run', name: 'Bash', rawInput: { command: 'echo ok' } },
  { name: ' ', toolName: 'Edit', rawInput: null },
  { kind: 'edit', _meta: { 'codebuddy.ai/toolName': 'Write', toolName: 'ignored' } },
  { _meta: { toolName: 'Read' } },
  { title: '', kind: ' ', toolName: '  ' },
  null,
].entries()) {
  const native = { sessionId: 'root', toolCall, options: [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'opaque', name: ' ', kind: 'custom' },
    { optionId: ' ', kind: 'reject_once' }, { optionId: 'bad', kind: '' },
  ] };
  const ask = { kind: 'request', direction: 'toApp', id: 'ask', body: { kind: 'native', type: 'session/request_permission', native } };
  const cancel = { kind: 'frame', body: { type: '$/cancel_request', native, events: [{ kind: 'app_request_cancelled', requestId: 'ask' }] } };
  const answer = reply('ask', 'answered', { native: { outcome: { outcome: 'selected', optionId: 'once' } } });
  stream('approval-held-' + i, [...start, ask]);
  stream('approval-answered-' + i, [...start, ask, answer, completed]);
  stream('approval-withdrawn-' + i, [...start, ask, cancel, completed]);
}
// Both Qwen and Claude send stream-json permission requests. Check what
// the host sees before a choice, after each answer and after withdrawal.
for (const [client, agentPath, request] of [
  ['qwen', [], { tool_name: 'mcp__echo__echo', input: { text: 'probe' } }],
  ['qwen-scalar', [], { tool_name: 'echo', input: 'opaque' }],
  ['claude-child', ['child'], { tool_name: 'Bash', tool_use_id: 'call', description: 'echo probe', input: { command: 'echo probe' } }],
]) {
  const native = { type: 'control_request', request_id: 'ask', request: { subtype: 'can_use_tool', ...request } };
  const ask = { kind: 'request', direction: 'toApp', id: 'ask', agentPath, body: { kind: 'native', type: 'can_use_tool', native } };
  stream(client + '-held', [...start, ask]);
  for (const decision of [
    { behavior: 'allow', updatedInput: typeof request.input === 'object' ? request.input : {} },
    { behavior: 'deny', message: 'declined' },
  ]) {
    const response = { subtype: 'success', request_id: 'ask', response: decision };
    const answer = reply('ask', 'answered', { native: { type: 'control_response', response } });
    stream(client + '-' + decision.behavior, [...start, ask, { ...answer, agentPath }, completed]);
  }
  const cancel = { type: 'control_cancel_request', request_id: 'ask' };
  const withdrawn = { kind: 'frame', agentPath, body: { type: cancel.type, native: cancel, events: [{ kind: 'app_request_cancelled', requestId: 'ask' }] } };
  stream(client + '-withdrawn', [...start, ask, withdrawn, completed]);
}
function commands(name, rows) {
  const payloads = rows.flat().map(row => {
    if (row.kind === 'respond') return { ...row, kind:'response' };
    if (row.kind === 'toApp') return {
      kind:'request', direction:'toApp', id:row.id, body:{kind:'native',type:row.type,native:{}},
    };
    if (row.kind !== 'frame') throw new Error(row.kind);
    return { ...row, body:{native:null,...row.body} };
  });
  stream(name, [...start, ...payloads]);
}
const dir = '../../tests/replay/fixtures';
for (const file of readdirSync(dir).sort()) {
  if (file.endsWith('.stream-json.jsonl')) commands(file, lines(dir + '/' + file));
  if (file.endsWith('.records.jsonl')) inspect(file, lines(dir + '/' + file));
}
inspect('mixed', lines('tests/fixtures/mixed.records.jsonl'));
for (const [name, entries] of Object.entries(fixture('codex').cases)) {
  stream(name, [...start, ...entries.map(([sessionId,spanId,events]) =>
    frame(events, 'codex', {sessionId:sessionId ?? 'root', spanId:spanId ?? undefined}))]);
}
for (const [name, entries] of Object.entries(fixture('acp'))) {
  if (name.endsWith('.json')) stream(name, [...start, ...entries.map(([sessionId,method,events]) =>
    frame(events, method, {sessionId}))]);
}
for (const [name, entries] of Object.entries(fixture('pi'))) {
  if (name.startsWith('pi-')) stream(name, [...start, ...entries.map(events => frame(events))]);
}
for (const { runtime, scenario, expected } of fixture('stream')) commands(runtime + '-' + scenario, expected);

// Reorder native acknowledgements and control responses. Identical wire frames
// can have different effects before acceptance, after turn end or on release.
const queued = request('q', 'queue', {inputId:'held',input:'hold this'});
const held = reply('q', 'accepted', {queued:'adapter'});
const withdrawn = [request('w', 'withdraw', {inputId:'held'}),reply('w')];
const carried = prompt('next', {carries:['held'], origin:{kind:'automation', source:'batch'}});
const rejected = id => reply(id, 'rejected', {code:'runtime_refused',reason:'demo'});
const exit = reply('', 'exited', {code:1,reason:'stopped'});
const release = reply('', 'released', {reason:'dispose',nativeTurnMayContinue:true,workStartedAfterCleanupMayContinue:false});
const drops = frame([{kind:'input_dropped',inputId:'held',reason:'turn_interrupted'}]);
const endings = [
  [], [completed], [exit], [release], [request('d','dispose'),reply('d')],
  [frame([{kind:'input_handled',requestId:'next',inputId:'next'}])],
  [frame([{kind:'turn_active',inputId:'next'}]), completed],
  [frame([{kind:'input_dropped',inputId:'held',requestId:'next',reason:'runtime_refused',failure:'provider',message:'denied'}])],
];
for (const [i, previous] of [
  [queued,held], [queued,held,...withdrawn], [queued,held,drops], [queued,held,drops,...withdrawn],
  [queued,held,completed,...withdrawn], [queued,held,completed],
].entries()) {
  for (const [j, decision] of [[carried],[carried,reply('next')],[carried,rejected('next')]].entries()) {
    for (const [k, ending] of endings.entries()) {
      stream('queue-' + [i,j,k].join('-'), [...start, ...previous, ...decision, ...ending]);
    }
  }
}
const admitted = prompt('a',{admission:'native'});
const active = frame([{kind:'turn_active',inputId:'a'}]);
const waiting = frame([{kind:'input_queued',inputId:'a'}]);
const stop = request('stop','abort');
for (const [i, records] of [
  [admitted], [admitted,reply('a')], [admitted,waiting,reply('a')],
  [admitted,waiting,active,reply('a')], [admitted,active,completed,reply('a')],
  [admitted,waiting,reply('a'),stop,reply('stop')], [admitted,reply('a'),active,stop,reply('stop')],
  [admitted,waiting,reply('a'),frame([{kind:'input_dropped',inputId:'a',reason:'turn_interrupted'}])],
  [admitted,waiting,rejected('a')], [admitted,active,stop,exit,reply('stop')],
].entries()) {
  for (const [k, ending] of endings.entries()) stream('admission-' + i + '-' + k, [...records, ...ending]);
}

const message = (inputId, text = 'test') => frame([{
  kind:'user_message',inputId,input:text,evidence:'conversation',nativeMessageId:'native-' + inputId,
}]);
const turn = inputId => frame([{kind:'turn_active',inputId}]);
const parked = inputId => frame([{kind:'input_queued',inputId}]);
const drop = (inputId, requestId) => frame([{kind:'input_dropped',inputId,requestId,reason:'turn_interrupted'}]);
const output = {kind:'text_delta',text:'answer',messageId:'one'};
const child = (events) => frame(events,'child',{sessionId:'child'});
const side = [{kind:'task_started',taskId:'spark',taskType:'agent',description:'new'}];
const account = [{kind:'usage',usage:{tokens:{input:3,output:5}}}];
const accepted = reply('next');
for (const [i, dispatch] of [
  [queued,held,completed,carried], [queued,held,completed,...withdrawn,carried],
  [queued,held,completed,carried,accepted], [queued,held,completed,carried,rejected('next')],
  [queued,held,completed,...withdrawn,carried,rejected('next')],
].entries()) {
  for (const [j, follow] of [
    [parked('next'),turn('next'),message('next')], [parked('next'),exit,message('next')],
    [drop('next'),accepted], [drop('next'),request('w','withdraw',{inputId:'next'}),rejected('w')],
    [message('next'),message('next')], [message('held'),exit], [drop('held','next'),accepted],
    [prompt('retry',{inputId:'held'}),reply('retry'),drop('held','next')],
    [frame([{kind:'input_handled',requestId:'next'}]),accepted,completed],
    [frame([{kind:'input_handled',requestId:'next'},output])],
  ].entries()) stream('aggregate-' + i + '-' + j,[...start,...dispatch,...follow]);
}
for (const [i, prior] of [
  [], [frame([output])], [...start,completed], [admitted,completed], [admitted,waiting,completed],
  [queued,held],[queued,held,completed], [admitted,active,stop,reply('stop')],
  [request('compact','compact',{settledBy:'native_response'}),reply('compact')],
].entries()) {
  for (const [j, follow] of [
    [turn('a'),parked('a'),turn('b'),completed,turn('a'),completed],
    [child([output,...side,...account]),frame([{kind:'session_linked',parent:'root',child:'child',via:'tool_call'}])],
    [child([output]),frame([output]),exit], [request('d','dispose'),release], [release], [exit],
    [stop,rejected('stop'),exit],[prompt('extra'),rejected('extra'),exit],
    [prompt('next'),frame([output]),frame([{kind:'input_handled',requestId:'next'}]),reply('next')],
    [prompt('next',{admission:'native'}),turn('other'),rejected('next')],
    [prompt('next'),frame([{kind:'input_handled',requestId:'next'},...side]),completed],
    [frame([{kind:'compaction_started',trigger:'manual',compactionId:'a'}]),frame([{kind:'compaction_ended',outcome:'completed',compactionId:'a'}]),exit],
  ].entries()) stream('overlap-' + i + '-' + j,[...prior,...follow]);
}
// MSP exposes choices by requirement. Codex also offers structured policy
// amendments that are preserved in input but cannot be selected by string ID.
const approvals = [
  ['item/commandExecution/requestApproval', {command: 'cat file', itemId:'cmd', kind: 'exec',
    availableDecisions: ['accept', { amendment: {} }, 'cancel', 'accept', ' ', 'custom']}],
  ['item/commandExecution/requestApproval', {command:'  ', reason:'Read', itemId:'r'}],
  ['item/commandExecution/requestApproval', {itemId:'cmd', availableDecisions:[]}],
  ['item/fileChange/requestApproval', {grantRoot:'/project', availableDecisions:[]}],
  ['item/fileChange/requestApproval', {reason:'Write a file', itemId:'file'}],
  ['item/permissions/requestApproval', {reason:'Fetch', permissions: {network: {enabled:true}}}],
  ['item/permissions/requestApproval', {itemId:'fallback', permissions:null}],
  ['approval/request', {itemId:'item'}],
  ...[
    {kind:'shell', command:'ls'},
    {kind:'fileAccess', access:'read', path:'/project'},
    {kind:'network', protocol:'https', host:'example.test', port:443},
    {kind:'network', port:'80'},
    {kind:'network', port:9007199254740992, host:'local'},
    {kind:'network', port:1.5},
    {kind:'unixSocket', path:'/tmp/socket'},
    {kind:'process', target:'pid'},
    {kind:'other', toolName:'new'},
    {path:'path without kind'},
    null,
  ].map(subject => ['approval/request', {subject, itemId:'item', toolName:'Tool', rawArgs:null, toolCallId:'call',
    availableChoices:[{choiceId:'yes', decision:'approved', label:'Allow'}, {choiceId:'custom', decision:'new'},
      {choiceId:' ', decision:'denied'}, {choiceId:'blank', decision:' '}, 7]}]),
];
for (const [i, [type, native]] of approvals.entries()) {
  const ask = { kind: 'request', direction: 'toApp', id: 'ask', body: { kind: 'native', type, native } };
  const muse = type === 'approval/request';
  const cancel = frame([{kind:'app_request_cancelled',requestId:'ask'}], muse ? 'approval/resolved' : 'serverRequest/resolved');
  const answer = reply('ask', 'answered', { native: muse
    ? {method:'approval/decide',params:{choiceId:'yes'}}
    : {result:type.startsWith('item/permissions/') ? {permissions:{},scope:'turn'} : {decision:'decline'}} });
  stream('native-approval-held-' + i, [...start, ask]);
  stream('native-approval-answered-' + i, [...start, ask, answer, completed]);
  stream('native-approval-withdrawn-' + i, [...start, ask, cancel, completed]);
}

// Claude uses the same callback for questions and tool approvals. Exercise
// child routing as well as the root's answered and withdrawn views.
for (const [i, details] of [
  {tool_name:'Bash',tool_use_id:'command',input:{command:'echo ok'}},
  {tool_name:'Edit',tool_use_id:'edit',description:'Change a file',input:null},
  {tool_name:' ',description:'  ',input:'scalar'},
  {tool_name:'Read'},
  {tool_name:'AskUserQuestion',input:{questions:[{question:'Color?',header:'Color',options:[{label:'Blue'}]}]}},
].entries()) {
  const agentPath = i % 2 ? ['subagent'] : [];
  const native = {type:'control_request',request_id:'ask',request:{subtype:'can_use_tool',...details}};
  const ask = {kind:'request',direction:'toApp',id:'ask',agentPath,body:{kind:'native',type:'can_use_tool',native}};
  const answer = {...reply('ask','answered',{native:{type:'control_response',
    response:{subtype:'success',request_id:'ask',response:{behavior:'deny',message:'declined'}}}}),agentPath};
  const cancel = frame([{kind:'app_request_cancelled',requestId:'ask'}], 'control_cancel_request', {agentPath});
  stream('claude-held-' + i, [...start,ask]);
  stream('claude-answered-' + i, [...start,ask,answer,completed]);
  stream('claude-withdrawn-' + i, [...start,ask,cancel,completed]);
}
