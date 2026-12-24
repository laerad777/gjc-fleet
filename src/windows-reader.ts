import { dlopen, FFIType, type Library } from "bun:ffi";
import { win32 } from "node:path";

export interface WindowsFileInfo {
	attributes: number;
	volume: number;
	fileId: string;
	size: number;
	links: number;
	writeTime: string;
	mode: number;
}
export interface WindowsFileApi {
	open(path: string, directory: boolean, access?: number): bigint;
	info(handle: bigint): WindowsFileInfo;
	path(handle: bigint): string;
	read(handle: bigint, limit: number): Buffer;
	close(handle: bigint): void;
}
/** A `windows_*` refusal: the file it was about (relative to the root) and, for a failed call, `GetLastError`. */
export interface WindowsRefusal extends Error {
	relativePath?: string;
	win32Error?: number;
}
function canonicalPath(path: string): string {
	const value = path.startsWith("\\\\?\\") ? path.slice(4) : path;
	if (!/^[A-Za-z]:\\/.test(value) || value.includes("\0"))
		throw new Error("windows_local_drive_required");
	return win32.normalize(value).replace(/\\+$/, "");
}
export function readWindowsAnchoredFile(
	root: string,
	parts: string[],
	limit: number,
	api: WindowsFileApi = kernelApi(),
): { bytes: Buffer; mode: number } {
	if (
		!Number.isSafeInteger(limit) ||
		limit < 0 ||
		limit > 16 * 1024 * 1024 ||
		!parts.length ||
		parts.length > 256 ||
		parts.some(
			(p) =>
				!p ||
				p === "." ||
				p === ".." ||
				/[\\/\x00-\x1f\x7f:<>"|?*]/.test(p) ||
				/[. ]$/.test(p) ||
				/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$) *(\.|$)/i.test(p),
		)
	)
		throw new Error("unsafe_artifact_path");
	canonicalPath(root);
	const handles: bigint[] = [];
	try {
		const rootHandle = api.open(root, true);
		handles.push(rootHandle);
		const rootInfo = api.info(rootHandle);
		if (!(rootInfo.attributes & 0x10) || rootInfo.attributes & 0x400)
			throw new Error("unsafe_windows_root");
		const rootPath = canonicalPath(api.path(rootHandle));
		if (rootPath !== canonicalPath(root))
			throw new Error("unsafe_windows_root");
		const fileHandle = api.open(win32.join(root, ...parts), false);
		handles.push(fileHandle);
		const before = api.info(fileHandle);
		const filePath = canonicalPath(api.path(fileHandle));
		if (
			filePath !== canonicalPath(win32.join(rootPath, ...parts)) ||
			before.volume !== rootInfo.volume ||
			before.attributes & (0x10 | 0x400) ||
			before.links !== 1 ||
			!Number.isSafeInteger(before.size) ||
			before.size < 0 ||
			before.size > limit
		)
			throw new Error("unsafe_windows_artifact");
		const bytes = api.read(fileHandle, before.size + 1);
		const after = api.info(fileHandle);
		if (
			bytes.length !== before.size ||
			JSON.stringify(before) !== JSON.stringify(after) ||
			canonicalPath(api.path(fileHandle)) !== filePath ||
			canonicalPath(api.path(rootHandle)) !== rootPath
		)
			throw new Error("windows_artifact_changed");
		return { bytes, mode: before.mode };
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("windows_"))
			(error as WindowsRefusal).relativePath = parts.join("/");
		throw error;
	} finally {
		for (const handle of handles.reverse()) api.close(handle);
	}
}
const appendSymbols = {
	CreateFileW: {
		args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.i64],
		returns: FFIType.i64,
	},
	WriteFile: {
		args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
		returns: FFIType.i32,
	},
} as const;
let appendKernel: Library<typeof appendSymbols>["symbols"] | undefined;
/**
 * Append to a file, creating it when missing, without following a link at its name: a reparse point
 * is opened as itself. `admit` sees what was opened and throws to refuse it; nothing is written then.
 * Writers share the file and each write lands whole at its end.
 */
export async function appendWindowsFile(path: string, bytes: Buffer, admit: (info: WindowsFileInfo) => unknown): Promise<void> {
	const api = kernelApi();
	const symbols = (appendKernel ??= dlopen("kernel32.dll", appendSymbols).symbols);
	// FILE_APPEND_DATA | FILE_READ_ATTRIBUTES, share read|write, OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT.
	const handle = BigInt(symbols.CreateFileW(Buffer.from(nativePath(path) + "\0", "utf16le"), 0x84, 3, null, 4, 0x00200000, 0n));
	if (handle === -1n || handle === 0n) throw new Error("windows_open_refused");
	try {
		await admit(api.info(handle));
		const written = Buffer.alloc(4);
		if (!symbols.WriteFile(handle, bytes, bytes.length, written, null) || written.readUInt32LE(0) !== bytes.length)
			throw new Error("windows_write_refused");
	} finally {
		api.close(handle);
	}
}
/** CreateFileW otherwise relies on the host's long-path opt-in for local drives. */
function nativePath(path: string): string {
	return path.length >= 260 && /^[A-Za-z]:\\/.test(path) ? win32.toNamespacedPath(path) : path;
}
let implementation: WindowsFileApi | undefined;
export function kernelApi(): WindowsFileApi {
	if (
		process.platform !== "win32" ||
		(process.arch !== "x64" && process.arch !== "arm64")
	)
		throw new Error("windows_native_reader_unavailable");
	if (implementation) return implementation;
	const { symbols } = dlopen("kernel32.dll", {
		CreateFileW: {
			args: [
				FFIType.ptr,
				FFIType.u32,
				FFIType.u32,
				FFIType.ptr,
				FFIType.u32,
				FFIType.u32,
				FFIType.i64,
			],
			returns: FFIType.i64,
		},
		GetFileInformationByHandle: {
			args: [FFIType.i64, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetFinalPathNameByHandleW: {
			args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.u32],
			returns: FFIType.u32,
		},
		GetFileType: { args: [FFIType.i64], returns: FFIType.u32 },
		ReadFile: {
			args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
		GetLastError: { args: [], returns: FFIType.u32 },
	});
	/** Call right after the failed kernel call, before anything else can replace the error code. */
	const failed = (reason: string) => Object.assign(new Error(reason), { win32Error: symbols.GetLastError() });
	// Scratch buffers are safe to reuse across synchronous FFI calls because
	// every method copies out its result before returning.
	const infoBuffer = Buffer.alloc(52);
	const pathBuffer = Buffer.alloc(32768 * 2);
	const countBuffer = Buffer.alloc(4);
	implementation = {
		open(path, directory, access) {
			const utf16 = Buffer.from(nativePath(path) + "\0", "utf16le");
			// No write/delete sharing: existing or new writers/renamers conflict.
			// OPEN_REPARSE_POINT refuses to follow a leaf reparse point; final
			// handle paths below also detect any intermediate junction redirect.
			const handle = BigInt(
				symbols.CreateFileW(
					utf16,
					access ?? (directory ? 0x80 : 0x80000000),
					1,
					null,
					3,
					0x00200000 | (directory ? 0x02000000 : 0x08000000),
					0n,
				),
			);
			if (handle === -1n || handle === 0n)
				throw failed("windows_open_refused");
			return handle;
		},
		info(handle) {
			if (symbols.GetFileType(handle) !== 1) throw new Error("windows_file_info_refused");
			if (!symbols.GetFileInformationByHandle(handle, infoBuffer))
				throw failed("windows_file_info_refused");
			return {
				attributes: infoBuffer.readUInt32LE(0),
				volume: infoBuffer.readUInt32LE(28),
				fileId: infoBuffer.subarray(44, 52).toString("hex"),
				size: infoBuffer.readUInt32LE(32) * 2 ** 32 + infoBuffer.readUInt32LE(36),
				links: infoBuffer.readUInt32LE(40),
				writeTime: infoBuffer.subarray(20, 28).toString("hex"),
				mode: infoBuffer.readUInt32LE(0) & 1 ? 0o444 : 0o644,
			};
		},
		path(handle) {
			const count = symbols.GetFinalPathNameByHandleW(
				handle,
				pathBuffer,
				32768,
				0,
			) as number;
			if (!count) throw failed("windows_final_path_refused");
			if (count >= 32768) throw new Error("windows_final_path_refused");
			return pathBuffer.subarray(0, count * 2).toString("utf16le");
		},
		read(handle, limit) {
			const buffer = Buffer.alloc(limit);
			let total = 0;
			while (total < limit) {
				if (
					!symbols.ReadFile(
						handle,
						buffer.subarray(total),
						limit - total,
						countBuffer,
						null,
					)
				)
					throw failed("windows_read_refused");
				const n = countBuffer.readUInt32LE(0);
				if (!n) break;
				total += n;
			}
			return buffer.subarray(0, total);
		},
		close(handle) {
			if (!symbols.CloseHandle(handle)) throw new Error("windows_close_failed");
		},
	};
	return implementation;
}
