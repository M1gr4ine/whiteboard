// Run from repository root after extracting 4ec8317 without a PowerShell binary pipeline:
// New-Item -ItemType Directory -Force _work/read-baseline | Out-Null
// git archive --format=tar -o _work/read-baseline.tar 4ec83175b983458226087774865b1b3f1787c28c packages/engine/src packages/protocol/src
// tar -xf _work/read-baseline.tar -C _work/read-baseline
// Remove-Item -LiteralPath _work/read-baseline.tar
// node scripts/page-performance.mjs 100
// node scripts/page-performance.mjs 1 --smoke  # post-migration compatibility, separate result
// Separate file-backed synthetic databases only. No HTTP server or real board is opened.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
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
const old=await import(baseline+'engine/src/engine.ts');
const fresh=await import(current+'engine/src/engine.ts');
const count=Number(process.argv[2]??100);
const smoke=process.argv.includes('--smoke'),roundCount=smoke?1:3;
const resultPath=smoke?'scripts/page-after-migration-results.json':'scripts/page-performance-results.json';
if(!Number.isSafeInteger(count)||count<1) throw new Error('sample count must be a positive integer');
const now=1800000000000,caller={participantKey:'codex:bench',client:'codex',roleId:'backend'};
const root=path.resolve('_work/page-benchmark');mkdirSync(root,{recursive:true});const dir=mkdtempSync(path.join(root,'run-'));
const stats=values=>{const s=[...values].sort((a,b)=>a-b);return {p50:s[Math.ceil(s.length*.5)-1],p95:s[Math.ceil(s.length*.95)-1],max:s.at(-1)};};
function make(n,dbPath){
  const e=new old.BoardEngine({dbPath,now:()=>now});
  const {run:{runId}}=e.startRun({presetId:'swarm-auto',title:'Synthetic',requirement:'Benchmark',bindCallerAs:'backend'},caller);
  const s=e.store,spec=s.getPost(runId,1),template={...spec,authorRole:'tech-lead',authorKey:'fixture',mentions:['@backend'],explicitMentions:true,kind:'note',summary:'Progress',body:'a'.repeat(1024),callId:null};
  for(let start=2;start<=n;start+=100)s.withWriteTransaction(()=>{
    for(let seq=start;seq<=n&&seq<start+100;seq++){
      const extra=seq===11?{kind:'decision',decision:{decisionId:'decision:'+runId+':11',question:'Continue?',whyAsking:'Scope',options:[{id:'ok',label:'Continue'}]}}:seq%100===0?{kind:'status',authorRole:'frontend',statusTag:'done'}:{};
      s.insertPost({...template,...extra,seq,rootSeq:seq,globalRevision:s.nextGlobalRevision()});
    }
  });
  s.updateRun(runId,{nextSeq:n+1,status:'waiting_decision'});e.close();return runId;
}
const results={mode:smoke?'compatibility smoke only; one sample is not a meaningful percentile':'performance',baselineCommit:'4ec83175b983458226087774865b1b3f1787c28c',node:process.version,sqlite:process.versions.sqlite,platform:process.platform,arch:process.arch,cpu:os.cpus()[0].model,samplesPerRound:count,rounds:roundCount,
  conditions:'Synthetic file-backed SQLite, one Swarm run, 1 KiB bodies, one unresolved decision at seq 11, status every 100th post; warm connection, OS file cache not flushed, concurrent development load. Measures engine bootstrap plus JSON serialization, excludes HTTP, network and UI rendering. Prior bootstrap cache and current implementation remain enabled.',groups:[]};
try {
  for(const n of [100,1000,10000]){
    const seed=path.join(dir,`seed-${n}.sqlite`),oldPath=path.join(dir,`old-${n}.sqlite`),newPath=path.join(dir,`new-${n}.sqlite`);
    const id=make(n,seed);copyFileSync(seed,oldPath);copyFileSync(seed,newPath);
    const a=new old.BoardEngine({dbPath:oldPath,now:()=>now}),b=new fresh.BoardEngine({dbPath:newPath,now:()=>now});
    const times=[[],[]], rounds=Array.from({length:roundCount},()=>[[],[]]);let fullBytes=0,pageBytes=0;
    try {
      // Validate all non-history bootstrap fields and exact page/pinned content first.
      const full=a.getSnapshotWithRevision(id),paged=b.getPagedBootstrap(id);
      const {activeRunDetail,...oldRest}=full,{activeRunPage,...newRest}=paged;
      assert.deepEqual(newRest,oldRest);
      assert.ok(activeRunDetail&&activeRunPage);
      assert.deepEqual(activeRunPage.detail,{...activeRunDetail,posts:activeRunDetail.posts.slice(-50)});
      const windowSeqs=new Set(activeRunPage.detail.posts.map(p=>p.seq));
      const pinnedSeqs=new Set([1,...activeRunDetail.activeDecisions.map(d=>d.seq)]);
      assert.deepEqual(activeRunPage.pinnedPosts,activeRunDetail.posts.filter(p=>pinnedSeqs.has(p.seq)&&!windowSeqs.has(p.seq)));
      assert.equal(activeRunPage.revision,full.revision);
      assert.equal(activeRunPage.latestSeq,n);
      // Reassemble actual older pages; compare every enriched post to old full detail.
      let cursor=activeRunPage.beforeSeq,reassembled=activeRunPage.detail.posts;
      while(cursor!==null){const page=b.getRunPage(id,{beforeSeq:cursor});assert.ok(page);assert.equal(page.revision,full.revision);reassembled=[...page.detail.posts,...reassembled];cursor=page.beforeSeq;}
      assert.deepEqual(reassembled,activeRunDetail.posts);
      for(let round=0;round<roundCount;round++)for(let i=0;i<count;i++){
        for(const k of (i+round)%2?[1,0]:[0,1]){
          const start=performance.now();const value=k?b.getPagedBootstrap(id):a.getSnapshotWithRevision(id);const encoded=JSON.stringify(value);const elapsed=performance.now()-start;
          times[k].push(elapsed);rounds[round][k].push(elapsed);
          if(!round&&!i){if(k)pageBytes=Buffer.byteLength(encoded);else fullBytes=Buffer.byteLength(encoded);}
        }
      }
      results.groups.push({n,mixed:true,requestsPerVersion:times[0].length,oldMs:stats(times[0]),pagedMs:stats(times[1]),rounds:rounds.map(([x,y])=>({oldMs:stats(x),pagedMs:stats(y)})),speedupP95:stats(times[0]).p95/stats(times[1]).p95,fullBytes,pageBytes,bootstrapMetadataEqual:true,pageAndPinnedEqual:true,fullHistoryReassembledEqual:true});
      console.log(JSON.stringify(results.groups.at(-1)));
    } finally {a.close();b.close();}
  }
  writeFileSync(resultPath,JSON.stringify(results,null,2));
} finally {
  const workspace=realpathSync(process.cwd()),actualRoot=realpathSync(root),actualDir=realpathSync(dir);
  if(path.relative(workspace,actualRoot).toLowerCase()!==path.join('_work','page-benchmark').toLowerCase()||path.dirname(actualDir)!==actualRoot||!path.basename(actualDir).startsWith('run-')) throw new Error('Refusing to clean a directory outside the benchmark root');
  rmSync(actualDir,{recursive:true,force:true});
}
