import * as k8s from '@kubernetes/client-node';
import { Controller } from './controller.js';
import { LiveK8sClient } from './k8s-client.js';
import { ProjectController } from './project-controller.js';

function resolveNamespace(): string {
  const raw = process.env.POD_NAMESPACE;
  if (!raw || raw.trim().length === 0) {
    console.error('[computer-controller] POD_NAMESPACE is required but not set');
    process.exit(1);
  }
  return raw.trim();
}

const NAMESPACE = resolveNamespace();
const RESYNC_INTERVAL_MS = Number(process.env.RESYNC_INTERVAL_MS) || 60_000;

async function main(): Promise<void> {
  const kc = new k8s.KubeConfig();
  kc.loadFromCluster();

  const client = new LiveK8sClient(kc, NAMESPACE);
  const controller = new Controller(kc, client, {
    namespace: NAMESPACE,
    resyncIntervalMs: RESYNC_INTERVAL_MS,
  });
  const projectController = new ProjectController(kc, client, {
    namespace: NAMESPACE,
    resyncIntervalMs: RESYNC_INTERVAL_MS,
    onChange: () => controller.resyncAll(),
  });

  console.log(`[computer-controller] starting (namespace=${NAMESPACE}, resync=${RESYNC_INTERVAL_MS}ms)`);
  await projectController.start();
  await controller.start();
  console.log('[computer-controller] started');

  await new Promise<void>((resolve) => {
    const shutdown = async (): Promise<void> => {
      console.log('[computer-controller] shutting down...');
      await Promise.all([controller.stop(), projectController.stop()]);
      console.log('[computer-controller] stopped');
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}

main().catch((err) => {
  console.error('[computer-controller] fatal:', err);
  process.exit(1);
});