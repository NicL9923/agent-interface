import { rawDataText } from "../../src/server/raw-data-text.js";
import { onTestFinished } from "vitest";
import { once } from "node:events";
import { WebSocketServer } from "ws";

/** Exercise the production WebSocket handshake without sending a key or a reply off machine. */
export async function speechServer(events: unknown[]) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const requests: { url: string | undefined; auth: string | undefined; body: unknown }[] = [];
  server.on("connection", (socket, req) =>
    socket.on("message", (message) => {
      requests.push({
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(rawDataText(message)) as unknown,
      });
      for (const event of events) socket.send(JSON.stringify(event));
    }),
  );
  onTestFinished(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}
export const speechDelta = (text: string) => ({
  type: "response.output_audio.delta",
  delta: Buffer.from(text).toString("base64"),
});
export const speechComplete = { type: "response.done", response: { status: "completed" } };
