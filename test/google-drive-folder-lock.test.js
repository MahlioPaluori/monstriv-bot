import assert from "node:assert/strict";
import test from "node:test";

import {
  getOrCreateFolder,
} from "../lib/google-drive.js";
import {
  acquireDriveFolderClaim,
  driveFolderClaimKey,
  ownsDriveFolderClaim,
  releaseDriveFolderClaim,
  renewDriveFolderClaim,
} from "../lib/state.js";

function fakeDrive() {
  const folders = [];
  let creates = 0;
  return {
    folders,
    get createCount() { return creates; },
    files: {
      list: async () => ({ data: { files: folders.slice() } }),
      create: async ({ requestBody }) => {
        creates += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        const folder = { id: `folder-${creates}`, name: requestBody.name, mimeType: "application/vnd.google-apps.folder" };
        folders.push(folder);
        return { data: folder };
      },
    },
  };
}

function fakeLockServices() {
  const held = new Map();
  return {
    heartbeatMs: 10_000,
    async acquire(scope, owner) {
      if (held.has(scope)) return false;
      held.set(scope, owner);
      return true;
    },
    async owns(scope, owner) { return held.get(scope) === owner; },
    async renew(scope, owner) { return held.get(scope) === owner; },
    async release(scope, owner) {
      if (held.get(scope) !== owner) return false;
      held.delete(scope);
      return true;
    },
  };
}

test("concurrent same-scope folder creation performs one Drive create", async () => {
  const drive = fakeDrive();
  const lockServices = fakeLockServices();
  const [first, second] = await Promise.all([
    getOrCreateFolder("Applicant", "parent", { drive, scope: "applicant:individual:parent:Applicant", lockServices }),
    getOrCreateFolder("Applicant", "parent", { drive, scope: "applicant:individual:parent:Applicant", lockServices }),
  ]);
  assert.equal(drive.createCount, 1);
  assert.equal(first.id, second.id);
});

test("different folder scopes do not deadlock each other", async () => {
  const drive = fakeDrive();
  const lockServices = fakeLockServices();
  const result = await Promise.all([
    getOrCreateFolder("One", "parent", { drive, scope: "beneficiary:applicant:One", lockServices }),
    getOrCreateFolder("Two", "parent", { drive, scope: "beneficiary:applicant:Two", lockServices }),
  ]);
  assert.deepEqual(result.map((folder) => folder.name).sort(), ["One", "Two"]);
  assert.equal(drive.createCount, 2);
});

test("ownership loss after create aborts without a second side effect", async () => {
  const drive = fakeDrive();
  let ownsCalls = 0;
  const lockServices = {
    heartbeatMs: 10_000,
    async acquire() { return true; },
    async owns() { ownsCalls += 1; return ownsCalls < 3; },
    async renew() { return true; },
    async release() { return true; },
  };
  await assert.rejects(
    getOrCreateFolder("Applicant", "parent", { drive, scope: "lost", lockServices }),
    { code: "DRIVE_FOLDER_LOCK_LOST" },
  );
  assert.equal(drive.createCount, 1);
});

test("folder claim keys are hashed and owner-safe Redis helpers use the same key", async () => {
  const values = new Map();
  const expiries = new Map();
  const redis = {
    async set(key, value, options) {
      if (options.NX && values.has(key)) return null;
      values.set(key, value); expiries.set(key, options.EX); return "OK";
    },
    async eval(script, { keys, arguments: args }) {
      const [key] = keys; const [owner, ttl] = args;
      if (script.includes("EXPIRE")) {
        if (values.get(key) !== owner) return 0;
        expiries.set(key, Number(ttl)); return 1;
      }
      if (script.includes("DEL")) {
        if (values.get(key) !== owner) return 0;
        values.delete(key); expiries.delete(key); return 1;
      }
      return values.get(key) === owner ? 1 : 0;
    },
  };
  const scope = "applicant:individual:parent:Name";
  assert.match(driveFolderClaimKey(scope), /^wa:drive-folder-lock:v1:[a-f0-9]{64}$/);
  assert.equal(await acquireDriveFolderClaim(scope, "owner-a", { redis, ttlSeconds: 90 }), true);
  assert.equal(await acquireDriveFolderClaim(scope, "owner-b", { redis, ttlSeconds: 90 }), false);
  assert.equal(await ownsDriveFolderClaim(scope, "owner-a", { redis }), true);
  assert.equal(await renewDriveFolderClaim(scope, "owner-a", { redis, ttlSeconds: 90 }), true);
  assert.equal(await releaseDriveFolderClaim(scope, "owner-b", { redis }), false);
  assert.equal(await ownsDriveFolderClaim(scope, "owner-a", { redis }), true);
  assert.equal(await releaseDriveFolderClaim(scope, "owner-a", { redis }), true);
  assert.equal(await ownsDriveFolderClaim(scope, "owner-a", { redis }), false);
});

test("Redis exception during heartbeat fences the folder operation", async () => {
  const drive = fakeDrive();
  let renewCalls = 0;
  const lockServices = {
    heartbeatMs: 5,
    async acquire() { return true; },
    async owns() { return true; },
    async renew() {
      renewCalls += 1;
      if (renewCalls > 1) throw new Error("Redis unavailable");
      return true;
    },
    async release() { return true; },
  };
  await assert.rejects(
    getOrCreateFolder("Heartbeat", "parent", { drive, scope: "heartbeat", lockServices }),
    /Redis unavailable/,
  );
  assert.ok(renewCalls >= 2);
  assert.equal(drive.createCount, 0);
});

test("lock acquisition stops at the three-second deadline", async () => {
  const started = Date.now();
  const lockServices = {
    async acquire() { return false; },
  };
  await assert.rejects(
    getOrCreateFolder("Busy", "parent", { drive: fakeDrive(), scope: "busy", lockServices }),
    { code: "DRIVE_FOLDER_LOCK_BUSY" },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 2900, `deadline ended too early: ${elapsed}ms`);
  assert.ok(elapsed <= 3200, `deadline exceeded: ${elapsed}ms`);
});

test("multi-beneficiary scopes share the applicant folder and isolate beneficiaries", async () => {
  const folders = [];
  let creates = 0;
  const drive = {
    folders,
    get createCount() { return creates; },
    files: {
      list: async ({ q }) => ({ data: { files: folders.filter((folder) => q.includes(`'${folder.parent}' in parents`) && q.includes(`name = '${folder.name}'`)) } }),
      create: async ({ requestBody }) => {
        creates += 1;
        const folder = { id: `folder-${creates}`, name: requestBody.name, parent: requestBody.parents[0] };
        folders.push(folder);
        return { data: folder };
      },
    },
  };
  const lockServices = fakeLockServices();
  const applicantScope = "applicant:individual:physical:Applicant";
  const applicant = await getOrCreateFolder("Applicant", "physical", { drive, scope: applicantScope, lockServices });
  const first = await getOrCreateFolder("Beneficiary 1", applicant.id, { drive, scope: `beneficiary:${applicant.id}:Beneficiary 1`, lockServices });
  const second = await getOrCreateFolder("Beneficiary 2", applicant.id, { drive, scope: `beneficiary:${applicant.id}:Beneficiary 2`, lockServices });
  assert.equal(first.id === second.id, false);
  assert.equal(first.name, "Beneficiary 1");
  assert.equal(second.name, "Beneficiary 2");
  assert.equal(drive.folders.filter((folder) => folder.name === "Applicant").length, 1);
});

test("folder lookup paginates and selects the lowest ID without creating", async () => {
  let creates = 0;
  const drive = {
    files: {
      list: async ({ pageToken }) => pageToken
        ? { data: { files: [{ id: "folder-02", name: "Existing" }] } }
        : { data: { files: [{ id: "folder-09", name: "Existing" }], nextPageToken: "next" } },
      create: async () => { creates += 1; return { data: { id: "new" } }; },
    },
  };
  const folder = await getOrCreateFolder("Existing", "parent", { drive, scope: "paged", lockServices: fakeLockServices() });
  assert.equal(folder.id, "folder-02");
  assert.equal(creates, 0);
});

test("duplicate folder names use the deterministic existing folder", async () => {
  let creates = 0;
  const drive = {
    files: {
      list: async () => ({ data: { files: [{ id: "z-folder", name: "Duplicate" }, { id: "a-folder", name: "Duplicate" }] } }),
      create: async () => { creates += 1; return { data: { id: "new" } }; },
    },
  };
  const folder = await getOrCreateFolder("Duplicate", "parent", { drive, scope: "duplicate", lockServices: fakeLockServices() });
  assert.equal(folder.id, "a-folder");
  assert.equal(creates, 0);
});
