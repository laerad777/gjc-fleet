import gzip, hashlib, io, json, pathlib, tarfile
root=pathlib.Path(__file__).resolve().parent
h=lambda b:hashlib.sha256(b).hexdigest()
manifest=json.loads((root/'remediation-manifest.json').read_text(encoding='utf-8'))
commands=json.loads((root/'final-command-receipts.json').read_text())
result={
 'status':'IMPLEMENTED_AND_LOCALLY_VERIFIED; independent different-Fleet-session review PENDING with parent',
 'candidateDigest':manifest['candidateDigest'], 'candidateFileCount':manifest['candidateFileCount'],
 'patchSha256':h((root/'corrections.patch').read_bytes()),
 'correctedFiles':[x['path'] for x in json.loads((root/'remediation-evidence/intended-changes.json').read_text())],
 'changes':[
  'Shared fixture includes actual cwd drive root in addition to POSIX remote root; production admission unchanged.',
  'CLI test uses fileURLToPath, not URL.pathname, for real Windows subprocess invocation.',
  'POSIX-only local-node generator uses POSIX target separators, not host separators.',
  'Existing-verifier parent binding and immutable scoped evidence disposition persist in SQLite with transactional audit; no original task/result/phase/held effects changed.',
  'Public CLI ingestion and dashboard project explicit relationship, scope, candidate digest, and failed/unknown disposition; verifier jobs are counted separately from original outcomes.',
  'Actual method/SQLite/command/rendered-script tests exercise immutable claims, conflicts, read-only rejection, rollback, drive admission and duplicate backlog behavior.'
 ],
 'verification':{
  'exactReviewedBaseline':{'exit':1,'pass':331,'skip':13,'fail':42},
  'correctedNpmRunTest':{'exit':0,'pass':379,'skip':13,'fail':0,'assertions':3662,'files':32,'tests':392},
  'correctedNpmRunBuild':{'exit':0,'modules':21},
  'nativeCanonicalOwnedTempGate':{'exit':0,'pass':11,'skip':0,'fail':0,'assertions':96},
  'remainingStandardSuiteSkips':'11 native tests gated off in standard npm run test, separately executed successfully; 2 POSIX-only workspace privacy/FIFO tests unavailable on Windows.',
  'patchApplication':'git -c core.autocrlf=false apply --check and apply reconstruct all 83 candidate files byte-for-byte. Host default core.autocrlf=true produced newline-only mismatches in initial disposable validation; no global/repo setting changed.',
  'stable':'Complete before/after candidate inventory identical; reviewed archive files revalidated byte-for-byte after tests.',
  'commandReceipts':'final-command-receipts.json'
 },
 'remainingFailuresAndLimits':[
  'First enabled native gate under deeply nested owned workspace: exit 1, 10 pass/1 fail, Git Filename too long. This path-length limit is preserved, not claimed fixed. Canonical owned system-temp root: all 11 pass.',
  'First system-temp attempt used Windows ADMINI~1 short name: exit 1, 0 pass/11 fail because explicit root gate requires canonical realpath. Resolved the same existing exclusively owned directory with realpathSync.native; did not bypass gate.',
  'No Linux/macOS execution, live Clawhip/provider proof, broker/model readiness, PR7741 activation, production settlement, or static typecheck claimed.',
  'Independent exact-current-candidate review has not happened. Parent must arrange a DIFFERENT Fleet session and bind its verdict, output artifacts, scope and candidate digest before ingestion/acceptance.',
  'Missing ranking tests, diagnostics, source-transfer, supervision and live Clawhip implementations remain unresolved. Recovered partial ranking files are evidence only, not silently integrated.',
  'Separate blockers-grouping dashboard candidate/inventory remains mismatched/incomplete; local relationship correction is not acceptance of that separate feature.',
  'Evidence ingestion is trusted local metadata, not cryptographic authentication of external review sessions or output contents; operator must validate retained artifact hashes.',
  'No original task database or shared services/auth/defaults/workspaces changed; no new verification tasks, push/deploy/restart or other-workspace cleanup.'
 ],
 'all20RemediationManifest':'remediation-manifest.json',
 'reviewedBase':'reviewed-base (preserved byte-identical; package includes original reviewed assembly for comparison)',
 'historicalFiles':'Candidate inherited RESULT.md/reports retain historical claims only; this correction-result.json supersedes them for current local verification.',
 'commands':commands,
}
(root/'correction-result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
files={}
for directory in ['corrected-candidate','reviewed-base','remediation-evidence']:
 for p in sorted((root/directory).rglob('*')):
  if p.is_file() and '.local' not in p.relative_to(root/directory).parts:
   files[p.relative_to(root).as_posix()]=p
for name in ['corrections.patch','remediation-manifest.json','correction-result.json','final-command-receipts.json','candidate-before.json','candidate-after.json','assemble-remediation.py','run-final-verification.py','package-correction.py']:
 files[name]=root/name
for command in commands:
 for suffix in ['stdout','stderr']:
  name=command['name']+'.'+suffix
  if (root/name).is_file(): files[name]=root/name
# Retain the intermediate focused and fixture-only run, with their actual outputs.
for name in ['focused.log','focused.stderr','fixture-test.log','fixture-test.stderr']:
 if (root/name).is_file(): files[name]=root/name
mapping={name:h(p.read_bytes()) for name,p in sorted(files.items())}
package=root/'homepc-correction-package.tar.gz'
with package.open('wb') as f:
 with gzip.GzipFile(fileobj=f,mode='wb',mtime=0,filename='') as gz:
  with tarfile.open(fileobj=gz,mode='w') as tar:
   for name,p in sorted(files.items()):
    data=p.read_bytes(); entry=tarfile.TarInfo(name); entry.size=len(data); entry.mode=0o644; entry.mtime=0
    tar.addfile(entry,io.BytesIO(data))
with tarfile.open(package) as tar:
 entries=tar.getmembers(); assert len(entries)==len(mapping)
 assert {e.name:h(tar.extractfile(e).read()) for e in entries}==mapping
 assert sum(e.name.startswith('corrected-candidate/') for e in entries)==83
receipt={'package':package.name,'sha256':h(package.read_bytes()),'bytes':package.stat().st_size,'members':len(mapping),'candidateDigest':manifest['candidateDigest'],'patchSha256':result['patchSha256'],'packageInventory':mapping,'independentReview':'pending_parent_arranged_different_fleet_session','packageReadbackValidated':True}
(root/'package-receipt.json').write_text(json.dumps(receipt,sort_keys=True,indent=2),encoding='utf-8')
print(json.dumps({k:v for k,v in receipt.items() if k!='packageInventory'},indent=2))
