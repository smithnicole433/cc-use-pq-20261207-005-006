import { ensure, hash, hex, id, int, shape, text } from '../exchange/wire.js';
import { event, json, parse } from './database.js';

function checkContent(content) {
  shape(content, ['kind', 'summary'], ['note']);
  ensure(content.kind === 'synthetic-lab-summary', 'FORMAT', '报告类别无效');
  text(content.summary, 3500);
  if (content.note !== undefined) {
    text(content.note, 5000);
  }
}

function wireRecord(row) {
  return {
    report: row.report,
    version: row.version,
    referral: row.referral,
    subject: row.subject,
    content: parse(row.content),
    previous: row.previous,
    signedAt: row.signed_at,
    issuer: row.issuer,
  };
}

export function reportFromColumns(row) {
  return wireRecord(row);
}

export function validateReport(report) {
  shape(report, ['report', 'version', 'referral', 'subject', 'content', 'previous', 'signedAt', 'issuer']);
  id(report.report);
  int(report.version, 1, 1_000_000);
  id(report.referral);
  id(report.subject);
  id(report.issuer);
  int(report.signedAt);
  checkContent(report.content);
  if (report.version === 1) {
    ensure(report.previous === null, 'FORMAT', '首份报告不能携带前序摘要');
  } else {
    hex(report.previous);
  }
  return report;
}

export class Reports {
  constructor(db, institution) {
    this.db = db;
    this.institution = institution;
  }

  issue(input, now) {
    shape(input, ['report', 'referral', 'subject', 'expectedVersion', 'content']);
    const latest = this.latestSource(id(input.report));
    int(input.expectedVersion, 0, 999_999);
    ensure((latest?.version ?? 0) === input.expectedVersion, 'VERSION_CONFLICT', '报告版本已经变化');
    if (latest) {
      ensure(latest.referral === input.referral && latest.subject === input.subject,
        'REPORT_SCOPE', '修订不可改变病例令牌或转诊标识');
    }
    const report = validateReport({
      report: input.report,
      version: input.expectedVersion + 1,
      referral: input.referral,
      subject: input.subject,
      issuer: this.institution,
      previous: latest?.content_hash ?? null,
      signedAt: now,
      content: input.content,
    });
    const digest = hash(report);
    this.db.run('INSERT INTO reports VALUES (?,?,?,?,?,?,?,?,?)',
      report.report, report.version, report.referral, report.subject, json(report.content),
      digest, report.previous, report.signedAt, report.issuer);
    return event(report.report, { ...report, digest }, { digest, version: report.version });
  }

  latestSource(report) {
    return this.db.one('SELECT * FROM reports WHERE report=? ORDER BY version DESC LIMIT 1', id(report));
  }

  source(report, version) {
    const result = this.db.one('SELECT * FROM reports WHERE report=? AND version=?', id(report), int(version, 1));
    ensure(result, 'UNKNOWN_REPORT', '签发报告版本不存在');
    const payload = wireRecord(result);
    ensure(hash(payload) === result.content_hash, 'INTEGRITY', '已签发报告与摘要不一致');
    return payload;
  }

  previousAtReceiver(peer, report) {
    return this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? ORDER BY version DESC LIMIT 1',
      id(peer), id(report));
  }

  adoptedVersion(peer, report, version) {
    return this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? AND version=?',
      id(peer), id(report), int(version, 1));
  }

  latestAdopted(peer, report) {
    return this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? ORDER BY version DESC LIMIT 1',
      id(peer), id(report));
  }

  custodyVersion(peer, report, version) {
    return this.db.one('SELECT * FROM custody WHERE peer=? AND report=? AND version=?',
      id(peer), id(report), int(version, 1));
  }

  latestCustody(peer, report) {
    return this.db.one('SELECT * FROM custody WHERE peer=? AND report=? ORDER BY version DESC, custodied_at DESC LIMIT 1',
      id(peer), id(report));
  }

  // 保管办理时的版本与链检查：只拒绝与已知前序矛盾的包；前序尚未到达时
  // 留给调用方签发 DEFERRED。已保管但尚未采用的前序不阻止本包入库保管。
  custodyCheck(report, peer) {
    if (report.issuer !== peer) {
      return { outcome: 'REJECTED', reason: 'ISSUER_MISMATCH' };
    }
    const exact = this.adoptedVersion(peer, report.report, report.version);
    if (exact) {
      return exact.content_hash === hash(report)
        ? { outcome: 'ALREADY_CURRENT', reason: 'SAME_REPORT' }
        : { outcome: 'REJECTED', reason: 'REPORT_CONFLICT' };
    }
    const adoptedLatest = this.latestAdopted(peer, report.report);
    const knownScope = adoptedLatest ?? this.latestCustody(peer, report.report);
    if (knownScope && (knownScope.referral !== report.referral || knownScope.subject !== report.subject)) {
      return { outcome: 'REJECTED', reason: 'REPORT_SCOPE' };
    }
    if (report.version === 1) {
      if (report.previous !== null) {
        return { outcome: 'REJECTED', reason: 'REPORT_CHAIN' };
      }
      return null;
    }
    const predecessor = this.adoptedVersion(peer, report.report, report.version - 1)
      ?? this.custodyVersion(peer, report.report, report.version - 1);
    if (!predecessor) {
      return { outcome: 'DEFERRED', reason: 'PREDECESSOR_MISSING' };
    }
    if (predecessor.content_hash !== report.previous
      || predecessor.signed_at > report.signedAt) {
      return { outcome: 'REJECTED', reason: 'REPORT_CHAIN' };
    }
    return null;
  }

  // 采用闸门：正式当前版本只能按修订链逐版推进。尚未被采用的保管前序
  // （即使已经在审阅队列中）不能被越过。返回错误码或 null。
  adoptionGate(custody) {
    const report = validateReport(reportFromColumns(custody));
    ensure(hash(report) === custody.content_hash, 'INTEGRITY', '保管报告与摘要不一致');
    if (report.issuer !== custody.peer) {
      return 'ISSUER_MISMATCH';
    }
    const exact = this.adoptedVersion(custody.peer, custody.report, custody.version);
    if (exact) {
      return exact.content_hash === custody.content_hash ? 'ALREADY_CURRENT' : 'REPORT_CONFLICT';
    }
    const previous = this.latestAdopted(custody.peer, custody.report);
    if (previous && (previous.referral !== custody.referral || previous.subject !== custody.subject)) {
      return 'REPORT_SCOPE';
    }
    if (report.version !== (previous?.version ?? 0) + 1) {
      return 'PREDECESSOR_NOT_ADOPTED';
    }
    if ((previous?.content_hash ?? null) !== report.previous
      || (previous && previous.signed_at > report.signedAt)) {
      return 'REPORT_CHAIN';
    }
    return null;
  }

  // 审阅采用在同一事务内把保管材料提升为正式接收版本；额度由 Intake 扣减。
  insertAdopted(custody, now, message) {
    this.db.run(`INSERT INTO received_reports(peer,report,version,referral,subject,content,content_hash,previous,
      signed_at,issuer,received_at,source_message,grant_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    custody.peer, custody.report, custody.version, custody.referral, custody.subject, custody.content,
    custody.content_hash, custody.previous, custody.signed_at, custody.issuer, now, message, custody.grant_id);
  }

  received(query) {
    shape(query, ['peer', 'report'], ['version']);
    const row = query.version === undefined
      ? this.previousAtReceiver(query.peer, query.report)
      : this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? AND version=?',
        id(query.peer), id(query.report), int(query.version, 1));
    ensure(row, 'UNKNOWN_REPORT', '没有该接收报告');
    const payload = wireRecord(row);
    ensure(hash(payload) === row.content_hash, 'INTEGRITY', '接收报告与摘要不一致');
    return { ...payload, digest: row.content_hash, receivedAt: row.received_at, sourceMessage: row.source_message };
  }

  timeline(input) {
    shape(input, ['referral'], ['peer']);
    const referral = id(input.referral);
    if (input.peer === undefined) {
      return this.db.all(`SELECT report,version,referral,subject,issuer,content_hash AS digest,signed_at AS signedAt
        FROM reports WHERE referral=? ORDER BY report,version`, referral);
    }
    return this.db.all(`SELECT report,version,referral,subject,issuer,content_hash AS digest,received_at AS receivedAt
      FROM received_reports WHERE referral=? AND peer=? ORDER BY report,version`, referral, id(input.peer));
  }
}
