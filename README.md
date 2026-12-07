# 转诊检测报告安全交换台

两个机构各自运行一套交换台，通过签名密封件和签名回执传递已签发报告。转诊操作员只在本地登记对端机构、公钥及收发许可。发送方可以取出待寄密文，接收方核验受众、来源、许可、病例范围和报告修订链后，先为通过来源、许可与原件检查的包办理**保管**并签发保管回执；随后由有资格的人员在审阅队列中实际提交**采用**或**退回**决定，采用才把报告提升为临床当前版本，退回则保留保管签证并签发退回回执。外部传送由宿主或操作员负责，交换台不发起网络请求。演示使用合成病例及临时密钥。

## 运行及组织

项目使用 Node.js 22.23.4、内置 SQLite 和密码模块，依赖锁文件为空依赖。

    npm test
    npm run build
    npm run demo
    node bin/desk.js --help

演示启动两个独立 SQLite 账本，按“第 1 版已在院使用、第 2 版补充件待审阅”的合成场景运行：第 2 版送达后接收方只办理保管并签发 `CUSTODIED` 保管回执，发送侧回签后状态变为 `CUSTODIED` 且 `offer` 不再返回该密文；第 3 版在第 2 版仍待审阅时先到，同样只进入保管队列，直接采用会得到 `PREDECESSOR_NOT_ADOPTED`；重开接收账本后继续办理，先采用第 2 版再采用第 3 版，第 1 版在等待审阅期间始终可经 `report` 查询。演示还包含审阅退回（保管签证与退回回执同时保留、发送侧状态 `RETURNED`）、采用回执先于保管回执到达时状态不退回，以及发送侧 `AWAITING_CUSTODY/CUSTODIED/ADOPTED/RETURNED` 阶段视图。发送侧核对回执后才推进阶段。演示同时验证原密文重复来件的幂等和两端审计一致性。

`desk/clinic.js` 导出 `ExchangeDesk`，以数据库路径、机构身份对象和可选毫秒时钟初始化。调用是同步的，宿主应在完成操作后调用 close。命令行可为每一机构生成单独的私有身份文件。identity-new 只向标准输出返回公开机构卡，私有文件以 0600 创建，已有文件不覆盖。正常操作用 --db 与 --identity 指定文件，JSON 请求可用文件路径或短横线读标准输入。审阅办理对应 `review`（JSON 含 peer、message、decision、reviewer、reason，可选 basis）、`reviews`（可选 peer/state/limit）与 `review-detail`（peer、message），并提供 `review-decide`、`review-queue`、`custody`、`custody-detail` 等别名命令。Unix 系统上，命令行要求数据库所在目录及私有文件仅限本用户访问。

宿主或操作员必须使用另经核验的渠道交换公钥卡，并确保操作人已经过机构内部授权。库调用者负责为私钥、数据库及 SQLite 附属文件实施访问权限。两端原始报告存放在本地账本中，传输密封并不提供本地磁盘加密。文件至少包含送、收机构标识、送件标识、时间及密文长度等通信元数据。演示和测试的报告类别与内容均为合成示例。

## 许可、签发与送件

标识以 ASCII 字母或数字开始，最多 80 字符，可含字母、数字、点、下划线、连字符。时间为整数 Unix 毫秒。一次成功变更包含业务数据及其审计记录。

| 操作 | 输入和业务结果 |
|---|---|
| card、peer-add、peers | 获取本机构公钥卡，登记或查看对端。卡字段 institution、signPublic、boxPublic，分别为机构标识及两把公钥的规范 Base64 DER SPKI。重复登记同一卡可重试，异钥不能覆盖。 |
| grant-add | id、direction（in 或 out）、peer、referral、subject、purpose（consultation 或 continuity）、starts、ends、allowance（1–100）。两侧分别登记彼此机构以及一致的业务标识和用途。时间区间含起点、不含终点，最长 90 天。许可编号在同一方向内唯一。 |
| issue | report、referral、subject、expectedVersion、content。首次 expectedVersion 为 0，修订必须提供当前版本。content 含 kind（synthetic-lab-summary）、summary，以及可选 note。签发记录包含其完整规范摘要以及前序摘要。病例及转诊不能随修订换绑。 |
| prepare | grantId、report、version、ttlMs。检查发送授权后为一个版本创建限定有效期的密封件，消耗一次许可额度。相同许可及报告版本重复准备返回原送件身份，期限也保持原值。 |
| offer | message。返回原密封件并记录取件次数。同一在途件重试不生成新密文。成功取出不表示对端收到；终态、撤回、暂停或到期时不返回密文。 |
| grant-withdraw | id、direction、reason。停止本地适用的后续授权。发送侧登记撤回及停发在一个事务中完成。 |
| peer-disable | institution、reason。停用对端并停止尚未完结的本地送件；对端记录保留以核验历史回执。 |

发送方停发只约束本地继续取件，已在外传输中的包仍可能依接收端自身许可办理，因此随后可登记核验成功的业务回执，同时保留本地停发原因。接收方已正式收取的报告继续保留原回执和版本历史。两端的额度各自独立，接收侧仅在正式采用新的版本时扣减。

## 签名密封、接收与回执

JSON 由 exchange/wire.js 规范化，对象键按 UTF-16 字典序，数组保留顺序，标量按 Node JSON 编码。密封件版本 referral-envelope/1，外部含 header、ciphertext、tag、signature。header 含 from、to、message、issued、expires、ephemeral、nonce。临时 X25519 密钥和收件机构 X25519 公钥建立共享秘密，HKDF-SHA256 派生 AES-256-GCM 密钥，头部作为附加认证数据；发送机构以 Ed25519 签名覆盖协议标识和完整头部、密文、认证标签。协议正文包含 grantId、purpose、report；密文上限 64 KiB。签名不符或未登记者产生错误，未核验的正文不成为业务记录。密封件最长七天，到期不再应用。

receive 直接接收密封件对象，办理分两个阶段。第一阶段是**保管**：信封路由、发送方 Ed25519 签名与登记身份（来源）、X25519/AES-GCM 原件认证、本地 inbound 许可的方向/病例/用途/时间窗/额度（许可）全部通过后，原密文与解密后的报告摘要写入 `custody` 保管台账，incoming 记为 `CUSTODIED` 并签发保管回执；保管不扣减许可额度，也不改变 `report` 的临床当前版本。许可尚未登记或尚未生效、报文时间前移超过五分钟、以及修订前序在本地完全未知时，仍保留密文并签发 `DEFERRED` 待重审。接收方为每对端保留至多 1000 个待重审件，第 1001 个没有待重审空间的报文得到明确拒绝。范围不符、到期、许可撤回、额度耗尽、报告冲突或对端停用有明确终局（`REJECTED`）。相同发端和送件标识绑定相同密封件；改写报文不能覆写已登记收件。一份已经办理完的相同来件返回当前回执。其他许可下重新寄送完全相同且已正式采用的报告得到 `ALREADY_CURRENT`。

retry 以 peer 和 message 重审待处理密文。必须重新判断本地许可、时间和修订依赖；待重审件一旦满足保管条件即转入保管队列，随后仍需人工审阅采用。expire 可按 peer 和 limit 分批处理到期记录，分别返回本地停发标识和应交还对端的已签回执。

### 审阅与分阶段回签

第二阶段由有资格的人员办理。`review` 输入 `{peer, message, decision, reviewer, reason}`，可选 `basis`（审阅依据，最长 2000 字符）；`decision` 接受 `ADOPT`（别名 `ADOPTED/APPLY/ACCEPT` 或布尔 `adopt:true`）或 `RETURN`（别名 `RETURNED/REJECT/DECLINE` 或 `adopt:false`）。`reviewer` 记录实际提交决定的人员标识；机构内部授权仍由宿主/操作员保证。

- `ADOPT`：在同一事务内重新校验保管报告摘要、inbound 许可仍有效且有额度，并执行**采用闸门**——正式当前版本必须按修订链逐版推进，即本版的直接前序必须已经在 `received_reports` 中采用且摘要相接。第 2 版仍在审阅（仅保管）时，第 3 版即使先到并已保管，采用第 3 版也会得到 `PREDECESSOR_NOT_ADOPTED`，决定不落账；先采用第 2 版后即可采用第 3 版。通过后报告插入正式接收表、扣减一次接收许可额度，保管行置 `ADOPTED`，签发 `APPLIED` 采用回执（reason 取审阅输入）。
- `RETURN`：保管行置 `RETURNED` 并签发 `RETURNED` 退回回执（reason 为退回代码或简短说明），但 `custody` 行与 `custody_receipt` 保管签证原样保留，原密文不删除，`received_reports` 不新增记录；退回绝不会被写成采用。同一保管件的决定终局：相同决定重复提交返回原回执，冲突决定得到 `REVIEW_DECIDED`。
- 等待审阅期间，`report` 继续返回已采用的前序当前版本（例如第 2 版待审时仍是第 1 版）；`review-detail` 返回保管中的完整报告材料、保管回执与审阅回执，`reviews` 可按 peer 与 `state`（`REVIEWING/ADOPTED/RETURNED`）列出队列，`incoming-detail` 附带保管状态。重启账本后这些记录与签证继续可查、可办理。
- 实验室侧 `ack` 接收任一阶段回执并校验签名、身份、送件摘要与是否确有取件记录。`CUSTODIED` 回执把送件推进到 `CUSTODIED` 状态，此后 `offer` 不再返回该密文（即停止重复发送）；`APPLIED/ALREADY_CURRENT` 推进到 `DELIVERED`（对外阶段名 `ADOPTED`）；`RETURNED` 推进到 `RETURNED`；`REJECTED` 为终局拒绝；`DEFERRED` 保留在 `DEFERRED`（本地已停发时保留 `STOPPED`）。每张保管签证单独存入 `outgoing.custody_receipt`：保管回执晚于采用回执到达时只补登签证并返回迟到标记，状态不退回；较早的暂存/保管回执不能覆盖采用终局，相互冲突的不同终局回执仍报 `RECEIPT_CONFLICT`。
- 实验室用 `outgoing`/`outgoing-detail` 的 `state` 与 `stage` 区分三件事：`READY/OFFERED/DEFERRED`（`AWAITING_CUSTODY`，尚无可靠保管确认，仍可取出密文）、`CUSTODIED`（对方已保管、应停止重发该密文）、`DELIVERED/ADOPTED`（已实际采用）、`RETURNED`（审阅退回，需另起送件/新许可重新提供，同一密文不再取出）。

回执格式 referral-receipt/1，包含 body 与 signature。body 字段为 from、to、message、packetHash、outcome、reason 和 time，签名覆盖协议和正文。outcome 为 `CUSTODIED`、`APPLIED`、`ALREADY_CURRENT`、`RETURNED`、`REJECTED` 或 `DEFERRED`（核验时 `ADOPTED` 作为 `APPLIED` 同义阶段接受）；reason 为稳定代码或不超过 120 字符的简短说明。

## 查询与校验

- outgoing 与 incoming 可按 peer 查询，可对送件筛 state 或对收件筛 deferred，limit 默认 100；送件条目额外给出 `stage`（AWAITING_CUSTODY/CUSTODIED/ADOPTED/RETURNED/DEFERRED/REJECTED/STOPPED）与 `custodyConfirmed`。
- outgoing-detail 按 message 返回状态、目前的最新已签回执以及独立留档的 `custodyReceipt` 保管签证；incoming-detail 按 peer 与 message 返回收件状态、最新回执和关联保管摘要。
- reviews 按 peer 与 reviewState（REVIEWING/ADOPTED/RETURNED）列出保管审阅队列；review-detail 按 peer 与 message 返回保管中的完整报告内容、内容摘要、保管回执和审阅回执，供采用前接续查看材料与填写依据。
- report 按 peer、report 查询**已正式采用**的当前版本，可指定 version 核查历史；待审阅的保管版本不会出现在这里。timeline 按 referral 查询签发版本列表，添加 peer 后查看该对端的本地已采用接收历史。
- referral 以 referral 和 peer 给出该转诊与对端相关的许可、当前已采用报告摘要、保管/审阅队列（custody）与发送状态，视图只含必要的办理索引及状态，不回传报告正文。
- audit 支持 after 和 limit 分页。verify 核对审计链、SQLite 引用、送件签名、待重审密封件、保管原密文与两张阶段回执、保管/采用/退回台账、报告修订链及许可额度；接收侧许可计数只与已采用版本对应。
- SQLite 使用 WAL、外键与同步提交。写事务获取写锁并验证本地办理时钟不倒退。独立单位的数据库绑定既定公钥卡。对历史数据的验证依赖本地可信存储和受保护的备份，摘要链用于查出损坏和可核查的不一致。
