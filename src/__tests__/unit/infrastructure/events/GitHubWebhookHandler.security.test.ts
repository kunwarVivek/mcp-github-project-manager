import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// The secret resolver reads SECRETS_DIR once at module load, so it must be set before the import.
const secretsDir = vi.hoisted(() => {
  const nodeFs = require("node:fs") as typeof import("node:fs");
  const dir = nodeFs.mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "webhook-secret-")
  );
  process.env.SECRETS_DIR = dir;
  return dir;
});

import { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";

/**
 * Security regression tests for webhook signature validation.
 *
 * Guards against the fail-open bypass where an unconfigured WEBHOOK_SECRET
 * caused validateSignature to accept any (forged) webhook. The handler must
 * fail closed by default and only accept unsigned webhooks when the operator
 * explicitly opts in.
 */
describe("GitHubWebhookHandler signature validation (security)", () => {
  const payload = JSON.stringify({ action: "opened", number: 1 });

  const sign = (secret: string, body: string): string =>
    `sha256=${crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

  describe("no secret configured", () => {
    it("fails closed: rejects when no secret and unsigned not allowed", async () => {
      const handler = new GitHubWebhookHandler("", false);
      await expect(handler.validateSignature(payload, "sha256=anything")).resolves.toBe(false);
    });

    it("accepts unsigned only when explicitly opted in", async () => {
      const handler = new GitHubWebhookHandler("", true);
      await expect(handler.validateSignature(payload, "")).resolves.toBe(true);
    });
  });

  describe("secret configured", () => {
    const secret = "test-webhook-secret";

    it("accepts a correctly signed payload", async () => {
      const handler = new GitHubWebhookHandler(secret, false);
      await expect(handler.validateSignature(payload, sign(secret, payload))).resolves.toBe(true);
    });

    it("rejects a payload signed with the wrong secret", async () => {
      const handler = new GitHubWebhookHandler(secret, false);
      await expect(handler.validateSignature(payload, sign("wrong-secret", payload))).resolves.toBe(
        false
      );
    });

    it("rejects when signature is missing", async () => {
      const handler = new GitHubWebhookHandler(secret, false);
      await expect(handler.validateSignature(payload, "")).resolves.toBe(false);
    });

    it("rejects a tampered payload", async () => {
      const handler = new GitHubWebhookHandler(secret, false);
      const signature = sign(secret, payload);
      await expect(handler.validateSignature(`${payload}tampered`, signature)).resolves.toBe(false);
    });
  });

  describe("secret rotation", () => {
    afterAll(() => fs.rmSync(secretsDir, { recursive: true, force: true }));

    it("a rotated SECRETS_DIR/WEBHOOK_SECRET is used for the next delivery", async () => {
      const file = path.join(secretsDir, "WEBHOOK_SECRET");
      fs.writeFileSync(file, "secret-a");
      const handler = new GitHubWebhookHandler(undefined, false);
      await expect(handler.validateSignature(payload, sign("secret-a", payload))).resolves.toBe(
        true
      );

      fs.writeFileSync(file, "secret-b");

      await expect(handler.validateSignature(payload, sign("secret-b", payload))).resolves.toBe(
        true
      );
      await expect(handler.validateSignature(payload, sign("secret-a", payload))).resolves.toBe(
        false
      );
    });
  });
});
