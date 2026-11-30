import concurrent.futures, hashlib, json, os, pathlib, shutil, subprocess
root = pathlib.Path(__file__).resolve().parent
h = lambda b: hashlib.sha256(b).hexdigest()
def inventory(base):
    return {p.relative_to(base).as_posix(): h(p.read_bytes()) for p in sorted(base.rglob('*')) if p.is_file() and '.local' not in p.relative_to(base).parts}
base = root / 'reviewed-base/release-candidate'
candidate = root / 'corrected-candidate'
shutil.copytree(base, root / 'baseline-reproduction')
before = inventory(candidate)
(root / 'candidate-before.json').write_text(json.dumps(before, sort_keys=True, indent=2))
def execute(name, cwd, argv):
    r = subprocess.run(argv, cwd=root / cwd, capture_output=True)
    (root / (name + '.stdout')).write_bytes(r.stdout)
    (root / (name + '.stderr')).write_bytes(r.stderr)
    print(name, r.returncode, flush=True)
    return dict(name=name, cwd=cwd, argv=argv, exit=r.returncode, stdoutDigest=h(r.stdout), stderrDigest=h(r.stderr))
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    jobs = [pool.submit(execute, 'exact-reviewed-baseline', 'baseline-reproduction', ['cmd.exe', '/d', '/s', '/c', 'npm run test']), pool.submit(execute, 'corrected-final-test', 'corrected-candidate', ['cmd.exe', '/d', '/s', '/c', 'npm run test'])]
    receipts = [job.result() for job in jobs]
receipts.append(execute('corrected-final-build', 'corrected-candidate', ['cmd.exe', '/d', '/s', '/c', 'npm run build']))
after = inventory(candidate)
(root / 'candidate-after.json').write_text(json.dumps(after, sort_keys=True, indent=2))
receipts.extend(json.loads((root / 'command-receipts.json').read_text()))
(root / 'final-command-receipts.json').write_text(json.dumps(receipts, indent=2))
assert before == after, 'candidate changed during tests'
assert inventory(base) == inventory(root / 'baseline-reproduction'), 'baseline source changed during tests'
print('Candidate and reviewed baseline source inventories stable')
