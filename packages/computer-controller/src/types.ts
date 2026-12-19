export const GROUP = 'mausbot.io';
export const VERSION = 'v1alpha1';
export const API_VERSION = `${GROUP}/${VERSION}`;

export const COMPUTER_CLASS_KIND = 'ComputerClass';
export const COMPUTER_KIND = 'Computer';
export const PROJECT_KIND = 'Project';

export const FINALIZER = 'mausbot.io/computer-cleanup';
export const PROJECT_FINALIZER = 'mausbot.io/project-storage';

export const PART_OF_LABEL = 'app.kubernetes.io/part-of';
export const PART_OF_VALUE = 'openmausbot';
export const COMPUTER_UID_LABEL = 'mausbot.io/computer-uid';
export const PROJECT_UID_LABEL = 'mausbot.io/project-uid';
export const POD_SPEC_DIGEST_ANNOTATION = 'mausbot.io/pod-spec-digest';
export const AUTHENTICATED_ACTIVITY_ANNOTATION = 'mausbot.io/authenticated-activity-at';

export const COMMON_GIT_MOUNT_PATH = '/home/cua/.mausbot/git';
export const PROJECT_WORKSPACE_ROOT = '/var/lib/openmausbot/project';
export const WORKTREE_MOUNT_PATH = '/home/cua/workspace';
export const IDLE_TIMEOUT_MS = 60 * 60 * 1000;

export type DesiredState = 'Running' | 'Stopped' | 'Deleted';
export type Phase = 'Pending' | 'Ready' | 'Stopped' | 'Failed' | 'Terminating';
export type ProjectPhase = 'Pending' | 'Ready' | 'Failed' | 'Terminating';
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
  runtimeClassName?: string;
  persistence?: {
    mode?: PersistenceMode;
    size: string;
    storageClassName?: string;
    reclaimPolicy?: ReclaimPolicy;
    s3?: S3PersistenceSpec;
  };
}

export interface ComputerClass {
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
  spec?: ComputerClassSpec;
}

export interface ComputerIdentity {
  projectRef: string;
  user: string;
  task: string;
  worktree: string;
  subPath: string;
  commonGitSubPath: string;
}

export interface ComputerSpec {
  classRef: string;
  owner?: {
    kind: 'bot' | 'user';
    id: string;
  };
  projectRef?: string;
  user?: string;
  task?: string;
  worktree?: string;
  subPath?: string;
  commonGitSubPath?: string;
  idleTimeoutMinutes?: 60;
  desiredState: DesiredState;
  persistence?: {
    claimName: string;
    reclaimPolicy?: 'Retain' | 'Delete';
  };
  /** SHA-256 of the high-entropy bearer token, exactly 64 lowercase hex chars. */
  gatewayTokenHash: string;
}

export interface ComputerCondition {
  type: 'Ready';
  status: 'true' | 'false' | 'Unknown';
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
  lastActivityAt?: string;
  identity?: ComputerIdentity;
  conditions: ComputerCondition[];
}

export interface ObjectMeta {
  name?: string;
  namespace?: string;
  uid?: string;
  generation?: number;
  finalizers?: string[];
  deletionTimestamp?: Date;
  creationTimestamp?: Date;
  resourceVersion?: string;
  [key: string]: unknown;
}

export interface Computer {
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
  spec?: ComputerSpec;
  status?: ComputerStatus;
}

export interface ProjectSpec {
  entraGroupId: string;
  storage: {
    size: string;
    storageClassName: string;
  };
  persistence: {
    reclaimPolicy: 'Retain';
  };
}

export interface ProjectCondition {
  type: 'StorageReady';
  status: 'true' | 'false' | 'Unknown';
  observedGeneration?: number;
  lastTransitionTime: string;
  reason: string;
  message: string;
}

export interface ProjectStatus {
  phase: ProjectPhase;
  claimName?: string;
  observedGeneration?: number;
  conditions: ProjectCondition[];
}

export interface Project {
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
  spec?: ProjectSpec;
  status?: ProjectStatus;
}
