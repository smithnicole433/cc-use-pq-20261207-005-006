import assert from 'node:assert/strict';
import test from 'node:test';
import { closeReceipt, publicCard, seal } from '../exchange/wire.js';
import { authorized, connect, grant, issue, NOW, offer, pair, prepare, reviewDecision } from './fixture.js';

function sendFirst(env, local = {}) {
  issue(env.lab, 0, local);
  const prepared = prepare(env.lab, 1, { report: local.report ?? 'report-a' });
  return offer(env.lab, prepared.message);
}

test('乱序补充报告先暂存，前序保管采用后重审保管并由审阅完成，接收与回执各只进一次', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  issue(lab);
  issue(lab, 1);
  const first = prepare(lab, 1);
  const second = prepare(lab, 2);
  const offeredSecond = offer(lab, second.message);
  // 第 2 版的前序（第 1 版）在接收方尚不存在：仍按待重审暂存并签发 DEFERRED。
  const pending = hospital.receive(offeredSecond.packet);
  assert.equal(pending.outcome, 'DEFERRED');
  assert.equal(pending.reason, 'PREDECESSOR_MISSING');
  assert.equal(hospital.grants()[0].used, 0);
  assert.equal(hospital.incoming({ deferred: true }).length, 1);
  assert.equal(lab.acknowledge(pending.receipt).state, 'DEFERRED');
  assert.deepEqual(offer(lab, second.message).packet, offeredSecond.packet);
  assert.throws(() => hospital.report({ peer: 'lab', report: 'report-a' }), { code: 'UNKNOWN_REPORT' });
  env.close(hospital);
  env.advance();
  const restarted = env.open('hospital');

  // 前序第 1 版到达：先办理保管，再由有资格人员采用。
  const firstOffered = offer(lab, first.message);
  const firstCustody = restarted.receive(firstOffered.packet);
  assert.equal(firstCustody.outcome, 'CUSTODIED');
  assert.equal(lab.acknowledge(firstCustody.receipt).state, 'CUSTODIED');
  const firstDecision = reviewDecision(restarted, 'lab', first.message);
  assert.equal(firstDecision.outcome, 'APPLIED');
  assert.equal(firstDecision.reviewState, 'ADOPTED');
  assert.equal(lab.acknowledge(firstDecision.receipt).state, 'DELIVERED');
  assert.equal(restarted.report({ peer: 'lab', report: 'report-a' }).version, 1);

  // 重审此前暂存的第 2 版：前序已采用，本次进入保管；随后审阅采用。
  const secondCustody = restarted.retry({ peer: 'lab', message: second.message });
  assert.equal(secondCustody.outcome, 'CUSTODIED');
  assert.equal(secondCustody.receipt.body.outcome, 'CUSTODIED');
  assert.equal(lab.acknowledge(secondCustody.receipt).state, 'CUSTODIED');
  const secondDecision = reviewDecision(restarted, 'lab', second.message);
  assert.equal(secondDecision.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(secondDecision.receipt).state, 'DELIVERED');
  // 较早的 DEFERRED 回执晚到不能把已采用状态退回。
  assert.equal(lab.acknowledge(pending.receipt).state, 'DELIVERED');
  // 同一来件重复送达返回最新的采用回执。
  assert.deepEqual(restarted.receive(offeredSecond.packet).receipt, secondDecision.receipt);
  assert.equal(restarted.report({ peer: 'lab', report: 'report-a' }).version, 2);
  assert.equal(restarted.report({ peer: 'lab', report: 'report-a', version: 1 }).version, 1);
  assert.equal(restarted.grants()[0].used, 2);
  assert.equal(restarted.verify().receive.applied, 2);
  assert.equal(lab.verify().send.delivered, 2);
});

test('接收方未登记许可时仅保留待重审密文，补齐自己的许可后才能收取', (t) => {
  const env = pair(t);
  connect(env);
  const { lab, hospital } = env;
  lab.grant(grant());
  const { packet } = sendFirst(env);
  const held = hospital.receive(packet);
  assert.equal(held.reason, 'UNKNOWN_GRANT');
  assert.equal(hospital.incoming()[0].packet, undefined);
  assert.equal(hospital.verify().receivedVersions, 0);
  hospital.grant(grant({ direction: 'in', peer: 'lab' }));
  env.advance();
  const heldAgain = hospital.retry({ peer: 'lab', message: held.message });
  assert.equal(heldAgain.outcome, 'CUSTODIED');
  const adopted = reviewDecision(hospital, 'lab', held.message);
  assert.equal(adopted.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(adopted.receipt).state, 'DELIVERED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).sourceMessage, held.message);
  assert.equal(hospital.incoming({ deferred: true }).length, 0);
  assert.equal(hospital.reviews({ state: 'ADOPTED' }).length, 1);
});

test('接收方本地用途不同会终局拒绝且不泄露正文', (t) => {
  const env = pair(t);
  authorized(env, {}, { purpose: 'continuity' });
  const { packet } = sendFirst(env);
  const result = env.hospital.receive(packet);
  assert.equal(result.outcome, 'REJECTED');
  assert.equal(result.reason, 'GRANT_SCOPE');
  assert.equal(JSON.stringify(result.receipt).includes('case-token'), false);
  assert.equal(env.hospital.timeline({ referral: 'referral-a', peer: 'lab' }).length, 0);
  assert.equal(env.hospital.grants()[0].used, 0);
  assert.equal(env.lab.acknowledge(result.receipt).state, 'REJECTED');
});

test('有独立接收许可才能接受，发送侧停发与对端实际采用可以同时成立', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  const first = sendFirst(env);
  const custody = hospital.receive(first.packet);
  assert.equal(custody.outcome, 'CUSTODIED');
  const adopted = reviewDecision(hospital, 'lab', first.message);
  assert.equal(adopted.outcome, 'APPLIED');
  env.advance();
  const result = lab.withdraw({ id: 'permission', direction: 'out', reason: '撤回未来送件' });
  assert.equal(result.stopped, 1);
  const state = lab.outgoingDetail({ message: first.message });
  assert.equal(state.state, 'STOPPED');
  const ack = lab.acknowledge(adopted.receipt);
  assert.equal(ack.state, 'DELIVERED');
  assert.equal(ack.stopReason, 'GRANT_WITHDRAWN');
  assert.deepEqual(lab.acknowledge(adopted.receipt), ack);
  assert.equal(offer(lab, first.message).packet, undefined);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
});

test('接收许可撤回后禁止新应用，已采用的相同来件仍返回同一凭据', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  const first = sendFirst(env);
  issue(lab, 1);
  const second = offer(lab, prepare(lab, 2).message);
  const priorCustody = hospital.receive(first.packet);
  assert.equal(priorCustody.outcome, 'CUSTODIED');
  const prior = reviewDecision(hospital, 'lab', first.message);
  assert.equal(prior.outcome, 'APPLIED');
  hospital.withdraw({ id: 'permission', direction: 'in', reason: '本地授权已撤回' });
  assert.deepEqual(hospital.receive(first.packet).receipt, prior.receipt);
  const denied = hospital.receive(second.packet);
  assert.equal(denied.reason, 'GRANT_WITHDRAWN');
  assert.equal(denied.outcome, 'REJECTED');
  assert.equal(lab.acknowledge(denied.receipt).state, 'REJECTED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
  assert.equal(hospital.grants()[0].used, 1);
});

test('原始密封和重审仍遵守接收时限，合法的旧终局回执不受后到时限影响', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  issue(lab);
  issue(lab, 1);
  const first = offer(lab, prepare(lab, 1, { ttlMs: 100 }).message);
  const second = offer(lab, prepare(lab, 2, { ttlMs: 200 }).message);
  const held = hospital.receive(second.packet);
  assert.equal(held.outcome, 'DEFERRED');
  const initial = hospital.receive(first.packet);
  env.advance(200);
  assert.deepEqual(hospital.receive(first.packet).receipt, initial.receipt);
  const expired = hospital.retry({ peer: 'lab', message: second.message });
  assert.equal(expired.reason, 'EXPIRED');
  assert.equal(expired.outcome, 'REJECTED');
  assert.equal(lab.acknowledge(expired.receipt).state, 'REJECTED');
});

test('接收方只计入正式采用的报告，替代许可重送同一版本不计两次', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  const { lab, hospital } = env;
  const original = sendFirst(env);
  const custody = hospital.receive(original.packet);
  assert.equal(custody.outcome, 'CUSTODIED');
  const adopted = reviewDecision(hospital, 'lab', original.message);
  assert.equal(adopted.outcome, 'APPLIED');
  assert.equal(hospital.grants()[0].used, 1);
  lab.grant(grant({ id: 'second-permission' }));
  hospital.grant(grant({ id: 'second-permission', direction: 'in', peer: 'lab' }));
  const renewed = prepare(lab, 1, { grantId: 'second-permission' });
  const duplicate = hospital.receive(offer(lab, renewed.message).packet);
  assert.equal(duplicate.outcome, 'ALREADY_CURRENT');
  assert.equal(lab.acknowledge(duplicate.receipt).state, 'DELIVERED');
  assert.equal(hospital.grants().find((g) => g.id === 'second-permission').used, 0);
  assert.equal(hospital.timeline({ referral: 'referral-a', peer: 'lab' }).length, 1);
  assert.equal(hospital.reviews().filter((c) => c.reviewState === 'ADOPTED').length, 1);
});

test('签名方也不能用同一送件标识改写已登记的内容或报告链', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital, endpoints } = env;
  const issued = issue(lab);
  const current = offer(lab, prepare(lab).message);
  const currentCustody = hospital.receive(current.packet);
  reviewDecision(hospital, 'lab', current.message);
  assert.equal(currentCustody.outcome, 'CUSTODIED');
  const { digest, ...original } = issued;
  const make = (message, report) => seal({
    from: endpoints.lab, to: hospital.card(), message,
    now: NOW, expires: NOW + 10_000,
    payload: { grantId: 'permission', purpose: 'consultation', report },
  });
  const equivalent = make(current.message, original);
  assert.throws(() => hospital.receive(equivalent), { code: 'MESSAGE_CONFLICT' });
  const different = { ...original, content: { ...original.content, summary: '不同原件' } };
  const conflict = hospital.receive(make('new-packet', different));
  assert.equal(conflict.reason, 'REPORT_CONFLICT');
  const wrongPrior = { ...original, version: 2, previous: '0'.repeat(64) };
  assert.equal(hospital.receive(make('next-packet', wrongPrior)).reason, 'REPORT_CHAIN');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).digest, digest);
  assert.equal(hospital.grants()[0].used, 1);
});

test('回执必须绑定实际取出的包摘要，终局不能由后续另一个结果覆盖', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital, endpoints } = env;
  const first = sendFirst(env);
  const custody = hospital.receive(first.packet);
  assert.equal(custody.outcome, 'CUSTODIED');
  const adopted = reviewDecision(hospital, 'lab', first.message);
  const receipt = adopted.receipt;
  const fabricated = closeReceipt(first.packet, { outcome: 'REJECTED', reason: 'CONFLICT' },
    endpoints.unknown, NOW);
  assert.throws(() => lab.acknowledge(fabricated), { code: 'ROUTE' });
  const wrongDigest = structuredClone(first.packet);
  wrongDigest.header.expires++;
  const mismatched = closeReceipt(wrongDigest, { outcome: 'APPLIED', reason: 'REPORT_ACCEPTED' },
    endpoints.hospital, NOW);
  assert.throws(() => lab.acknowledge(mismatched), { code: 'RECEIPT_MISMATCH' });
  assert.equal(lab.acknowledge(custody.receipt).state, 'CUSTODIED');
  assert.equal(lab.acknowledge(receipt).state, 'DELIVERED');
  const alternative = closeReceipt(first.packet, { outcome: 'REJECTED', reason: 'CONFLICT' },
    endpoints.hospital, NOW + 2);
  assert.throws(() => lab.acknowledge(alternative), { code: 'RECEIPT_CONFLICT' });
  assert.deepEqual(lab.outgoingDetail({ message: first.message }).receipt, receipt);
  // 保管签证独立留档，采用回执之后仍可回查。
  assert.equal(lab.outgoingDetail({ message: first.message }).custodyReceipt.body.outcome, 'CUSTODIED');
});

test('本地暂停对端后保留历史回执但拒绝该对端首次到达的来件', (t) => {
  const env = pair(t);
  authorized(env);
  const first = sendFirst(env);
  const prior = env.hospital.receive(first.packet);
  issue(env.lab, 1);
  const later = offer(env.lab, prepare(env.lab, 2).message);
  env.hospital.disable({ institution: 'lab', reason: '通道停用' });
  const denied = env.hospital.receive(later.packet);
  assert.equal(denied.reason, 'PEER_DISABLED');
  assert.deepEqual(env.hospital.receive(first.packet).receipt, prior.receipt);
});

test('到期清理可分批签发待重审密封件终局，并保留尚可用送件', (t) => {
  const env = pair(t);
  connect(env);
  const { lab, hospital } = env;
  lab.grant(grant());
  issue(lab);
  issue(lab, 1);
  issue(lab, 2);
  const first = offer(lab, prepare(lab, 1, { ttlMs: 100 }).message);
  const second = offer(lab, prepare(lab, 2, { ttlMs: 100 }).message);
  const later = prepare(lab, 3, { ttlMs: 400 });
  assert.equal(hospital.receive(first.packet).reason, 'UNKNOWN_GRANT');
  assert.equal(hospital.receive(second.packet).reason, 'UNKNOWN_GRANT');
  env.advance(100);
  const stopFirst = lab.expire({ peer: 'hospital', limit: 1 });
  assert.equal(stopFirst.stopped.length, 1);
  assert.equal(lab.outgoing({ state: 'STOPPED' }).length, 1);
  const closed = hospital.expire({ peer: 'lab', limit: 1 });
  assert.equal(closed.receipts.length, 1);
  assert.equal(closed.receipts[0].reason, 'EXPIRED');
  assert.equal(lab.acknowledge(closed.receipts[0].receipt).state, 'REJECTED');
  assert.equal(hospital.expire().receipts.length, 1);
  assert.deepEqual(hospital.expire().receipts, []);
  assert.equal(hospital.verify().receive.deferred, 0);
  assert.equal(offer(lab, later.message).state, 'OFFERED');
});

test('按转诊和对端查询当前收件、审阅队列与送件状态，不回传报告正文', (t) => {
  const env = pair(t);
  authorized(env);
  const first = sendFirst(env);
  const firstCustody = env.hospital.receive(first.packet);
  const firstDecision = reviewDecision(env.hospital, 'lab', first.message);
  env.lab.acknowledge(firstCustody.receipt);
  env.lab.acknowledge(firstDecision.receipt);
  issue(env.lab, 1);
  const second = offer(env.lab, prepare(env.lab, 2).message);
  const secondCustody = env.hospital.receive(second.packet);
  env.lab.acknowledge(secondCustody.receipt);
  const labView = env.lab.referral({ peer: 'hospital', referral: 'referral-a' });
  assert.deepEqual(labView.outgoing.map((e) => e.state), ['DELIVERED', 'CUSTODIED']);
  // 第 2 版尚在审阅：临床当前仍是第 1 版，审阅队列可见第 2 版材料索引。
  const received = env.hospital.referral({ peer: 'lab', referral: 'referral-a' });
  assert.deepEqual(received.current.map((e) => e.version), [1]);
  assert.deepEqual(received.custody.map((c) => [c.version, c.reviewState]), [[1, 'ADOPTED'], [2, 'REVIEWING']]);
  assert.equal(received.permits[0].used, 1);
  assert.equal(received.current[0].content, undefined);
  assert.deepEqual(env.hospital.referral({ peer: 'other', referral: 'referral-a' }).current, []);
  const secondDecision = reviewDecision(env.hospital, 'lab', second.message);
  env.lab.acknowledge(secondDecision.receipt);
  const after = env.hospital.referral({ peer: 'lab', referral: 'referral-a' });
  assert.deepEqual(after.current.map((e) => e.version), [2]);
  assert.equal(after.current[0].sourceMessage, second.message);
  assert.equal(after.permits[0].used, 2);
  assert.deepEqual(env.lab.referral({ peer: 'hospital', referral: 'referral-a' }).outgoing.map((e) => e.state),
    ['DELIVERED', 'DELIVERED']);
});
