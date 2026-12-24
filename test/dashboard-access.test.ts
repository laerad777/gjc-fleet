import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboardServer } from "../src/dashboard";
import { FleetStore } from "../src/store";

async function withDashboard(bind: string, run: (base: string, port: number, logged: () => string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "dash-access-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	const lines: string[] = [];
	const spy = spyOn(console, "error").mockImplementation((...args) => void lines.push(args.join(" ")));
	const server = startDashboardServer(store, 0, bind, { probeNodes: false });
	try {
		await run(`http://127.0.0.1:${server.port}`, server.port!, () => lines.join("\n"));
	} finally {
		server.stop(true);
		spy.mockRestore();
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
}

test("a loopback dashboard refuses a rebound host name on every route", () =>
	withDashboard("127.0.0.1", async (base, port) => {
		const rebound = `rebind.example:${port}`;
		for (const path of ["/", "/api/state", "/api/task/x", "/ws"]) {
			const response = await fetch(base + path, { headers: { Host: rebound, Origin: `http://${rebound}` } });
			expect([path, response.status]).toEqual([path, 403]);
		}
		for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, "192.0.2.7:9000"])
			expect([host, (await fetch(base + "/api/state", { headers: { Host: host } })).status]).toEqual([host, 200]);
	}));

test("a non-loopback dashboard serves nothing without the token it printed", () =>
	withDashboard("0.0.0.0", async (base, _port, logged) => {
		const routes = ["/", "/api/state", "/api/task/x", "/ws"];
		for (const path of routes) expect([path, (await fetch(base + path, { headers: { Origin: base } })).status]).toEqual([path, 401]);
		const signIn = /"signInPath":"([^"]+)"/.exec(logged())?.[1];
		expect(signIn).toStartWith("/?token=");
		expect((await fetch(base + "/?token=wrong", { redirect: "manual" })).status).toBe(401);

		const signedIn = await fetch(base + signIn, { redirect: "manual" });
		expect([signedIn.status, signedIn.headers.get("location")]).toEqual([303, "/"]);
		const setCookie = signedIn.headers.get("set-cookie")!;
		expect(setCookie).toContain("HttpOnly");
		const headers = { Cookie: setCookie.split(";")[0]!, Origin: base };
		const statuses = await Promise.all(routes.map(async (path) => (await fetch(base + path, { headers })).status));
		expect(statuses).toEqual([200, 200, 404, 426]);
		expect((await fetch(base + "/api/state", { headers: { Cookie: headers.Cookie + "x" } })).status).toBe(401);
	}));
