// Development-only, transpile the current checkout in an isolated directory.
// Usage: npm install --ignore-scripts --omit=optional --prefix .work/reference @botiverse/oar@0.155.4
//        node scripts/reference-build.mjs  (requires esbuild on PATH)
import { readdirSync, mkdirSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const packageRoot=resolve(process.env.OAR_REFERENCE_SOURCE || '../oar');
const source=resolve(packageRoot,'src');
const target=resolve(process.env.OAR_REFERENCE_DIR || '.work/reference','git');
mkdirSync(target,{recursive:true});
copyFileSync(resolve(packageRoot,'package.json'),resolve(target,'package.json'));
const files=readdirSync(source,{recursive:true})
  .filter(name=>name.endsWith('.ts') && !name.endsWith('.d.ts'));
execFileSync('esbuild',[...files,'--format=esm','--target=node22','--log-level=warning',
  '--outbase=.','--outdir='+resolve(target,'dist')],{cwd:source,stdio:'inherit'});

// Descriptions and JSON schemas for the stdio server. The tool handlers are
// implemented by the Rust crew and are not serialized.
const cli=resolve(target,'mcp-tools.mjs');
execFileSync('esbuild',['../cli/src/mcp-tools.ts','--bundle','--platform=node','--format=esm','--log-level=warning','--outfile='+cli]);
const {pathToFileURL}=await import('node:url');
const {writeFileSync}=await import('node:fs');
const {subagentTools}=await import(pathToFileURL(cli));
writeFileSync('assets/subagent-tools.json',JSON.stringify(subagentTools(null,[]),null,2)+'\n');
