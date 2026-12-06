// `reboot_verified` is the one durability claim Orbit is not allowed to guess. These
// tests pin the only evidence the bridge accepts: a boot identity recorded by an
// earlier run, differing from the identity of the current boot. A unit file, an
// enabled unit and configured lingering are deliberately not evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ORBIT_BASE = 'https://orbit.test';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'test-token';
process.env.ORBIT_AGENT_CMD = `${process.execPath} -e "process.stdout.write(JSON.stringify({reply:'ready'}))"`;
process.env.ORBIT_BRIDGE_INSTALL = 'service';
process.env.ORBIT_BRIDGE_SUPERVISOR = 'systemd-user';
process.env.ORBIT_BRIDGE_LINGER = '1';
process.env.ORBIT_BRIDGE_REBOOT_VERIFIED = '0';

const bridge = await import('../bridge.mjs');

const statePath = () => join(mkdtempSync(join(tmpdir(), 'orbit-boot-')), 'boot.json');
const recorded = (path) => JSON.parse(readFileSync(path, 'utf8'));

test('a first run records the boot it is on and does not claim survival', () => {
  const path = statePath();
  const result = bridge.observeBootStart({ identity: 'linux:boot-a', statePath: path });
  assert.equal(result.reboot_verified, false);
  assert.equal(result.evidence, null);
  assert.equal(recorded(path).boot_id, 'linux:boot-a');
  assert.equal(recorded(path).reboot_verified, false);
});

test('a changed boot identity is a real boot boundary', () => {
  const path = statePath();
  bridge.observeBootStart({ identity: 'linux:boot-a', statePath: path });
  const after = bridge.observeBootStart({ identity: 'linux:boot-b', statePath: path });
  assert.equal(after.reboot_verified, true);
  assert.equal(after.evidence, 'boot_id_changed');
  assert.equal(after.previous_boot_id, 'linux:boot-a');
  assert.equal(recorded(path).evidence, 'boot_id_changed');
  assert.ok(recorded(path).observed_at, 'the observation is dated');
});

test('a diagnostic check cannot promote a boot boundary it did not record', () => {
  const path = statePath();
  bridge.observeBootStart({ identity: 'linux:boot-a', statePath: path });
  const check = bridge.observeBootStart({ identity: 'linux:boot-b', statePath: path, record: false });
  assert.equal(check.reboot_verified, false, 'a hand-run check is not the supervised start');
  assert.equal(check.evidence, 'boot_changed_unobserved');
  assert.equal(recorded(path).boot_id, 'linux:boot-a', 'the evidence file is not advanced');
  assert.equal(recorded(path).reboot_verified, false);
});

test('a restart inside the same boot is not a reboot', () => {
  const path = statePath();
  bridge.observeBootStart({ identity: 'linux:boot-a', statePath: path });
  const restart = bridge.observeBootStart({ identity: 'linux:boot-a', statePath: path });
  assert.equal(restart.reboot_verified, false);
  assert.equal(restart.evidence, null);
});

test('an observed boot stays verified across later restarts in that boot', () => {
  const path = statePath();
  bridge.observeBootStart({ identity: 'linux:boot-a', statePath: path });
  bridge.observeBootStart({ identity: 'linux:boot-b', statePath: path });
  const restart = bridge.observeBootStart({ identity: 'linux:boot-b', statePath: path });
  assert.equal(restart.reboot_verified, true);
  assert.equal(restart.evidence, 'observed_previously');
});

test('an unreadable boot identity is null, not a guess', () => {
  const result = bridge.observeBootStart({ identity: null, statePath: statePath() });
  assert.equal(result.reboot_verified, null);
  assert.equal(result.evidence, null);
});

test('an unwritable state path neither throws nor claims a reboot', () => {
  const result = bridge.observeBootStart({ identity: 'linux:boot-a', statePath: '/dev/null/boot.json' });
  assert.equal(result.reboot_verified, false);
  assert.equal(result.evidence, null);
});

test('the observation overrides the installer\'s legacy ORBIT_BRIDGE_REBOOT_VERIFIED=0', (t) => {
  const current = bridge.bootIdentity();
  if (!current) return t.skip('this platform has no boot identity');
  const path = statePath();
  process.env.ORBIT_BRIDGE_BOOT_STATE = path;
  bridge.observeBootStart({ identity: 'linux:previous-boot', statePath: path });
  const info = bridge.installInfo();
  assert.equal(info.install, 'service');
  assert.equal(info.reboot_verified, true);
  assert.equal(info.boot_evidence, 'boot_id_changed');
});

test('a manual process cannot be reboot-verified', () => {
  const saved = { ...process.env };
  for (const key of ['ORBIT_BRIDGE_INSTALL', 'ORBIT_BRIDGE_SUPERVISOR', 'ORBIT_BRIDGE_LINGER',
    'ORBIT_BRIDGE_REBOOT_VERIFIED', 'INVOCATION_ID', 'JOURNAL_STREAM', 'XPC_SERVICE_NAME']) delete process.env[key];
  process.env.ORBIT_BRIDGE_BOOT_STATE = statePath();
  try {
    const info = bridge.installInfo();
    assert.equal(info.install, 'manual');
    assert.equal(info.reboot_verified, false);
    assert.equal(info.boot_evidence, null);
  } finally {
    for (const key of Object.keys(saved)) process.env[key] = saved[key];
  }
});

test('an explicit =1 is a manual assertion, still carried when nothing was observed', () => {
  const saved = { ...process.env };
  process.env.ORBIT_BRIDGE_BOOT_STATE = statePath();
  bridge.observeBootStart({ identity: bridge.bootIdentity() || 'linux:current', statePath: process.env.ORBIT_BRIDGE_BOOT_STATE });
  process.env.ORBIT_BRIDGE_REBOOT_VERIFIED = '1';
  try {
    assert.equal(bridge.installInfo().reboot_verified, true);
  } finally {
    for (const key of Object.keys(saved)) process.env[key] = saved[key];
  }
});
