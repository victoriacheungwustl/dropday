import { describe, expect, it } from "vitest";
import { signAdmission, verifyAdmission } from "../src/engine/token";

const SECRET = "test-secret";
const expected = { eventId: "e1", userId: "u1" };

describe("admission token", () => {
  it("accepts a valid token", async () => {
    const token = await signAdmission({ ...expected, exp: 2000 }, SECRET);
    expect(await verifyAdmission(token, SECRET, expected, 1000)).toMatchObject({ ok: true });
  });

  it("rejects expired, wrong-user, wrong-event, tampered and wrong-secret tokens", async () => {
    const token = await signAdmission({ ...expected, exp: 2000 }, SECRET);
    expect(await verifyAdmission(token, SECRET, expected, 2000)).toMatchObject({ ok: false, reason: "expired" });
    expect(await verifyAdmission(token, SECRET, { ...expected, userId: "u2" }, 1000)).toMatchObject({ ok: false });
    expect(await verifyAdmission(token, SECRET, { ...expected, eventId: "e2" }, 1000)).toMatchObject({ ok: false });
    expect(await verifyAdmission(token, "other", expected, 1000)).toMatchObject({ ok: false, reason: "bad signature" });

    const [payload, sig] = token.split(".");
    const forged = btoa(JSON.stringify({ ...expected, exp: 9e15 })).replace(/=+$/, "");
    expect(await verifyAdmission(`${forged}.${sig}`, SECRET, expected, 1000)).toMatchObject({ ok: false });
    expect(await verifyAdmission(payload, SECRET, expected, 1000)).toMatchObject({ ok: false });
    expect(await verifyAdmission(null, SECRET, expected, 1000)).toMatchObject({ ok: false });
  });
});
