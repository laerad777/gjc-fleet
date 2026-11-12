import { resolve, join } from "node:path";
import { mkdir, realpath } from "node:fs/promises";
import { applyInput, importRepository, validateInputPackage } from "./inputs";
import { validateNode, canonicalJson, demand, object } from "./core";
import type { NodeConfig } from "./contracts";
import {
	prepareWorkspace,
	collectResult,
	testWorkspace,
	type WorkspaceIdentity,
} from "./workspace";

/** One request, one response, then exit. This is a filesystem adapter, not an agent or service. */
export async function nodeOperation(
	node: NodeConfig,
	request: any,
): Promise<unknown> {
	validateNode(node);
	demand(
		node.os === process.platform && node.arch === process.arch,
		"NODE_PLATFORM_MISMATCH",
		"Configured node platform does not match this helper process",
	);
	object(request);
	if (request.action === "prepare") {
		const p = request.input;
		object(p);
		demand(
			Object.keys(p).every((k) =>
				[
					"taskId",
					"attemptId",
					"nodeId",
					"inputDigest",
					"repoId",
					"baseCommit",
					"inputPackage",
				].includes(k),
			),
			"INVALID_INPUT",
			"Unexpected preparation field",
		);
		demand(
			p.nodeId === node.id &&
				typeof p.repoId === "string" &&
				Object.hasOwn(node.roots, p.repoId),
			"ROOT_DENIED",
			"Repository not allowlisted",
		);
		for (const id of [p.taskId, p.attemptId])
			demand(
				typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id),
				"INVALID_INPUT",
				"Safe task and attempt identifiers required",
			);
		let repo = node.roots[p.repoId]!;
		const pkg = p.inputPackage;
		if (pkg !== undefined) {
			validateInputPackage(pkg);
			demand(
				pkg.repoId === p.repoId &&
					pkg.baseCommit === p.baseCommit &&
					pkg.authorization?.digest === pkg.digest,
				"INPUT_AUTHORIZATION",
				"Exact authorized input package required",
			);
			if (pkg.objects) {
				await mkdir(node.workspaceRoot, { recursive: true, mode: 0o700 });
				demand(
					(await realpath(node.workspaceRoot)) === resolve(node.workspaceRoot),
					"ROOT_DENIED",
					"Canonical workspace root required",
				);
				const inputRoot = join(node.workspaceRoot, ".inputs");
				await mkdir(inputRoot, { recursive: true, mode: 0o700 });
				demand(
					(await realpath(inputRoot)) === resolve(inputRoot),
					"ROOT_DENIED",
					"Canonical input repository root required",
				);
				repo = await importRepository(
					join(inputRoot, String(p.taskId) + "-" + String(p.attemptId)),
					pkg,
				);
			}
		}
		const identity = await prepareWorkspace({
			...p,
			repo,
			...(pkg ? { inputPackageDigest: pkg.digest } : {}),
			workspaceRoot: node.workspaceRoot,
		} as any);
		if (pkg) await applyInput(identity, pkg);
		return identity;
	}
	const identity = request.identity as WorkspaceIdentity;
	demand(
		identity && identity.schemaVersion === 1 && identity.nodeId === node.id,
		"IDENTITY_MISMATCH",
		"Exact node identity required",
	);
	for (const id of [identity.taskId, identity.attemptId])
		demand(
			typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id),
			"INVALID_INPUT",
			"Invalid task identity",
		);
	demand(
		identity.path ===
			join(node.workspaceRoot, identity.taskId + "-" + identity.attemptId) &&
			(Object.values(node.roots).some(
				(root) => resolve(root) === identity.repo,
			) ||
				(/^[a-f0-9]{64}$/.test(identity.inputPackageDigest ?? "") &&
					identity.repo ===
						join(
							node.workspaceRoot,
							".inputs",
							identity.taskId + "-" + identity.attemptId,
						))),
		"ROOT_DENIED",
		"Workspace not bound to allowlisted root",
	);
	if (request.action === "collect")
		return collectResult(identity, request.tests ?? []);
	if (request.action === "test") return testWorkspace(identity, request.argv);
	throw new Error("unsupported_node_operation");
}
export async function oneShot(
	command: string,
	args: string[],
	request: unknown,
): Promise<any> {
	const child = Bun.spawn([command, ...args], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	child.stdin.write(JSON.stringify(request));
	child.stdin.end();
	const timer = setTimeout(() => child.kill(), 120000);
	async function bounded(stream: ReadableStream<Uint8Array>, limit: number) {
		const reader = stream.getReader();
		let total = 0;
		const parts: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.length;
			if (total > limit) {
				child.kill();
				throw new Error("node_output_limit");
			}
			parts.push(value);
		}
		return Buffer.concat(parts).toString();
	}
	try {
		const [stdout, , exit] = await Promise.all([
			bounded(child.stdout, 32 * 1024 * 1024),
			bounded(child.stderr, 1024 * 1024),
			child.exited,
		]);
		if (exit !== 0) throw new Error("node_transport_failed");
		const result = JSON.parse(stdout);
		if (!result.ok) throw new Error("node_operation_refused");
		return result.value;
	} finally {
		clearTimeout(timer);
	}
}
if (import.meta.main) {
	try {
		const config = process.argv[2];
		if (!config) throw new Error("node_config_required");
		const node = await Bun.file(resolve(config)).json();
		let size = 0;
		const chunks: Uint8Array[] = [];
		for await (const part of Bun.stdin.stream()) {
			size += part.length;
			if (size > 32 * 1024 * 1024) throw new Error("node_request_limit");
			chunks.push(part);
		}
		const request = JSON.parse(Buffer.concat(chunks).toString());
		const value = await nodeOperation(node, request);
		console.log(canonicalJson({ ok: true, value }));
	} catch {
		console.log(JSON.stringify({ ok: false, error: "node_operation_refused" }));
		process.exitCode = 1;
	}
}
