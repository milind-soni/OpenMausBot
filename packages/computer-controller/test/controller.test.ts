import { expect, it, vi } from 'vitest';
import { readPodOrAbsent } from '../src/controller.js';

it('reads the S3 computer UID written by the pod client', async () => {
  const core = {
    readNamespacedPod: vi.fn(async () => ({
      metadata: { uid: 'computer-uid-1' },
      status: {},
      spec: {
        containers: [{
          env: [
            { name: 'OMB_WORKSPACE_S3_COMPUTER_UID', value: 'computer-uid-1' },
            { name: 'OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS', value: '300' },
            { name: 'OMB_WORKSPACE_S3_SNAPSHOT_RETENTION', value: '3' },
            { name: 'OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES', value: '1073741824' },
          ],
        }],
        volumes: [{ name: 'workspace', emptyDir: {} }],
      },
    })),
  };

  const pod = await readPodOrAbsent(core as never, 'computer-1', 'fixture');
  expect(pod).toMatchObject({
    exists: true,
    persistenceMode: 'S3',
    s3EnvComputerUid: 'computer-uid-1',
    s3EnvSyncIntervalSeconds: 300,
    s3EnvSnapshotRetention: 3,
    s3EnvMaxArchiveBytes: 1073741824,
  });
});
