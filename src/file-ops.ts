import * as fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {canonicalDiskPath,diskPathKey} from "./projects.js";
import {maxToolResponseBytes,toolResponse,toolResponseBytes} from "./tool-response.js";
const maxBytes=5*1024*1024;
const binaryExtensions=new Set(".pdf .png .jpg .jpeg .webp .gif .ico .xlsx .xls .docx .pptx .zip .7z .tar .gz .exe .dll .so .dylib .wasm .sqlite .db .mp3 .mp4 .mov .ttf .woff .woff2".split(" "));
export function parts(s:string){
  const list=s.split(/[\\/]/);
  if(list.some(p=>!p || p==="." || p===".." || /[:*?"<>|\x00-\x1f]/.test(p) || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(p))) throw Error("invalid_path");
  return list;
}
export function relativeToRoot(root:string,target:string) {
  return path.relative(canonicalDiskPath(root),canonicalDiskPath(target));
}
export function checked(root:string,target:string){
  const real=fs.realpathSync.native(target);
  const rel=relativeToRoot(root,real);
  if(path.isAbsolute(rel)||rel===".."||rel.startsWith(".."+path.sep))throw Error("invalid_path");
  return real;
}
export function permitted(rel:string){
  const segments=parts(rel);
  for(const [index,segment] of segments.entries()){
    if(/\.(example|sample|template)$/i.test(segment))continue;
    if(/^(\.git|\.env(?:\..*)?|id_rsa.*|.*\.(pem|key|pfx|p12)|.*password.*\.txt)$/i.test(segment) ||
      (segments[index-1]?.toLowerCase()===".codex" && segment.toLowerCase()==="auth.json")){
      throw Error("blocked_sensitive_path");
    }
  }
}
export function checkedFile(root:string,relative:string) {
  permitted(relative);
  const real=checked(root,path.join(root,...parts(relative)));
  permitted(relativeToRoot(root,real));
  return real;
}

export function openRegularFile(root:string,relative:string,limit:number) {
  return openCheckedRegularFile(root,checkedFile(root,relative),limit);
}

function openCheckedRegularFile(root:string,real:string,limit:number) {
  const check=(stat:fs.Stats)=>{
    if(!stat.isFile())throw Error("not_regular_file");
    if(stat.size>limit)throw Error("file_too_large");
  };
  const before=fs.lstatSync(real);
  check(before);
  const fd=fs.openSync(real,fs.constants.O_RDONLY | (process.platform==="win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK));
  try {
    const stat=fs.fstatSync(fd);
    check(stat);
    if(stat.dev!==before.dev || stat.ino!==before.ino)throw Error("file_changed");
    const current=checked(root,real);
    permitted(relativeToRoot(root,current));
    if(diskPathKey(current)!==diskPathKey(real))throw Error("file_changed");
    return {fd,stat,real};
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function withRegularFile<T>(root:string,real:string,limit:number,use:(fd:number,stat:fs.Stats)=>T):T {
  const {fd,stat}=openCheckedRegularFile(root,real,limit);
  try{return use(fd,stat);}finally{fs.closeSync(fd);}
}

function decodeText(bytes:Buffer) {
  if(bytes.subarray(0,5).toString("ascii")==="%PDF-")throw Error("binary_file");
  const bom=bytes.length>=2 ? bytes.readUInt16BE() : 0;
  if(bom===0xfffe || bom===0xfeff){
    if(bytes.length%2)throw Error("binary_file");
    try {
      return new TextDecoder(bom===0xfffe?"utf-16le":"utf-16be",{fatal:true}).decode(bytes);
    } catch {throw Error("binary_file");}
  }
  if(bytes.includes(0))throw Error("binary_file");
  return bytes.toString("utf8");
}
const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const emptyEscapedStringBytes=Buffer.byteLength(JSON.stringify(JSON.stringify("")));
function escapedTextBytes(text:string){
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text)))-emptyEscapedStringBytes;
}

function fittingPrefix(text:string,maxChars:number,maxResponseBytes:number){
  // Keep a Unicode surrogate pair together at the truncation boundary.
  const prefix=(length:number)=>text.slice(0,length<text.length && /[\uD800-\uDBFF]/.test(text.charAt(length-1)) ? length-1 : length);
  let low=0, high=Math.min(maxChars,text.length);
  while(low<high){
    const middle=Math.ceil((low+high)/2);
    if(escapedTextBytes(prefix(middle))<=maxResponseBytes)low=middle;
    else high=middle-1;
  }
  return prefix(low);
}

export interface ReadOptions {relative_path:string;start_line?:number;end_line?:number;search_query?:string;context_lines?:number;with_line_numbers?:boolean;max_chars?:number}
export function readFile(root:string,o:ReadOptions){
  const real=checkedFile(root,o.relative_path);
  const bytes=withRegularFile(root,real,maxBytes,(fd,st)=>{
    if([real,o.relative_path].some(file=>binaryExtensions.has(path.extname(file).toLowerCase())))throw Error("binary_file");
    const buf=Buffer.alloc(st.size+1);
    let n=0;
    while(n<buf.length){const count=fs.readSync(fd,buf,n,buf.length-n,null);if(!count)break;n+=count;}
    if(n>st.size)throw Error("file_changed");
    return buf.subarray(0,n);
  });
  const lines=decodeText(bytes).split(/\r\n|\r|\n/);
  if(lines.at(-1)==="")lines.pop();
  const start=o.start_line??1, end=o.end_line??(start+299);
  if(end<start||end-start>=500)throw Error("invalid_range");
  const indices=new Set<number>(), q=o.search_query?.toLowerCase();
  let matches=0, nextMatch:number|undefined;
  if(q){
    const context=o.context_lines??5;
    for(let i=start;i<=lines.length;i++)if(lines[i-1].toLowerCase().includes(q)){
      if(matches===10){nextMatch=i;break;}
      matches++;
      for(let j=Math.max(start,i-context);j<=Math.min(lines.length,i+context);j++)indices.add(j);
    }
  }else for(let i=start;i<=Math.min(end,lines.length);i++)indices.add(i);

  const metadata={path:o.relative_path,size_bytes:bytes.length,sha256:hash(bytes),total_lines:lines.length,mode:q?"search":"range",
    match_count:q?matches:undefined};
  // Reserve the largest pagination fields and leave room for the transport envelope.
  let responseBytes=maxToolResponseBytes-1024-toolResponseBytes(toolResponse({...metadata,
    returned_range:[lines.length,lines.length],content:"",truncated:false,has_more:false,next_start_line:lines.length+1}));
  let content="",firstReturned=0,lastReturned=0,nextLine:number|undefined;
  const cap=o.max_chars??20000;
  for(const i of indices){
    const separator=!lastReturned ? "" : i>lastReturned+1 ? "\n---\n" : "\n";
    const line=separator+(o.with_line_numbers===false?"":"L"+i+": ")+lines[i-1];
    const remaining=cap-content.length;
    const cost=line.length<=remaining ? escapedTextBytes(line) : Infinity;
    if(cost>responseBytes){
      nextLine=i;
      if(!lastReturned){
        content=fittingPrefix(line,remaining,responseBytes);
        if(content)firstReturned=lastReturned=i;
        nextLine=i+1;
      }
      break;
    }
    content+=line;
    responseBytes-=cost;
    firstReturned ||= i;
    lastReturned=i;
  }
  const truncated=nextLine!==undefined || nextMatch!==undefined;
  const has_more=truncated || (!q && lastReturned>0 && lastReturned<lines.length);
  const next_start_line=truncated ? Math.min(nextLine??Infinity,nextMatch??Infinity) : has_more ? lastReturned+1 : null;
  return {...metadata,returned_range:lastReturned?[firstReturned,lastReturned]:null,content,truncated,has_more,next_start_line};
}

export interface ListOptions {
  subdir?:string;
  max_depth?:number;
  limit?:number;
  filter?:string;
  exclude?:string[];
}
const scanLimit=5000;
const skippedDirs=new Set(["node_modules","dist","build","out","target",".next","coverage","__pycache__","generated"]);
function permittedListPath(relative:string){
  permitted(relative);
  if(parts(relative).some(part=>part.toLowerCase()==="node_modules"))throw Error("blocked_sensitive_path");
}

export function listFiles(root:string,{subdir,max_depth=3,limit=100,filter,exclude=[]}:ListOptions) {
  const exclusions=exclude.map(item=>item.replaceAll("\\","/").toLowerCase());
  const excluded=(name:string,relative:string)=>{
    const leaf=name.toLowerCase(),full=relative.toLowerCase();
    return exclusions.some(item=>item.includes("/") ? full.startsWith(item) || full+"/"===item : leaf===item);
  };
  let start=root, prefix="";
  if(subdir!==undefined){
    permittedListPath(subdir);
    for(const part of parts(subdir)){
      const candidate=path.join(start,part);
      if(!fs.lstatSync(candidate).isDirectory())throw Error("invalid_path");
      start=checked(root,candidate);
      permittedListPath(relativeToRoot(root,start));
    }
    prefix=parts(subdir).join("/")+"/";
  }
  const entries:{path:string;type:"file"|"dir";size_bytes?:number}[]=[];
  const query=filter?.toLowerCase();
  let scanned=0, responseBytes=0, truncated=false;
  const queue=[{directory:start,relative:prefix,depth:1}];
  for(const {directory,relative,depth} of queue){
    if(truncated)break;
    if(depth>1){
      try{
        if(!fs.lstatSync(directory).isDirectory() || diskPathKey(checked(root,directory))!==diskPathKey(directory))continue;
        permittedListPath(relativeToRoot(root,directory));
      }catch{continue;}
    }
    const handle=fs.opendirSync(directory);
    try{
      for(let child=handle.readSync();child;child=handle.readSync()){
        if(scanned++>=scanLimit){truncated=true;break;}
        const name=relative+child.name;
        const candidate=path.join(directory,child.name);
        let stat:fs.Stats, real:string;
        try{
          // A literal backslash in a POSIX name cannot be addressed by the MCP path syntax.
          if(child.name.includes("\\"))continue;
          if(excluded(child.name,name) || (child.isDirectory() && skippedDirs.has(child.name.toLowerCase())))continue;
          permittedListPath(name);
          if(!child.isDirectory() && !child.isFile())continue;
          stat=fs.lstatSync(candidate);
          if(!stat.isDirectory() && !stat.isFile())continue;
          real=checked(root,candidate);
          permittedListPath(relativeToRoot(root,real));
          if(diskPathKey(candidate)!==diskPathKey(real))continue;
        }catch{continue;}
        if(!query || name.toLowerCase().includes(query)){
          const entry={path:name,type:stat.isDirectory() ? "dir" as const : "file" as const,
            ...(stat.isFile() ? {size_bytes:stat.size} : {})};
          const cost=Buffer.byteLength(JSON.stringify(JSON.stringify(entry)))+1;
          if(entries.length>=limit || responseBytes+cost>120*1024){truncated=true;break;}
          entries.push(entry);
          responseBytes+=cost;
        }
        if(stat.isDirectory() && depth<max_depth)queue.push({directory:real,relative:name+"/",depth:depth+1});
      }
    }finally{handle.closeSync();}
  }
  return {entries,truncated};
}

export function resolveLocalImages(root:string,files:readonly string[]){
  if(files.length>4)throw Error("too_many_images");
  const png=Buffer.from("89504e470d0a1a0a","hex");
  return files.map(relative=>{
    const absolutePath=checkedFile(root,relative);
    return withRegularFile(root,absolutePath,10*1024*1024,(fd,stat)=>{
      const extension=(name:string)=>path.extname(name).toLowerCase().replace(/^\.jpeg$/,".jpg");
      const ext=extension(relative);
      if(ext!==extension(absolutePath))throw Error("invalid_image");
      const head=Buffer.alloc(12);
      const bytes=head.subarray(0,fs.readSync(fd,head,0,head.length,0));
      const ascii=(start:number,end:number)=>bytes.subarray(start,end).toString("latin1");
      const valid = ext===".png" ? bytes.subarray(0,8).equals(png)
        : ext===".jpg" ? bytes.length>=3 && bytes[0]===0xff && bytes[1]===0xd8 && bytes[2]===0xff
        : ext===".gif" ? ["GIF87a","GIF89a"].includes(ascii(0,6))
        : ext===".webp" && ascii(0,4)==="RIFF" && ascii(8,12)==="WEBP";
      if(!valid)throw Error("invalid_image");
      return {absolutePath,relativePath:diskPathKey(relativeToRoot(root,absolutePath)).split(path.sep).join("/"),
        size:stat.size,mtimeMs:stat.mtimeMs};
    });
  });
}
interface WriteOptions {
  content?:string;
  edits?:readonly {old_text:string;new_text:string}[];
  overwrite?:boolean;
  expected_sha256?:string;
}
const maxWriteBytes=1024*1024;

function hashFile(fd:number){
  const digest=createHash("sha256");
  const buffer=Buffer.alloc(64*1024);
  for(let read=fs.readSync(fd,buffer);read;read=fs.readSync(fd,buffer))digest.update(buffer.subarray(0,read));
  return digest.digest("hex");
}

// Keep the destination check, read/modify and atomic commit synchronous. MCP requests
// in the bridge cannot interleave these steps, including writes through project aliases.
export function writeFile(root:string,filename:string,input:string|WriteOptions,legacyOverwrite=true){
  const {content,edits,overwrite=true,expected_sha256}=typeof input==="string"
    ? {content:input,overwrite:legacyOverwrite}
    : input;
  if((content===undefined)===(edits===undefined) || (edits && (!overwrite || !edits.length || edits.some(edit=>!edit.old_text)))){
    throw Error("invalid_write_input");
  }
  if(expected_sha256!==undefined && !/^[a-f0-9]{64}$/i.test(expected_sha256))throw Error("invalid_sha256");
  const names=parts(filename), leaf=names.pop()!;
  const written_path=".ai-handoff/"+[...names,leaf].join("/");
  permitted(written_path);
  const needsExisting=edits!==undefined || expected_sha256!==undefined;
  let data=content===undefined ? undefined : Buffer.from(content);
  if(data && data.length>maxWriteBytes)throw Error("file_too_large");
  let dir=root;
  for(const name of [".ai-handoff",...names]){
    dir=path.join(dir,name);
    if(!fs.lstatSync(dir,{throwIfNoEntry:false})){
      if(needsExisting)throw Error("not_found");
      try{fs.mkdirSync(dir);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
    }
    if(!fs.lstatSync(dir).isDirectory())throw Error("invalid_path");
    dir=checked(root,dir);
    permitted(relativeToRoot(root,dir));
  }
  let dest=path.join(dir,leaf);
  const existing=fs.lstatSync(dest,{throwIfNoEntry:false});
  if(existing){
    dest=checked(root,dest);
    permitted(relativeToRoot(root,dest));
    if(!overwrite)throw Error("already_exists");
    if(!existing.isFile())throw Error("not_regular_file");
  }else if(needsExisting)throw Error("not_found");

  if(needsExisting){
    const original=withRegularFile(root,dest,Infinity,fd=>{
      const bytes=edits ? fs.readFileSync(fd) : undefined;
      if(expected_sha256!==undefined && (bytes ? hash(bytes) : hashFile(fd))!==expected_sha256.toLowerCase()){
        throw Error("sha256_mismatch");
      }
      return bytes;
    });
    if(edits && original){
      let text:string;
      try{text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(original);}
      catch{throw Error("invalid_utf8");}
      for(const {old_text,new_text} of edits){
        const index=text.indexOf(old_text);
        if(index<0)throw Error("patch_not_found");
        if(text.indexOf(old_text,index+1)>=0)throw Error("patch_ambiguous");
        text=text.slice(0,index)+new_text+text.slice(index+old_text.length);
      }
      data=Buffer.from(text);
      if(data.length>maxWriteBytes)throw Error("file_too_large");
    }
  }
  if(!data)throw Error("invalid_write_input");

  const tmp=path.join(dir,randomUUID()+".tmp");
  const fd=fs.openSync(tmp,"wx");
  try{
    try{
      fs.writeFileSync(fd,data);
      // On Windows, closing while the temporary name still exists can leave
      // the hard-linked destination unreplaceable (EPERM on the next rename).
      if(!overwrite){
        fs.linkSync(tmp,dest);
        fs.unlinkSync(tmp);
      }
    }finally{fs.closeSync(fd);}
    if(overwrite)fs.renameSync(tmp,dest);
  }catch(error){
    if(fs.existsSync(tmp))fs.unlinkSync(tmp);
    throw error;
  }
  return {written_path,size_bytes:data.length,sha256:hash(data)};
}
// Only attachment markers may infer a missing project prefix. Explicit reads stay exact.
export function resolveAttachmentPath(root:string,relative:string){
  const regular=(name:string)=>{
    const real=checkedFile(root,name);
    if(!fs.lstatSync(real).isFile())throw Error("not_regular_file");
    return relativeToRoot(root,real).split(path.sep).join("/");
  };
  try{return regular(relative);}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
    let found:string|undefined;
    for(const child of fs.readdirSync(root,{withFileTypes:true})){
      if(!child.isDirectory() || skippedDirs.has(child.name.toLowerCase()) || child.name.includes("\\"))continue;
      let candidate:string;
      try{
        permittedListPath(child.name);
        const directory=path.join(root,child.name);
        if(diskPathKey(checked(root,directory))!==diskPathKey(directory))continue;
        candidate=regular(child.name+"/"+relative);
        if(diskPathKey(parts(candidate)[0])!==diskPathKey(child.name))continue;
      }catch{continue;}
      if(found)throw error;
      found=candidate;
    }
    if(!found)throw error;
    return found;
  }
}

export function attachments(root:string,text:string){
  const result:Record<string,unknown>[]=[],seen=new Set<string>();
  let available=18000,n=0;
  for(const match of text.matchAll(/^\[\[ATTACH_FILE:\s*([^\r\n\]]+?)\]\]\s*$/gm)){
    if(++n>10)break;
    const [,file,a,b]=/^(.*?)(?::(\d+)-(\d+))?$/.exec(match[1].trim())!;
    const start=Number(a??1),end=Number(b??150);
    let resolved=file;
    try{
      if(result.filter(x=>"content" in x).length>=3 || end-start>=200 || available<=0)throw Error("budget_exceeded");
      if(start<1||end<start)throw Error("invalid_range");
      resolved=resolveAttachmentPath(root,file);
      const key=JSON.stringify([diskPathKey(resolved),start,end]);
      if(seen.has(key))continue;
      seen.add(key);
      const chunk=readFile(root,{relative_path:resolved,start_line:start,end_line:end,max_chars:available+1});
      if(chunk.truncated || chunk.content.length>available)throw Error("budget_exceeded");
      result.push({path:resolved,start_line:start,end_line:end,content:chunk.content});available-=chunk.content.length;
    }catch(e){result.push({path:resolved,skipped_reason:fileError(e)});}
  }
  return result;
}
export function fileError(e:unknown){
  if(e instanceof Error && /^[a-z][a-z0-9_]*$/.test(e.message))return e.message;
  const code=(e as NodeJS.ErrnoException)?.code;
  return code==="ENOENT"?"not_found":code==="EEXIST"?"already_exists":"file_unavailable";
}

