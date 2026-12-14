import {profiles,type Profile} from "./config.js";
import {authStamp,withAppServer,type Rpc} from "./stdio.js";
import type {Model} from "./generated/app-server-schema/v2/Model";
import type {ModelListResponse} from "./generated/app-server-schema/v2/ModelListResponse";

const ttl=10*60_000;
let cached:{exe:string;auth:string;expires:number;models:Model[]}|undefined;

export async function listModels(rpc:Pick<Rpc,"request">) {
  const models:Model[]=[];
  const seen=new Set<string>();
  let cursor:string|null=null;
  do {
    const page:ModelListResponse=await rpc.request("model/list",{includeHidden:false,limit:50,cursor});
    models.push(...page.data);
    cursor=page.nextCursor;
    if(!cursor || seen.has(cursor))break;
    seen.add(cursor);
  } while(true);
  return models;
}

export async function modelCatalog(exe:string,cwd:string,signal?:AbortSignal,rpc?:Pick<Rpc,"request">) {
  const auth=authStamp();
  if(cached?.exe===exe && cached.auth===auth && Date.now()<cached.expires)return cached.models;
  try {
    const models=await (rpc ? listModels(rpc) : withAppServer(exe,cwd,signal,10_000,listModels));
    if(models.length)cached={exe,auth,expires:Date.now()+ttl,models};
    return models;
  } catch {
    signal?.throwIfAborted();
    // A transient CLI failure is not evidence that a model was removed.
    return [];
  }
}

export type Selection={model:string;reasoningEffort:string};
type Options={profile?:string;model_override?:string;reasoning_effort?:string;local_images?:string[]};
const efforts=["none","minimal","low","medium","high","xhigh"];

export function selectModel(profile:Profile,models:Model[],input:Options={}):Selection {
  const primary={
    model:input.model_override??profile.model,
    reasoningEffort:input.reasoning_effort??profile.reasoningEffort
  };
  if(!models.length)return primary;
  const visible=models.filter(m=>!m.hidden && m.model && (!input.local_images?.length || m.inputModalities?.includes("image")));
  function match(m:Model,wanted?:string):Selection|undefined {
    const allowed=m.supportedReasoningEfforts?.map(e=>e.reasoningEffort)??[];
    const supports=(e:string)=>!allowed.length || allowed.includes(e);
    let effort=input.reasoning_effort??wanted;
    if(effort && !supports(effort)){
      if(input.reasoning_effort)return;
      effort=efforts.slice(0,Math.max(0,efforts.indexOf(effort))).findLast(supports);
    }
    effort??=m.defaultReasoningEffort;
    if(effort && supports(effort))return {model:m.model,reasoningEffort:effort};
  }
  const candidates=input.model_override ? [primary] : [primary,...(profile.fallbacks??[])];
  for(const candidate of candidates){
    for(const m of visible){
      if(m.id!==candidate.model && m.model!==candidate.model)continue;
      const choice=match(m,candidate.reasoningEffort);
      if(choice)return choice;
    }
  }
  if(!input.model_override){
    for(const m of visible){
      if(!m.isDefault)continue;
      const choice=match(m);
      if(choice)return choice;
    }
  }
  throw Error("NO_COMPATIBLE_MODEL");
}

export async function resolveModel(exe:string,cwd:string,input:Options,signal?:AbortSignal) {
  const config=profiles(),key=input.profile??"default";
  if(!Object.hasOwn(config,key))throw Error("UNKNOWN_PROFILE");
  return selectModel(config[key],await modelCatalog(exe,cwd,signal),input);
}
