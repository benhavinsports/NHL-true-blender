/* Shared card/runner receipt validation used by build and browser. */
(function(root) {
  "use strict";
  const UNRESTRICTED = Array.from({length: 11}, (_,i)=>"G"+i);
  const ORIGINAL = Array.from({length: 11}, (_,i)=>"G"+i).concat("G10.5",
    Array.from({length: 8}, (_,i)=>"G"+(i+11)));
  const engines = {
    "unrestricted-g0-g10": {repo:"benhavinsports/Goals", gates:UNRESTRICTED, min:3, max:4},
    "original-g0-g18": {repo:"benhavinsports/NHL-true-blender", gates:ORIGINAL, min:2, max:3}
  };
  const time = value => typeof value==="string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  const date = value => typeof value==="string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value;
  const id = value => typeof value==="string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
  const sha = value => typeof value==="string" && /^[a-f0-9]{40}$/.test(value);
  const ident = x => String(x?.player_id ?? x?.playerId ?? "");
  const game = x => String(x?.game_id ?? x?.gameId ?? "");
  const player = x => x?.player ?? x?.name;
  const team = x => x?.team;
  const path = x => x?.path ?? null;
  const legKey = x => JSON.stringify([game(x),ident(x),player(x),team(x),path(x)]);
  const canonical = x => Array.isArray(x) ? x.map(canonical) :
    x!==null&&typeof x==="object" ? Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)])) : x;
  const equal = (a,b) => JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
  const gameStart = x => x?.start_utc ?? x?.startUTC;
  const sameGates = (rows, gates) => Array.isArray(rows)
    ? rows.length===gates.length && rows.every((row,i)=>row?.gate===gates[i])
    : rows && typeof rows==="object" && Object.keys(rows).join("|")===gates.join("|") &&
      gates.every(g=>rows[g] && Array.isArray(rows[g].records) && rows[g].records.length>0);
  function validate(envelope, now=Date.now()) {
    if (!envelope || envelope.schema!=="nhl-blender-card-v1" || !Object.hasOwn(engines,envelope.engine))
      return "unsupported receipt schema or engine";
    const {engine, slate_date, stage, run_id, source_repository, source_commit, result, selection, issued_at} = envelope;
    const spec=engines[engine], start=time(result?.as_of), issued=time(issued_at);
    if (source_repository!==spec.repo || !sha(source_commit) || !id(run_id)) return "unbound source or run identity";
    if (!date(slate_date) || !["PROJECTED","CONFIRMED"].includes(stage) ||
        result?.slate_date!==slate_date || String(result?.stage).toUpperCase()!==stage) return "slate/stage mismatch";
    if (result?.certified!==true || !sameGates(result.gate_trace,spec.gates)) return "uncertified or incomplete gate trace";
    if ((result.run_id!==undefined && result.run_id!==run_id) || (result.engine!==undefined && result.engine!==engine)) return "runner identity mismatch";
    if (!Number.isFinite(start) || !Number.isFinite(issued) || start>issued || issued>now) return "invalid run or issuance time";
    if (!Array.isArray(result.core) || !Array.isArray(selection) ||
        result.core.length!==selection.length || selection.length<spec.min || selection.length>spec.max ||
        !equal(selection,result.core)) return "display picks do not match runner Core";
    if (!Array.isArray(result.games) || !result.games.length) return "missing schedule";
    const schedule=new Map();
    for (const g of result.games) {
      const t=time(gameStart(g));
      if (!id(game(g)) || schedule.has(game(g)) || !Number.isFinite(t)) return "invalid game schedule";
      schedule.set(game(g),g);
    }
    const knownNames=new Set(), knownPlayers=new Set();
    for (const leg of result.core) {
      const gid=game(leg), pid=ident(leg), g=schedule.get(gid);
      if (!g || !id(pid) || knownPlayers.has(pid) || typeof player(leg)!=="string" || !player(leg).trim() ||
          typeof team(leg)!=="string" || !team(leg).trim() || knownNames.has(legKey(leg))) 
        return "invalid or duplicate player/game identity";
      if (stage==="CONFIRMED" && (g.confirmed!==true || leg.confirmed!==true)) return "unconfirmed inputs cannot publish as confirmed";
      knownPlayers.add(pid); knownNames.add(legKey(leg));
    }
    if (engine==="unrestricted-g0-g10") {
      // A collective resolution may be followed by evidence/comparison rows.
      const summaries=(result.gate_trace.G9?.records||[]).filter(r=>r && Object.hasOwn(r,"resolved"));
      const g9=summaries.length===1?summaries[0]:null;
      const selected=g9&&Object.hasOwn(g9,"selected")?g9.selected:g9?.supported;
      const g10=(result.gate_trace.G10?.records||[]).at(-1);
      if (g9?.resolved!==true || g10?.assembled!==true ||
          !Array.isArray(g9.supported) || !Array.isArray(selected) ||
          selected.some(key=>!g9.supported.some(candidate=>equal(key,candidate))) ||
          JSON.stringify(selected)!==JSON.stringify(result.core.map(p=>[game(p),ident(p)])) ||
          JSON.stringify(g10.player_ids)!==JSON.stringify(result.core.map(ident)))
        return "G9/G10 decision differs from the Core";
    }
    if (engine==="original-g0-g18") {
      const paths=selection.map(path);
      if (new Set(selection.map(game)).size!==selection.length ||
          !paths.every(p=>["PRIMARY","TRANSFER","WHO"].includes(p)) || new Set(paths).size!==paths.length ||
          selection.length!==(schedule.size===2?2:3) ||
          result.overlay_complete!==true) return "invalid Original Core or missing overlay";
    }
    return null;
  }
  function validateBatch(receipts, now=Date.now()) {
    if (!Array.isArray(receipts)) throw Error("Live receipt manifest must be an array.");
    const sorted=[...receipts], runs=new Map(), latest=new Map();
    for (const receipt of sorted) {
      const problem=validate(receipt,now);
      if (problem) throw Error("Rejected live receipt: "+problem+".");
    }
    sorted.sort((a,b)=>time(a.issued_at)-time(b.issued_at)||((a.revision??0)-(b.revision??0))||a.run_id.localeCompare(b.run_id));
    for (const r of sorted) {
      if (runs.has(r.run_id)) throw Error("Duplicate run ID.");
      const key=[r.engine,r.slate_date,r.stage].join("|"), previous=latest.get(key), byGame=new Map(r.result.games.map(x=>[game(x),time(gameStart(x))]));
      const issued=time(r.issued_at), asOf=time(r.result.as_of);
      if (asOf>=Math.min(...byGame.values()) && !previous) throw Error("Initial run uses inputs at or after first puck drop.");
      if (!previous) {
        if (r.replaces_run_id || ![0,undefined].includes(r.revision) || issued>=Math.min(...byGame.values())) throw Error("Initial issue is not pre-puck.");
      } else {
        if (r.replaces_run_id!==previous.run_id || r.revision!==(previous.revision??0)+1) throw Error("Revision must name its preceding issued card.");
        const prevGames=new Map(previous.result.games.map(x=>[game(x),time(gameStart(x))]));
        if (byGame.size!==prevGames.size || [...byGame].some(([gid,start])=>prevGames.get(gid)!==start))
          throw Error("Revision cannot move a recorded game cutoff.");
        const changed=[...new Set([...previous.selection,...r.selection].map(game))].filter(gid=>
          JSON.stringify(previous.selection.filter(x=>game(x)===gid).map(legKey))!==
          JSON.stringify(r.selection.filter(x=>game(x)===gid).map(legKey)));
        const audit=r.replacement_audit, auditTime=time(audit?.observed_at);
        const gates=engines[r.engine].gates;
        if (!Array.isArray(audit?.changed_game_ids) || new Set(audit.changed_game_ids.map(String)).size!==changed.length ||
            !changed.length || changed.some(gid=>!audit.changed_game_ids.map(String).includes(gid) ||
                   Math.max(asOf,issued)>=byGame.get(gid)) ||
            typeof audit?.reason!=="string" || !audit.reason.trim() || typeof audit?.outgoing_comparison!=="string" ||
            !audit.outgoing_comparison.trim() || !Array.isArray(audit?.affected_gates) || !audit.affected_gates.length ||
            audit.affected_gates.some(g=>!gates.includes(g)) || !Array.isArray(audit?.source_urls) ||
            !audit.source_urls.some(u=>typeof u==="string"&&/^https:\/\//i.test(u)) ||
            !Number.isFinite(auditTime) || auditTime<=time(previous.result.as_of) || auditTime>asOf)
          throw Error("Unauthorized or post-puck replacement.");
        if (!equal(previous.selection.filter(x=>issued>=prevGames.get(game(x))),r.selection.filter(x=>issued>=byGame.get(game(x)))))
          throw Error("Revision changed a frozen leg or its evidence.");
        const orderBefore=previous.selection.filter(x=>!changed.includes(game(x))).map(legKey);
        const orderAfter=r.selection.filter(x=>!changed.includes(game(x))).map(legKey);
        if (JSON.stringify(orderBefore)!==JSON.stringify(orderAfter)) throw Error("Revision reordered unchanged legs.");
      }
      runs.set(r.run_id,r); latest.set(key,r);
    }
    return {all:sorted,latest:[...latest.values()]};
  }
  function liveEntry(r) {
    const unrestricted=r.engine==="unrestricted-g0-g10";
    const cutoff=new Map(r.result.games.map(g=>[game(g),gameStart(g)]));
    const legs=r.result.core.map(p=>{
      const primary=Array.isArray(p.routes)?p.routes.find(x=>x?.action&&x?.target):null;
      const explained=primary?[primary.action, primary.target, primary.creation].filter(Boolean).map(s=>String(s).replaceAll("_"," ")).join(" · "):null;
      return {...p,player:player(p),playerId:ident(p),gameId:game(p),startUTC:cutoff.get(game(p)),
        matchup:p.matchup??(p.opponent?p.team+" vs "+p.opponent:null),path:unrestricted?"UNRESTRICTED":p.path,
        directRoute:p.directRoute??explained??"Inspect the source receipt for the finishing route.",unrestricted};
    });
    return {date:r.slate_date,cardId:r.run_id,selectionKey:r.run_id,stage:r.stage,current_legs:legs,
      receiptVerified:true,verified:true,unrestricted,recordType:"verified",engine:r.engine,
      hasGateEvidence:false,grade:null,revision:r.revision??0,survivors:[],publishedAt:r.issued_at,
      provenance:"Source receipt "+r.run_id+" · "+r.source_commit.slice(0,8), sourceLink:"https://github.com/"+r.source_repository+"/commit/"+r.source_commit,
      receiptLink:"https://github.com/benhavinsports/NHL-true-blender/blob/main/publication/receipts/"+encodeURIComponent(r.run_id)+".json"};
  }
  const api={validate,validateBatch,liveEntry};
  if (typeof module==="object" && module.exports) module.exports=api;
  else root.BlenderPublication=api;
})(typeof globalThis==="object" ? globalThis : this);
