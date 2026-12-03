"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const {validateBatch}=require("../site/publication-integrity.js");
const {build,seal}=require("./build.cjs");
const now=Date.parse("2026-12-03T20:00:00Z");
const at=t=>"2026-12-03T"+t+":00Z";
function fixture(id="u-projected",stage="PROJECTED"){
  const games=["10","11","12"].map((game_id,i)=>({game_id,start_utc:at(i===2?"23:30":"21:30"),confirmed:stage==="CONFIRMED"}));
  const core=["100","101","102"].map((player_id,i)=>({player_id,player:"Skater "+i,team:"AAA",game_id:games[i].game_id,confirmed:stage==="CONFIRMED"}));
  const result={certified:true,slate_date:"2026-12-03",stage:stage.toLowerCase(),as_of:at("19:20"),games,core,
    gate_trace:Object.fromEntries(Array.from({length:11},(_,i)=>["G"+i,{responsibility:"Attested gate "+i,records:[{checked:true}]}]))};
  result.gate_trace.G9.records=[{supported:core.map(p=>[p.game_id,p.player_id]),resolved:true}];
  result.gate_trace.G10.records=[{player_ids:core.map(p=>p.player_id),assembled:true}];
  return seal(result,{engine:"unrestricted-g0-g10",run_id:id,source_repository:"benhavinsports/Goals",source_commit:"a".repeat(40),issued_at:at("19:25")},now);
}
test("build displays exact output, preserves projected and confirmed separately",()=>{
  const projected=fixture(), confirmed=fixture("u-confirmed","CONFIRMED");
  assert.equal(validateBatch([projected,confirmed],now).latest.length,2);
});
test("rejects legacy prefix, mismatched player/order/team, unconfirmed, missing gates",()=>{
  for(const mutate of [
    r=>{r.engine="unrestricted-v3";},
    r=>{r.selection[0].player_id="999";},
    r=>{r.selection[0].team="BBB";},
    r=>{r.selection.reverse();},
    r=>{r.result.certified=false;},
    r=>{delete r.result.gate_trace.G8;},
    r=>{r.result.gate_trace.G9.records[0].supported[0][1]="other";},
    r=>{r.stage="CONFIRMED";r.result.stage="confirmed";},
    r=>{r.selection[0].player="Different";},
    r=>{r.source_commit="not-a-sha";},
    r=>{r.result.run_id="native-id";},
    r=>{r.result.engine="unrestricted-v3";},
  ]) {
    const r=fixture();mutate(r);
    assert.throws(()=>validateBatch([r],now));
  }
});
test("original requires independent trace, official slots and overlay",()=>{
  const x=fixture("original-run");
  x.engine="original-g0-g18";x.source_repository="benhavinsports/NHL-true-blender";
  x.result.gate_trace=Array.from({length:11},(_,i)=>"G"+i).concat("G10.5",Array.from({length:8},(_,i)=>"G"+(i+11))).map(gate=>({gate}));
  x.result.overlay_complete=true;
  x.result.core.forEach((leg,i)=>{leg.path=["PRIMARY","TRANSFER","WHO"][i];});
  x.selection=structuredClone(x.result.core);
  assert.equal(validateBatch([x],now).all.length,1);
  x.result.overlay_complete=false;
  assert.throws(()=>validateBatch([x],now),/overlay/);
});
test("rejects initial publication after puck even when payload timestamp is pregame",()=>{
  const r=fixture();r.issued_at=at("21:30");
  assert.throws(()=>validateBatch([r],Date.parse(at("23:40"))),/pre-puck/);
});
test("only sourced, linked, pre-puck revisions can change their game",()=>{
  const first=fixture(), rev=fixture("u-revised");
  rev.replaces_run_id=first.run_id;rev.revision=1;rev.result.as_of=at("19:30");rev.issued_at=at("19:35");
  rev.result.core[0].player_id="200";rev.selection=structuredClone(rev.result.core);
  rev.result.gate_trace.G9.records[0].supported[0][1]="200";rev.result.gate_trace.G10.records[0].player_ids[0]="200";
  rev.replacement_audit={changed_game_ids:["10"],reason:"New line status",outgoing_comparison:"Prior role no longer applies",affected_gates:["G5"],source_urls:["https://www.nhl.com/"],observed_at:at("19:28")};
  assert.equal(validateBatch([rev,first],now).latest[0].run_id,"u-revised");
  assert.throws(()=>validateBatch([rev],now),/pre-puck/);
  const moved=structuredClone(rev);moved.result.games[0].start_utc=at("22:00");
  assert.throws(()=>validateBatch([moved,first],now),/cutoff/);
  const tooLate=structuredClone(rev);tooLate.issued_at=at("21:31");
  assert.throws(()=>validateBatch([tooLate,first],Date.parse(at("23:40"))),/post-puck/);
  const noComparison=structuredClone(rev);delete noComparison.replacement_audit.outgoing_comparison;
  assert.throws(()=>validateBatch([noComparison,first],now),/replacement/);
});
test("actual artifact builder leaves archives untouched; corrupt edition cannot replace prior artifact",()=>{
  const good=fixture();const files=new Map([["publication/receipts/"+good.run_id+".json",JSON.stringify(good)],["site/data/unrestricted-core.json","frozen"]]);
  const fs={existsSync:()=>true,readdirSync:()=>[good.run_id+".json"],readFileSync:p=>files.get(p),mkdirSync:()=>{},writeFileSync:(p,v)=>files.set(p,v),renameSync:(a,b)=>{files.set(b,files.get(a));files.delete(a);}};
  const out="site/data/verified-publications.json";
  assert.equal(build("publication/receipts",out,fs,now),1);
  const prior=files.get(out);
  assert.equal(files.get("site/data/unrestricted-core.json"),"frozen");
  good.selection[0].player_id="wrong";
  files.set("publication/receipts/"+good.run_id+".json",JSON.stringify(good));
  assert.throws(()=>build("publication/receipts",out,fs,now));
  assert.equal(files.get(out),prior);
});
test("actual site read path archives the legacy card without promoting it",()=>{
  const vm=require("node:vm"), fs=require("node:fs"), path=require("node:path");
  const guard=require("../site/publication-integrity.js");
  const browser=vm.createContext({BlenderPublication:guard, console});
  const code=fs.readFileSync(path.join(__dirname,"../site/app.js"),"utf8");
  vm.runInContext(code.slice(0,code.indexOf("async function boot()")),browser);
  // The browser's real Date clock is bypassed for deterministic input validation.
  browser.BlenderPublication={...guard,validateBatch:x=>guard.validateBatch(x,now)};
  const old={engine:"unrestricted-v3",date:"2026-12-03",stage:"PROJECTED",cardId:"archived",verified:true,core:[{player:"Historic Skater"}]};
  const only=browser.publishedFeed([],old,[],"2026-12-03");
  assert.equal(only.latest,null);
  assert.equal(only.archive[0].verified,false);
  const projected=fixture(), confirmed=fixture("u-confirmed","CONFIRMED");
  const both=browser.publishedFeed([projected,confirmed],old,[],"2026-12-03");
  assert.equal(both.latest.card.cardId,"u-confirmed");
  assert.equal(both.archive.length,3);
  const original=fixture("original");
  original.engine="original-g0-g18";original.source_repository="benhavinsports/NHL-true-blender";
  original.result.gate_trace=Array.from({length:11},(_,i)=>"G"+i).concat("G10.5",Array.from({length:8},(_,i)=>"G"+(i+11))).map(gate=>({gate}));
  original.result.overlay_complete=true;
  original.result.core.forEach((leg,i)=>{leg.path=["PRIMARY","TRANSFER","WHO"][i];});
  original.selection=structuredClone(original.result.core);
  const sameDate=browser.publishedFeed([projected,confirmed,original],old,[],"2026-12-03");
  assert.equal(sameDate.archive.length,4);
  assert.deepEqual(Array.from(sameDate.archive.filter(x=>x.receiptVerified).map(x=>x.cardId)).sort(),["original","u-confirmed","u-projected"]);
  assert.equal(both.archive.find(x=>x.selectionKey===projected.run_id).current_legs[0].player,"Skater 0");
});

test("G9 collective selections, not the supported pool, are displayed in Core order",()=>{
  const r=fixture();
  const summary=r.result.gate_trace.G9.records[0];
  summary.selected=structuredClone(summary.supported);
  summary.supported.push(["10","999"]);
  r.result.gate_trace.G9.records.push({better_supported:["10","100"],challenger:["10","999"]});
  assert.equal(validateBatch([r],now).all.length,1);
  for (const change of [
    x=>x.result.gate_trace.G9.records[0].selected.reverse(),
    x=>{x.result.gate_trace.G9.records[0].selected=null;},
    x=>{x.result.gate_trace.G9.records[0].selected[0]=["10","999"];},
    x=>{x.result.gate_trace.G10.records[0].player_ids.reverse();},
    x=>x.result.gate_trace.G9.records.push({resolved:true,supported:[]}),
  ]) {
    const altered=structuredClone(r);
    change(altered);
    assert.throws(()=>validateBatch([altered],now),/G9\/G10/);
  }
});
