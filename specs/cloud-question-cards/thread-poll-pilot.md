# 飞书选项回到 Raft 原讨论

此试点由维护者从终端发起一张应用自有的单选卡。试点用户在已绑定的机器人私聊选一个答案。Raft 应用在预先指定的频道讨论发一条结果，包含选项、试点题目和试点编号。收到 Raft 消息 ID 后，飞书卡显示「已回到 Raft 讨论」和已接受的选项。

试点只绑定一个服务器、一个频道原讨论、一个机器人应用、一个已确认的飞书私聊和使用人。Raft 结果署名为应用。Raft 原生问题卡的接收、本人答题和原生回执仍按 [原生卡规格](spec.md) 处理。此入口手动发起，暂不部署为常驻服务。

## 首次配置

1. 在 Raft **应用 → 开发者 → 试点应用**启用「以应用身份发言」。服务器管理员在 **应用 → 已安装 → 试点应用**为这一服务器授予应用身份，再把刚出现的应用成员加入试点频道。使用专门的讨论或已同意联调的原讨论。其中一条由 Raft 应用发回的可见消息是本次业务写。[Raft 官方配置](https://docs.raft.build/developers/raft-apps/bot/)
2. 飞书沿用已发布的机器人自建应用及其专用 `lark-cli` profile。用同一应用下试点用户的 `open_id` 和已验证机器人私聊的 `chat_id`。飞书后台「事件与回调 → 回调配置」选择长连接并已订阅 `card.action.trigger`。机器人能私聊发卡；如要更新卡面，该应用也需要更新自己消息的权限。
3. 在实际试点主机从固定源码运行 `npm ci`，用 Node.js 22.13 或更新版本。从终端输入客户端密钥，换取 Raft 应用凭证。先准备 Raft 服务器 UUID 和公开 OAuth 客户端 ID。以下是 macOS zsh 示例。

   ```zsh
   pilot_dir="$HOME/.raft-lark-thread-pilot"
   read -rs "pilot_secret?Raft 应用客户端密钥："
   printf '\n'
   printf '%s' "$pilot_secret" | node src/cloud/thread-pilot-cli.js mint "$pilot_dir" '服务器 UUID' '公开 OAuth 客户端 ID'
   unset pilot_secret
   ```

   凭证存到试点目录 `raft-credential.json`（0600），终端只回应用成员 UUID。已有有效 bot key 可以直接在该目录以相同格式保存 `{"token":"…"}`，无需重发凭证。出现 409 时检查当前有效凭证归属，自动流程不会旋转。
4. 在该目录建 `config.json`。以下所有标识均为示例，替换为上两步的实际值。链接使用试点频道原消息复制出的完整链接，目标使用频道名和该消息 ID 的前八位。

   ```json
   {
     "serverId": "11111111-1111-4111-8111-111111111111",
     "raftBotId": "22222222-2222-4222-8222-222222222222",
     "raftRootUrl": "https://app.raft.build/s/your-server/channel/33333333-3333-4333-8333-333333333333?msg=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
     "raftTarget": "#your-channel:aaaaaaaa",
     "larkProfile": "bridge-test",
     "larkAppId": "cli_example",
     "larkOpenId": "ou_example",
     "larkChatId": "oc_example",
     "respondentName": "试点用户",
     "title": "桥接联合测试",
     "question": "请选一项核对 Raft 原讨论的回件",
     "options": ["A", "B"]
   }
   ```

5. 运行 `node src/cloud/thread-pilot-cli.js doctor "$pilot_dir"`。通过后运行 `node src/cloud/thread-pilot-cli.js run "$pilot_dir"`。当终端提示卡已投递，在飞书机器人私聊点一个选项。Raft 原讨论应出现一条应用签名的结果，终端给该条消息的 ID，飞书同卡回显首选项。此时可再点原卡或回放同一试点的回调，核 Raft 仍只有一条。
6. 监听窗口三分钟。超时前未收到动作时，可以用同一目录重开监听并点同一张卡。首次选择保存在原试点目录。读原讨论失败时，恢复后运行 `run` 会继续发送已保存的选择。已经发起发送而结果不明时会自动查询一次，重开仍按原编号查回执。若提示飞书卡面更新未确认，运行 `node src/cloud/thread-pilot-cli.js reconcile "$pilot_dir"`，只查回件和修飞书卡面。

## 状态与验收

| 操作 | 预期与证据 |
| --- | --- |
| 有效身份从私聊选 A | Raft 结果只进配置的原讨论，带 A 和同一试点编号。收到实际消息 ID 后才显示已回件。 |
| 换用户、换聊天、换卡、换选项索引 | 不发生 Raft 写入。配置切换使用新的试点目录，旧回调按旧绑定拒绝。 |
| 重复点击、并发事件或进程重开 | 第一项保留。SQLite 先保存首选项，读原讨论成功后在提交正文前标记尝试发送。相同编号至多提交一条消息。仅当 Raft 明确暂存并允许续送时，自动续送一次同编号的原回件。 |
| 前置读取 Raft 原讨论失败 | 显示尚未发送。恢复后用同一目录运行 `run`，保留首选项和原编号。 |
| Raft 明确暂存回件且返回可续送 | 用同编号续送一次；只认 Raft 实际消息 ID。 |
| Raft 发送响应丢失或暂时拒绝 | 使用相同目标及编号查回执；未知保持待确认。人工先核原讨论，确认没有结果且决定复测后再新开目录。 |
| Lark 接受投递但响应丢失 | 同一目录和投递编号仅在 Lark 去重期内重试。超时或收到不同私聊的回执时，先核原私聊。 |
| 卡面更新失败 | Raft 消息回执已经持久化，补卡面使用同一消息 ID。 |
| 取消试点 | 退出前台程序。未落地的卡在首次投递尝试 24 小时后不能首次作答，旧回件可查。 |

程序验证使用合成事件和模拟平台。真实验收需同时核飞书私聊回显与 Raft 原讨论消息。
