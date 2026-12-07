import { randomUUID } from 'node:crypto';
import {
  checkReceipt, ensure, hash, id, int, seal, shape,
} from './wire.js';
import { event, json, parse } from '../desk/database.js';

export const maximumTtl = 7 * 24 * 60 * 60 * 1000;
// 只有这些阶段仍可取出密文重复发送；收到可靠保管确认（CUSTODIED）后即停止。
const active = ['READY', 'OFFERED', 'DEFERRED'];
const knownStates = [...active, 'CUSTODIED', 'RETURNED', 'DELIVERED', 'REJECTED', 'STOPPED'];

// 送件状态对应的对外办理阶段，供实验室区分“尚需重新提供 / 对方已保管 / 已实际采用”。
function stageOf(row) {
  switch (row.state) {
    case 'DELIVERED':
      return 'ADOPTED';
    case 'CUSTODIED':
      return 'CUSTODIED';
    case 'RETURNED':
      return 'RETURNED';
    case 'DEFERRED':
      return 'DEFERRED';
    case 'REJECTED':
      return 'REJECTED';
    case 'STOPPED':
      return 'STOPPED';
    default:
      return 'AWAITING_CUSTODY';
  }
}

function metadata(row) {
  return {
    message: row.message,
    peer: row.peer,
    grantId: row.grant_id,
    report: row.report,
    version: row.version,
    state: row.state,
    stage: stageOf(row),
    custodyConfirmed: row.custody_receipt !== null,
    packetHash: row.packet_hash,
    expires: row.expires,
    offerCount: row.offer_count,
    offeredAt: row.offered_at,
    receiptAt: row.receipt_at,
    custodyReceiptAt: row.custody_receipt ? parse(row.custody_receipt).body.time : null,
    stopReason: row.stop_reason,
  };
}

// 回执结果到送件状态的规范映射。
function stateForOutcome(outcome, currentState) {
  if (outcome === 'DEFERRED') {
    return currentState === 'STOPPED' ? currentState : 'DEFERRED';
  }
  if (outcome === 'CUSTODIED') {
    // 本地已停发（撤回/停用/到期）时保留停发标记，但保管事实仍由 custody_receipt 留证。
    return currentState === 'STOPPED' ? currentState : 'CUSTODIED';
  }
  if (outcome === 'RETURNED') {
    return 'RETURNED';
  }
  if (outcome === 'REJECTED') {
    return 'REJECTED';
  }
  // APPLIED / ALREADY_CURRENT / ADOPTED 均表示报告已被实际采用。
  return 'DELIVERED';
}

export class Dispatch {
  constructor(db, identity, authority, reports) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
  }

  row(message) {
    const value = this.db.one('SELECT * FROM outgoing WHERE message=?', id(message));
    ensure(value, 'UNKNOWN_MESSAGE', '找不到送件');
    return value;
  }

  prepare(input, now) {
    shape(input, ['grantId', 'report', 'version', 'ttlMs']);
    int(input.ttlMs, 1, maximumTtl);
    const grant = this.authority.requireGrant(input.grantId, 'out');
    const report = this.reports.source(input.report, input.version);
    const before = this.db.one('SELECT * FROM outgoing WHERE grant_id=? AND report=? AND version=?',
      grant.id, report.report, report.version);
    if (before) {
      return event(before.message, metadata(before));
    }
    const violation = this.authority.activeGrant(grant, {
      peer: grant.peer,
      referral: report.referral,
      subject: report.subject,
      purpose: grant.purpose,
    }, now, { consume: true });
    ensure(!violation, violation, '报告不符合发送许可');
    const peer = this.authority.peer(grant.peer);
    const message = randomUUID();
    const expires = Math.min(now + input.ttlMs, grant.ends);
    const packet = seal({
      message, expires, now,
      payload: { grantId: grant.id, purpose: grant.purpose, report },
      from: this.identity,
      to: peer,
    });
    this.authority.consume(grant);
    const digest = hash(packet);
    this.db.run(`INSERT INTO outgoing(message,peer,grant_id,report,version,packet,packet_hash,created,expires,state)
      VALUES (?,?,?,?,?,?,?,?,?,'READY')`, message, peer.institution, grant.id, report.report, report.version,
    json(packet), digest, now, expires);
    return event(message, metadata(this.row(message)), { digest, grantId: grant.id });
  }

  unavailable(row, now) {
    const peer = this.authority.peerRow(row.peer);
    if (peer.disabled !== null) {
      return 'PEER_DISABLED';
    }
    const grant = this.authority.requireGrant(row.grant_id, 'out');
    if (grant.withdrawn !== null) {
      return 'GRANT_WITHDRAWN';
    }
    if (now >= row.expires) {
      return 'EXPIRED';
    }
    return null;
  }

  offer(message, now) {
    const row = this.row(message);
    if (!active.includes(row.state)) {
      return event(message, metadata(row));
    }
    const stopped = this.unavailable(row, now);
    if (stopped) {
      this.db.run("UPDATE outgoing SET state='STOPPED',stop_reason=? WHERE message=?", stopped, message);
      return event(message, metadata(this.row(message)));
    }
    const packet = parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '待送密封件摘要不一致');
    const next = row.state === 'DEFERRED' ? row.state : 'OFFERED';
    this.db.run('UPDATE outgoing SET state=?,offer_count=offer_count+1,offered_at=? WHERE message=?',
      next, now, message);
    return event(message, { ...metadata(this.row(message)), packet }, { digest: row.packet_hash, state: next });
  }

  expire(peer, now, limit) {
    const rows = this.db.all(`SELECT message FROM outgoing WHERE state IN ('READY','OFFERED','DEFERRED')
      AND expires<=? AND (? IS NULL OR peer=?) ORDER BY expires,message LIMIT ?`, now, peer, peer, limit);
    for (const { message } of rows) {
      this.db.run("UPDATE outgoing SET state='STOPPED',stop_reason='EXPIRED' WHERE message=?", message);
    }
    return rows.map(({ message }) => message);
  }

  stopGrant(grant, reason) {
    return this.db.run(`UPDATE outgoing SET state='STOPPED',stop_reason=?
      WHERE grant_id=? AND state IN ('READY','OFFERED','DEFERRED')`, reason, grant).changes;
  }

  stopPeer(peer, reason) {
    return this.db.run(`UPDATE outgoing SET state='STOPPED',stop_reason=?
      WHERE peer=? AND state IN ('READY','OFFERED','DEFERRED')`, reason, peer).changes;
  }

  acceptReceipt(receipt, now) {
    shape(receipt, ['protocol', 'body', 'signature']);
    shape(receipt.body, ['from', 'to', 'message', 'packetHash', 'outcome', 'reason', 'time']);
    const row = this.row(receipt.body.message);
    const other = this.authority.peer(row.peer, false);
    const body = checkReceipt(receipt, other, this.identity);
    ensure(body.packetHash === row.packet_hash && row.offer_count > 0, 'RECEIPT_MISMATCH',
      '回执未对应已实际取出的同一密封件');
    ensure(body.time >= row.created - 300_000 && body.time <= now + 300_000,
      'RECEIPT_TIME', '回执时间超出可接受时差');
    const representation = json(receipt);
    if (row.receipt === representation) {
      return event(row.message, metadata(row), { digest: hash(receipt), replay: true });
    }
    if (row.custody_receipt === representation) {
      return event(row.message, metadata(row), { digest: hash(receipt), custodyReplay: true });
    }
    // 保管签证单独留档：即使它晚于采用结果到达，也只补登签证，状态绝不退回。
    if (body.outcome === 'CUSTODIED') {
      if (row.custody_receipt === null) {
        this.db.run('UPDATE outgoing SET custody_receipt=? WHERE message=?', representation, row.message);
      }
      if (row.state === 'DELIVERED' || row.state === 'RETURNED' || row.state === 'REJECTED'
        || row.state === 'STOPPED') {
        return event(row.message, metadata(this.row(row.message)),
          { digest: hash(receipt), late: true, stage: 'CUSTODIED' });
      }
      if (row.receipt !== null) {
        const previous = parse(row.receipt).body;
        if (previous.outcome === 'CUSTODIED') {
          return event(row.message, metadata(row), { digest: hash(receipt), replay: true });
        }
        if (body.time < previous.time) {
          return event(row.message, metadata(row), { digest: hash(receipt), late: true });
        }
      }
      this.db.run('UPDATE outgoing SET state=?, receipt=?, custody_receipt=COALESCE(custody_receipt,?), receipt_at=? WHERE message=?',
        stateForOutcome('CUSTODIED', row.state), representation, representation, now, row.message);
      return event(row.message, metadata(this.row(row.message)), { digest: hash(receipt), outcome: body.outcome });
    }
    if (row.receipt !== null) {
      const previous = parse(row.receipt).body;
      const adoptionClass = (outcome) => outcome === 'APPLIED' || outcome === 'ALREADY_CURRENT' || outcome === 'ADOPTED';
      // 已达到采用终态后，较早的暂存/保管回执按迟到处理；其他不同终局一律冲突。
      if (adoptionClass(previous.outcome)) {
        if (body.outcome === 'DEFERRED' || body.outcome === 'CUSTODIED') {
          return event(row.message, metadata(row), { digest: hash(receipt), late: true });
        }
        ensure(false, 'RECEIPT_CONFLICT', '已经登记采用回执，不能登记另一个终局回执');
      }
      if (previous.outcome === 'RETURNED' || previous.outcome === 'REJECTED') {
        ensure(false, 'RECEIPT_CONFLICT', '已经登记审阅退回或拒绝终局回执');
      }
      // DEFERRED -> CUSTODIED/APPLIED/RETURNED/REJECTED，或 CUSTODIED -> 审阅终局。
      if (body.time < previous.time && body.outcome !== previous.outcome) {
        return event(row.message, metadata(row), { digest: hash(receipt), late: true });
      }
    }
    const state = stateForOutcome(body.outcome, row.state);
    this.db.run('UPDATE outgoing SET state=?, receipt=?, receipt_at=? WHERE message=?',
      state, representation, now, row.message);
    return event(row.message, metadata(this.row(row.message)), { digest: hash(receipt), outcome: body.outcome });
  }

  list(query) {
    shape(query, [], ['peer', 'state', 'limit']);
    const peer = query.peer === undefined ? null : id(query.peer);
    const state = query.state ?? null;
    ensure(state === null || knownStates.includes(state), 'FORMAT', '未知送件状态');
    const limit = int(query.limit ?? 100, 1, 500);
    return this.db.all(`SELECT * FROM outgoing WHERE (? IS NULL OR peer=?) AND (? IS NULL OR state=?)
      ORDER BY created,message LIMIT ?`, peer, peer, state, state, limit).map(metadata);
  }

  details(message) {
    const row = this.row(message);
    return {
      ...metadata(row),
      receipt: row.receipt ? parse(row.receipt) : null,
      custodyReceipt: row.custody_receipt ? parse(row.custody_receipt) : null,
    };
  }
}
