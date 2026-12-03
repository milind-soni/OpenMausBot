export const GROUP = 'mausbot.io';
export const VERSION = 'v1alpha1';
export const API_VERSION = `${GROUP}/${VERSION}`;

export const COMPUTER_CLASS_KIND = 'ComputerClass';
export const COMPUTER_KIND = 'Computer';

export const FINALIZER = 'mausbot.io/computer-cleanup';

export const PART_OF_LABEL = 'app.kubernetes.io/part-of';
export const PART_OF_VALUE = 'openmausbot';
export const COMPUTER_UID_LABEL = 'mausbot.io/computer-uid';

export type DesiredState = 'Running' | 'Stopped' | 'Deleted';
export type Phase = 'Pending' | 'Ready' | 'Stopped' | 'Failed' | 'Terminating';

export type ReclaimPolicy = 'Retain' | 'Delete';

export type PersistenceMode = 'PVC' | 'S3';

export interface S3PersistenceSpec {
  bucket: string;
  prefix: string;
  region: string;
  serviceAccountName: string;
  syncIntervalSeconds?: number;
  snapshotRetention?: number;
  maxArchiveBytes?: number;
}

export interface ComputerClassSpec {
  image: string;
  resources?: {
    requests?: Record<string, string>;
    limits?: Record<string, string>;
  };
  persistence: {
    mode?: PersistenceMode;
    size: string;
    storageClassName?: string;
    reclaimPolicy?: ReclaimPolicy;
    s3?: S3PersistenceSpec;
  };
  runtimeClassName?: string;
}

export interface ComputerClass {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    generation?: number;
    [key: string]: unknown;
  };
  spec?: ComputerClassSpec;
}

export interface ComputerSpec {
  classRef: string;
  owner: {
    kind: 'bot';
    id: string;
  };
  desiredState: DesiredState;
  persistence: {
    claimName: string;
  };
  /** SHA-256 of the high-entropy bearer token, exactly 64 lowercase hex chars. */
  gatewayTokenHash: string;
}

export interface ComputerCondition {
  type: 'Ready';
  status: 'True' | 'False' | 'Unknown';
  observedGeneration?: number;
  lastTransitionTime: string;
  reason: string;
  message: string;
}

export interface ComputerStatus {
  phase: Phase;
  observedGeneration?: number;
  podName?: string;
  endpoint?: string;
  conditions: ComputerCondition[];
}

export interface Computer {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    generation?: number;
    finalizers?: string[];
    deletionTimestamp?: Date;
    creationTimestamp?: Date;
    resourceVersion?: string;
  };
  spec?: ComputerSpec;
  status?: ComputerStatus;
}