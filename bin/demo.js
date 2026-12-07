import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

// 合成演示：两个机构各跑一套交换台与独立 SQLite 账本，全程无网络。
// 覆盖任务要求的三条检验路径：
//   1) 第 2 版补充件的保管 -> 分阶段回签 -> 审阅采用；
//   2) 第 2 版尚在审阅时第 3 版再次收件，不能越过未采用前序；
//   3) 接收方账本重启后继续审阅办理；
// 另演示审阅退回保留保管签证、回执乱序不退回状态，以及实验室侧三态区分。

function setup(path) {
  const identities = {
    lab: newIdentity('demo-lab'),
    hospital: newIdentity('demo-hospital'),
  };
  let now = 1_800_000_000_000;
  const open = (name) => new ExchangeDesk(join(path, name + '.sqlite'), identities[name], { clock: () => now });
  return {
    identities,
    open,
    advance: (ms = 1000) => { now += ms; },
    get now() { return now; },
  };
}

function issueVersion(lab, version, summary, report = 'demo-report') {
  return lab.issue({
    report,
    referral: 'demo-referral',
    subject: 'person-token',
    expectedVersion: version - 1,
    content: { kind: 'synthetic-lab-summary', summary, note: '合成示例，非临床数据' },
  });
}

function sendVersion(lab, version, summary, ttlMs = 60_000, report = 'demo-report') {
  issueVersion(lab, version, summary, report);
  const prepared = lab.prepare({ grantId: 'consult', report, version, ttlMs });
  return lab.offer({ message: prepared.message });
}

function adopt(hospital, peer, message, reviewer, reason = 'REVIEW_OK', basis = '合成资料审阅依据充分') {
  return hospital.review({ peer, message, decision: 'ADOPT', reviewer, reason, basis });
}

function run(directory) {
  const env = setup(directory);
  const lab = env.open('lab');
  let hospital = env.open('hospital');
  const facts = {};
  try {
    lab.connect(hospital.card());
    hospital.connect(lab.card());
    const access = {
      id: 'consult',
      referral: 'demo-referral',
      subject: 'person-token',
      purpose: 'consultation',
      starts: env.now - 1000,
      ends: env.now + 3_600_000,
      allowance: 8,
    };
    lab.grant({ ...access, peer: env.identities.hospital.institution, direction: 'out' });
    hospital.grant({ ...access, peer: env.identities.lab.institution, direction: 'in' });
    const peer = env.identities.lab.institution;

    // 医院当前在用第 1 版：同样经过保管与有资格人员采用。
    const v1 = sendVersion(lab, 1, '合成第 1 版：原始检测结论');
    const v1Custody = hospital.receive(v1.packet);
    assert.equal(v1Custody.outcome, 'CUSTODIED');
    lab.acknowledge(v1Custody.receipt);
    const v1Decision = adopt(hospital, peer, v1.message, 'dr-wang');
    assert.equal(v1Decision.outcome, 'APPLIED');
    lab.acknowledge(v1Decision.receipt);
    assert.equal(hospital.report({ peer, report: 'demo-report' }).version, 1);

    // —— 路径一：第 2 版补充件交付、保管与分阶段回签 ——
    const v2 = sendVersion(lab, 2, '合成第 2 版：补充检测说明');
    const v2Custody = hospital.receive(v2.packet);
    assert.equal(v2Custody.outcome, 'CUSTODIED');
    assert.equal(v2Custody.receipt.body.outcome, 'CUSTODIED');

    // 等待审阅期间第 1 版继续服务临床查询，材料仍可查看。
    assert.equal(hospital.report({ peer, report: 'demo-report' }).version, 1);
    const v2Detail = hospital.reviewDetail({ peer, message: v2.message });
    assert.equal(v2Detail.reviewState, 'REVIEWING');
    assert.ok(v2Detail.report.content.summary.includes('补充'));

    // 实验室收到可靠保管确认后停止重复发送该密文，但状态不是“已采用”。
    const v2CustodyAck = lab.acknowledge(v2Custody.receipt);
    assert.equal(v2CustodyAck.state, 'CUSTODIED');
    assert.equal(v2CustodyAck.stage, 'CUSTODIED');
    const repeatOffer = lab.offer({ message: v2.message });
    assert.equal(repeatOffer.packet, undefined);
    assert.equal(lab.outgoingDetail({ message: v2.message }).receipt.body.outcome, 'CUSTODIED');
    facts.supplementDelivery = {
      receiveOutcome: v2Custody.outcome,
      custodyReceipt: v2Custody.receipt.body.outcome,
      senderStateAfterCustodyAck: v2CustodyAck.state,
      repeatOfferReturnsCiphertext: Boolean(repeatOffer.packet),
      clinicalCurrentDuringReview: hospital.report({ peer, report: 'demo-report' }).version,
    };

    // —— 路径二：第 2 版待审阅时第 3 版再次收件，不能越过前序 ——
    const v3 = sendVersion(lab, 3, '合成第 3 版：后续更正');
    const v3Custody = hospital.receive(v3.packet);
    assert.equal(v3Custody.outcome, 'CUSTODIED');
    assert.equal(hospital.report({ peer, report: 'demo-report' }).version, 1);
    let blockedCode = null;
    try {
      adopt(hospital, peer, v3.message, 'dr-wang');
      assert.fail('第 3 版在第 2 版未采用时不应可采用');
    } catch (error) {
      blockedCode = error.code;
      assert.equal(blockedCode, 'PREDECESSOR_NOT_ADOPTED');
    }
    facts.predecessorPendingReview = {
      v3ArrivalOutcome: v3Custody.outcome,
      v3AdoptionBlockedBy: blockedCode,
      reviewQueueVersions: hospital.reviews({ state: 'REVIEWING' }).map((c) => c.version).sort(),
      clinicalCurrent: hospital.report({ peer, report: 'demo-report' }).version,
    };

    // —— 路径三：接收方重启后继续办理审阅 ——
    hospital.close();
    hospital = null;
    env.advance(5000);
    hospital = env.open('hospital');
    assert.deepEqual(hospital.reviews({ state: 'REVIEWING' }).map((c) => c.version).sort(), [2, 3]);
    const reopenedDetail = hospital.reviewDetail({ peer, message: v2.message });
    assert.equal(reopenedDetail.report.content.summary, '合成第 2 版：补充检测说明');
    assert.equal(reopenedDetail.custodyReceipt.body.outcome, 'CUSTODIED');

    const v2Decision = adopt(hospital, peer, v2.message, 'dr-wang', 'REVIEW_OK', '补充说明审阅通过，采用为当前报告');
    assert.equal(v2Decision.outcome, 'APPLIED');
    lab.acknowledge(v2Decision.receipt);
    assert.equal(hospital.report({ peer, report: 'demo-report' }).version, 2);

    const v3Decision = adopt(hospital, peer, v3.message, 'dr-wang', 'REVIEW_OK', '前序采用后第 3 版链完整，予以采用');
    assert.equal(v3Decision.outcome, 'APPLIED');
    lab.acknowledge(v3Decision.receipt);
    assert.equal(hospital.report({ peer, report: 'demo-report' }).version, 3);
    facts.afterRestartAndAdoption = {
      chainVersions: hospital.timeline({ referral: 'demo-referral', peer }).map((r) => r.version),
      senderStates: lab.outgoing().map((o) => [o.version, o.state, o.stage]).sort((a, b) => a[0] - b[0]),
    };

    // —— 审阅退回：保管签证保留，退回不写成采用 ——
    const v4 = sendVersion(lab, 4, '合成第 4 版：待说明材料');
    const v4Custody = hospital.receive(v4.packet);
    lab.acknowledge(v4Custody.receipt);
    const v4Return = hospital.review({
      peer,
      message: v4.message,
      decision: 'RETURN',
      reviewer: 'dr-wang',
      reason: 'NEED_METHOD_EXPLANATION',
      basis: '合成场景：检测方法与参考区间缺失，退回实验室请其说明',
    });
    assert.equal(v4Return.outcome, 'RETURNED');
    const v4Detail = hospital.reviewDetail({ peer, message: v4.message });
    assert.equal(v4Detail.reviewState, 'RETURNED');
    assert.equal(v4Detail.custodyReceipt.body.outcome, 'CUSTODIED');
    assert.equal(v4Detail.reviewReceipt.body.outcome, 'RETURNED');
    const v4ReturnAck = lab.acknowledge(v4Return.receipt);
    assert.equal(v4ReturnAck.state, 'RETURNED');
    const v4Out = lab.outgoingDetail({ message: v4.message });
    assert.equal(v4Out.custodyReceipt.body.outcome, 'CUSTODIED');
    assert.equal(v4Out.receipt.body.outcome, 'RETURNED');
    assert.equal(lab.offer({ message: v4.message }).packet, undefined);
    facts.reviewReturn = {
      returnOutcome: v4Return.outcome,
      returnReason: v4Return.receipt.body.reason,
      custodyVisaStillPresent: v4Detail.custodyReceipt.body.outcome,
      senderState: v4ReturnAck.state,
      ciphertextReofferedAfterReturn: Boolean(lab.offer({ message: v4.message }).packet),
      clinicalCurrentAfterReturn: hospital.report({ peer, report: 'demo-report' }).version,
    };

    // —— 回执乱序：用独立报告避免与退回链相互影响；采用结果先到、保管回执后到 ——
    const oo = sendVersion(lab, 1, '合成独立报告：回执乱序检验', 60_000, 'demo-report-reorder');
    const ooCustody = hospital.receive(oo.packet);
    const ooDecision = adopt(hospital, peer, oo.message, 'dr-wang');
    const adoptionFirst = lab.acknowledge(ooDecision.receipt);
    assert.equal(adoptionFirst.state, 'DELIVERED');
    const lateCustody = lab.acknowledge(ooCustody.receipt);
    assert.equal(lateCustody.state, 'DELIVERED');
    assert.equal(lateCustody.stage, 'ADOPTED');
    const ooOut = lab.outgoingDetail({ message: oo.message });
    assert.equal(ooOut.receipt.body.outcome, 'APPLIED');
    assert.equal(ooOut.custodyReceipt.body.outcome, 'CUSTODIED');
    facts.outOfOrderReceipts = {
      adoptionAckState: adoptionFirst.state,
      lateCustodyAckState: lateCustody.state,
      lateCustodyStage: lateCustody.stage,
      custodyVisaBackfilled: ooOut.custodyReceipt !== null,
    };

    // 一个已准备但尚未取出、也没有保管确认的包：实验室视角仍是“尚需提供”。
    issueVersion(lab, 5, '合成第 5 版：尚未取出的待寄件');
    const v5Prepared = lab.prepare({ grantId: 'consult', report: 'demo-report', version: 5, ttlMs: 60_000 });
    facts.labProvisioningView = lab.outgoing().map((o) => ({
      report: o.report,
      version: o.version,
      state: o.state,
      stage: o.stage,
      custodyConfirmed: o.custodyConfirmed,
    })).sort((a, b) => (a.report === b.report ? a.version - b.version : a.report < b.report ? -1 : 1));
    assert.ok(facts.labProvisioningView.some((o) =>
      o.report === 'demo-report' && o.version === 5 && o.stage === 'AWAITING_CUSTODY'));
    assert.equal(lab.outgoingDetail({ message: v5Prepared.message }).custodyReceipt, null);

    facts.receiverAudit = hospital.verify();
    facts.senderAudit = lab.verify();
    facts.referralView = hospital.referral({ referral: 'demo-referral', peer });
    return facts;
  } finally {
    lab.close();
    hospital?.close();
    rmSync(directory, { force: true, recursive: true });
  }
}

const directory = mkdtempSync(join(tmpdir(), 'clinical-review-demo-'));
try {
  console.log(JSON.stringify(run(directory), null, 2));
} catch (error) {
  rmSync(directory, { force: true, recursive: true });
  console.error(JSON.stringify({ code: error.code ?? 'DEMO_FAILED', message: error.message }));
  process.exitCode = 1;
}
