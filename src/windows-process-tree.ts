import { dlopen, FFIType, type Library, ptr } from "bun:ffi";

// PROCESSENTRY32W (x64/arm64): th32ProcessID @8, th32ParentProcessID @32, 568 bytes.
const ENTRY_SIZE = 568;
const TH32CS_SNAPPROCESS = 2;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const kernelSymbols = {
	CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.i64 },
	Process32FirstW: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
	Process32NextW: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
	OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i64 },
	GetProcessTimes: { args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	GetSystemTimeAsFileTime: { args: [FFIType.ptr], returns: FFIType.void },
	TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 },
	CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
} as const;
export interface WindowsProcessSnapshotEntry {
	pid: number;
	parentPid: number;
}
export interface WindowsProcessTreeApi {
	snapshot(): { snapshotTime: bigint; entries: WindowsProcessSnapshotEntry[] };
	open(pid: number): { handle: bigint; created: bigint } | undefined;
	terminate(handle: bigint): boolean;
	close(handle: bigint): void;
}
let kernel: Library<typeof kernelSymbols>["symbols"] | undefined;
let defaultApi: WindowsProcessTreeApi | undefined;

export function kernelProcessTreeApi(): WindowsProcessTreeApi {
	if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64"))
		throw new Error("windows_process_tree_unavailable");
	if (defaultApi) return defaultApi;
	const k = (kernel ??= dlopen("kernel32.dll", kernelSymbols).symbols);
	// FILETIME slots: creation, exit, kernel, user (GetProcessTimes); [0] also takes the snapshot time.
	const times = new BigUint64Array(4);
	const entry = new Uint8Array(ENTRY_SIZE);
	const view = new DataView(entry.buffer);
	defaultApi = {
		snapshot() {
			const snapshot = BigInt(k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
			if (snapshot === -1n || snapshot === 0n) throw new Error("windows_process_snapshot_refused");
			k.GetSystemTimeAsFileTime(times);
			const snapshotTime = times[0]!;
			const entries: WindowsProcessSnapshotEntry[] = [];
			try {
				view.setUint32(0, ENTRY_SIZE, true);
				for (let more = k.Process32FirstW(snapshot, entry); more; more = k.Process32NextW(snapshot, entry)) {
					entries.push({
						pid: view.getUint32(8, true),
						parentPid: view.getUint32(32, true),
					});
				}
			} finally {
				k.CloseHandle(snapshot);
			}
			return { snapshotTime, entries };
		},
		open(pid) {
			const handle = BigInt(k.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
			if (handle === 0n || handle === -1n) return undefined;
			if (!k.GetProcessTimes(handle, ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
				k.CloseHandle(handle);
				return undefined;
			}
			return { handle, created: times[0]! };
		},
		terminate(handle) {
			return Boolean(k.TerminateProcess(handle, 1));
		},
		close(handle) {
			k.CloseHandle(handle);
		},
	};
	return defaultApi;
}

/**
 * Force-end a Windows process and every descendant now. Returns false when the root
 * cannot be opened (already gone, invalid PID, or recycled after the snapshot), in
 * which case nothing is ended.
 *
 * `taskkill /T` first collects account and session details for every process on the
 * host (3.5 s with ~1,200 processes), and the helper tree kept running that long past
 * a deadline. One Toolhelp snapshot gives the parent links in milliseconds. A
 * descendant is ended only when it existed at the snapshot and was created no earlier
 * than its parent, so a recycled parent PID never pulls in an unrelated process.
 * Handles to the whole tree are held before anything is ended; the root goes first so
 * it cannot start anything new.
 */
export function terminateWindowsTree(
	rootPid: number,
	api?: WindowsProcessTreeApi,
): boolean {
	const resolved = api ?? kernelProcessTreeApi();
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid > 0xffffffff) return false;
	const { snapshotTime, entries } = resolved.snapshot();
	const children = new Map<number, number[]>();
	for (const { pid, parentPid } of entries) {
		if (pid === parentPid || pid <= 0) continue;
		const siblings = children.get(parentPid);
		if (siblings) siblings.push(pid);
		else children.set(parentPid, [pid]);
	}
	const root = resolved.open(rootPid);
	if (!root) return false;
	if (root.created > snapshotTime) {
		resolved.close(root.handle);
		return false;
	}
	const tree = [root];
	let succeeded = false;
	try {
		const queue = [{ pid: rootPid, created: root.created }];
		const seen = new Set([rootPid]);
		for (let next = queue.shift(); next; next = queue.shift())
			for (const pid of children.get(next.pid) ?? []) {
				if (seen.has(pid)) continue;
				seen.add(pid);
				const child = resolved.open(pid);
				if (!child) continue;
				if (child.created < next.created || child.created > snapshotTime) {
					resolved.close(child.handle);
					continue;
				}
				tree.push(child);
				queue.push({ pid, created: child.created });
			}
		for (const { handle } of tree) resolved.terminate(handle);
		succeeded = true;
	} finally {
		let closeError: unknown;
		for (const { handle } of tree) {
			try {
				resolved.close(handle);
			} catch (error) {
				closeError ??= error;
			}
		}
		if (succeeded && closeError !== undefined) throw closeError;
	}
	return true;
}
