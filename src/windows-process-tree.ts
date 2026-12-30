import { dlopen, FFIType, type Library, ptr } from "bun:ffi";

// PROCESSENTRY32W (x64/arm64): th32ProcessID @8, th32ParentProcessID @32, 568 bytes.
const ENTRY_SIZE = 568;
const TH32CS_SNAPPROCESS = 2;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_SET_QUOTA = 0x0100;
const SYNCHRONIZE = 0x00100000;
const ERROR_INVALID_PARAMETER = 87;
const WAIT_OBJECT_0 = 0;
const STILL_ACTIVE = 259;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64/arm64): 144 bytes, LimitFlags at offset 16.
const JOB_EXTENDED_LIMITS = 9;
const JOB_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const kernelSymbols = {
	CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.i64 },
	Process32FirstW: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
	Process32NextW: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
	OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i64 },
	GetLastError: { args: [], returns: FFIType.u32 },
	WaitForSingleObject: { args: [FFIType.i64, FFIType.u32], returns: FFIType.u32 },
	GetExitCodeProcess: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
	GetProcessTimes: { args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	GetSystemTimeAsFileTime: { args: [FFIType.ptr], returns: FFIType.void },
	TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 },
	CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
	CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
	SetInformationJobObject: { args: [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
	AssignProcessToJobObject: { args: [FFIType.i64, FFIType.i64], returns: FFIType.i32 },
	TerminateJobObject: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 },
} as const;
let kernel: Library<typeof kernelSymbols>["symbols"] | undefined;

export interface WindowsJob {
	/** Force-end every process still in the job. */
	terminate(): void;
	/** Release the job and end every remaining member (also happens if the owner dies). */
	close(): void;
}

/**
 * Put a process into a new job object. Everything it starts from then on stays in the job, even
 * after it or an intermediate parent has exited and no parent link leads there any more.
 * Undefined when the job cannot be configured or the process cannot be assigned.
 */
export function createWindowsJob(pid: number): WindowsJob | undefined {
	const k = (kernel ??= dlopen("kernel32.dll", kernelSymbols).symbols);
	const target = BigInt(k.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid));
	if (target === 0n) return undefined;
	try {
		const job = BigInt(k.CreateJobObjectW(null, null));
		if (job === 0n) return undefined;
		const limits = Buffer.alloc(144);
		limits.writeUInt32LE(JOB_LIMIT_KILL_ON_JOB_CLOSE, 16);
		if (!k.SetInformationJobObject(job, JOB_EXTENDED_LIMITS, ptr(limits), limits.length) ||
			!k.AssignProcessToJobObject(job, target)) {
			k.CloseHandle(job);
			return undefined;
		}
		return {
			terminate: () => void k.TerminateJobObject(job, 1),
			close: () => void k.CloseHandle(job),
		};
	} finally {
		k.CloseHandle(target);
	}
}

/** Bun may not have delivered the exit event yet. Only a confirmed exit waives job ownership. */
export function windowsProcessExited(pid: number): boolean {
	const k = (kernel ??= dlopen("kernel32.dll", kernelSymbols).symbols);
	const handle = BigInt(k.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
	if (handle === 0n) return k.GetLastError() === ERROR_INVALID_PARAMETER;
	try {
		// The exit code can already be set while the kernel is still tearing down the process.
		const code = new Uint32Array(1);
		return (k.GetExitCodeProcess(handle, ptr(code)) !== 0 && code[0] !== STILL_ACTIVE) ||
			k.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0;
	} finally {
		k.CloseHandle(handle);
	}
}

/**
 * Force-end a Windows process and every descendant now. Returns false when the root
 * cannot be opened (already gone), in which case nothing is ended.
 *
 * `taskkill /T` first collects account and session details for every process on the
 * host (3.5 s with ~1,200 processes), and the helper tree kept running that long past
 * a deadline. One Toolhelp snapshot gives the parent links in milliseconds. A
 * descendant is ended only when it existed at the snapshot and was created no earlier
 * than its parent, so a recycled parent PID never pulls in an unrelated process.
 * Handles to the whole tree are held before anything is ended; the root goes first so
 * it cannot start anything new.
 */
export function terminateWindowsTree(rootPid: number): boolean {
	if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64"))
		throw new Error("windows_process_tree_unavailable");
	const k = (kernel ??= dlopen("kernel32.dll", kernelSymbols).symbols);
	const snapshot = BigInt(k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
	if (snapshot === -1n || snapshot === 0n) throw new Error("windows_process_snapshot_refused");
	// FILETIME slots: creation, exit, kernel, user (GetProcessTimes); [0] also takes the snapshot time.
	const times = new BigUint64Array(4);
	k.GetSystemTimeAsFileTime(times);
	const snapshotTime = times[0]!;
	const children = new Map<number, number[]>();
	try {
		const entry = new Uint8Array(ENTRY_SIZE);
		const view = new DataView(entry.buffer);
		view.setUint32(0, ENTRY_SIZE, true);
		for (let more = k.Process32FirstW(snapshot, entry); more; more = k.Process32NextW(snapshot, entry)) {
			const pid = view.getUint32(8, true);
			const parent = view.getUint32(32, true);
			if (pid === parent) continue;
			const siblings = children.get(parent);
			if (siblings) siblings.push(pid);
			else children.set(parent, [pid]);
		}
	} finally {
		k.CloseHandle(snapshot);
	}
	const open = (pid: number): { handle: bigint; created: bigint } | undefined => {
		const handle = BigInt(k.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
		if (handle === 0n) return undefined;
		if (!k.GetProcessTimes(handle, ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
			k.CloseHandle(handle);
			return undefined;
		}
		return { handle, created: times[0]! };
	};
	const root = open(rootPid);
	if (!root) return false;
	const tree = [root];
	try {
		const queue = [{ pid: rootPid, created: root.created }];
		const seen = new Set([rootPid]);
		for (let next = queue.shift(); next; next = queue.shift())
			for (const pid of children.get(next.pid) ?? []) {
				if (seen.has(pid)) continue;
				seen.add(pid);
				const child = open(pid);
				if (!child) continue;
				if (child.created < next.created || child.created > snapshotTime) {
					k.CloseHandle(child.handle);
					continue;
				}
				tree.push(child);
				queue.push({ pid, created: child.created });
			}
		for (const { handle } of tree) k.TerminateProcess(handle, 1);
	} finally {
		for (const { handle } of tree) k.CloseHandle(handle);
	}
	return true;
}
