// Deterministic control of init, open, model errors, and MCP startup.
import {createInterface} from 'node:readline';
import {writeFileSync,existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
const {SCENARIO:scenario,STARTUP_NAME:name}=process.env;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
const mark=s=>writeFileSync(name+'-'+s,'');
async function wait(marker){while(!existsSync(marker))await delay(5)}
function notify(method,p){send({method:'_x.ai/mcp'+method,params:{sessionId:'root',...p}})}
const status=(name,status,extra={})=>notify('/server_status',{name,status,...extra});
const config = () => JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}');
const [command,subcommand] = process.argv.slice(2);
const prompt = scenario?.startsWith('prompt-');
if (prompt && command === 'debug') {
  const value = config();
  if (subcommand === 'config') {
    if (scenario === 'prompt-refused') delete value.instructions;
    console.log(JSON.stringify(value));
  } else {
    const entry = (id, other) => ({id, ...other, ...value.agents?.[id]});
    console.log(JSON.stringify([
      entry("build", {mode:"primary"}),entry("plan", {mode:"all"}),
      entry("hidden",{hidden:true}),entry("sub",{mode:"subagent"})
    ]));
  }
  process.exit(0);
}
if (prompt && command === 'export') {
  const messages = [{info:{role:'user', agent:'plan', model:{providerID:'p', modelID:'m'}}}];
  console.log(JSON.stringify({messages}));
  process.exit(0);
}
if (prompt) writeFileSync(name+'-inline.json', process.env.OPENCODE_CONFIG_CONTENT);
for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  const reply=result=>send({id,result});
  const fail=(code,message,data)=>send({id,error:{code,message,data}});
  switch(method) {
    case 'initialize':
      if (scenario === 'gate' || scenario === 'init-missing' || scenario === 'auth') {
        writeFileSync(name + '-pid', String(process.pid));
      }
      if(scenario==='gate'){
        mark('entered');
        await wait(name+'-initialize');
      }
      if(scenario==='init-missing') {fail(-32603,'session not found');break;}
      reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}},mcpCapabilities:{http:true}},authMethods:[]});
      break;
    case 'session/list':
      if (scenario === 'bad-list') reply({sessions:null});
      else if (scenario === 'no-cwd') reply({sessions:[{sessionId:'saved'}]});
      else if (scenario === 'wrong-cwd') reply({sessions:[{sessionId:'saved',cwd:'/other'}]});
      else reply({sessions:[{sessionId:'saved',cwd:process.cwd()}]});
      break;
    case 'session/load':
    case 'session/new':{
      if(scenario==='gate'){
        mark('opening');
        await wait(name+'-open');
      }
      if (scenario === 'catalog' || scenario === 'empty-catalog') {
        const options = scenario === 'catalog' ? [{value:'a'}, {value:'b'}] : [];
        reply({sessionId:'root',configOptions:[{id:'model',currentValue:'a',options}]});
        break;
      }
      if(scenario==='auth'){fail(-32000,'Access denied','Please sign in');break;}
      if(scenario==='missing'){fail(-32603,'unknown',{code:'FS_NOT_FOUND'});break;}
      if(scenario==='vibe-rate'){fail(-31001,'Busy');break;}
      if(scenario==='worker-exit'){fail(-32603,'The Antigravity process serving this session exited unexpectedly. '+'a'.repeat(1100));break;}
      if(scenario==='mcp'){
        status('host','initializing');
        status('host','ready',{sessionId:'child'});
        status('host','failed',{sessionId:'other'});
        status('peer','ready');
        notify('_initialized',{});
      }
      if(prompt){
        reply({sessionId:'root',modes:{currentModeId: scenario === 'prompt-wrong' ? 'sub' : 'plan'}});
        if(scenario === 'prompt-exit'){
          await wait(name+'-exit');
          process.exit(0);
        }
        break;
      }
      reply({sessionId:'root'});
      if(scenario==='mcp'){
        mark('waiting');
        await wait(name+'-resume');
        status('host','ready');
      }else if(scenario==='mcp-error'){
        const token=params.mcpServers[0].headers[0].value;
        status('host','failed',{reason:'failed to open '+token});
      }else if(scenario==='mcp-exit'){process.exit(1)}
      break;
    }
    case 'session/set_model':
    case 'session/set_config_option':fail(-32602,'Bad choice','Model not offered');break;
    default: if(id!==undefined)reply({});
  }
}
