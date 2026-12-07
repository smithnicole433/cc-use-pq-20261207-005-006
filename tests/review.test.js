import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkReceipt } from '../exchange/wire.js';
import { ExchangeDesk } from '../desk/clinic.js';
import {
  authorized, issue, NOW, offer, pair, prepare, reviewDecision,
} from './fixture.js';

function cli(args, input) {
  return spawnSync(process.execPath, ['--no-warnings', 'bin/desk.js', ...args], {
    encoding: 'utf8',
    input,
    cwd: process.cwd(),
  });
}

// 把实验室侧的“签发 -> 准备 -> 取出”做成一步，返回 offer 结果（含 packet 与 message）。
function sendVersion(env, version, grantId = 'permission', summary) {
  issue(env.lab, version - 1, {
    content: {
      kind: 'synthetic-lab-summary',
      summary: summary ?? `合成第 ${version} 版补充报告`,
      note: '非临床数据',
    },
  });
  const prepared = prepare(env.lab, version, { grantId });
  return offer(env.lab, prepared.message);
}

test('补充件先保管：保管确认使实验室停发密文，但状态不显示为已采用', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 6 });
  const { lab, hospital } = env;

  const v1 = sendVersion(env, 1, 'permission', '合成第 1 版原始结论');
  const v1Custody = hospital.receive(v1.packet);
  assert.equal(v1Custody.outcome, 'CUSTODIED');
  assert.equal(v1Custody.reason, 'CUSTODY_RECORDED');
  assert.equal(v1Custody.receipt.body.outcome, 'CUSTODIED');
  const v1Decision = reviewDecision(hospital, 'lab', v1.message);
  assert.equal(v1Decision.outcome, 'APPLIED');
  assert.equal(v1Decision.reviewState, 'ADOPTED');
  lab.acknowledge(v1Custody.receipt);
  lab.acknowledge(v1Decision.receipt);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);

  // 第 2 版补充件送达并办理保管。
  const v2 = sendVersion(env, 2, 'permission', '合成第 2 版补充说明');
  const custody = hospital.receive(v2.packet);
  assert.equal(custody.outcome, 'CUSTODIED');
  assert.equal(custody.receipt.body.outcome, 'CUSTODIED');
  assert.equal(custody.receipt.body.packetHash, custody.packetHash);

  // 等待审阅期间，临床查询仍只返回第 1 版；材料仍可接续查看。
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
  const detail = hospital.reviewDetail({ peer: 'lab', message: v2.message });
  assert.equal(detail.reviewState, 'REVIEWING');
  assert.equal(detail.report.version, 2);
  assert.ok(detail.report.content.summary.includes('第 2 版'));
  assert.equal(detail.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(detail.reviewReceipt, null);
  assert.equal(hospital.incomingDetail({ peer: 'lab', message: v2.message }).custody.reviewState, 'REVIEWING');
  assert.deepEqual(hospital.reviews({ state: 'REVIEWING' }).map((c) => c.message), [v2.message]);

  // 实验室收到可靠保管确认后：状态为 CUSTODIED/阶段 CUSTODIED，且不再返回密文。
  const ackCustody = lab.acknowledge(custody.receipt);
  assert.equal(ackCustody.state, 'CUSTODIED');
  assert.equal(ackCustody.stage, 'CUSTODIED');
  assert.equal(ackCustody.custodyConfirmed, true);
  const detailOut = lab.outgoingDetail({ message: v2.message });
  assert.equal(detailOut.state, 'CUSTODIED');
  assert.equal(detailOut.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(detailOut.receipt.body.outcome, 'CUSTODIED');
  const again = lab.offer({ message: v2.message });
  assert.equal(again.packet, undefined);
  assert.equal(again.state, 'CUSTODIED');
  assert.equal(again.offerCount, v2.offerCount);

  // 有资格人员提交采用决定（含依据），之后才成为当前报告并签发采用回执。
  env.advance();
  const decision = hospital.review({
    peer: 'lab',
    message: v2.message,
    decision: 'ADOPT',
    reviewer: 'doctor-chen',
    reason: 'REVIEW_OK',
    basis: '补充说明与原始结论一致，审阅采用',
  });
  assert.equal(decision.outcome, 'APPLIED');
  assert.equal(decision.stage, 'ADOPTED');
  assert.equal(decision.reviewer, 'doctor-chen');
  assert.equal(decision.receipt.body.outcome, 'APPLIED');
  const ackAdopt = lab.acknowledge(decision.receipt);
  assert.equal(ackAdopt.state, 'DELIVERED');
  assert.equal(ackAdopt.stage, 'ADOPTED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 2);
  assert.equal(hospital.grants()[0].used, 2);

  // 采用之后保管签证与采用回执都在。
  const after = hospital.reviewDetail({ peer: 'lab', message: v2.message });
  assert.equal(after.reviewState, 'ADOPTED');
  assert.equal(after.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(after.reviewReceipt.body.outcome, 'APPLIED');
  assert.equal(lab.verify().send.delivered, 2);
  assert.equal(hospital.verify().receive.applied, 2);
  assert.equal(hospital.verify().receive.custody.adopted, 2);
});

test('第2版待审阅时第3版先到只保管，不能越过未采用前序；采用前序后才可采用第3版', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 6 });
  const { lab, hospital } = env;

  const v1 = sendVersion(env, 1);
  hospital.receive(v1.packet);
  reviewDecision(hospital, 'lab', v1.message);
  lab.acknowledge(hospital.incomingDetail({ peer: 'lab', message: v1.message }).receipt);

  const v2 = sendVersion(env, 2);
  const v2Custody = hospital.receive(v2.packet);
  assert.equal(v2Custody.outcome, 'CUSTODIED');

  // 同一第 2 版密文在审阅期间再次来件：返回同一张保管回执，不重复建账。
  assert.deepEqual(hospital.receive(v2.packet).receipt, v2Custody.receipt);

  // 第 3 版即便先到（相对第 2 版审阅完成而言）也只办理保管，且链上摘要指向已保管的第 2 版。
  const v3 = sendVersion(env, 3);
  const v3Custody = hospital.receive(v3.packet);
  assert.equal(v3Custody.outcome, 'CUSTODIED');
  assert.equal(v3Custody.reason, 'CUSTODY_RECORDED');
  const v2Detail = hospital.reviewDetail({ peer: 'lab', message: v2.message });
  const v3Detail = hospital.reviewDetail({ peer: 'lab', message: v3.message });
  assert.equal(v3Detail.report.previous, v2Detail.contentHash);

  // 临床当前版本始终是第 1 版。
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
  assert.deepEqual(hospital.reviews({ state: 'REVIEWING' }).map((c) => c.version).sort(), [2, 3]);

  // 试图直接采用第 3 版：被未采用的第 2 版挡住，决定不落账、额度不扣。
  assert.throws(
    () => reviewDecision(hospital, 'lab', v3.message, 'ADOPT', { reviewer: 'doctor-chen' }),
    { code: 'PREDECESSOR_NOT_ADOPTED' },
  );
  assert.equal(hospital.reviewDetail({ peer: 'lab', message: v3.message }).reviewState, 'REVIEWING');
  assert.throws(() => hospital.report({ peer: 'lab', report: 'report-a', version: 2 }), { code: 'UNKNOWN_REPORT' });
  assert.equal(hospital.grants()[0].used, 1);

  // 先采用第 2 版。
  const v2Decision = reviewDecision(hospital, 'lab', v2.message, 'ADOPT', { reviewer: 'doctor-chen' });
  assert.equal(v2Decision.outcome, 'APPLIED');
  lab.acknowledge(v2Custody.receipt);
  lab.acknowledge(v2Decision.receipt);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 2);

  // 再采用第 3 版，修订链逐版闭合。
  const v3Decision = reviewDecision(hospital, 'lab', v3.message, 'ADOPT', { reviewer: 'doctor-chen' });
  assert.equal(v3Decision.outcome, 'APPLIED');
  lab.acknowledge(v3Custody.receipt);
  lab.acknowledge(v3Decision.receipt);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 3);
  assert.deepEqual(
    hospital.timeline({ referral: 'referral-a', peer: 'lab' }).map((r) => r.version),
    [1, 2, 3],
  );
  assert.equal(hospital.grants()[0].used, 3);
  assert.equal(hospital.verify().receivedVersions, 3);
  assert.equal(lab.verify().send.delivered, 3);
});

test('保管后关闭并重开交换台，审阅队列、材料与签证继续办理', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 6 });
  const { lab } = env;

  const v1 = sendVersion(env, 1);
  const v1Custody = env.hospital.receive(v1.packet);
  const v1Decision = reviewDecision(env.hospital, 'lab', v1.message);
  lab.acknowledge(v1Custody.receipt);
  lab.acknowledge(v1Decision.receipt);
  env.hospital.reviewDetail({ peer: 'lab', message: v1.message });

  const v2 = sendVersion(env, 2, 'permission', '重启前已保管的补充件');
  const custody = env.hospital.receive(v2.packet);
  assert.equal(custody.outcome, 'CUSTODIED');

  // 接收方账本关闭后重开：保管台账与原密文仍在。
  env.close(env.hospital);
  env.advance(5000);
  const hospital = env.open('hospital');
  const queue = hospital.reviews({ state: 'REVIEWING' });
  assert.equal(queue.length, 1);
  assert.equal(queue[0].message, v2.message);
  const detail = hospital.reviewDetail({ peer: 'lab', message: v2.message });
  assert.equal(detail.report.content.summary, '重启前已保管的补充件');
  assert.deepEqual(detail.custodyReceipt, custody.receipt);
  assert.equal(checkReceipt(detail.custodyReceipt, hospital.card(), lab.card()).outcome, 'CUSTODIED');
  assert.equal(hospital.verify().receive.custody.reviewing, 1);

  // 重启后由审阅人提交采用，业务与审计链完整。
  const decision = reviewDecision(hospital, 'lab', v2.message, 'ADOPT', { reviewer: 'doctor-li' });
  assert.equal(decision.outcome, 'APPLIED');
  assert.equal(decision.reviewer, 'doctor-li');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 2);
  assert.equal(hospital.verify().audit.events > 0, true);

  // 发送方也重启后再回签，状态与回执不丢。
  env.close(lab);
  const lab2 = env.open('lab');
  assert.equal(lab2.acknowledge(custody.receipt).state, 'CUSTODIED');
  assert.equal(lab2.acknowledge(decision.receipt).state, 'DELIVERED');
  assert.equal(lab2.verify().send.delivered, 2);
  assert.equal(hospital.verify().receive.applied, 2);
});

test('审阅退回保留对方保管签证，退回不写成采用，实验室可区分退回与保管', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 6 });
  const { lab, hospital } = env;

  const v1 = sendVersion(env, 1);
  hospital.receive(v1.packet);
  const v1Decision = reviewDecision(hospital, 'lab', v1.message);
  lab.acknowledge(v1Decision.receipt);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);

  const v2 = sendVersion(env, 2, 'permission', '待退回的补充件');
  const custody = hospital.receive(v2.packet);
  const custodyAck = lab.acknowledge(custody.receipt);
  assert.equal(custodyAck.state, 'CUSTODIED');

  // 医生审阅后退回实验室请其说明，退回理由进入签名回执。
  const returned = hospital.review({
    peer: 'lab',
    message: v2.message,
    decision: 'RETURN',
    reviewer: 'doctor-chen',
    reason: 'NEED_METHOD_NOTE',
    basis: '合成资料：检测方法与参考区间缺失，退回请实验室说明',
  });
  assert.equal(returned.outcome, 'RETURNED');
  assert.equal(returned.reviewState, 'RETURNED');
  assert.equal(returned.receipt.body.outcome, 'RETURNED');
  assert.equal(returned.receipt.body.reason, 'NEED_METHOD_NOTE');

  // 保管签证没有被删除，退回回执独立存在；退回没有成为正式报告。
  const detail = hospital.reviewDetail({ peer: 'lab', message: v2.message });
  assert.equal(detail.reviewState, 'RETURNED');
  assert.equal(detail.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(detail.custodyReceipt.body.message, v2.message);
  assert.equal(detail.reviewReceipt.body.outcome, 'RETURNED');
  assert.equal(detail.basis.includes('检测方法'), true);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
  assert.deepEqual(hospital.timeline({ referral: 'referral-a', peer: 'lab' }).map((r) => r.version), [1]);
  assert.equal(hospital.grants()[0].used, 1);

  // 实验室侧区分：先保管、后退回；退回后该密文不再可取。
  const returnAck = lab.acknowledge(returned.receipt);
  assert.equal(returnAck.state, 'RETURNED');
  assert.equal(returnAck.stage, 'RETURNED');
  const outDetail = lab.outgoingDetail({ message: v2.message });
  assert.equal(outDetail.state, 'RETURNED');
  assert.equal(outDetail.receipt.body.outcome, 'RETURNED');
  assert.equal(outDetail.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(lab.offer({ message: v2.message }).packet, undefined);

  // 重复退回返回同一回执；退回之后迟到的保管回执不改变退回状态。
  assert.deepEqual(
    hospital.review({ peer: 'lab', message: v2.message, decision: 'RETURN', reviewer: 'doctor-chen', reason: 'NEED_METHOD_NOTE' }).receipt,
    returned.receipt,
  );
  assert.equal(lab.acknowledge(returned.receipt).state, 'RETURNED');
  const lateCustody = lab.acknowledge(custody.receipt);
  assert.equal(lateCustody.state, 'RETURNED');
  assert.equal(lab.outgoingDetail({ message: v2.message }).state, 'RETURNED');

  // 不能把已退回的决定改写为采用。
  assert.throws(
    () => reviewDecision(hospital, 'lab', v2.message, 'ADOPT', { reviewer: 'doctor-chen' }),
    { code: 'REVIEW_DECIDED' },
  );
  assert.equal(hospital.verify().receive.custody.returned, 1);
  assert.equal(lab.verify().send.returned, 1);

  // 实验室凭新许可重新提供同一版本：新送件标识进入新的保管，旧签证保留。
  lab.grant({ id: 'reprovide', direction: 'out', peer: 'hospital', referral: 'referral-a',
    subject: 'case-token', purpose: 'consultation', starts: NOW - 1000, ends: NOW + 100_000, allowance: 2 });
  hospital.grant({ id: 'reprovide', direction: 'in', peer: 'lab', referral: 'referral-a',
    subject: 'case-token', purpose: 'consultation', starts: NOW - 1000, ends: NOW + 100_000, allowance: 2 });
  const repro = prepare(lab, 2, { grantId: 'reprovide' });
  const reproOffered = offer(lab, repro.message);
  const reproCustody = hospital.receive(reproOffered.packet);
  assert.equal(reproCustody.outcome, 'CUSTODIED');
  assert.notEqual(reproCustody.message, v2.message);
  assert.equal(hospital.reviews({ state: 'REVIEWING' }).filter((c) => c.version === 2).length, 1);
  assert.equal(hospital.reviewDetail({ peer: 'lab', message: v2.message }).reviewState, 'RETURNED');
});

test('采用回执先于保管回执到达时，迟到保管确认只补登签证且状态不退回', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  const v1 = sendVersion(env, 1);
  const custody = hospital.receive(v1.packet);
  const decision = reviewDecision(hospital, 'lab', v1.message, 'ADOPT', { reviewer: 'doctor-chen' });

  // 宿主先把采用结果回签给实验室，保管回执随后才到。
  assert.equal(lab.acknowledge(decision.receipt).state, 'DELIVERED');
  const late = lab.acknowledge(custody.receipt);
  assert.equal(late.state, 'DELIVERED');
  assert.equal(late.stage, 'ADOPTED');
  const detail = lab.outgoingDetail({ message: v1.message });
  assert.equal(detail.state, 'DELIVERED');
  assert.equal(detail.receipt.body.outcome, 'APPLIED');
  assert.equal(detail.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(lab.offer({ message: v1.message }).packet, undefined);
  assert.equal(lab.verify().send.delivered, 1);
  assert.equal(hospital.verify().receive.applied, 1);
});

test('审阅输入与保管前置条件受到校验', (t) => {
  const env = pair(t);
  connectOnly(env);
  const { lab, hospital } = env;
  lab.grant(grantFixture());
  const v1 = sendVersion(env, 1);
  const deferred = hospital.receive(v1.packet);
  assert.equal(deferred.outcome, 'DEFERRED');
  assert.equal(deferred.reason, 'UNKNOWN_GRANT');

  assert.throws(() => hospital.review({ peer: 'lab', message: v1.message, decision: 'ADOPT', reviewer: 'r', reason: 'OK' }),
    { code: 'NOT_CUSTODIED' });
  assert.throws(() => hospital.review({ peer: 'lab', message: 'missing-message', decision: 'ADOPT', reviewer: 'r', reason: 'OK' }),
    { code: 'UNKNOWN_MESSAGE' });
  const custody = (() => {
    env.hospital.grant(grantFixture({ direction: 'in', peer: 'lab' }));
    return hospital.retry({ peer: 'lab', message: v1.message });
  })();
  assert.equal(custody.outcome, 'CUSTODIED');
  assert.throws(() => hospital.review({ peer: 'lab', message: v1.message, decision: 'MAYBE', reviewer: 'r', reason: 'OK' }),
    { code: 'FORMAT' });
  assert.throws(() => hospital.review({ peer: 'lab', message: v1.message, decision: 'ADOPT', reason: 'OK' }),
    { code: 'FORMAT' });
  assert.throws(() => hospital.review({ peer: 'lab', message: v1.message, decision: 'ADOPT', reviewer: 'r' }),
    { code: 'FORMAT' });
  assert.throws(() => hospital.reviews({ state: 'BOGUS' }), { code: 'FORMAT' });
  // 小写决定词与 adopt 布尔别名均可办理。
  const ok = hospital.review({ peer: 'lab', message: v1.message, decision: 'adopt', reviewer: 'r', reason: 'REVIEW_OK' });
  assert.equal(ok.outcome, 'APPLIED');
  const booleanAlias = (() => {
    const v2 = sendVersion(env, 2);
    hospital.receive(v2.packet);
    return hospital.review({ peer: 'lab', message: v2.message, adopt: true, reviewer: 'r', reason: 'REVIEW_OK' });
  })();
  assert.equal(booleanAlias.outcome, 'APPLIED');

  // 显式 adoptReview / returnReview 入口与 incoming-detail 材料视图。
  const v3 = sendVersion(env, 3);
  hospital.receive(v3.packet);
  const viaAlias = hospital.adoptReview({ peer: 'lab', message: v3.message, reviewer: 'r', reason: 'REVIEW_OK' });
  assert.equal(viaAlias.outcome, 'APPLIED');
  assert.equal(viaAlias.adopted, true);
  const detailWithReport = hospital.incomingDetail({ peer: 'lab', message: v3.message });
  assert.equal(detailWithReport.report.version, 3);
  assert.equal(detailWithReport.custodyReceipt.body.outcome, 'CUSTODIED');
  assert.equal(detailWithReport.reviewReceipt.body.outcome, 'APPLIED');

  const v4 = sendVersion(env, 4);
  hospital.receive(v4.packet);
  const viaReturnAlias = hospital.returnReview({
    peer: 'lab', message: v4.message, reviewer: 'r', reason: 'NEED_NOTE',
  });
  assert.equal(viaReturnAlias.outcome, 'RETURNED');
  assert.equal(viaReturnAlias.returned, true);
  assert.equal(hospital.reviewQueue({ state: 'RETURNED' }).length, 1);
});

function connectOnly(env) {
  env.lab.connect(env.hospital.card());
  env.hospital.connect(env.lab.card());
}

function grantFixture(overrides = {}) {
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

test('命令行可完成保管查询、审阅采用与校验', (t) => {
  const env = pair(t);
  // 命令行进程使用真实时钟，因此实验室侧也用默认时钟与宽时间窗，避免跨时钟误判。
  const lab = new ExchangeDesk(join(env.directory, 'lab-cli.sqlite'), env.endpoints.lab);
  t.after(() => lab.close());
  const identityFile = join(env.directory, 'hospital-cli.json');
  const dbFile = join(env.directory, 'hospital-cli.sqlite');
  writeFileSync(identityFile, JSON.stringify(env.endpoints.hospital) + '\n', { mode: 0o600 });
  chmodSync(identityFile, 0o600);
  const args = ['--db', dbFile, '--identity', identityFile];
  const window = { starts: Date.now() - 60_000, ends: Date.now() + 3_600_000 };
  const scope = { referral: 'referral-a', subject: 'case-token', purpose: 'consultation', allowance: 4 };

  const peerAdd = cli([...args, 'peer-add', '-'], JSON.stringify(lab.card()));
  assert.equal(peerAdd.status, 0, peerAdd.stderr);
  assert.equal(JSON.parse(peerAdd.stdout).institution, 'lab');

  const inboundGrant = { id: 'permission', direction: 'in', peer: 'lab', ...scope, ...window };
  const grantAdd = cli([...args, 'grant-add', '-'], JSON.stringify(inboundGrant));
  assert.equal(grantAdd.status, 0, grantAdd.stderr);

  lab.connect(env.hospital.card());
  lab.grant({ id: 'permission', direction: 'out', peer: 'hospital', ...scope, ...window });
  lab.issue({
    report: 'report-a', referral: 'referral-a', subject: 'case-token', expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '命令行合成报告' },
  });
  const prepared = lab.prepare({ grantId: 'permission', report: 'report-a', version: 1, ttlMs: 3_600_000 });
  const offered = lab.offer({ message: prepared.message });

  const received = cli([...args, 'receive', '-'], JSON.stringify(offered.packet));
  assert.equal(received.status, 0, received.stderr);
  const receiveResult = JSON.parse(received.stdout);
  assert.equal(receiveResult.outcome, 'CUSTODIED');
  assert.equal(receiveResult.message, prepared.message);

  const queue = cli([...args, 'reviews']);
  assert.equal(queue.status, 0, queue.stderr);
  assert.equal(JSON.parse(queue.stdout).length, 1);

  const reviewInput = {
    peer: 'lab', message: prepared.message, decision: 'ADOPT',
    reviewer: 'cli-doctor', reason: 'REVIEW_OK', basis: '命令行合成审阅依据',
  };
  const reviewed = cli([...args, 'review', '-'], JSON.stringify(reviewInput));
  assert.equal(reviewed.status, 0, reviewed.stderr);
  const reviewResult = JSON.parse(reviewed.stdout);
  assert.equal(reviewResult.outcome, 'APPLIED');
  assert.equal(reviewResult.reviewState, 'ADOPTED');

  const detail = cli([...args, 'review-detail', '-'],
    JSON.stringify({ peer: 'lab', message: prepared.message }));
  assert.equal(detail.status, 0, detail.stderr);
  const detailResult = JSON.parse(detail.stdout);
  assert.equal(detailResult.report.version, 1);
  assert.equal(detailResult.reviewReceipt.body.outcome, 'APPLIED');

  const verified = cli([...args, 'verify']);
  assert.equal(verified.status, 0, verified.stderr);
  const verifyResult = JSON.parse(verified.stdout);
  assert.equal(verifyResult.receive.applied, 1);

  // 宿主把两张签名回执回签给实验室进程。
  assert.equal(lab.acknowledge(receiveResult.receipt).state, 'CUSTODIED');
  assert.equal(lab.acknowledge(reviewResult.receipt).state, 'DELIVERED');
  assert.equal(lab.verify().send.delivered, 1);
});
