import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { runMigrations } from "../../db/migrate.ts";
import { WebhookChannel, type WebhookChannelConfig } from "../webhook.ts";

function signPayload(payloadObj: Record<string, unknown>, timestamp: number, secret: string): string {
	const signable = { ...payloadObj, signature: "" };
	const canonical = JSON.stringify(signable, Object.keys(signable).sort());
	const hmac = new Bun.CryptoHasher("sha256", secret);
	hmac.update(`${timestamp}.${canonical}`);
	return hmac.digest("hex");
}

function makeSignedBody(
	message: string,
	conversationId: string,
	secret: string,
	extra: Record<string, unknown> = {},
): string {
	const timestamp = Date.now();
	const payloadObj: Record<string, unknown> = {
		message,
		conversation_id: conversationId,
		timestamp,
		signature: "",
		...extra,
	};
	const sig = signPayload(payloadObj, timestamp, secret);
	payloadObj.signature = sig;
	return JSON.stringify(payloadObj);
}

const SECRET = "test-webhook-secret-key";
const testConfig: WebhookChannelConfig = {
	secret: SECRET,
	syncTimeoutMs: 500,
};

describe("WebhookChannel polling", () => {
	let channel: WebhookChannel;
	let db: Database;

	beforeEach(async () => {
		db = new Database(":memory:");
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA foreign_keys = ON");
		runMigrations(db);

		channel = new WebhookChannel(testConfig, db);
		await channel.connect();
	});

	describe("handlePoll", () => {
		test("returns 404 for unknown task_id", async () => {
			const req = new Request("http://localhost/webhook/poll/nonexistent-id", { method: "GET" });
			const res = await channel.handleRequest(req);
			expect(res.status).toBe(404);
			const data = await res.json();
			expect(data.status).toBe("not_found");
		});

		test("returns pending status for in-progress task", async () => {
			db.run("INSERT INTO webhook_responses (id, conversation_id, status, request_text) VALUES (?, ?, 'pending', ?)", [
				"test-task-1",
				"webhook:conv1",
				"hello",
			]);

			const req = new Request("http://localhost/webhook/poll/test-task-1", { method: "GET" });
			const res = await channel.handleRequest(req);
			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.status).toBe("pending");
			expect(data.task_id).toBe("test-task-1");
			expect(data.response).toBeUndefined();
		});

		test("returns completed status with response", async () => {
			db.run(
				"INSERT INTO webhook_responses (id, conversation_id, status, request_text, response_text, completed_at) VALUES (?, ?, 'completed', ?, ?, datetime('now'))",
				["test-task-2", "webhook:conv2", "hello", "world"],
			);

			const req = new Request("http://localhost/webhook/poll/test-task-2", { method: "GET" });
			const res = await channel.handleRequest(req);
			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.status).toBe("completed");
			expect(data.response).toBe("world");
			expect(data.completed_at).toBeDefined();
		});

		test("returns failed status with error", async () => {
			db.run(
				"INSERT INTO webhook_responses (id, conversation_id, status, request_text, error_message, completed_at) VALUES (?, ?, 'failed', ?, ?, datetime('now'))",
				["test-task-3", "webhook:conv3", "hello", "something broke"],
			);

			const req = new Request("http://localhost/webhook/poll/test-task-3", { method: "GET" });
			const res = await channel.handleRequest(req);
			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.status).toBe("failed");
			expect(data.error).toBe("something broke");
		});
	});

	describe("async polling mode", () => {
		test("async request returns 202 and polling completes after send()", async () => {
			channel.onMessage(async (msg) => {
				// Simulate agent processing delay then responding
				await channel.send(msg.conversationId, { text: "agent response" });
			});

			const body = makeSignedBody("test async", "async-conv", SECRET, { async: true });
			const req = new Request("http://localhost/webhook", {
				method: "POST",
				body,
				headers: { "Content-Type": "application/json" },
			});
			const res = await channel.handleRequest(req);
			expect(res.status).toBe(202);
			const data = await res.json();
			expect(data.status).toBe("accepted");
			expect(data.task_id).toBeDefined();

			// Wait a tick for the fire-and-forget handler to complete
			await new Promise((r) => setTimeout(r, 50));

			// Poll for the result
			const pollReq = new Request(`http://localhost/webhook/poll/${data.task_id}`, { method: "GET" });
			const pollRes = await channel.handleRequest(pollReq);
			expect(pollRes.status).toBe(200);
			const pollData = await pollRes.json();
			expect(pollData.status).toBe("completed");
			expect(pollData.response).toBe("agent response");
		});

		test("error during processing marks task as failed in DB", async () => {
			channel.onMessage(async () => {
				throw new Error("agent crashed");
			});

			const body = makeSignedBody("will fail", "fail-conv", SECRET, { async: true });
			const req = new Request("http://localhost/webhook", {
				method: "POST",
				body,
				headers: { "Content-Type": "application/json" },
			});
			const res = await channel.handleRequest(req);
			expect(res.status).toBe(202);
			const data = await res.json();

			// Wait for the error handler to run
			await new Promise((r) => setTimeout(r, 50));

			const pollReq = new Request(`http://localhost/webhook/poll/${data.task_id}`, { method: "GET" });
			const pollRes = await channel.handleRequest(pollReq);
			expect(pollRes.status).toBe(200);
			const pollData = await pollRes.json();
			expect(pollData.status).toBe("failed");
			expect(pollData.error).toBe("agent crashed");
		});
	});

	describe("cleanup", () => {
		test("old completed responses are cleaned up on connect", async () => {
			db.run(
				"INSERT INTO webhook_responses (id, conversation_id, status, request_text, response_text, completed_at) VALUES (?, ?, 'completed', ?, ?, ?)",
				["old-task", "webhook:old", "old msg", "old resp", "2020-01-01T00:00:00.000Z"],
			);

			db.run(
				"INSERT INTO webhook_responses (id, conversation_id, status, request_text, response_text, completed_at) VALUES (?, ?, 'completed', ?, ?, datetime('now'))",
				["new-task", "webhook:new", "new msg", "new resp"],
			);

			const channel2 = new WebhookChannel(testConfig, db);
			await channel2.connect();

			const old = db.query("SELECT id FROM webhook_responses WHERE id = ?").get("old-task");
			const recent = db.query("SELECT id FROM webhook_responses WHERE id = ?").get("new-task");
			expect(old).toBeNull();
			expect(recent).not.toBeNull();
		});
	});

	describe("without database", () => {
		test("polling returns 503 when no DB configured", async () => {
			const noDB = new WebhookChannel(testConfig);
			await noDB.connect();

			const req = new Request("http://localhost/webhook/poll/some-id", { method: "GET" });
			const res = await noDB.handleRequest(req);
			expect(res.status).toBe(503);
			const data = await res.json();
			expect(data.message).toContain("no database");
		});
	});
});
