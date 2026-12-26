// No sessions are opened by this peer. A query may only initialize and list.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const { SCENARIO: mode, TRACE: trace, OPENAI_API_KEY: secret } = process.env;
if (JSON.stringify(process.argv.slice(2)) !== '["acp"]') throw new Error("expected acp");
for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  const send = body => console.log(JSON.stringify({jsonrpc: "2.0", id, ...body}));
  if (trace) appendFileSync(trace, JSON.stringify({pid:process.pid, method, params, cwd:process.cwd()}) + "\n");
  if (method === "initialize") {
    if (mode === "init-error") send({error:{code:-32601,message:"initialization failed " + secret}});
    else {
      if (mode === "hang-init") continue;
      if (mode === "slow") await delay(150);
      send({result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:mode === "absent" ? {} : {list:{}}}}});
    }
  } else if (method === "session/list") {
    if (mode === "hang") continue;
    if (mode === "method") send({error:{code:-32601,message:"endpoint unavailable"}});
    else if (mode === "refused") send({error:{code:-32000,message:"refused " + secret}});
    else if (mode === "no-cursor") send({result:{sessions:[]}});
    else if (mode === "null") send({result:{sessions:[],nextCursor:null}});
    else {
      const page = {
        kind:"extension", nextCursor:"opaque:next", _meta:{params},
        sessions:[{sessionId:"id",cwd:"/workspace",title:secret,updatedAt:null,
          additionalDirectories:["other"], future:{kept:true}}]
      };
      if (mode === "bad-cursor") page.nextCursor = 4;
      if (mode === "bad-array") page.sessions = {};
      if (mode === "bad-entry") page.sessions.push(0);
      if (mode === "empty") page.sessions[0].sessionId = "";
      if (mode === "missing") delete page.sessions[0].cwd;
      send({result:page});
    }
  } else throw new Error("unexpected method " + method);
}
