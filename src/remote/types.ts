/** Provider configuration contains references to credentials, never secrets. */
export interface FTPDefinition {
  readonly type: 'ftp';
  readonly host: string;
  readonly port?: number;
  readonly root: string;
  readonly secure?: boolean | 'implicit';
  readonly allowInsecure?: boolean;
  readonly credential: string;
}

export interface SFTPDefinition {
  readonly type: 'sftp';
  readonly host: string;
  readonly port?: number;
  readonly root: string;
  readonly hostKeySha256: string;
  readonly credential: string;
}

export interface S3Definition {
  readonly type: 's3';
  readonly bucket: string;
  readonly prefix?: string;
  readonly region: string;
  readonly endpoint?: string;
  readonly forcePathStyle?: boolean;
  readonly allowInsecure?: boolean;
  readonly credential: string;
}

export interface GithubDefinition {
  readonly type: 'github';
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly prefix?: string;
  readonly apiUrl?: string;
  readonly allowInsecure?: boolean;
  readonly credential: string;
}

export type RemoteDefinition = FTPDefinition | SFTPDefinition | S3Definition | GithubDefinition;

export interface FTPCredential {
  readonly type: 'ftp';
  readonly username: string;
  readonly password: string;
}

export interface SFTPCredential {
  readonly type: 'sftp';
  readonly username: string;
  readonly password?: string;
  /** PEM/OpenSSH private key contents. Keys are never loaded from arbitrary MCP paths. */
  readonly privateKey?: string;
  readonly passphrase?: string;
}

export interface S3Credential {
  readonly type: 's3';
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface GithubCredential {
  readonly type: 'github';
  readonly token: string;
}

export type Credential = FTPCredential | SFTPCredential | S3Credential | GithubCredential;

export interface ProjectDefinition {
  readonly localPath: string;
  readonly remote: string;
  readonly allowPull?: boolean;
  readonly allowPush?: boolean;
  readonly exclude?: readonly string[];
}

export interface RemoteLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly timeoutMs: number;
}

export interface RemoteEntry {
  readonly path: string;
  readonly size: number;
  readonly revision?: string;
}

export interface RemoteListing {
  readonly files: RemoteEntry[];
  /** Relative directory paths for providers that expose a directory tree. */
  readonly directories?: readonly string[];
  /** Repository-wide revision when the provider supports one. */
  readonly revision?: string;
}

export interface RemoteRead {
  readonly data: Buffer;
  readonly revision: string;
}

export interface RemoteWrite {
  readonly path: string;
  readonly data: Buffer;
  /** null means create only. Otherwise the current revision must match. */
  readonly expectedRevision: string | null;
}

export interface CommitOptions {
  readonly expectedRevision?: string;
  readonly message?: string;
  readonly signal?: AbortSignal;
}

export interface CommitResult {
  readonly writtenPaths: string[];
  readonly revision?: string;
}

/** A minimal filesystem boundary; all paths are safe POSIX paths relative to a configured root. */
export interface RemoteFileSystem {
  readonly kind: RemoteDefinition['type'];
  readonly capabilities: {
    readonly conditionalWrites: boolean;
    readonly atomicBatch: boolean;
  };
  list(signal?: AbortSignal): Promise<RemoteListing>;
  read(path: string, signal?: AbortSignal): Promise<RemoteRead>;
  commit(changes: readonly RemoteWrite[], options: CommitOptions): Promise<CommitResult>;
  close(): Promise<void>;
}

/** Providers attach progress to errors; completed remote writes cannot always be rolled back. */
export interface PartialCommitError extends Error {
  readonly writtenPaths: readonly string[];
  readonly uncertainPath?: string;
}
