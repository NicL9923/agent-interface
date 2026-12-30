import "node:process";
import { loadEnvFile } from "node:process";
import { existsSync } from "node:fs";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { makeManagedScope } from "./effect-support.js";
import { fileSigner } from "./file-signer.js";
import { createHeadnetVaultClient } from "./headnet-vault.js";
import { composeServerRuntime } from "./native-harness.js";
import { Store, schemaVersion } from "./store.js";
import { installProcessShutdown } from "./shutdown.js";
if (existsSync(".env")) loadEnvFile(".env");
const config = loadConfig();
const headnetVault = config.headnetVault
  ? createHeadnetVaultClient(config.headnetVault)
  : undefined;
const store = new Store(config.database, headnetVault ? { headnetVault } : {});
const files = fileSigner(store.files.fileKeys());
const references = store.files.upgradeFileReferences(files);
const server = await composeServerRuntime({ config, store, files });
// pino writes JSON lines to stdout; systemd keeps them in journald.
const { app, directRoutes, macs } = await createApp(
  { ...config, logLevel: config.logLevel ?? "info" },
  server.runtime,
  {
    store,
    probeHarnesses: server.probeHarnesses,
    providerAccounts: server.providerAccounts,
    google: server.google,
    closeServices: () => server.close(),
  },
);
server.attachMacs(macs);
server.attachLog?.(app.log);
if (server.sweptQueueItems)
  app.log.warn(
    { sweptQueueItems: server.sweptQueueItems },
    "Interrupted queued messages left running before the restart",
  );
if (references.upgraded)
  app.log.info(references, "Re-signed stored file identifiers with the app's file key");
if (references.unreadable)
  app.log.warn(references, "Left stored file identifiers that could not be verified");
await app.listen({ host: config.host, port: config.port });
await directRoutes?.start();
app.log.info({ origin: config.origin, schemaVersion, node: process.version }, "WildBots started");
const shutdownScope = makeManagedScope();
shutdownScope.addFinalizer(() => app.close());
installProcessShutdown({ scope: shutdownScope, log: app.log });
