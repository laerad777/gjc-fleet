import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

/**
 * Suite-wide preload (bunfig.toml), Windows only.
 *
 * Several tests run POSIX scripts through `sh` (the dashboard stream stand-ins, the progress POSIX route, the planted
 * program fixtures). A Windows host whose PATH carries only Git for Windows' `cmd` directory (the installer's
 * "Git from the command line only" choice, which a Git update can restore) has no `sh`, although Git for Windows ships
 * one in `usr\bin`: those tests then fail with spawn errors that look like product bugs.
 *
 * When `sh` is not on PATH but Git for Windows is, append Git's own `usr\bin` after every existing entry, so Windows
 * tools keep precedence and a host that already has `sh` is not changed.
 */
if (process.platform === "win32" && !Bun.which("sh")) {
	const git = Bun.which("git");
	if (git) {
		// <root>\cmd\git.exe and <root>\bin\git.exe sit two levels below the root, <root>\mingw64\bin\git.exe three.
		for (const root of [dirname(dirname(git)), dirname(dirname(dirname(git)))]) {
			const usrBin = join(root, "usr", "bin");
			if (existsSync(join(usrBin, "sh.exe"))) {
				process.env.PATH = `${process.env.PATH ?? ""}${delimiter}${usrBin}`;
				break;
			}
		}
	}
}
