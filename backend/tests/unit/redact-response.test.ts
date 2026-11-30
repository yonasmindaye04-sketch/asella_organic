/**
 * backend/tests/unit/redact-response.test.ts
 * Asella Organic — response redaction tests
 *
 * ZAP finding: "Timestamp Disclosure – Unix" (Low).
 * See backend/src/lib/redact.ts and ZAP_MITIGATION_PLAN.md §9.
 */

import { describe, it, expect } from "@jest/globals";
import express from "express";
import request from "supertest";
import { isUnixEpoch, redactUnixTimestamps, safeJson, EPOCH_MIN, EPOCH_MAX } from "../../src/lib/redact.js";
import { redactResponse } from "../../src/middleware/redactResponse.js";

describe("isUnixEpoch", () => {
  it("accepts a seconds timestamp", () => {
    expect(isUnixEpoch(1_700_000_000)).toBe(true);
  });

  it("accepts a milliseconds timestamp", () => {
    expect(isUnixEpoch(1_700_000_000_000)).toBe(true);
  });

  it("accepts the boundaries of the band", () => {
    expect(isUnixEpoch(EPOCH_MIN)).toBe(true);
    expect(isUnixEpoch(EPOCH_MAX)).toBe(true);
  });

  it("rejects a small number", () => {
    expect(isUnixEpoch(42)).toBe(false);
    expect(isUnixEpoch(0)).toBe(false);
  });

  it("rejects a price-like number", () => {
    expect(isUnixEpoch(1250.5)).toBe(false);
  });

  it("rejects a string", () => {
    expect(isUnixEpoch("1700000000")).toBe(false);
  });

  it("rejects null and undefined", () => {
    expect(isUnixEpoch(null)).toBe(false);
    expect(isUnixEpoch(undefined)).toBe(false);
  });
});

describe("redactUnixTimestamps", () => {
  it("strips a numeric epoch under a timestamp key", () => {
    expect(redactUnixTimestamps({ exp: 1_700_000_000 })).toEqual({ exp: null });
  });

  it("keeps an ISO date string", () => {
    const iso = "2026-11-29T13:28:50.000Z";
    expect(redactUnixTimestamps({ createdAt: iso })).toEqual({ createdAt: iso });
  });

  it("keeps a number that is not an epoch", () => {
    expect(redactUnixTimestamps({ total: 1250 })).toEqual({ total: 1250 });
  });

  it("keeps a key that is not a timestamp key", () => {
    expect(redactUnixTimestamps({ amount_cents: 1_700_000_000 })).toEqual({
      amount_cents: 1_700_000_000,
    });
  });

  it("recurses into nested objects", () => {
    expect(
      redactUnixTimestamps({ user: { session: { exp: 1_700_000_000 } } }),
    ).toEqual({ user: { session: { exp: null } } });
  });

  it("recurses into arrays", () => {
    expect(redactUnixTimestamps([{ exp: 1_700_000_000 }])).toEqual([{ exp: null }]);
  });

  it("passes primitives through", () => {
    expect(redactUnixTimestamps("hello")).toBe("hello");
    expect(redactUnixTimestamps(7)).toBe(7);
    expect(redactUnixTimestamps(null)).toBe(null);
  });
});

describe("safeJson", () => {
  it("survives a circular structure", () => {
    const node: Record<string, unknown> = { name: "root" };
    node.self = node;
    expect(safeJson(node)).toEqual({ name: "root", self: "[Circular]" });
  });

  it("strips an epoch and keeps the surrounding shape", () => {
    expect(safeJson({ ok: true, exp: 1_700_000_000 })).toEqual({ ok: true, exp: null });
  });

  it("keeps a Date instance", () => {
    const when = new Date("2026-11-29T13:28:50.000Z");
    expect((safeJson({ when }) as { when: Date }).when).toBe(when);
  });
});

describe("redactResponse middleware", () => {
  const app = express();
  app.use(express.json());
  app.use(redactResponse());

  app.get("/epoch", (_req, res) => {
    res.json({ exp: 1_700_000_000, createdAt: "2026-11-29T13:28:50.000Z", total: 1250 });
  });

  app.get("/nested", (_req, res) => {
    res.json({ data: { session: { iat: 1_700_000_000, role: "admin" } } });
  });

  app.get("/text", (_req, res) => {
    res.type("text/plain").send("plain text body");
  });

  it("removes the numeric epoch from a JSON body", async () => {
    const response = await request(app).get("/epoch");
    expect(response.status).toBe(200);
    expect(response.body.exp).toBeNull();
  });

  it("keeps the ISO date and the ordinary numbers", async () => {
    const response = await request(app).get("/epoch");
    expect(response.body.createdAt).toBe("2026-11-29T13:28:50.000Z");
    expect(response.body.total).toBe(1250);
  });

  it("removes an epoch from a nested body", async () => {
    const response = await request(app).get("/nested");
    expect(response.body.data.session.iat).toBeNull();
    expect(response.body.data.session.role).toBe("admin");
  });

  it("leaves a non-JSON body alone", async () => {
    const response = await request(app).get("/text");
    expect(response.status).toBe(200);
    expect(response.text).toBe("plain text body");
  });
});
