// Generate deterministic usage projections from this checkout of OAR.
// No endpoint, credential file or installed runtime is read.
import {writeFileSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
const root=resolve(process.env.OAR_REFERENCE_DIR || ".work/reference","git/dist");
const data=[];
async function compare(id,method,values,...args){
  const path=id==="minimax-code"?"community/":"runtimes/";
  const file=method==="projectKimiNativeUsage"?"native-usage":"account-usage";
  const module=await import(pathToFileURL(resolve(root,path+id,file+".js")));
  for(const input of values){
    const output=module[method](input,...args);
    data.push({id,method,input,args,output});
  }
}
const now=1750000000000;
const stamp="2030-06-12T16:30:35+08:00";
const email="unit@example.invalid";
const primary={usedPercent:55.755628,windowDurationMins:300,resetsAt:now};
const secondary={usedPercent:100,windowDurationMins:10080,resetsAt:now/1000};
const codex={limitId:"codex",primary,secondary,planType:"plus",rateLimitReachedType:"weekly"};
await compare("codex","projectCodexUsage",[
  {rateLimits:codex},
  {rateLimits:{primary},rateLimitsByLimitId:{codex,other:{limitId:"other",limitName:"Extra",primary}}},
  {rateLimits:{...codex,credits:{hasCredits:true,unlimited:false,balance:"1.00"}},rateLimitsByLimitId:{codex,custom:{limitId:"alpha",primary}},rateLimitResetCredits:{availableCount:2,credits:[{id:"a",resetType:"codexRateLimits",status:"available",grantedAt:now,expiresAt:now+5000},{id:"b",resetType:"codexRateLimits",status:"future"},{id:"ignored"}]}},
],email);
const five_hour={utilization:110,resets_at:stamp};
await compare("claude","projectClaudeUsage",[
  {rate_limits_available:false},
  ...[{five_hour,seven_day:{utilization:40},seven_day_opus:{utilization:1}},
      {five_hour,model_scoped:[{display_name:"Fable",utilization:100}],extra_usage:{is_enabled:true,utilization:34}},
      {five_hour,extra_usage:{is_enabled:true,monthly_limit:null}},
      {five_hour:{utilization:99.99999},seven_day_oauth_apps:{utilization:101}}
  ].map(rate_limits=>({rate_limits_available:true,rate_limits,subscription_type:"  Max "}))
],email);
await compare("muse","projectMuseUsage",[
  {subscriptionActive:false},{},{tierName:" Pro ",usage:{window:{...primary,resetsAtMs:now},weekly:secondary}}
]);
await compare("grok","projectGrokUsage",[
  {},{config:{}},
  {subscriptionTier:"Premium",config:{used:{val:105},monthlyLimit:{val:100},onDemandCap:{val:48},currentPeriod:{type:"USAGE_PERIOD_TYPE_MONTHLY",end:stamp}}},
  {config:{creditUsagePercent:100,prepaidBalance:{val:-9}}}
],email);
await compare("antigravity","projectAntigravityUsage",[
  {status:"SUCCESS",command:{name:"usage",data:{groups:[{name:"Alpha",buckets:[{id:"1",name:"5 hours remaining",remaining_fraction:0,window:"5h",reset_time:stamp},{name:"Weekly remaining",window:"weekly",remaining_fraction:0.125}]}]}}}
],0,{email,plan:"One"});
await compare("factory","projectFactoryUsage",[
  {hasActiveSubscription:false},
  {limits:{standard:{fiveHour:{usedPercent:52,windowEnd:stamp},weekly:{usedPercent:70,windowEnd:"2019-01-01T00:00:00Z"}},core:{weekly:{usedPercent:100,windowEnd:stamp}}}},
  {limits:{standard:{fiveHour:{unlimited:true}}}}
],now);
await compare("kimi","projectKimiUsage",[
  {},{usage:{used:"9",limit:"10",resetTime:stamp},limits:[{window:{duration:"300",timeUnit:"TIME_UNIT_MINUTE"},detail:{limit:5,used:5}}]},
  {usage:{used:10,limit:10},boosterWallet:{balance:{type:"BOOSTER",amount:100,amountLeft:5},monthlyChargeLimitEnabled:true,monthlyChargeLimit:{priceInCents:10},monthlyUsed:{priceInCents:3}}}
],email,"Max","Tester");
await compare("kimi","projectKimiNativeUsage",[
  {usages:{}},{usages:{limit5h:{usedRatio:1,resetAt:stamp},monthCode:{usedRatio:0.74}},extraUsage:{balanceCents:3,monthlyChargeLimitEnabled:false}}
]);
await compare("minimax-code","projectMiniMaxCodeUsage",[
  {},{model_remains:[{model_name:"general",current_interval_used_percent:"20.5 %",end_time:now,current_weekly_status:2,current_weekly_used_percent:5}]},
  {model_remains:[{model_name:"general",current_weekly_status:3}]}
]);
writeFileSync("tests/fixtures/usage.json",JSON.stringify(data,null,2)+"\n");
console.log(data.length+" usage cases");
