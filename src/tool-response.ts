export const maxToolResponseBytes=126*1024;

export function toolResponse(value:unknown){
  return {content:[{type:"text" as const,text:JSON.stringify(value)}]};
}

export function toolResponseBytes(response:ReturnType<typeof toolResponse>){
  return Buffer.byteLength(JSON.stringify(response));
}

export function reply(value:unknown){
  const response=toolResponse(value);
  if(toolResponseBytes(response)<=maxToolResponseBytes)return response;
  const r=value as Record<string,unknown>;
  const metadata={
    job_id:r.job_id,thread_id:r.thread_id,status:r.status,path:r.path,next_offset:r.next_offset,
    next_start_line:r.next_start_line,returned_range:r.returned_range,has_more:r.has_more,
    truncated:true,error:"response_budget_exceeded"
  };
  const fallback=toolResponse({...metadata,shared_preview:r.shared_preview,
    content:typeof r.content==="string"?r.content.slice(0,8192):undefined,
    final_response:typeof r.final_response==="string"?r.final_response.slice(0,8192):undefined
  });
  return toolResponseBytes(fallback)<=maxToolResponseBytes ? fallback : toolResponse(metadata);
}
