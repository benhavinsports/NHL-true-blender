#!/usr/bin/env node
"use strict";
const fs=require("node:fs"), path=require("node:path");
const {validateBatch}=require("../site/publication-integrity.js");

function assemble(dir, access=fs, now=Date.now()) {
  const files=access.existsSync(dir) ? access.readdirSync(dir).filter(x=>x.endsWith(".json")).sort() : [];
  const receipts=files.map(name=>{
    const r=JSON.parse(access.readFileSync(path.join(dir,name),"utf8"));
    if (name!==r.run_id+".json") throw Error("Receipt filename differs from run ID: "+name);
    return r;
  });
  return validateBatch(receipts,now).all;
}
function build(dir, output, access=fs, now=Date.now()) {
  const receipts=assemble(dir,access,now);
  access.mkdirSync(path.dirname(output),{recursive:true});
  // Never rewrite archived data or overwrite a previous build on rejection.
  const temp=output+".tmp-"+process.pid;
  access.writeFileSync(temp,JSON.stringify(receipts,null,2)+"\n",{flag:"wx"});
  access.renameSync(temp,output);
  return receipts.length;
}
function seal(result, meta, now=Date.now()) {
  const next={schema:"nhl-blender-card-v1",engine:meta.engine,slate_date:result.slate_date,
    stage:String(result.stage).toUpperCase(),run_id:meta.run_id,source_repository:meta.source_repository,
    source_commit:meta.source_commit,issued_at:meta.issued_at,revision:meta.revision??0,
    result,selection:structuredClone(result.core)};
  for (const k of ["replaces_run_id","replacement_audit"])
    if(Object.hasOwn(meta,k))next[k]=meta[k];
  const invalid=require("../site/publication-integrity.js").validate(next,now);
  if(invalid)throw Error(invalid);
  return next;
}
if (require.main===module) {
  try {
    const [a,b,c]=process.argv.slice(2);
    if(a==="seal"&&b&&c) {
      const receipt=seal(JSON.parse(fs.readFileSync(b,"utf8")),JSON.parse(fs.readFileSync(c,"utf8")));
      process.stdout.write(JSON.stringify(receipt,null,2)+"\n");
    } else if(a&&b&&!c) {
      const count=build(a,b);
      process.stdout.write("Validated and staged "+count+" publication receipts.\n");
    } else throw Error("Usage: build.cjs RECEIPT_DIR OUTPUT_JSON | build.cjs seal RUNNER_JSON METADATA_JSON");
  } catch(error){console.error(error.message);process.exitCode=1;}
}
module.exports={assemble,build,seal};
