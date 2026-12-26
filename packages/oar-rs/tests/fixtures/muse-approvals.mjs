// Deterministic MSP peer. Receipt, decision, resolution and turn completion
// are separate messages. Send them in both possible reply/notification orders.
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const plan = JSON.parse(process.env.SCENARIO);
const log = msg => appendFileSync("wire.jsonl", JSON.stringify(msg) + "\n");
const send = (...batch) => process.stdout.write(batch.map(m => JSON.stringify({jsonrpc:"2.0",...m}) + "\n").join(""));
let sessionId = "root";
let decisions = 0;
let receipt = 0;
const receipts = new Set();
const turn = {turnId:"turn",sessionId};
const done = (terminal="completed", data={}) => ({method:"turn/completed",params:{...turn,terminal,...data}});
const ack = id => ({id,result:{status:"accepted"}});
const error = id => ({id,error:{code:-32052,message:"Invalid " + process.env.OPENAI_API_KEY}});
const ask = p => {
  const id = ++receipt;
  receipts.add(id);
  return {method:"approval/request", id,params:{...turn,...p}};
};
function packet(p) {
  return p.kind === "ask" ? ask(p.params) : p;
}
log({args:process.argv.slice(2)});
for await (const line of createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  log(msg);
  const {id,method,params}=msg;
  if (!method) {
    if (!receipts.delete(id) || JSON.stringify(msg.result)!=="{}") throw new Error("invalid MSP receipt");
    if (plan.mode==="exit" && !receipts.size) process.exit(12);
  } else if (method === "initialize") {
    send({id,result:{capabilities:{}}});
  } else if (["session/start","session/resume","session/fork"].includes(method)) {
    sessionId = method==="session/fork" ? "fork" : params.sessionId ?? "root";
    send({id,result:{session:{sessionId,...plan.session}}});
  } else if (method === "session/setApprovalMode" || method === "session/setPermissionProfile") {
    send(plan.missingStatus===method ? {id,result:{}} : plan.rejected===method ? {id,result:{status:"rejected"}} : ack(id));
  } else if (method === "turn/start") {
    const data={...turn, commandId:params.commandId};
    send({method:"turn/started",params:data},{id,result:{...data,status:"accepted",disposition:"started",startedNewTurn:true}},
      ...plan.batch.map(packet),{method:"fixture/flushed",params:{}});
  } else if (method === "approval/decide") {
    if (receipts.size) throw new Error("decision arrived before the receipt");
    const {commandId,approvalId}=params;
    const ok={id,result:{status:"accepted",terminal:true,commandId,approvalId}};
    const resolved={method:"approval/resolved",params:{sessionId,approvalId,decidedByCommandId:commandId,...plan.resolution}};
    ++decisions;
    if (plan.mode==="exit-busy") process.exit(14);
    if (plan.mode==="busy") {
      send({method:"fixture/deciding",params:{}});
      while (!existsSync("release")) await delay(10);
    }
    if (plan.mode==="rejected-resolved" || plan.mode==="error-resolved") {
      send(plan.mode==="error-resolved" ? error(id) : {id,result:{status:"rejected"}},
        resolved,{method:"fixture/resolved",params:{}});
    } else if (plan.mode==="withdrawn-error") {
      send({...resolved,params:{sessionId,approvalId}},error(id),{method:"fixture/resolved",params:{}});
    } else if (plan.mode==="external") {
      send({...resolved,params:{sessionId,approvalId,decidedByCommandId:"other"}},ok,done());
    } else if (plan.mode==="retry" && decisions===1) {
      send({id,result:{status:"rejected"}});
    } else if (plan.mode==="retry" && decisions===2) {
      send(error(id));
    } else if (plan.mode==="refuse") {
      send(error(id));
    } else if (plan.mode==="late-error") {
      send(resolved,done(),error(id));
    } else if (plan.mode==="next" && decisions===1) {
      send({id,result:{status:"accepted",terminal:false,commandId,approvalId}},ask(plan.next));
    } else if (plan.mode==="reply-first") {
      send(ok,resolved,done());
    } else {
      send(resolved,ok,done());
    }
  } else if (method === "turn/interrupt") {
    send(ack(id),done("cancelled"));
  } else if (id!==undefined) {
    send(ack(id));
  }
}
