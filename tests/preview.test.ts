// "Voir le tableau de bord": an admin's read-only preview of a client or setter space. Fictitious data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient, inviteUser, setUserActive } from "../src/lib/admin.ts";
import { login, logout, setPasswordWithToken } from "../src/lib/auth.ts";
import { clientScope } from "../src/lib/client-scope.ts";
import { seedDemo } from "../src/lib/demo.ts";
import { endPreview, isReadOnlyMethod, PREVIEW_CLIENT_USER_ID, PreviewError, previewUser, startPreview } from "../src/lib/preview.ts";

const PW = "correct horse battery";

async function setup() {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const b = await createClient(db, { name: "Client B" });
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  for (const [email, role, clientId] of [
    ["admin@runia.test", "admin", null],
    ["admin2@runia.test", "admin", null],
    ["setter@runia.test", "setter", null],
    ["a@a.test", "client", a],
  ] as const) {
    const inv = await inviteUser(db, { email, name: email.split("@")[0], role, clientId });
    await setPasswordWithToken(db, inv.token, "invite", PW);
    ids[email] = inv.userId;
    tokens[email] = (await login(db, email, PW))!.token;
  }
  await seedDemo(db, a);
  await seedDemo(db, b);
  return { db, a, b, ids, tokens };
}

test("an admin previews a client's space: a stand-in client user scoped to that client only", async () => {
  const { db, a, b, tokens } = await setup();
  const admin = tokens["admin@runia.test"];
  assert.equal(await previewUser(db, admin, "client"), null, "no preview until asked");
  assert.equal(await startPreview(db, admin, "client", a), "/client");
  const shown = (await previewUser(db, admin, "client"))!;
  assert.deepEqual(shown, { id: PREVIEW_CLIENT_USER_ID, email: "", name: "Client A", role: "client", clientId: a });
  // Exactly what client A's own users see, nothing of client B.
  const scope = clientScope(db, shown);
  assert.equal(scope.clientId, a);
  const own = clientScope(db, { id: "real-user", email: "", name: "", role: "client", clientId: a });
  const shownMeetings = await scope.meetings({ when: "all" });
  assert.ok(shownMeetings.length > 0);
  assert.deepEqual(shownMeetings, await own.meetings({ when: "all" }));
  assert.deepEqual(await scope.prospects(), await own.prospects());
  const bMeetings = await clientScope(db, { id: "b", email: "", name: "", role: "client", clientId: b }).meetings({ when: "all" });
  assert.ok(!shownMeetings.some((m) => bMeetings.some((x) => x.id === m.id)));
  // Switching to client B replaces the preview.
  await startPreview(db, admin, "client", b);
  assert.equal((await previewUser(db, admin, "client"))!.clientId, b);
  // The preview belongs to that admin session only.
  assert.equal(await previewUser(db, tokens["admin2@runia.test"], "client"), null);
  await endPreview(db, admin, "client");
  assert.equal(await previewUser(db, admin, "client"), null);
});

test("an admin previews a setter's space as that setter; client and setter previews are independent", async () => {
  const { db, a, ids, tokens } = await setup();
  const admin = tokens["admin@runia.test"];
  assert.equal(await startPreview(db, admin, "setter", ids["setter@runia.test"]), "/commercial");
  await startPreview(db, admin, "client", a);
  assert.deepEqual(await previewUser(db, admin, "setter"), { id: ids["setter@runia.test"], email: "setter@runia.test", name: "setter", role: "setter", clientId: null });
  assert.equal((await previewUser(db, admin, "client"))!.clientId, a);
  await endPreview(db, admin, "setter");
  assert.equal(await previewUser(db, admin, "setter"), null);
  assert.ok(await previewUser(db, admin, "client"));
  // A deactivated setter cannot be shown, even with a preview already set.
  await startPreview(db, admin, "setter", ids["setter@runia.test"]);
  await setUserActive(db, ids["admin@runia.test"], ids["setter@runia.test"], false);
  assert.equal(await previewUser(db, admin, "setter"), null);
  await assert.rejects(() => startPreview(db, admin, "setter", ids["setter@runia.test"]), PreviewError);
});

test("only an active admin's session can preview, and only real targets", async () => {
  const { db, a, ids, tokens } = await setup();
  for (const who of ["setter@runia.test", "a@a.test"]) {
    await assert.rejects(() => startPreview(db, tokens[who], "client", a), PreviewError);
    // Even a preview column set by hand is ignored for a non-admin session.
    await db.prepare("UPDATE sessions SET preview_client_id = ? WHERE user_id = ?").bind(a, ids[who]).run();
    assert.equal(await previewUser(db, tokens[who], "client"), null);
  }
  await assert.rejects(() => startPreview(db, "", "client", a), PreviewError);
  await assert.rejects(() => startPreview(db, "not-a-token", "client", a), PreviewError);
  const admin = tokens["admin@runia.test"];
  await assert.rejects(() => startPreview(db, admin, "client", "no-such-client"), PreviewError);
  await assert.rejects(() => startPreview(db, admin, "setter", ids["a@a.test"]), PreviewError, "a client user is not a setter");
  await assert.rejects(() => startPreview(db, admin, "setter", ids["admin2@runia.test"]), PreviewError);
  // Logging out ends the preview with the session.
  await startPreview(db, admin, "client", a);
  await logout(db, admin);
  assert.equal(await previewUser(db, admin, "client"), null);
});

test("a preview is read only: only GET and HEAD pass", () => {
  assert.ok(isReadOnlyMethod("GET") && isReadOnlyMethod("HEAD"));
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) assert.ok(!isReadOnlyMethod(m));
});
