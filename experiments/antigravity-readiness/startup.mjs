// Additional isolated measurement for manual readiness runs. The older suite's
// pinned installation, environment and assertions remain unchanged.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { installRuntime } from "../../.github/scripts/runtime-install.mjs";
import { startAntigravityAimock } from "../../sea-trial/harness/aimock-acp.ts";

const output = path.join(process.env.OAR_TRIAL_RUN_DIR, "startup");
mkdirSync(output, {recursive:true});
const version = process.env.OAR_READINESS_VERSION === "1.5.10" ? "1.5.29" : "1.5.30";
const report = await installRuntime("antigravity-"+version.replaceAll(".","-"),
  path.join(import.meta.dirname,"startup.json"), {
    reportDirectory:output, githubEnv:path.join(output,"local-env"), githubPath:path.join(output,"local-path"),
  });
const record = row => appendFileSync(path.join(output,"timing.jsonl"), JSON.stringify({version, os:process.platform, ...row})+"\n");
const fixture = await startAntigravityAimock(mock=>mock.onMessage(/STARTUP/u,{content:"OK"}));
const cwd = path.join(fixture.env.HOME,"a space");
const other = path.join(fixture.env.HOME,"b");
for(const dir of [cwd,other]) mkdirSync(dir);
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|systemroot|windir|comspec|pathext|temp|tmp)$/i.test(key))),
  ...fixture.env, HTTP_PROXY:"http://127.0.0.1:9", HTTPS_PROXY:"http://127.0.0.1:9", NO_PROXY:"localhost,127.0.0.1" };
async function run(i, kind, dir, work) {
  const started=performance.now();
  const child=spawn(report.executable,["acp","--dangerously-skip-permissions","--process-per-session"],
    {env,cwd:dir,stdio:["pipe","pipe","ignore"],windowsHide:true});
  const closed=once(child,"close");
  const lines=createInterface({input:child.stdout});
  child.stdin.on("error",()=>{});
  let id=0;
  async function rpc(method,params) {
    const start=method==="initialize"?started:performance.now();
    const request=++id;
    let status="exit";
    try {
      const result=await new Promise((resolve,reject)=>{
        function finish(value) {
          clearTimeout(timer);
          lines.off("line",read);
          lines.off("close",exit);
          if(status==="ok") resolve(value);
          else reject(new Error(method+" "+status));
        }
        function exit(){finish();}
        function read(line){
          let frame;
          try {frame=JSON.parse(line);} catch {status="parse";finish();return;}
          if(frame.method && frame.id!==undefined) child.stdin.write(JSON.stringify({id:frame.id,jsonrpc:"2.0",error:{code:-32601,message:"Unsupported"}})+"\n");
          if(frame.method || frame.id!==request) return;
          status=frame.error?"rpc_"+frame.error.code:"ok";
          finish(frame.result);
        }
        const timer=setTimeout(()=>{status="timeout";finish();},100000);
        lines.on("line",read);
        lines.on("close",exit);
        child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:request,method,params})+"\n");
      });
      return result;
    } finally {record({i,kind,method,status,ms:performance.now()-start});}
  }
  try {
    await rpc("initialize",{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:true},clientInfo:{name:"oar",version:"0.0.0"}});
    return await work(rpc);
  } finally {
    child.stdin.end();
    if(!await Promise.race([closed,sleep(1500,false,{ref:false})])) {
      record({i,kind,cleanup:"forced"});
      child.kill("SIGKILL");
      await closed;
    }
  }
}
try {
  const start=performance.now();
  const seed=async dir=>run(-1,"seed",dir,async rpc=>{
    const {sessionId}=await rpc("session/new",{cwd:dir,mcpServers:[]});
    const result=await rpc("session/prompt",{sessionId,prompt:[{type:"text",text:"STARTUP"}]});
    if(result.stopReason!=="end_turn") throw Error("seed failed");
    return sessionId;
  });
  const sessionId=await seed(cwd);
  const second=await seed(other);
  for(const [kind,params] of [["cwd",{cwd}],["absent",{cwd:path.join(cwd,"absent")}],["id",{sessionId}]]) {
    await run(-1,kind,cwd,async rpc=>{
      const r=await rpc("session/list",params);
      record({kind,n:r.sessions.length,other:r.sessions.some(x=>x.sessionId===second),hit:r.sessions.some(x=>x.sessionId===sessionId),next:!!r.nextCursor});
    });
  }
  let failures=0;
  for(let i=0;i<Number(process.env.STARTUP_PAIRS??105)&&performance.now()-start<225000;i++){
    for(const kind of ["new","resume"]){
      try {
        await run(i,kind,cwd,async rpc=>{
          if(kind==="new") return rpc("session/new",{cwd,mcpServers:[]});
          const r=await rpc("session/list",{});
          if(!r.sessions.some(x=>x.sessionId===sessionId)) throw Error("missing");
          return rpc("session/resume",{sessionId,cwd,mcpServers:[]});
        });
      } catch {
        failures++;
        record({i,kind,failed:true});
        if(failures>=3) throw Error("startup evidence failure budget");
      }
    }
  }
  record({done:true,failures});
} finally {await fixture.stop();}
