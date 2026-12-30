import { once } from "node:events";
import { createServer } from "node:http";
import express4 from "express4";
import express5 from "express5";

const handlers = {
  storefront: (_req, res) => res.send("shop"),
  orders: (req, res) => res.send(req.params.id ?? "all orders"),
  downloads: (req, res) => res.send(req.params[0] ?? "missing key"),
};

export function rewrite(route) {
  return route.replace(/\/:([a-z]+)\?$/, "{/:$1}").replace(/\*$/, "*splat");
}

export async function probe(version, { service, paths }, route) {
  const app = version === 4 ? express4() : express5();
  app.get(route, handlers[service]);
  app.use((_req, res) => res.status(404).send("not found"));
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const responses = [];
    for (const path of paths) {
      const response = await fetch(origin + path, {
        signal: AbortSignal.timeout(5000),
        redirect: "manual",
      });
      responses.push(`${response.status} ${await response.text()}`);
    }
    return responses;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
