import base64, difflib, hashlib, json, os, pathlib, tarfile
root = pathlib.Path(__file__).resolve().parent
home = pathlib.Path('C:/Users/Administrator')
h = lambda b: hashlib.sha256(b).hexdigest()
canonical = lambda x: json.dumps(x, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
evidence = root / 'remediation-evidence'
evidence.mkdir(exist_ok=True)
inputs_path = home / 'home-all20-input.json'
outcomes_path = home / 'home-all20-outcomes.json'
inputs = json.loads(inputs_path.read_text(encoding='utf-8'))
outcomes = {x['original']: x for x in json.loads(outcomes_path.read_text(encoding='utf-8'))}
base = root / 'reviewed-base/release-candidate'
candidate = root / 'corrected-candidate'
def inventory(directory):
 return {p.relative_to(directory).as_posix(): h(p.read_bytes()) for p in sorted(directory.rglob('*')) if p.is_file() and '.local' not in p.relative_to(directory).parts}
base_inv, candidate_inv = inventory(base), inventory(candidate)
candidate_digest = h(canonical(candidate_inv))
assert candidate_inv == json.loads((root/'candidate-after.json').read_text())
# Validate the preserved reviewed assembly against every original archive byte again.
with tarfile.open(home / 'home-repair-reviewed.tar.gz') as reviewed:
 for member in reviewed.getmembers():
  if member.isfile(): assert (root/'reviewed-base'/member.name).read_bytes() == reviewed.extractfile(member).read()
changes = [{'path': p, 'before': base_inv.get(p), 'after': candidate_inv.get(p), 'intendedUntracked': p not in base_inv} for p in sorted(set(base_inv)|set(candidate_inv)) if base_inv.get(p) != candidate_inv.get(p)]
patch = []
for change in changes:
 p = change['path']
 a = (base/p).read_text(encoding='utf-8').splitlines(keepends=True) if (base/p).exists() else []
 b = (candidate/p).read_text(encoding='utf-8').splitlines(keepends=True) if (candidate/p).exists() else []
 patch.extend(difflib.unified_diff(a, b, fromfile='a/'+p, tofile='b/'+p))
(root/'corrections.patch').write_text(''.join(patch), encoding='utf-8', newline='')
for name, value in [('candidate-inventory.json',candidate_inv), ('reviewed-base-inventory.json',base_inv), ('intended-changes.json',changes)]:
 (evidence/name).write_text(json.dumps(value,ensure_ascii=False,sort_keys=True,indent=2),encoding='utf-8')
# All names, types, duplicates and bytes are checked without extracting legacy snapshots.
def safe(name):
 p=pathlib.PurePosixPath(name)
 return not p.is_absolute() and '..' not in p.parts and ':' not in name and chr(92) not in name
metadata=[]
for original in inputs:
 id=original['id']; archive=home/'home-all20-packages'/(id+'.tar.gz')
 archive_info={'path':str(archive),'exists':archive.exists()}
 files={}
 if archive.exists():
  archive_info['sha256']=h(archive.read_bytes())
  with tarfile.open(archive) as t:
   members=t.getmembers(); names=[m.name for m in members]
   bad=[m.name for m in members if not safe(m.name) or not (m.isfile() or m.isdir())]
   assert not bad and len(set(names))==len(names), (id,bad)
   files={m.name:h(t.extractfile(m).read()) for m in members if m.isfile()}
   archive_info.update(members=len(members),unsafePaths=bad,fileInventory=files)
 comparisons=[]
 for f in original.get('resultManifest',{}).get('files',[]):
  if f.get('deleted'): continue
  p=f['path']; assert safe(p)
  raw=base64.b64decode(f['contentBase64'],validate=True) if 'contentBase64' in f else None
  if raw is not None:
   assert h(raw)==f['sha256'] and len(raw)==f['bytes'], (id,p)
  comparison={'path':p,'originalSha256':f['sha256'],'archiveSha256':files.get(p),'matches':files.get(p)==f['sha256']}
  if raw is not None and not comparison['matches']:
   dest=evidence/'recovered-originals'/id/p
   dest.parent.mkdir(parents=True,exist_ok=True); dest.write_bytes(raw)
   comparison['recoveredTo']=dest.relative_to(root).as_posix()
  comparisons.append(comparison)
 metadata.append({'id':id,'inputDigest':original['inputDigest'],'originalState':{k:original.get(k) for k in ['phase','held','attemptId','sessionId','turnId','result']},'originalManifestDigest':h(canonical(original.get('resultManifest'))),'archive':archive_info,'originalArtifactComparisons':comparisons})
(evidence/'original-archive-comparisons.json').write_text(json.dumps(metadata,ensure_ascii=False,indent=2),encoding='utf-8')
# Search only existing Fleet workspaces for absent implementations; never the release owner's execution state.
required=['src/headroom-ranking.ts','test/headroom-ranking.test.ts','src/node-diagnostics.ts','test/node-diagnostics.test.ts','src/source-transfer.ts','test/source-transfer.test.ts','src/supervision.ts','test/supervision.test.ts','test/clawhip-live.test.ts','scripts/clawhip-live-proof.ts']
search_results={p:[] for p in required}
workspace_root=root.parent
for current, dirs, files in os.walk(workspace_root):
 dirs[:]=[d for d in dirs if d not in {'.git','.gjc','.local','node_modules'} and pathlib.Path(current)/d != root]
 for required_path in required:
  if pathlib.PurePosixPath(required_path).name in files:
   path=pathlib.Path(current)/pathlib.PurePosixPath(required_path).name
   if path.as_posix().endswith('/'+required_path):
    raw=path.read_bytes(); target=evidence/'recovered-workspace-artifacts'/h(raw)/path.name
    target.parent.mkdir(parents=True,exist_ok=True); target.write_bytes(raw)
    search_results[required_path].append({'source':str(path),'sha256':h(raw),'preservedTo':target.relative_to(root).as_posix()})
(evidence/'missing-implementation-search.json').write_text(json.dumps(search_results,indent=2),encoding='utf-8')
# Explicit per-original dispositions; no terminal/success mutations and no historical verdict reuse.
scopes=[
 ('UI validation and registration cleanup',['platform_defect'],['test/operator.test.ts','test/sdk-ui.test.ts','test/operation-receipts.test.ts'],'Reviewed API exists; historical missing recordOperationReceipt error does not reproduce. Windows fixture correction exercises real admission and API paths.','Independent review of corrected inventory; authenticated original terminal/result receipt if original completion is required.'),
 ('Public admission and Clawhip exports',['platform_defect'],['test/integration-wiring.test.ts','test/placement-preflight.test.ts'],'Reviewed implementation included; fixture correction restores drive-letter admission without changing production policy.','Independent exact-candidate review and real target/transport acceptance for nonlocal claims.'),
 ('Live Clawhip/GJC proof',['missing_archive'],[],'Requested test/clawhip-live.test.ts and scripts/clawhip-live-proof.ts absent; controlled adapter tests are not live proof.','Recover exact implementation and RESULT.md from original MINI workspace, then isolated real Clawhip/GJC stage/start/inspect/collect receipts with task/session/turn correlation.'),
 ('Linux security/portability review',['report_only','platform_defect'],['test/clawhip-control.test.ts','test/placement-preflight.test.ts'],'Report retained; related reviewed code and Windows fixture correction covered locally, not a new Linux verdict.','Independent corrected-byte Linux review and test receipts for claimed Linux scope.'),
 ('Recovery/state correctness audit',['report_only','platform_defect'],['test/recovery-regressions.test.ts','test/rollback.test.ts','test/node-unregister.test.ts'],'Reviewed recovery corrections retained; real Windows suite passes; audit prose itself is not original completion.','Independent exact-candidate review and original execution settlement evidence; GROK snapshot remains historical.'),
 ('Fresh-headroom ranking',['missing_archive','current_input_mismatch'],[],'Partial archived ranking module is not in reviewed assembly and lacks its requested tests; no invented implementation or merge.','Recover complete exact src/headroom-ranking.ts, test/headroom-ranking.test.ts and RESULT.md; fix/review JSON serialization, eligibility output and CPU comparator against that candidate.'),
 ('Dashboard completion labels',['platform_defect'],['test/dashboard-completion-labels.test.ts'],'Reviewed labels retained; new SQLite-backed rendered test verifies explicit verifier exclusion while original unknown/unverified state persists.','Independent exact-candidate dashboard review; separate deployment approval remains required.'),
 ('Node diagnostics implementation',['missing_archive'],[],'src/node-diagnostics.ts and test/node-diagnostics.test.ts absent; baseline build cannot verify them.','Recover exact diagnostics implementation/test/RESULT.md from original HUB workspace and rerun declared diagnostics behavior.'),
 ('Unregister independent review',['report_only','platform_defect'],['test/node-unregister.test.ts'],'Real SQLite and spawned CLI tests pass after drive fixture and fileURLToPath correction.','Independent exact-candidate review; original historical missing terminal receipt remains missing.'),
 ('Source-transfer independent review',['report_only','missing_archive'],[],'Review report preserved; separate source-transfer implementation remains excluded from reviewed candidate.','Recover worker exact source-transfer.ts/test/RESULT.md and reproduce review findings against those hashes.'),
 ('Explicit node onboarding',['platform_defect'],['test/onboarding.test.ts','test/discovery.test.ts'],'Reviewed onboarding included; POSIX node generator now uses target POSIX separators even when tested on Windows.','Real authorized target probes, Windows canonical-path evidence, authenticated broker/model readiness receipts; no activation performed.'),
 ('Historical consolidation',['current_input_mismatch','platform_defect'],['test/recovery-regressions.test.ts','test/result-upgrade.test.ts','test/placement-preflight.test.ts'],'Corrected reviewed assembly supersedes related consolidation code only; historical snapshot differs.','Independent review bound to new candidate digest; exact omitted-feature candidates and original terminal receipt, not inherited CLEAN prose.'),
 ('Rejected source-transfer correction',['missing_archive','current_input_mismatch'],[],'Supplied snapshot lacks src/source-transfer.ts and its test; reviewed assembly explicitly excludes this implementation.','Recover immutable source-transfer correction archive identified in original lane receipt, including exact hash, tests and RESULT.md; seven historical failures stay unresolved.'),
 ('Unified lifecycle supervision',['missing_archive'],[],'src/supervision.ts and test/supervision.test.ts absent; quota/missing receipt remains failed/unknown. New evidence relationship does not impersonate the missing adapter.','Recover original implementation/test/RESULT.md or original failed execution receipt; separately verify supported supervision methods against exact candidate.'),
 ('Historical consolidation independent review',['report_only','current_input_mismatch','platform_defect'],['test/placement-preflight.test.ts','test/result-upgrade.test.ts'],'Prior report P1/P2 scope is corrected in reviewed assembly; old reviewed candidate is not equivalent.','New independent review bound to corrected digest and scope; original settlement remains unknown.'),
 ('Reviewed correction base',['platform_defect','actual_code_defect'],['test/operation-receipts.test.ts','test/recovery-regressions.test.ts','test/verification-relationship.test.ts'],'Exact reviewed assembly used, including intended untracked files. Windows fixture and POSIX generator corrections plus explicit durable verifier relationships are covered by full local suite.','Parent-arranged independent review in a different Fleet session against this new digest; central collection receipt remains separately required.'),
 ('Independent CLEAN review of prior correction',['report_only','platform_defect'],['test/operation-receipts.test.ts','test/recovery-regressions.test.ts'],'Historical CLEAN remains scoped only to prior bytes; current Windows fixture failures corrected and native DLL gate executed.','Different-session independent verdict and receipt digest for current candidate, not a carried-forward prior CLEAN.'),
 ('Operational dashboard UX candidate',['current_input_mismatch','platform_defect'],['test/dashboard-completion-labels.test.ts','test/recovery-regressions.test.ts'],'Related CLI drive-letter regression passes. Reviewed base plus explicit verification relationships is covered, not the separate blockers-grouping dashboard implementation.','Recover exact full dashboard candidate/inventory, browser evidence, missing tests/RESULT.md and independent verdict. Scope/UI freshness and blocker grouping remain unverified.'),
 ('Independent dashboard review',['report_only','current_input_mismatch','missing_archive'],['test/dashboard-completion-labels.test.ts'],'NOT CLEAN historical verdict preserved; no acceptance of mismatched dashboard inventory.','Recover exact inventoried dashboard bytes (three missing files/five mismatches per lane19), rerun candidate-specific review and rendered/browser tests.'),
 ('HOMEPC PR7741 runtime investigation',['report_only'],['test/windows-reader.test.ts','test/windows-writer.test.ts','test/windows-native.test.ts'],'Fleet filesystem/native acceptance is not PR7741 addon activation proof; historical uncertain_after_send diagnosis not relabeled.','Authenticated post-startup mapped-image/native-addon hashes, compatible runtime activation receipt, original session/turn correlated execution/settlement; separately authorized activation only.'),
]
assert len(scopes)==len(inputs)==20
manifest=[]
for i,(original,meta,scope) in enumerate(zip(inputs,metadata,scopes),1):
 title,categories,tests,coverage,needed=scope
 mismatch=[c for c in meta['originalArtifactComparisons'] if not c['matches']]
 if mismatch and 'current_input_mismatch' not in categories: categories.append('current_input_mismatch')
 assert all((candidate/t).is_file() for t in tests),tests
 out=outcomes[original['id']]
 manifest.append({'lane':i,'originalId':original['id'],'verifierTaskId':out['id'],'originalInputDigest':original['inputDigest'],'scope':title,'classifications':categories,'suppliedArchiveSha256':meta['archive'].get('sha256'),'archiveManifestMismatchPaths':[c['path'] for c in mismatch],'candidateDigest':candidate_digest if tests else None,'candidateCoverage':coverage,'testFiles':tests,'exactCommandReceipts':'final-command-receipts.json','independentVerdict':{'status':'pending_different_fleet_session','historicalVerdictNotReused':True},'disposition':'locally_tested_scoped_only' if tests else 'unresolved_missing_candidate_or_report_only','remainingExactEvidence':needed,'originalStatePreserved':meta['originalState'],'verifierSnapshot':{'phase':out['phase'],'terminal':out['terminal'],'evidenceDigest':h(canonical(out))},'noTaskDbMutation':True})
receipt={'schemaVersion':1,'candidateDigest':candidate_digest,'candidateDigestAlgorithm':'SHA256 of UTF-8 JSON path-to-SHA256 mapping, sorted keys, no spaces, ensure_ascii=False, relative POSIX paths; excludes generated .local only','candidateFileCount':len(candidate_inv),'reviewedArchiveSha256':h((home/'home-repair-reviewed.tar.gz').read_bytes()),'inputsSha256':h(inputs_path.read_bytes()),'outcomesSha256':h(outcomes_path.read_bytes()),'patchSha256':h((root/'corrections.patch').read_bytes()),'independentReview':'PENDING: parent arranges different Fleet session after implementation','originalTaskDbServicesAuthDefaults':'unchanged','items':manifest}
(root/'remediation-manifest.json').write_text(json.dumps(receipt,ensure_ascii=False,indent=2),encoding='utf-8')
print('candidate',candidate_digest,'files',len(candidate_inv),'changes',len(changes),'originals',len(manifest))
print('recovered workspace matches', {p:len(v) for p,v in search_results.items()})
print('patch',receipt['patchSha256'])
