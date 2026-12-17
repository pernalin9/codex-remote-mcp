export const maxToolResponseBytes=126*1024;
const emptyEscapedStringBytes=Buffer.byteLength(JSON.stringify(JSON.stringify("")));

export function safeSliceEnd(text:string,maxLength:number){
  const length=Math.min(maxLength,text.length);
  return length>0 && length<text.length && /[\uD800-\uDBFF]/.test(text.charAt(length-1)) ? length-1 : length;
}

export function escapedTextBytes(text:string){
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text)))-emptyEscapedStringBytes;
}

export function fittingPrefix(text:string,maxChars:number,maxResponseBytes:number){
  const prefix=(length:number)=>text.slice(0,safeSliceEnd(text,length));
  let low=0, high=Math.min(maxChars,text.length);
  while(low<high){
    const middle=Math.ceil((low+high)/2);
    if(escapedTextBytes(prefix(middle))<=maxResponseBytes)low=middle;
    else high=middle-1;
  }
  return prefix(low);
}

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
  const slicedContent=typeof r.content==="string"?r.content.slice(0,safeSliceEnd(r.content,8192)):undefined;
  const slicedFinal=typeof r.final_response==="string"?r.final_response.slice(0,safeSliceEnd(r.final_response,8192)):undefined;
  const finalTruncated=typeof r.final_response==="string" && slicedFinal!==undefined && slicedFinal.length<r.final_response.length;
  const metadata={
    job_id:r.job_id,thread_id:r.thread_id,status:r.status,path:r.path,
    next_offset:finalTruncated?undefined:r.next_offset,
    next_start_line:r.next_start_line,returned_range:r.returned_range,has_more:r.has_more,
    truncated:true,error:"response_budget_exceeded"
  };
  const fallback=toolResponse({...metadata,shared_preview:r.shared_preview,
    content:slicedContent,
    final_response:slicedFinal
  });
  return toolResponseBytes(fallback)<=maxToolResponseBytes ? fallback : toolResponse(metadata);
}
