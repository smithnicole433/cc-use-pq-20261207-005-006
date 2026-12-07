import {
  closeReceipt, ensure, envelopeRoute, hash, id, int, openEnvelope, shape, text,
} from './wire.js';
import { event, json, parse } from '../desk/database.js';
import { reportFromColumns, validateReport } from '../desk/reports.js';
import { maximumTtl } from './dispatch.js';

const clockSkew = 300_000;
export const custodyOutcome = 'CUSTODIED';
export const custodyReason = 'CUSTODY_RECORDED';
export const returnOutcome = 'RETURNED';
export const adoptOutcome = 'APPLIED';

const adoptTokens = new Set(['ADOPT', 'ADOPTED', 'APPLY', 'APPLIED', 'ACCEPT', 'APPROVE', 'CONFIRM']);
const returnTokens = new Set([
  'RETURN', 'RETURNED', 'SEND_BACK', 'SENDBACK', 'REJECT', 'DECLINE', 'REQUEST_EXPLANATION',
]);

function decision(outcome, reason) {
  return { outcome, reason };
}

export function normalizeDecision(value) {
  ensure(typeof value === 'string' && value.length > 0, 'FORMAT', '审阅决定需为 ADOPT 或 RETURN');
  const token = value.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (adoptTokens.has(token)) {
    return 'ADOPT';
  }
  if (returnTokens.has(token)) {
    return 'RETURN';
  }
  ensure(false, 'FORMAT', '审阅决定需为 ADOPT（采用）或 RETURN（退回）');
}

function incomingSummary(row) {
  return {
    peer: row.peer,
    message: row.message,
    packetHash: row.packet_hash,
    outcome: row.outcome,
    reason: row.reason,
    lastAttempt: row.last_attempt,
    expires: row.expires,
  };
}

export function custodySummary(row) {
  return {
    peer: row.peer,
    message: row.message,
    packetHash: row.packet_hash,
    report: row.report,
    version: row.version,
    referral: row.referral,
    subject: row.subject,
    issuer: row.issuer,
    custodiedAt: row.custodied_at,
    reviewState: row.review_state,
    reviewer: row.reviewer,
    reason: row.review_reason,
    basis: row.basis,
    reviewedAt: row.reviewed_at,
  };
}

export class Intake {
  constructor(db, identity, authority, reports) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
  }

  incoming(peer, message) {
    return this.db.one('SELECT * FROM incoming WHERE peer=? AND message=?', id(peer), id(message));
  }

  custodyRow(peer, message) {
    return this.db.one('SELECT * FROM custody WHERE peer=? AND message=?', id(peer), id(message));
  }

  // 保管前的本地办理判断：路由与解密在 receive 中先行完成（来源、原件检查），
  // 这里判断时效、许可与修订链。只有返回 CUSTODIED 才写入保管台账。
  evaluate(packet, payload, now) {
    const { header } = packet;
    ensure(header.expires - header.issued <= maximumTtl, 'FORMAT', '密封有效期超出上限');
    shape(payload, ['grantId', 'purpose', 'report']);
    id(payload.grantId);
    id(payload.purpose);
    const report = validateReport(payload.report);
    ensure(report.signedAt <= header.issued, 'FORMAT', '报告签发时刻晚于密封时刻');
    if (now >= header.expires) {
      return decision('REJECTED', 'EXPIRED');
    }
    if (header.issued > now + clockSkew) {
      return decision('DEFERRED', 'FUTURE_ISSUED');
    }
    const grant = this.authority.grant(payload.grantId, 'in');
    const violation = this.authority.activeGrant(grant, {
      peer: header.from,
      subject: report.subject,
      referral: report.referral,
      purpose: payload.purpose,
    }, now);
    if (violation) {
      if (violation === 'UNKNOWN_GRANT' || (violation === 'GRANT_WINDOW' && now < grant.starts)) {
        return decision('DEFERRED', violation);
      }
      return decision('REJECTED', violation);
    }
    // 接收侧额度在审阅采用时才扣减；保管时仅确认仍有可采用空间，
    // 同一版本已经正式采用的重送走 ALREADY_CURRENT。
    const exactAdopted = this.reports.adoptedVersion(header.from, report.report, report.version);
    if (!exactAdopted && grant.used >= grant.allowance) {
      return decision('REJECTED', 'GRANT_LIMIT');
    }
    const chain = this.reports.custodyCheck(report, header.from);
    if (chain) {
      return chain;
    }
    return { outcome: custodyOutcome, reason: custodyReason, report, grant };
  }

  receive(packet, now) {
    const header = envelopeRoute(packet);
    ensure(header.to === this.identity.institution, 'ROUTE', '密封件不是寄给本机构');
    const digest = hash(packet);
    const previous = this.incoming(header.from, header.message);
    if (previous && previous.packet_hash === digest && previous.outcome !== 'DEFERRED') {
      return event(header.message, { ...incomingSummary(previous), receipt: parse(previous.receipt) },
        { digest, replay: true });
    }
    const peer = this.authority.peer(header.from, false);
    // 验签、受众/来源绑定与 AES-GCM 原件认证全部在打开信封时完成。
    const payload = openEnvelope(packet, this.identity, peer);
    ensure(!previous || previous.packet_hash === digest, 'MESSAGE_CONFLICT', '同一送件标识的密文不同');
    const peerRow = this.authority.peerRow(header.from);
    let result = peerRow.disabled === null
      ? this.evaluate(packet, payload, now)
      : decision('REJECTED', 'PEER_DISABLED');
    if (!previous && result.outcome === 'DEFERRED') {
      const held = this.db.one("SELECT COUNT(*) AS total FROM incoming WHERE peer=? AND outcome='DEFERRED'",
        header.from);
      if (held.total >= 1000) {
        result = decision('REJECTED', 'HOLD_LIMIT');
      }
    }
    if (previous && result.outcome === previous.outcome && result.reason === previous.reason) {
      return event(header.message, { ...incomingSummary(previous), receipt: parse(previous.receipt) },
        { digest, replay: true });
    }
    const receipt = closeReceipt(packet, result, this.identity, now);
    const receiptJson = json(receipt);
    // 待重审件与保管件都保留原密文；终局拒绝/重复当前件不保留。
    const packetJson = result.outcome === 'DEFERRED' || result.outcome === custodyOutcome
      ? json(packet) : null;
    this.db.run(`INSERT INTO incoming VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(peer,message) DO UPDATE SET packet=excluded.packet, outcome=excluded.outcome,
      reason=excluded.reason,last_attempt=excluded.last_attempt,receipt=excluded.receipt`,
    header.from, header.message, digest, packetJson, result.outcome, result.reason, now, header.expires, receiptJson);
    if (result.outcome === custodyOutcome) {
      const report = result.report;
      this.db.run(`INSERT INTO custody(peer,message,packet_hash,report,version,referral,subject,content,content_hash,
        previous,signed_at,issuer,grant_id,custodied_at,custody_receipt,review_state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'REVIEWING')
        ON CONFLICT(peer,message) DO UPDATE SET packet_hash=excluded.packet_hash, report=excluded.report,
          version=excluded.version, referral=excluded.referral, subject=excluded.subject, content=excluded.content,
          content_hash=excluded.content_hash, previous=excluded.previous, signed_at=excluded.signed_at,
          issuer=excluded.issuer, grant_id=excluded.grant_id, custodied_at=excluded.custodied_at,
          custody_receipt=excluded.custody_receipt, review_state='REVIEWING',
          reviewer=NULL, review_reason=NULL, basis=NULL, reviewed_at=NULL, review_receipt=NULL`,
      header.from, header.message, digest, report.report, report.version, report.referral, report.subject,
      json(report.content), hash(report), report.previous, report.signedAt, report.issuer,
      result.grant.id, now, receiptJson);
    }
    const row = this.incoming(header.from, header.message);
    const value = { ...incomingSummary(row), receipt };
    if (result.outcome === custodyOutcome) {
      value.reviewState = 'REVIEWING';
      value.report = { report: result.report.report, version: result.report.version };
    }
    return event(header.message, value, { digest, ...result });
  }

  // 有资格人员对已保管材料提交采用或退回决定。决定在同一事务内落账并签发
  // 分阶段回执；采用才把报告提升为正式当前版本并扣减接收许可额度。
  review(input, now) {
    shape(input, ['peer', 'message', 'reason'],
      ['decision', 'verdict', 'action', 'choice', 'adopt', 'reviewer', 'reviewerId', 'reviewerName',
        'operator', 'operatorId', 'doctor', 'actor', 'basis', 'basisNote', 'evidence', 'note', 'notes',
        'comment']);
    const peer = id(input.peer);
    const message = id(input.message);
    const decisionValue = input.decision ?? input.verdict ?? input.action ?? input.choice
      ?? (input.adopt === true ? 'ADOPT' : input.adopt === false ? 'RETURN' : undefined);
    const action = normalizeDecision(decisionValue);
    const reason = text(input.reason, 120);
    const reviewerValue = input.reviewer ?? input.reviewerId ?? input.reviewerName
      ?? input.operator ?? input.operatorId ?? input.doctor ?? input.actor ?? '';
    const reviewer = text(reviewerValue, 80);
    ensure(reviewer.length > 0, 'FORMAT', '缺少有资格审阅人标识 reviewer');
    const basisValue = input.basis ?? input.basisNote ?? input.evidence ?? input.note ?? input.notes
      ?? input.comment;
    if (basisValue !== undefined) {
      text(basisValue, 2000);
    }
    const row = this.incoming(peer, message);
    ensure(row, 'UNKNOWN_MESSAGE', '收件不存在');
    const custody = this.custodyRow(peer, message);
    ensure(custody, 'NOT_CUSTODIED', '该来件尚未通过保管办理，不能提交审阅决定');
    const expectedState = action === 'ADOPT' ? 'ADOPTED' : 'RETURNED';
    if (custody.review_state !== 'REVIEWING') {
      ensure(custody.review_state === expectedState, 'REVIEW_DECIDED', '审阅决定已经提交，不能改写为另一决定');
      const receipt = parse(custody.review_receipt);
      return event(message, {
        ...custodySummary(custody), packetHash: row.packet_hash,
        outcome: receipt.body.outcome, reason: receipt.body.reason, decision: action,
        stage: custody.review_state, receipt, replay: true,
      }, { digest: hash(receipt), replay: true });
    }
    ensure(row.packet !== null, 'INTEGRITY', '保管收件缺少原密文');
    const packet = parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '保管密文摘要不一致');
    const grant = this.authority.requireGrant(custody.grant_id, 'in');
    const violation = this.authority.activeGrant(grant, {
      peer: grant.peer, referral: grant.referral, subject: grant.subject, purpose: grant.purpose,
    }, now);
    ensure(!violation, violation, '审阅时接收许可不可用');
    let outcome;
    if (action === 'ADOPT') {
      const gate = this.reports.adoptionGate(custody);
      ensure(!gate, gate, gate === 'PREDECESSOR_NOT_ADOPTED'
        ? '前序报告尚未被采用，不能越过尚未完成审阅的前序' : '采用检查未通过');
      ensure(grant.used < grant.allowance, 'GRANT_LIMIT', '接收许可额度已耗尽');
      this.reports.insertAdopted(custody, now, message);
      this.authority.consume(grant);
      outcome = adoptOutcome;
    } else {
      // 退回只记录审阅结论与退回回执，保管签证和原密文保留。
      outcome = returnOutcome;
    }
    const receipt = closeReceipt(packet, { outcome, reason }, this.identity, now);
    const receiptJson = json(receipt);
    this.db.run(`UPDATE custody SET review_state=?, reviewer=?, review_reason=?, basis=?, reviewed_at=?,
      review_receipt=? WHERE peer=? AND message=?`,
    expectedState, reviewer, reason, basisValue ?? null, now, receiptJson, peer, message);
    this.db.run('UPDATE incoming SET outcome=?, reason=?, last_attempt=?, receipt=? WHERE peer=? AND message=?',
      outcome, reason, now, receiptJson, peer, message);
    const updated = this.custodyRow(peer, message);
    return event(message, {
      ...incomingSummary(this.incoming(peer, message)),
      outcome,
      reason,
      decision: action,
      adopted: action === 'ADOPT',
      returned: action === 'RETURN',
      reviewState: expectedState,
      stage: expectedState,
      reviewer,
      basis: basisValue ?? null,
      reviewedAt: now,
      report: { report: updated.report, version: updated.version },
      receipt,
    }, { digest: hash(receipt), decision: action, outcome });
  }

  reviews(query = {}) {
    shape(query, [], ['peer', 'state', 'reviewState', 'limit']);
    const peer = query.peer === undefined ? null : id(query.peer);
    const state = query.state ?? query.reviewState ?? null;
    if (state !== null) {
      ensure(['REVIEWING', 'ADOPTED', 'RETURNED'].includes(state), 'FORMAT', '审阅状态无效');
    }
    const limit = int(query.limit ?? 100, 1, 500);
    return this.db.all(`SELECT * FROM custody
      WHERE (? IS NULL OR peer=?) AND (? IS NULL OR review_state=?)
      ORDER BY custodied_at ASC, report ASC, version ASC, message ASC LIMIT ?`,
    peer, peer, state, state, limit).map(custodySummary);
  }

  reviewDetail(query) {
    shape(query, ['peer', 'message']);
    const peer = id(query.peer);
    const message = id(query.message);
    const custody = this.custodyRow(peer, message);
    ensure(custody, 'UNKNOWN_MESSAGE', '保管审阅记录不存在');
    const row = this.incoming(peer, message);
    const report = reportFromColumns(custody);
    ensure(hash(report) === custody.content_hash, 'INTEGRITY', '保管报告与摘要不一致');
    return {
      ...custodySummary(custody),
      contentHash: custody.content_hash,
      grantId: custody.grant_id,
      expires: row?.expires ?? null,
      report,
      custodyReceipt: parse(custody.custody_receipt),
      reviewReceipt: custody.review_receipt ? parse(custody.review_receipt) : null,
    };
  }

  retry(input, now) {
    shape(input, ['peer', 'message']);
    const row = this.incoming(input.peer, input.message);
    ensure(row, 'UNKNOWN_MESSAGE', '收件不存在');
    if (row.outcome !== 'DEFERRED') {
      return event(input.message, { ...incomingSummary(row), receipt: parse(row.receipt) });
    }
    ensure(row.packet, 'INTEGRITY', '待重审收件缺少原密文');
    return this.receive(parse(row.packet), now);
  }

  expire(peer, now, limit) {
    const rows = this.db.all(`SELECT * FROM incoming WHERE outcome='DEFERRED' AND expires<=?
      AND (? IS NULL OR peer=?) ORDER BY expires,message LIMIT ?`, now, peer, peer, limit);
    return rows.map((row) => this.receive(parse(row.packet), now).value);
  }

  list(input) {
    shape(input, [], ['peer', 'deferred', 'limit']);
    const peer = input.peer === undefined ? null : id(input.peer);
    ensure(input.deferred === undefined || typeof input.deferred === 'boolean', 'FORMAT', '待重审条件应为布尔值');
    return this.db.all(`SELECT * FROM incoming
      WHERE (? IS NULL OR peer=?) AND (?=0 OR outcome='DEFERRED')
      ORDER BY last_attempt,message LIMIT ?`, peer, peer, Number(input.deferred === true),
    int(input.limit ?? 100, 1, 500)).map(incomingSummary);
  }

  details(input) {
    shape(input, ['peer', 'message']);
    const row = this.incoming(input.peer, input.message);
    ensure(row, 'UNKNOWN_MESSAGE', '收件不存在');
    const result = { ...incomingSummary(row), receipt: parse(row.receipt) };
    const custody = this.custodyRow(input.peer, input.message);
    if (custody) {
      result.custody = custodySummary(custody);
      // 审阅前临床人员也可经收件详情直接接续查看保管材料原文。
      const report = reportFromColumns(custody);
      ensure(hash(report) === custody.content_hash, 'INTEGRITY', '保管报告与摘要不一致');
      result.report = report;
      result.custodyReceipt = parse(custody.custody_receipt);
      result.reviewReceipt = custody.review_receipt ? parse(custody.review_receipt) : null;
    }
    return result;
  }
}
