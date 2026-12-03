// Reads a `text/event-stream` body by hand: a relayed stream is bytes over the sealed session,
// not something `EventSource` can open.
export interface ServerEvent {
  event: string;
  data: string;
}

/** The events in `body`, as they complete. Comment lines (the keep-alive) are dropped. */
export async function* events(body: AsyncIterable<Uint8Array>): AsyncGenerator<ServerEvent> {
  // Streaming: a character can arrive split across two chunks.
  const decoder = new TextDecoder();
  let pending = "";
  let event = "message";
  let data: string[] = [];
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = "message";
        data = [];
      } else if (line.startsWith("event:")) event = line.slice("event:".length).trim();
      else if (line.startsWith("data:")) data.push(line.slice("data:".length).replace(/^ /, ""));
    }
  }
}
