import {
  type Computer,
  type ComputerClass,
  type ComputerSpec,
  type ComputerStatus,
  API_VERSION,
  COMPUTER_KIND,
  COMPUTER_CLASS_KIND,
  FINALIZER,
} from '../src/types.js';
import type { LegacyObservedState as ObservedState } from '../src/legacy-reconciler.js';

export function makeClass(overrides?: Partial<ComputerClass>): ComputerClass {
  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_CLASS_KIND,
    metadata: {
      name: 'default-class',
      namespace: 'test-ns',
      uid: 'class-uid-1',
      generation: 1,
    },
    spec: {
      image: 'ghcr.io/openmausbot/desktop:latest',
      resources: {
        requests: { cpu: '2', memory: '4Gi' },
        limits: { cpu: '4', memory: '8Gi' },
      },
      persistence: {
        size: '50Gi',
        storageClassName: 'standard',
        reclaimPolicy: 'Retain',
      },
    },
    ...overrides,
  };
}

export function makeS3Class(overrides?: Partial<ComputerClass>): ComputerClass {
  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_CLASS_KIND,
    metadata: {
      name: 's3-class',
      namespace: 'test-ns',
      uid: 'class-s3-1',
      generation: 1,
    },
    spec: {
      image: 'ghcr.io/openmausbot/desktop:latest',
      resources: {
        requests: { cpu: '2', memory: '4Gi' },
        limits: { cpu: '4', memory: '8Gi' },
      },
      persistence: {
        mode: 'S3',
        size: '50Gi',
        storageClassName: 'standard',
        reclaimPolicy: 'Retain',
        s3: {
          bucket: 'test-bucket',
          prefix: 'test-prefix',
          region: 'us-east-1',
          serviceAccountName: 'test-sa',
          syncIntervalSeconds: 300,
          snapshotRetention: 3,
          maxArchiveBytes: 1073741824,
        },
      },
    },
    ...overrides,
  };
}

export function makeComputer(overrides?: Partial<Computer>): Computer {
  const spec: ComputerSpec = {
    classRef: 'default-class',
    owner: { kind: 'bot', id: 'bot-1' },
    desiredState: 'Running',
    persistence: { claimName: 'data-pvc' },
    gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  };

  return {
    apiVersion: API_VERSION,
    kind: COMPUTER_KIND,
    metadata: {
      name: 'test-computer',
      namespace: 'test-ns',
      uid: 'comp-uid-1',
      generation: 1,
    },
    spec,
    ...overrides,
  };
}

export function makeComputerWithFinalizer(overrides?: Partial<Computer>): Computer {
  return makeComputer({
    metadata: {
      ...makeComputer().metadata,
      finalizers: [FINALIZER],
    },
    ...overrides,
  });
}

export function makeDeletingComputer(overrides?: Partial<Computer>): Computer {
  return makeComputerWithFinalizer({
    metadata: {
      ...makeComputer().metadata,
      deletionTimestamp: new Date(),
      finalizers: [FINALIZER],
    },
    ...overrides,
  });
}

export function makeObservedState(overrides?: Partial<ObservedState>): ObservedState {
  return {
    computer: makeComputer(),
    computerClass: makeClass(),
    pod: { exists: false },
    service: { exists: false },
    pvc: { exists: false },
    ...overrides,
  };
}

export function lastStatus(actions: { kind: string; status?: ComputerStatus }[]): ComputerStatus | undefined {
  const patches = actions.filter((a) => a.kind === 'patch-status');
  return patches[patches.length - 1]?.status;
}