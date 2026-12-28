# V3 · Codex App Server 离线协议实验

2026-12-28 在 Linux x86_64 上使用已安装的 `codex-cli 0.180.0`。实测可通过 stdio 在同一个
进程内向活动轮次追加消息、定向中断，并在进程退出后从相同的 CLI Home 恢复历史。
模型始终离线，只验证了控制消息和本地记录。本文是协议实验记录，未接入 Teskra。

## 实测与设计影响

1. **受理与完成分开记录。** `initialize` 返回临时 `codexHome`，客户端发送
   `initialized` 通知。`thread/start` 得到空闲线程，`turn/start` 返回
   `inProgress`。随后收到 `turn/started` 和 `error`，后者带 `willRetry=true`。
   此时轮次仍接受追加指令。遇到可重试通知时，Teskra 不应立即结算 Run 或重复启动。
2. **追加与中断都需要核对当前轮次。** 空闲时调用 `turn/steer`、`turn/interrupt`
   均收到 `-32600`。活动时分别传入错误的 `expectedTurnId`、`turnId`，也收到
   `-32600`，提示预期 ID 与实际 ID 不符，原轮次仍可操作。客户端应刷新状态，
   不要将旧指令自动改投最新一轮。
3. **同一轮次可以有多条用户消息。** 使用不同 RPC 请求 ID，连续两次提交相同
   `clientUserMessageId`、相同内容的 `turn/steer`，两次都返回原 `turnId`。
   重启后明细中只看到一次追加消息。此观察限于同一进程、同一活动轮次和本次版本，
   不能推导出跨重启或模型端恰好执行一次的保证。
4. **中断和恢复需要分别确认。** 正确 ID 的 `turn/interrupt` 返回空对象。
   随后的 `turn/completed` 携带 `status=interrupted`。因此只看到事件名称不能判定成功。
   关闭 stdin 并等待进程退出，重启后使用 A 的 `CODEX_HOME` 调用 `thread/resume`
   能读回同一轮及其中断状态。换用全新的 B 环境、保持工作目录相同，仅凭原
   `threadId` 恢复得到 `-32600` 和 `no rollout found`。这只验证了默认查找范围，
   没有验证操作系统级隔离。
5. **历史需要分页读明细。** 另一次探测使用 `thread/read(includeTurns=true)` 和
   未指定 `excludeTurns` 的 `thread/resume`，均收到 `deprecationNotice`。
   下方复验用 `excludeTurns=true`，先从 `thread/turns/list` 取轮次，再用
   `thread/items/list` 取消息。本次摘要仅含首条用户消息，明细包含追加消息。
   生产客户端还需跟随 `nextCursor` 翻页。

## 复验

条件为 Linux、系统 Python 3.8+、GNU `timeout` 与 PATH 中的 Codex 0.180.0。
仅在已隔离外网且禁止创建网络套接字的沙箱中执行。脚本若能创建 IPv4 套接字会提前退出。
每次在 `/tmp` 创建空工作目录和两套临时环境，分别设置 `HOME`、`CODEX_HOME`、`TMPDIR`，
仅使用回环地址上不可达的离线提供方。脚本不继承账号、密钥、代理或项目配置。
首行输出临时根目录，保留各环境的 `stderr.log` 和本次生成的测试数据供核对。

以下命令可以整体复制。末行 `PASS` 表示断言全部通过。在本次环境中连续三次复验通过。

```bash
bin=$(command -v codex) && cd /tmp &&
env -i PATH=/usr/bin:/bin timeout 45 /usr/bin/python3 -I - "$bin" <<'PY'
import itertools, json, os, socket, subprocess, sys, tempfile
from contextlib import contextmanager
from pathlib import Path

try:
    socket.socket().close()
except PermissionError:
    pass
else:
    sys.exit("只允许在禁止创建网络套接字的沙箱中运行")

os.umask(0o077)
base = Path(tempfile.mkdtemp(prefix="teskra-probe-", dir="/tmp"))
cwd = base / "empty"
cwd.mkdir()
print(base)
config = """
model_provider = "offline"
model = "offline-model"
sandbox_mode = "read-only"
approval_policy = "never"
cli_auth_credentials_store = "file"
check_for_update_on_startup = false
[features]
plugins = false
apps = false
remote_plugin = false
hooks = false
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.offline]
name = "offline"
wire_api = "responses"
base_url = "http://127.0.0.1:1/v1"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
"""

@contextmanager
def start(label):
    root = base / label
    for name in ("home", "state", "tmp"):
        (root / name).mkdir(parents=True, exist_ok=True)
    (root / "state/config.toml").write_text(config)
    env = dict(PATH="/usr/bin:/bin", HOME=str(root / "home"),
               CODEX_HOME=str(root / "state"), TMPDIR=str(root / "tmp"))
    with (root / "stderr.log").open("ab") as log, subprocess.Popen(
        [sys.argv[1], "app-server", "--listen", "stdio://"], env=env, cwd=cwd,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True
    ) as p:
        ids, events = itertools.count(1), []
        def send(obj):
            print(json.dumps(obj), file=p.stdin, flush=True)
        def read():
            msg = json.loads(p.stdout.readline())
            if "method" in msg:
                events.append(msg)
            return msg
        def wait(method):
            while not any(m["method"] == method for m in events):
                read()
            return next(m["params"] for m in events if m["method"] == method)
        def rpc(method, reject=False, **params):
            i = next(ids)
            send(dict(id=i, method=method, params=params))
            while (msg := read()).get("id") != i:
                pass
            if reject:
                assert msg["error"]["code"] == -32600, msg
                print(method, msg["error"])
                return
            assert "result" in msg, msg
            return msg["result"]
        try:
            info = rpc("initialize", clientInfo=dict(name="teskra_probe", version="0.1.0"))
            assert info["codexHome"] == env["CODEX_HOME"]
            print(label, info["userAgent"])
            send(dict(method="initialized"))
            yield rpc, wait
        finally:
            p.stdin.close()
            p.wait(timeout=5)

with start("A") as (rpc, wait):
    thread = rpc("thread/start", cwd=str(cwd), sandbox="read-only", approvalPolicy="never")["thread"]
    tid = thread["id"]
    assert thread["modelProvider"] == "offline" and thread["status"]["type"] == "idle"
    wrong = "00000000-0000-0000-0000-000000000000"
    note = [dict(type="text", text="note")]
    def stale():
        rpc("turn/steer", reject=True, threadId=tid, expectedTurnId=wrong, input=note)
        rpc("turn/interrupt", reject=True, threadId=tid, turnId=wrong)
    stale()
    turn = rpc("turn/start", threadId=tid, input=[dict(type="text", text="No tools.")])["turn"]
    t = turn["id"]
    assert turn["status"] == "inProgress" and wait("turn/started")["turn"]["id"] == t
    assert wait("error")["willRetry"] is True
    stale()
    for _ in range(2):
        assert rpc("turn/steer", threadId=tid, expectedTurnId=t,
                   clientUserMessageId="probe-id-2", input=note)["turnId"] == t
    rpc("turn/interrupt", threadId=tid, turnId=t)
    end = wait("turn/completed")["turn"]
    assert end["id"] == t and end["status"] == "interrupted"
    print("turn/completed", end["status"])

with start("A") as (rpc, wait):
    assert rpc("thread/resume", threadId=tid, excludeTurns=True)["thread"]["id"] == tid
    turns = rpc("thread/turns/list", threadId=tid)["data"]
    assert turns[0]["id"] == t and turns[0]["status"] == "interrupted"
    page = rpc("thread/items/list", threadId=tid, turnId=t)
    items = [row["item"] for row in page["data"] if row["item"]["type"] == "userMessage"]
    assert page["nextCursor"] is None
    print("userMessage clientId", [item.get("clientId") for item in items])
    assert [item["content"][0]["text"] for item in items] == ["No tools.", "note"]
    assert items[-1]["clientId"] == "probe-id-2"

with start("B") as (rpc, wait):
    rpc("thread/resume", reject=True, threadId=tid, excludeTurns=True)
print("PASS")
PY
```

## 未验证项

- 沙箱创建套接字返回 `EPERM`，本地 HTTP 模拟服务也无法启动。没有模型成功回复、
  增量文本、工具调用、真实登录、限额或审批回调的实测证据。初探时 Codex 的默认插件同步
  被沙箱阻断，复验脚本已关闭插件、应用与钩子。
- 进程报告 Linux bubblewrap 无法创建所需的用户命名空间。实验不执行工具命令，
  不证明工具执行沙箱可用。未扩大权限。
- 验证的是主动中断、正常退出、重启及读取记录。未验证活动轮次在宿主崩溃后继续运行、
  浏览器掉线重连、多个客户端竞争、不同真实账号的隔离、Windows 或 WSL2。
