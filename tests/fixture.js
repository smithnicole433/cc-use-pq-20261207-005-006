import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

export const NOW = 1_800_002_000_000;

export function pair(t) {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-desk-test-'));
  const lab = newIdentity('lab');
  const hospital = newIdentity('hospital');
  const unknown = newIdentity('other-hospital');
  const endpoints = { lab, hospital, unknown };
  const opened = new Set();
  let clock = NOW;
  const open = (endpoint, at = () => clock) => {
    const desk = new ExchangeDesk(join(directory, endpoint + '.sqlite'), endpoints[endpoint], { clock: at });
    opened.add(desk);
    return desk;
  };
  const close = (desk) => {
    opened.delete(desk);
    desk.close();
  };
  t.after(() => {
    for (const desk of opened) {
      desk.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    endpoints,
    lab: open('lab'),
    hospital: open('hospital'),
    open,
    close,
    now: () => clock,
    advance: (amount = 1000) => { clock += amount; },
  };
}

export function grant(overrides = {}) {
  return {
    id: 'permission',
    direction: 'out',
    peer: 'hospital',
    referral: 'referral-a',
    subject: 'case-token',
    purpose: 'consultation',
    starts: NOW - 1000,
    ends: NOW + 100_000,
    allowance: 4,
    ...overrides,
  };
}

export function connect({ lab, hospital }) {
  lab.connect(hospital.card());
  hospital.connect(lab.card());
}

export function authorized(env, overrides = {}, inboundOverrides = {}) {
  connect(env);
  env.lab.grant(grant(overrides));
  env.hospital.grant(grant({ ...overrides, direction: 'in', peer: 'lab', ...inboundOverrides }));
}

export function issue(desk, version = 0, overrides = {}) {
  return desk.issue({
    report: 'report-a',
    referral: 'referral-a',
    subject: 'case-token',
    expectedVersion: version,
    content: { kind: 'synthetic-lab-summary', summary: '合成摘要 ' + version, note: '非临床数据' },
    ...overrides,
  });
}

export function prepare(desk, version = 1, overrides = {}) {
  return desk.prepare({ grantId: 'permission', report: 'report-a', version, ttlMs: 30_000, ...overrides });
}

export function offer(desk, message) {
  return desk.offer({ message });
}

// 对已保管来件提交审阅决定。默认模拟有资格的临床人员通过采用。
export function reviewDecision(desk, peer, message, decision = 'ADOPT', overrides = {}) {
  return desk.review({
    peer,
    message,
    decision,
    reviewer: 'reviewer-chen',
    reason: decision === 'RETURN' ? 'NEED_METHOD_NOTE' : 'REVIEW_OK',
    basis: decision === 'RETURN' ? '合成资料：需实验室补充检测方法说明' : '合成资料审阅依据充分',
    ...overrides,
  });
}

// 完整走一遍“送达密文 -> 接收方保管 -> 审阅采用”，返回各阶段结果。
export function deliverAndAdopt(env, packet, { peer = 'lab', message, reviewer = 'reviewer-chen' } = {}) {
  const received = env.hospital.receive(packet);
  const targetMessage = message ?? received.message;
  const decision = env.hospital.review({
    peer,
    message: targetMessage,
    decision: 'ADOPT',
    reviewer,
    reason: 'REVIEW_OK',
    basis: '合成资料审阅通过',
  });
  return { received, decision, message: targetMessage };
}
