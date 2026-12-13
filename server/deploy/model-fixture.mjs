import { createServer } from "node:http";

// Hold the first answer open so replacing the Agent interrupts a real stream.
let calls = 0;
createServer((request, response) => {
  request.resume();
  calls += 1;
  console.log("generation started");
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write('data: {"choices":[{"index":0,"delta":{"content":"part"}}]}\n\n');
  if (calls === 1) {
    response.on("close", () => console.log("generation interrupted"));
    return;
  }
  response.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
  response.end("data: [DONE]\n\n");
}).listen(8080);
