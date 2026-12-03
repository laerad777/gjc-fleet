import { resolve } from 'node:path';
import { publishDashboardSnapshot } from './dashboard.ts';
import { TaskLedger, type Initial, type Observation, type Spec } from './ledger.ts';
import { DEFAULT_ROOT } from './storage.ts';

const [command, ...args] = Bun.argv.slice(2);
const ledger = new TaskLedger(resolve(process.env.FLEET_TASK_LEDGER_ROOT ?? DEFAULT_ROOT));
try {
	if (command === 'create' && args.length === 1) {
		const input = await Bun.file(args[0]!).json() as { spec: Spec; initial: Initial };
		await ledger.create(input.spec, input.initial);
	} else if (command === 'observe' && args.length === 2) {
		const event = await Bun.file(args[1]!).json() as Observation;
		console.log(JSON.stringify(await ledger.observe(args[0]!, event)));
	} else if (command === 'status' && args.length === 1) {
		console.log(JSON.stringify(await ledger.current(args[0]!)));
	} else if (command === 'dashboard-snapshot' && args.length >= 2) {
		const [out, ...tasks] = args;
		console.log(JSON.stringify(await publishDashboardSnapshot(ledger, tasks, out!, Date.now())));
	} else {
		throw new Error('usage: create INPUT.json | observe TASK INPUT.json | status TASK | dashboard-snapshot OUT TASK...');
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
