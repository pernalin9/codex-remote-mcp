const pad=(value:number)=>String(value).padStart(2,"0");
function timestamp(date:Date){
  const day=[date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join("-");
  const time=[date.getHours(),date.getMinutes(),date.getSeconds()].map(pad).join(":");
  return Buffer.from(`[${day} ${time}] `);
}

// Keep one cursor per stream. Splitting on LF bytes preserves fragmented UTF-8 and CRLF.
export function createLogPrefixer(now=()=>new Date()){
  let atLineStart=true;
  return (chunk:Uint8Array)=>{
    const parts:Uint8Array[]=[];
    for(let start=0;start<chunk.length;){
      if(atLineStart)parts.push(timestamp(now()));
      const lf=chunk.indexOf(10,start);
      atLineStart=lf!==-1;
      const end=atLineStart?lf+1:chunk.length;
      parts.push(chunk.subarray(start,end));
      start=end;
    }
    return Buffer.concat(parts);
  };
}
