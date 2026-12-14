#!/usr/bin/env node
// Bundle the real renderer into a portable file without generating source in the product.
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateScene, validateSpec } from './validate.mjs';
const startDir=process.cwd();
const args=process.argv.slice(2);
function flag(name){const i=args.indexOf('--'+name);if(i<0)return null;if(!args[i+1]||args[i+1].startsWith('--'))throw new Error('Missing --'+name+' argument');return args[i+1]}
const repo=path.resolve(flag('repo-root')??execFileSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim());
const skill=path.dirname(path.dirname(fileURLToPath(import.meta.url))),app=path.join(repo,'apps/desktop');
const specPath=flag('spec'), release=flag('release');
if(!!specPath===!!release)throw new Error('Use exactly one of --spec cards.json or --release <id>');
const spec=specPath?JSON.parse(readFileSync(specPath,'utf8')):null;
if(spec)validateSpec(spec);
const version=spec?.version??release.replace(/^v/,'');
if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(version))throw new Error('Invalid version id');
const meta=spec?.meta?.cards??{};
const scenes=Object.fromEntries(Object.entries(meta).filter(([,m])=>m.scene).map(([id,m])=>[id,m.scene]));
const extra=flag('scenes')??flag('scene');
if(extra){const data=JSON.parse(readFileSync(extra,'utf8'));for(const [id,scene] of Object.entries(data.scenes??data)){validateScene(scene);scenes[id]=scene}}
if(spec)for(const id of Object.keys(scenes))if(!spec.locales.en.cards.some(c=>c.id===id))throw new Error('Unknown scene card '+id);
const stageModule=flag('stage-module')?path.resolve(flag('stage-module')):null;
const demo=Object.values(meta).some(m=>m.demoStage);
if(Object.values(meta).some(m=>m.stageKey)&&!stageModule)throw new Error('stageKey requires an explicitly supplied local --stage-module');
const vite=await import(pathToFileURL(path.join(app,'node_modules/vite/dist/node/index.js')).href);
process.chdir(app); // the renderer config resolves some aliases from cwd
const config=await vite.loadConfigFromFile({command:'build',mode:'production'},path.join(app,'electron.vite.config.ts'),app);
const renderer=config?.config.renderer;if(!renderer)throw new Error('Renderer Vite configuration not loaded');
const slash=p=>p.replaceAll('\\','/');
const reviewData={name:'card-review-data',resolveId(id){if(id==='virtual:review-data'||id==='virtual:demo-stage')return '\0'+id},load(id){
 if(id==='\0virtual:review-data')return 'export default '+JSON.stringify({spec,scenes,version});
 if(id==='\0virtual:demo-stage')return (demo?'export { DemoStage } from '+JSON.stringify(slash(path.join(skill,'demos/DemoStage.tsx'))):'export const DemoStage=()=>null')+';'+(stageModule?'export { ReviewStage } from '+JSON.stringify(slash(stageModule)):'export const ReviewStage=()=>null');
}};
const result=await vite.build({...renderer,configFile:false,root:app,publicDir:false,logLevel:'error',plugins:[reviewData,...renderer.plugins],
 resolve:{...renderer.resolve,dedupe:['react','react-dom','i18next','react-i18next'],alias:[...renderer.resolve.alias,{find:/^@pi-desktop\/([^/]+)$/,replacement:slash(path.join(repo,'packages/$1/src/index.ts'))}]},
 build:{write:false,cssCodeSplit:false,assetsInlineLimit:()=>true,modulePreload:false,minify:'esbuild',reportCompressedSize:false,
 rollupOptions:{input:path.join(skill,'scripts/review.jsx'),output:{format:'iife',inlineDynamicImports:true}}}});
const files=(Array.isArray(result)?result:[result]).flatMap(r=>r.output);
const chunk=files.find(o=>o.type==='chunk'&&o.isEntry),css=files.filter(o=>o.fileName.endsWith('.css')).map(o=>o.source).join('\n');
if(!chunk||!css||files.some(o=>o!==chunk&&!o.fileName.endsWith('.css')))throw new Error('Review must be a single JS + inline CSS bundle');
const html='<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Card review · '+version+'</title><style>'+css.replace(/<\/style/gi,'<\\/style')+'</style></head><body><div id="review-root"></div><script>'+chunk.code.replace(/<\/script/gi,'<\\/script')+'</script></body></html>';
// Paths given by the caller are relative to its original working directory.
process.chdir(startDir);
const out=path.resolve(flag('out')??path.join(process.env.PI_SCRATCH_DIR??path.join(repo,'.artifacts'),'update-cards',version));
mkdirSync(out,{recursive:true});writeFileSync(path.join(out,'cards-review.html'),html);console.log(path.join(out,'cards-review.html'));
