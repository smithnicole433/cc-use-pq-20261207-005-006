import { checkEnvelope, checkReceipt, ensure, hash, publicCard } from '../exchange/wire.js';
import { parse } from './database.js';
import { reportFromColumns } from './reports.js';

function integrity(condition, message) {
  ensure(condition, 'INTEGRITY', message);
}

function outgoingStateFor(body, currentState) {
  if (body.outcome === 'DEFERRED' || body.outcome === 'CUSTODIED') {
    return currentState === 'STOPPED' ? 'STOPPED' : body.outcome;
  }
  if (body.outcome === 'RETURNED') {
    return 'RETURNED';
  }
  if (body.outcome === 'REJECTED') {
    return 'REJECTED';
  }
  return 'DELIVERED';
}

function reconcileOutgoing(db, authority, identity) {
  let outgoing = 0;
  let offered = 0;
  let stopped = 0;
  let delivered = 0;
  let custodied = 0;
  let returned = 0;
  let rejected = 0;
  for (const row of db.all('SELECT * FROM outgoing')) {
    outgoing++;
    const packet = parse(row.packet);
    const header = checkEnvelope(packet, publicCard(identity), row.peer);
    integrity(hash(packet) === row.packet_hash && header.message === row.message
      && header.from === identity.institution && header.to === row.peer
      && header.issued === row.created && header.expires === row.expires, '送件引用与密封件不符');
    if (row.offer_count > 0) {
      offered++;
    }
    integrity((row.offer_count === 0) === (row.offered_at === null), '送件取出次数与时间不符');
    const grant = authority.requireGrant(row.grant_id, 'out');
    const report = db.one('SELECT referral,subject FROM reports WHERE report=? AND version=?', row.report, row.version);
    integrity(grant.peer === row.peer && report?.referral === grant.referral && report.subject === grant.subject,
      '送件关联病例与本地许可不符');
    if (row.custody_receipt !== null) {
      const custodyBody = checkReceipt(parse(row.custody_receipt), authority.peer(row.peer, false), identity);
      integrity(custodyBody.message === row.message && custodyBody.packetHash === row.packet_hash
        && custodyBody.outcome === 'CUSTODIED', '保管签证并非该送件的有效保管回执');
    }
    if (row.receipt !== null) {
      const receipt = parse(row.receipt);
      const body = checkReceipt(receipt, authority.peer(row.peer, false), identity);
      integrity(body.message === row.message && body.packetHash === row.packet_hash && row.offer_count > 0,
        '送达回执并非当前送件的已取出密文');
      const state = outgoingStateFor(body, row.state);
      integrity(row.state === state, '回执结果与送件状态不符');
    } else {
      integrity(['READY', 'OFFERED', 'STOPPED'].includes(row.state), '送件终态缺少回执');
    }
    if (row.stop_reason !== null) {
      stopped++;
    }
    if (row.state === 'DELIVERED') {
      delivered++;
    } else if (row.state === 'CUSTODIED') {
      custodied++;
    } else if (row.state === 'RETURNED') {
      returned++;
    } else if (row.state === 'REJECTED') {
      rejected++;
    }
  }
  return { outgoing, offered, stopped, delivered, custodied, returned, rejected };
}

function reconcileCustody(db, authority, identity, counts) {
  for (const row of db.all('SELECT * FROM custody ORDER BY custodied_at,message')) {
    const card = authority.peer(row.peer, false);
    const report = reportFromColumns(row);
    integrity(hash(report) === row.content_hash, '保管报告内容摘要不符');
    const custodyReceipt = parse(row.custody_receipt);
    const custodyBody = checkReceipt(custodyReceipt, publicCard(identity), card);
    integrity(custodyBody.message === row.message && custodyBody.packetHash === row.packet_hash
      && custodyBody.outcome === 'CUSTODIED' && custodyBody.reason === 'CUSTODY_RECORDED'
      && custodyBody.time === row.custodied_at, '保管签证与保管台账不符');
    const incoming = db.one('SELECT packet,packet_hash,outcome,reason,last_attempt FROM incoming WHERE peer=? AND message=?',
      row.peer, row.message);
    integrity(incoming !== null, '保管记录缺少收件台账');
    integrity(incoming.packet !== null && hash(parse(incoming.packet)) === row.packet_hash,
      '保管原密文丢失或损坏');
    checkEnvelope(parse(incoming.packet), card, identity.institution);
    const adopted = db.all('SELECT version FROM received_reports WHERE peer=? AND source_message=?',
      row.peer, row.message);
    if (row.review_state === 'REVIEWING') {
      counts.reviewing++;
      integrity(row.review_receipt === null && row.reviewed_at === null && adopted.length === 0,
        '审阅中保管件不应有决定回执或正式报告');
    } else {
      integrity(row.review_receipt !== null && row.reviewed_at !== null && row.reviewer !== null,
        '已决定保管件缺少审阅记录');
      const reviewReceipt = parse(row.review_receipt);
      const reviewBody = checkReceipt(reviewReceipt, publicCard(identity), card);
      integrity(reviewBody.message === row.message && reviewBody.packetHash === row.packet_hash
        && reviewBody.time === row.reviewed_at, '审阅回执与审阅记录不符');
      if (row.review_state === 'ADOPTED') {
        counts.adopted++;
        integrity(reviewBody.outcome === 'APPLIED', '采用决定的回执结果必须为 APPLIED');
        integrity(adopted.length === 1 && adopted[0].version === row.version,
          '采用保管件必须恰好提升一个正式报告版本');
        const official = db.one('SELECT content_hash FROM received_reports WHERE peer=? AND source_message=?',
          row.peer, row.message);
        integrity(official?.content_hash === row.content_hash, '正式报告与保管材料摘要不一致');
      } else {
        counts.returned++;
        integrity(reviewBody.outcome === 'RETURNED', '退回决定的回执结果必须为 RETURNED');
        integrity(adopted.length === 0, '审阅退回件不得关联正式报告');
        // 退回不得删除保管签证：保管回执仍须可核验（上面已校验）。
        integrity(row.custody_receipt !== null, '审阅退回后保管签证被删除');
      }
    }
  }
}

function reconcileIncoming(db, authority, identity) {
  let incoming = 0;
  let deferred = 0;
  let applied = 0;
  const custodyCounts = { reviewing: 0, adopted: 0, returned: 0 };
  for (const row of db.all('SELECT * FROM incoming')) {
    incoming++;
    const body = checkReceipt(parse(row.receipt), publicCard(identity), authority.peer(row.peer, false));
    integrity(body.message === row.message && body.packetHash === row.packet_hash
      && body.outcome === row.outcome && body.reason === row.reason && body.time === row.last_attempt,
    '收件回执与收件记录不符');
    const custody = db.one('SELECT message FROM custody WHERE peer=? AND message=?', row.peer, row.message);
    if (row.outcome === 'DEFERRED') {
      deferred++;
      integrity(row.packet !== null && hash(parse(row.packet)) === row.packet_hash, '待重审密文已丢失或损坏');
      const header = checkEnvelope(parse(row.packet), authority.peer(row.peer, false), identity.institution);
      integrity(header.message === row.message && header.expires === row.expires, '待重审密封件的送件身份不符');
    } else if (custody) {
      integrity(row.packet !== null && hash(parse(row.packet)) === row.packet_hash, '保管收件原密文已丢失或损坏');
    } else {
      integrity(row.packet === null, '终态收件不应继续保留待重审密文');
    }
    const report = db.one('SELECT COUNT(*) AS total FROM received_reports WHERE peer=? AND source_message=?',
      row.peer, row.message);
    if (row.outcome === 'APPLIED' || row.outcome === 'ADOPTED') {
      applied++;
      integrity(report.total === 1, '正式采用回执缺少唯一的报告版本');
    } else {
      integrity(report.total === 0, '非正式采用收件关联了正式报告');
    }
  }
  reconcileCustody(db, authority, identity, custodyCounts);
  return { incoming, deferred, applied, custody: custodyCounts };
}

function verifyReportChains(rows, received) {
  let previous;
  for (const row of rows) {
    const report = {
      report: row.report,
      version: row.version,
      referral: row.referral,
      subject: row.subject,
      content: parse(row.content),
      previous: row.previous,
      signedAt: row.signed_at,
      issuer: row.issuer,
    };
    integrity(hash(report) === row.content_hash, '报告内容摘要不符');
    const same = previous && previous.report === row.report && (!received || previous.peer === row.peer);
    if (same) {
      integrity(row.version === previous.version + 1 && row.previous === previous.content_hash
        && row.referral === previous.referral && row.subject === previous.subject
        && row.signed_at >= previous.signed_at, '报告修订链不连续');
    } else {
      integrity(row.version === 1 && row.previous === null, '报告修订链缺少起点');
    }
    previous = row;
  }
  return rows.length;
}

export function reconcile(db, authority, identity) {
  return db.read(() => {
    const audit = db.verifyAudit();
    const send = reconcileOutgoing(db, authority, identity);
    const receive = reconcileIncoming(db, authority, identity);
    const issuedVersions = verifyReportChains(db.all('SELECT * FROM reports ORDER BY report,version'), false);
    const receivedVersions = verifyReportChains(db.all('SELECT * FROM received_reports ORDER BY peer,report,version'), true);
    for (const grant of authority.listGrants()) {
      if (grant.direction === 'out') {
        const count = db.one('SELECT COUNT(*) AS total FROM outgoing WHERE grant_id=?', grant.id);
        integrity(count.total === grant.used, '发送许可计数与密封记录不一致');
      } else {
        const count = db.one('SELECT COUNT(*) AS total FROM received_reports WHERE grant_id=?', grant.id);
        integrity(count.total === grant.used, '接收许可计数与正式采用记录不一致');
      }
    }
    for (const row of db.all('SELECT peer,grant_id,referral,subject FROM received_reports')) {
      const grant = authority.requireGrant(row.grant_id, 'in');
      integrity(grant.peer === row.peer && grant.referral === row.referral && grant.subject === row.subject,
        '正式采用关联许可范围不一致');
    }
    integrity(receivedVersions === receive.applied, '正式报告版本与有效采用次数不符');
    return { audit, send, receive, issuedVersions, receivedVersions };
  });
}
