// Reopen fresh Node processes against isolated copies of the same mixed file database.
// Requires _work/read-baseline populated as described in read-performance.mjs.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFileSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
const current=pathToFileURL(path.resolve('packages')+path.sep).href;
const baseline=pathToFileURL(path.resolve('_work/read-baseline/packages')+path.sep).href;
registerHooks({resolve(specifier,context,next){
  const root=context.parentURL?.startsWith(baseline)?baseline:current;
  if(specifier==='@whiteboard/protocol') return {url:root+'protocol/src/index.ts',shortCircuit:true};
  if((context.parentURL?.startsWith(current)||context.parentURL?.startsWith(baseline))&&specifier.startsWith('.')&&specifier.endsWith('.js'))
    return {url:new URL(specifier.slice(0,-3)+'.ts',context.parentURL).href,shortCircuit:true};
  return next(specifier,context);
},load(url,context,next){
  if(!(url.startsWith(current)||url.startsWith(baseline))||!url.endsWith('.ts')) return next(url,context);
  return {format:'module',source:stripTypeScriptTypes(readFileSync(fileURLToPath(url),'utf8'),{mode:'transform',sourceUrl:url}),shortCircuit:true};
}});
const now=1800000000000, caller={participantKey:'codex:bench',client:'codex',roleId:'backend'}, n=10000;
const stats=values=>{const s=[...values].sort((a,b)=>a-b);return {p50:s[Math.ceil(s.length*.5)-1],p95:s[Math.ceil(s.length*.95)-1],max:s.at(-1)};};
if(process.argv[2]==='--child') {
  const [, , ,version,dbPath,runId,sampleArg]=process.argv;
  const {BoardEngine}=await import((version==='old'?baseline:current)+'engine/src/engine.ts');
  const engine=new BoardEngine({dbPath,now:()=>now});const store=engine.store;
  let fullScans=0;const list=store.listPosts.bind(store);store.listPosts=id=>{fullScans++;return list(id)};
  let hash=createHash('sha256'); const timings=[],locks=[],hits=[],fallbacks=[]; let hitCount=0;
  for(let i=-1;i<Number(sampleArg);i++) {
    const seq=n-1-(Math.max(i,0)%200);
    store.updateMember(runId,'backend',{lastPulledSeq:1,pointPulledSeqs:[]});
    const rev=store.getLatestChangeRevision(),prior=fullScans,original=store.withWriteTransaction.bind(store);let lock=0;
    store.withWriteTransaction=fn=>{const t=performance.now();try{return original(fn)}finally{lock+=performance.now()-t}};
    const start=performance.now(),response=engine.read({runId,seqs:[seq]},caller),elapsed=performance.now()-start;
    store.withWriteTransaction=original;
    const changes=engine.getChangesSince(rev).map(({delta:{revision,globalRevision,...rest}})=>rest);
    hash.update(JSON.stringify([response,store.getMember(runId,'backend'),changes]));
    if(i===-1) var coldConnectionMs=elapsed;
    else {timings.push(elapsed);locks.push(lock);if(fullScans===prior){hitCount++;hits.push(elapsed)}else fallbacks.push(elapsed);}
  }
  engine.close();console.log(JSON.stringify({hash:hash.digest('hex'),coldConnectionMs,timings,locks,hitCount,hits,fallbacks}));
} else {
  const {BoardEngine}=await import(baseline+'engine/src/engine.ts');
  const root=path.resolve('_work/read-cold');mkdirSync(root,{recursive:true});const dir=mkdtempSync(path.join(root,'run-'));
  try {
    const seed=path.join(dir,'seed.sqlite'),old=path.join(dir,'old.sqlite'),fresh=path.join(dir,'new.sqlite');
    const engine=new BoardEngine({dbPath:seed,now:()=>now});
    const {run:{runId}}=engine.startRun({presetId:'swarm-auto',title:'Complex fixture',requirement:'Benchmark',bindCallerAs:'backend'},caller);
    const store=engine.store,spec=store.getPost(runId,1),template={...spec,authorRole:'tech-lead',authorKey:'fixture',mentions:['@backend'],explicitMentions:true,kind:'note',body:'a'.repeat(1024),callId:null};
    for(let start=2;start<=n;start+=100) store.withWriteTransaction(()=>{
      for(let seq=start;seq<=n&&seq<start+100;seq++) {
        const extra=seq===11?{kind:'decision',decision:{decisionId:'decision:'+runId+':11',question:'Continue?',whyAsking:'Scope',options:[{id:'ok',label:'Continue'}]}}:
          seq%100===0?{kind:'status',authorRole:'frontend',statusTag:'done'}:seq%100===91?{replyToSeq:2}:(seq===2||seq%10===0)?{replyToSeq:1}:{};
        store.insertPost({...template,...extra,seq,rootSeq:seq,globalRevision:store.nextGlobalRevision()});
      }
    });
    store.updateRun(runId,{nextSeq:n+1,status:'waiting_decision'});engine.close();copyFileSync(seed,old);copyFileSync(seed,fresh);
    const samples=Number(process.argv[2]??200), rounds=[];
    for(let round=0;round<3;round++) {
      const pair={};
      for(const version of round%2?['new','old']:['old','new']) {
        const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--child',version,version==='old'?old:fresh,runId,String(samples)],{cwd:process.cwd(),encoding:'utf8',maxBuffer:5_000_000});
        if(child.status!==0) throw new Error(child.stderr||`child exit ${child.status}`);
        pair[version]=JSON.parse(child.stdout);
      }
      assert.equal(pair.old.hash,pair.new.hash,'response, member or normalized event mismatch');
      rounds.push({equivalent:true,old:{coldConnectionMs:pair.old.coldConnectionMs,ms:stats(pair.old.timings),lockMs:stats(pair.old.locks)},new:{coldConnectionMs:pair.new.coldConnectionMs,ms:stats(pair.new.timings),lockMs:stats(pair.new.locks),fastPathHits:pair.new.hitCount,hitMs:stats(pair.new.hits),fallbackMs:pair.new.fallbacks.length?stats(pair.new.fallbacks):null},requests:samples});
      console.log(JSON.stringify(rounds.at(-1)));
    }
    const result={baselineCommit:'4ec83175b983458226087774865b1b3f1787c28c',node:process.version,sqlite:process.versions.sqlite,n,rounds,
      conditions:'Each version runs in a fresh separate Node process per round. Cold connection timing excludes startup and open. OS file cache was not flushed; concurrent development load may affect timing. Roughly one in ten targets is a one-hop reply, plus 1% nested replies requiring fallback; 100 status posts and an older unresolved decision.'};
    writeFileSync('scripts/read-cold-process-results.json',JSON.stringify(result,null,2));
  } finally {
    const actual=realpathSync(dir);
    if (path.dirname(actual)!==path.join(realpathSync(process.cwd()),'_work','read-cold') || !path.basename(actual).startsWith('run-'))
      throw new Error('Unexpected benchmark directory');
    rmSync(actual,{recursive:true,force:true});
  }
}
