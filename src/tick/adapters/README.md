# Tick Adapters (official)

Adapters translate concrete platform event streams into Moventum `HostEvent` envelopes for the `TickSubscriber` to consume. **Adapters are a Moventum capability and live in this repository** — host products either use an adapter or implement their own against the contract; the engine and mapper never change.

| Adapter | Status | Notes |
|--------|------|------|
| `dewpoint/` | **official** | dewpoint `/v1/chat` SSE protocol: `id: <seq>` + `data: <JSON>` frames → HostEvent; reconnects carry Last-Event-ID + `{ resumeRunId, lastEventId }` (dewpoint natively supports `seq` resumption); 4xx fail-closed stop, network/5xx reconnect with exponential backoff; `[DONE]` ends the loop cleanly |
| (your platform) | contributions welcome | Any event stream: agent platforms, CI, script runtimes |

## Implementation contract

```ts
import { TickSubscriber } from "../subscriber.ts";

// An adapter only needs to implement HostEventSource: subscribe + translate each frame into a HostEvent
const source = {
  subscribe(handler) {
    // 1. Connect to the event stream (SSE/WebSocket/file polling all work)
    // 2. Each frame → { type, seq?, callId?, ok?, ... } → handler(frame)
    // 3. On reconnect carry Last-Event-ID = subscriber.getLastSeq()
    return () => { /* unsubscribe */ };
  },
};

const sub = new TickSubscriber(source, mySink);
sub.start();
```

The mapping rules (`../map.ts`) ship with a built-in dewpoint event dictionary (10 core events + 16 silent); other platforms can inject a custom mapper when constructing `TickSubscriber`.
