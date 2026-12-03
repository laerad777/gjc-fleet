import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_ROOT = 'state/task-ledgers';

export function identifier(value: unknown): value is string {
	// Windows ignores case and reserves certain bare device names.
	return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/.test(value)
		&& !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
}

export function taskPath(root: string, task: string): string {
	if (!identifier(task)) throw new Error('invalid task identifier');
	return join(root, task);
}

export async function readRecord(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, 'utf8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

// The hard link publishes a complete file and never replaces an existing record.
// A crash before the link can leave only an ignored temporary file. No lock to break.
export async function publish(directory: string, name: string, value: object): Promise<boolean> {
	await mkdir(directory, { recursive: true });
	const temp = join(directory, `.${randomUUID()}.tmp`);
	await writeFile(temp, `${JSON.stringify(value)}\n`, { flag: 'wx', flush: true, mode: 0o600 });
	try {
		await link(temp, join(directory, name));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	} finally {
		await unlink(temp);
	}
}
