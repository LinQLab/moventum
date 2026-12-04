# Tick Adapters（官方适配器）

适配器把具体平台的事件流翻译成 Moventum 的 `HostEvent` 信封，交给 `TickSubscriber` 消费。**适配器是 Moventum 的能力，属于本仓库**——宿主产品引用适配器或照此自行实现，引擎与映射器零改动。

| 适配器 | 状态 | 说明 |
|--------|------|------|
| `dewpoint/` | 待实现（下一步） | dewpoint `/v1/chat` SSE 协议（MistCode 后端）：SSE 帧 → HostEvent，重连带 Last-Event-ID（dewpoint 原生支持 `seq` 续传） |
| （你的平台） | 欢迎贡献 | 任意事件流：agent 平台、CI、脚本运行时 |

## 实现契约

```ts
import { TickSubscriber } from "../subscriber.ts";

// 适配器只需实现 HostEventSource：订阅 + 把每帧翻译成 HostEvent
const source = {
  subscribe(handler) {
    // 1. 连接事件流（SSE/WebSocket/文件轮询均可）
    // 2. 每帧 → { type, seq?, callId?, ok?, ... } → handler(frame)
    // 3. 重连时带 Last-Event-ID = subscriber.getLastSeq()
    return () => { /* 取消订阅 */ };
  },
};

const sub = new TickSubscriber(source, mySink);
sub.start();
```

映射规则（`../map.ts`）内置 dewpoint 事件词典（10 核心事件 + 16 静默）；其他平台可在构造 `TickSubscriber` 时注入自定义 mapper。
