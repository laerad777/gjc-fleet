# Local test environment

Use Bun 1.4.4 to match CI. From the repository root, run:

```sh
bun install --frozen-lockfile
bun test test
```

Keep Bun on PATH for these commands and for tests that launch it by name. The backlog test launches the active Bun binary directly, so it also works when Bun is started by absolute path.

Some tests exercise real filesystem behavior. Hardlinks require the source and destination to be on the same filesystem. The node-log hardlink fixture creates its target beside the log; do not substitute a cross-device target, because an `EXDEV` would prevent that test from reaching its assertions.

On Linux and macOS, three candidate-packaging tests need permission to create AF_UNIX sockets in a writable temporary directory. If a local run confirms that socket creation is denied or unsupported, it prints the reason and skips only those three socket cases. The FIFO and symlink checks still run. Node.js on PATH can supply the precise socket error when Bun omits it; an unverified failure is not skipped.

CI stays strict: it runs supported socket tests and fails if a socket cannot be created. Do not set or unset CI flags to hide fixture or product failures.

## Windows

Run the same commands natively from PowerShell, `cmd` or Git Bash; WSL is not required. Install Bun and Git 2.44 or later first (`scripts/verify.ts` and the packaging tests refuse an older Git).

- `bun test test` runs the whole suite in one process. CI instead runs ten shards, which you can reproduce one at a time with `bun run scripts/windows-test-shards.ts SHARD` (`SHARD` is 1 to 10; add `--list` to print the files of a shard). The shard script sets `FLEET_WINDOWS_SHARD=1`, which skips the daemon performance test (`300 tasks with 8 MB rows`) because parallel shards distort its timing.
- `test/windows-native.test.ts` is skipped unless `FLEET_NATIVE_TEST_ROOT` names an existing, canonical, non-reparse directory (not a drive root) that you own exclusively. Use it only on a single-use Windows x64 machine.
- `scripts/local-node.ts` exits with `local_execution_platform_not_validated` on Windows. It is not needed to run the tests.
