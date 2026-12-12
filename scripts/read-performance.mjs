// From the repository root in PowerShell (write the archive directly; do not pipe binary data):
// New-Item -ItemType Directory -Force _work/read-baseline | Out-Null
// git archive --format=tar -o _work/read-baseline.tar 4ec83175b983458226087774865b1b3f1787c28c packages/engine/src packages/protocol/src
// tar -xf _work/read-baseline.tar -C _work/read-baseline
// Remove-Item -LiteralPath _work/read-baseline.tar
// node scripts/read-performance.mjs 200
// node scripts/read-performance.mjs 200 --single-mixed  # one post-migration round, separate result
// File-backed SQLite only; never opens a user's board. Pass samples per round as argv[2].
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
const current = pathToFileURL(path.resolve('packages') + path.sep).href;
const baseline = pathToFileURL(path.resolve('_work/read-baseline/packages') + path.sep).href;
registerHooks({
  resolve(specifier, context, next) {
    const root = context.parentURL?.startsWith(baseline) ? baseline : current;
    if (specifier === '@whiteboard/protocol') return {url: root+'protocol/src/index.ts', shortCircuit:true};
    if ((context.parentURL?.startsWith(current) || context.parentURL?.startsWith(baseline)) && specifier.startsWith('.') && specifier.endsWith('.js'))
      return {url:new URL(specifier.slice(0,-3)+'.ts',context.parentURL).href, shortCircuit:true};
    return next(specifier,context);
  },
  load(url,context,next) {
    if (!(url.startsWith(current)||url.startsWith(baseline)) || !url.endsWith('.ts')) return next(url,context);
    return {format:'module',source:stripTypeScriptTypes(readFileSync(fileURLToPath(url),'utf8'),{mode:'transform',sourceUrl:url}),shortCircuit:true};
  }
});
const old = await import(baseline+'engine/src/engine.ts');
const fresh = await import(current+'engine/src/engine.ts');
const count = Number(process.argv[2] ?? 200);
const singleMixed = process.argv.includes('--single-mixed');
const roundCount = singleMixed ? 1 : 3;
const resultPath = singleMixed ? 'scripts/read-after-migration-results.json' : 'scripts/read-performance-results.json';
const now=1800000000000;
const caller={participantKey:'codex:bench',client:'codex',roleId:'backend'};
const root=path.resolve('_work/read-benchmark'); mkdirSync(root,{recursive:true}); const dir=mkdtempSync(path.join(root,'run-'));
const stats = values => { const s=[...values].sort((a,b)=>a-b); return {p50:s[Math.ceil(.5*s.length)-1],p95:s[Math.ceil(.95*s.length)-1],max:s.at(-1)}; };
function make(n,mixed,dbPath) {
  const engine=new old.BoardEngine({dbPath,now:()=>now});
  const {run:{runId}}=engine.startRun({presetId:'swarm-auto',title:'Synthetic',requirement:'Benchmark',bindCallerAs:'backend'},caller);
  const s=engine.store, spec=s.getPost(runId,1);
  const template={...spec,authorRole:'tech-lead',authorKey:'fixture',mentions:['@backend'],explicitMentions:true,kind:'note',summary:'Progress',body:'a'.repeat(1024),callId:null};
  for(let start=2;start<=n;start+=100) s.withWriteTransaction(()=>{
    for(let seq=start;seq<=n&&seq<start+100;seq++){
      const extra=!mixed?{}:seq===11?{kind:'decision',decision:{decisionId:'decision:'+runId+':11',question:'Continue?',whyAsking:'Scope',options:[{id:'ok',label:'Continue'}]}}:seq%100===0?{kind:'status',authorRole:'frontend',statusTag:'done'}:{};
      s.insertPost({...template,...extra,seq,rootSeq:seq,globalRevision:s.nextGlobalRevision()});
    }
  });
  s.updateRun(runId,{nextSeq:n+1,...(mixed?{status:'waiting_decision'}:{})});
  engine.close(); return runId;
}
function events(engine,rev){return engine.getChangesSince(rev).map(({delta:{revision,globalRevision,...rest}})=>rest);}
const results={baselineCommit:'4ec83175b983458226087774865b1b3f1787c28c',note:'Concurrent development load; transaction durations include BEGIN and COMMIT wall time. OS disk cache is not flushed.',node:process.version,sqlite:process.versions.sqlite,platform:process.platform,arch:process.arch,cpu:os.cpus()[0].model,samplesPerRound:count,rounds:roundCount,cache:'Warm connections; operating-system cache not controlled. Cold connections are measured separately.',groups:[]};
try {
for(const [n,mixed] of (singleMixed ? [[10000,true]] : [[100,false],[1000,false],[10000,false],[10000,true]])) {
  const seed=path.join(dir,`seed-${n}-${mixed}.sqlite`), a=path.join(dir,`old-${n}-${mixed}.sqlite`),b=path.join(dir,`new-${n}-${mixed}.sqlite`);
  // Each run uses a fresh name; the directory is isolated and ignored by Git.
  const id=make(n,mixed,seed); copyFileSync(seed,a);copyFileSync(seed,b);
  const oldEngine=new old.BoardEngine({dbPath:a,now:()=>now}),newEngine=new fresh.BoardEngine({dbPath:b,now:()=>now});
  const engines=[oldEngine,newEngine], times=[[],[]], locks=[[],[]], roundTimes=Array.from({length:roundCount},()=>[[],[]]), pageBytes=[];
  let fastHits=0; const originalList=newEngine.store.listPosts.bind(newEngine.store);
  let fullScans=0; newEngine.store.listPosts=(runId)=>{fullScans++; return originalList(runId);};
  try {
    for(let round=0;round<roundCount;round++) for(let i=0;i<count;i++) {
      const seq=n-1-(i%Math.max(1,n-2)), responses=[];
      for(const k of (i+round)%2?[1,0]:[0,1]) {
        const e=engines[k], s=e.store;
        s.updateMember(id,caller.roleId,{lastPulledSeq:1,pointPulledSeqs:[]});
        const rev=s.getLatestChangeRevision(), original=s.withWriteTransaction.bind(s); let lock=0;
        s.withWriteTransaction=fn=>{const t=performance.now();try{return original(fn)}finally{lock+=performance.now()-t}};
        const scanBefore=fullScans;
        const t=performance.now();const response=e.read({runId:id,seqs:[seq]},caller);const elapsed=performance.now()-t;
        s.withWriteTransaction=original;
        times[k].push(elapsed);roundTimes[round][k].push(elapsed);locks[k].push(lock);
        if(k===1 && fullScans===scanBefore) fastHits++;
        responses[k]=[response,s.getMember(id,caller.roleId),events(e,rev)];
      }
      assert.deepEqual(responses[0],responses[1]);
    }
    const detail=oldEngine.getRunDetail(id), page=newEngine.getRunPage(id);
    assert.deepEqual(page.detail,{...detail,posts:detail.posts.slice(-50)});
    pageBytes.push(Buffer.byteLength(JSON.stringify(detail)),Buffer.byteLength(JSON.stringify(page)));
    results.groups.push({n,mixed,requests:times[0].length,fastPathHits:fastHits,rounds:roundTimes.map(([x,y])=>({oldMs:stats(x),newMs:stats(y)})),oldMs:stats(times[0]),newMs:stats(times[1]),oldLockMs:stats(locks[0]),newLockMs:stats(locks[1]),speedupP95:stats(times[0]).p95/stats(times[1]).p95,fullBytes:pageBytes[0],pageBytes:pageBytes[1],resultEquivalent:true});
    console.log(JSON.stringify(results.groups.at(-1)));
  } finally { oldEngine.close();newEngine.close(); }
  writeFileSync(resultPath,JSON.stringify(results,null,2));
}


} finally {
  // Delete only this invocation's directory, after resolving the actual paths.
  const workspace=realpathSync(process.cwd()), actualRoot=realpathSync(root), actualDir=realpathSync(dir);
  const relativeRoot=path.relative(workspace,actualRoot);
  if(relativeRoot.toLowerCase()!==path.join('_work','read-benchmark').toLowerCase() ||
      path.dirname(actualDir)!==actualRoot || !path.basename(actualDir).startsWith('run-'))
    throw new Error('Refusing to clean a directory outside the benchmark root');
  rmSync(actualDir,{recursive:true,force:true});
}
