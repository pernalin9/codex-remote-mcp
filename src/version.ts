import {readFileSync} from "node:fs";

export const LOCAL_VERSION:string = JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8")).version;
export const LOCAL_SCHEMA_VERSION = 3;
