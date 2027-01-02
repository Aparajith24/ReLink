#!/usr/bin/env node
import {
  loadWebhookServiceConfigFromEnv,
  startWebhookServer,
  WebhookServiceError,
} from "./core/webhook-service.js";

async function main(): Promise<void> {
  const options = loadWebhookServiceConfigFromEnv(process.env);
  const started = await startWebhookServer(options);
  const executor = options.executor ?? "docker";
  const network = options.network ?? "registry";
  console.log(`[relink-webhook] listening on ${started.url}`);
  console.log(
    `[relink-webhook] executor=${executor} network=${network} verifyAllPullRequests=${
      options.verifyAllPullRequests === true
    } verifyDrafts=${options.verifyDrafts === true} maxConcurrency=${options.maxConcurrency ?? 1}`
  );
  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`[relink-webhook] received ${signal}; shutting down`);
    try {
      await started.close();
      process.exit(0);
    } catch (err) {
      console.error(
        `[relink-webhook] shutdown failed: ${err instanceof Error ? err.message : String(err)}`
      );
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

main().catch((err) => {
  if (err instanceof WebhookServiceError) {
    console.error(`ReLink webhook error: ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  }
  process.exit(1);
});
