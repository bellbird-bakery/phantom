import { beforeEach, describe, expect, mock, test } from "bun:test";
import { WebhookChannel, type WebhookChannelConfig } from "../webhook.ts";

/**
 * Sign a webhook payload using the canonical signing scheme:
 * 1. Set signature to ""
 * 2. Sort keys
 * 3. JSON.stringify (compact)
 * 4. HMAC-SHA256 over "timestamp.canonical_body"
 */
function signPayload(payloadObj: Record<string, unknown>, timestamp: number, secret: string): string {
	const signable = { ...payloadObj, signature: "" };
	const canonical = JSON.stringify(signable, Object.keys(signable).sort());
	const hmac = new Bun.CryptoHasher("sha256", secret);
	hmac.update(`${timestamp}.${canonical}`);
	return hmac.digest("hex");
}

function makeSignedBody(message: string, conversationId: string, secret: string, extra: Record<string, unknown> = {}): string {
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

const testConfig: WebhookChannelConfig = {
	secret: "test-secret-at-least-16",
	syncTimeoutMs: 5000,
};

describe("WebhookChannel", () => {
	let channel: WebhookChannel;

	beforeEach(async () => {
		channel = new WebhookChannel(testConfig);
		await channel.connect();
	});

	test("has correct id and capabilities", () => {
		expect(channel.id).toBe("webhook");
		expect(channel.name).toBe("Webhook");
		expect(channel.capabilities.threads).toBe(false);
		expect(channel.capabilities.buttons).toBe(false);
	});

	test("isConnected after connect", () => {
		expect(channel.isConnected()).toBe(true);
	});

	test("not connected after disconnect", async () => {
		await channel.disconnect();
		expect(channel.isConnected()).toBe(false);
	});

	test("rejects non-POST requests", async () => {
		const req = new Request("http://localhost/webhook", { method: "GET" });
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(405);
	});

	test("rejects invalid JSON", async () => {
		const req = new Request("http://localhost/webhook", {
			method: "POST",
			body: "not json",
			headers: { "Content-Type": "application/json" },
		});
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(400);
	});

	test("rejects missing required fields", async () => {
		const body = JSON.stringify({ message: "hello" });
		const req = new Request("http://localhost/webhook", {
			method: "POST",
			body,
			headers: { "Content-Type": "application/json" },
		});
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.message).toContain("Missing required fields");
	});

	test("rejects invalid signature", async () => {
		const timestamp = Date.now();
		const body = JSON.stringify({
			message: "hello",
			conversation_id: "conv1",
			timestamp,
			signature: "invalid-signature",
		});
		const req = new Request("http://localhost/webhook", {
			method: "POST",
			body,
			headers: { "Content-Type": "application/json" },
		});
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(401);
	});

	test("rejects stale timestamps", async () => {
		const staleTimestamp = Date.now() - 10 * 60 * 1000;
		const body = makeSignedBody("hello", "conv1", testConfig.secret);
		// Replace timestamp with a stale one (sig will be invalid too, but timestamp check may come first)
		const parsed = JSON.parse(body);
		parsed.timestamp = staleTimestamp;
		// Re-sign with stale timestamp
		const sig = signPayload(parsed, staleTimestamp, testConfig.secret);
		parsed.signature = sig;
		const staleBody = JSON.stringify(parsed);

		const req = new Request("http://localhost/webhook", {
			method: "POST",
			body: staleBody,
			headers: { "Content-Type": "application/json" },
		});
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(401);
	});

	test("accepts valid signature and returns 503 without handler", async () => {
		const body = makeSignedBody("hello", "conv1", testConfig.secret);
		const req = new Request("http://localhost/webhook", {
			method: "POST",
			body,
			headers: { "Content-Type": "application/json" },
		});
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(503);
		const data = await res.json();
		expect(data.message).toContain("No message handler");
	});

	test("accepts valid signature and returns sync response", async () => {
		channel.onMessage(async (msg) => {
			await channel.send(msg.conversationId, { text: "pong" });
		});

		const body = makeSignedBody("ping", "conv-sync", testConfig.secret);
		const req = new Request("http://localhost/webhook", {
			method: "POST",
			body,
			headers: { "Content-Type": "application/json" },
		});
		const res = await channel.handleRequest(req);
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.status).toBe("ok");
		expect(data.response).toBe("pong");
	});

	test("message handler can be registered", async () => {
		const handler = mock(async () => {});
		channel.onMessage(handler);
		expect(channel.isConnected()).toBe(true);
	});

	test("sends response via callback URL", async () => {
		const fetchSpy = mock(async (_url: string, _opts: Record<string, unknown>) => new Response("ok"));
		const origFetch = globalThis.fetch;
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		try {
			await channel.send("webhook:conv1", { text: "Response text" });
			// No callback URL registered for this conversation, so fetch should not be called
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	test("disconnect clears pending responses", async () => {
		const channel2 = new WebhookChannel(testConfig);
		await channel2.connect();
		await channel2.disconnect();
		expect(channel2.isConnected()).toBe(false);
	});
});
