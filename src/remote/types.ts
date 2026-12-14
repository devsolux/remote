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
  /**
   * credential (default): a password or private key from the OS-protected vault.
   * agent: keys held by a running SSH agent. privateKeyPath: an unencrypted private key file managed with OpenSSH.
   */
  readonly auth?: 'credential' | 'agent' | 'privateKeyPath';
  /** Required for credential authentication; forbidden otherwise. */
  readonly credential?: string;
  /** Required for agent and privateKeyPath authentication. */
  readonly username?: string;
  /** Unix socket, Windows named pipe or "pageant"; defaults to SSH_AUTH_SOCK, or the Windows OpenSSH agent pipe. */
  readonly agentSocket?: string;
  /** Absolute, or relative to the user's home with ~/ (and ~\ on Windows). */
  readonly privateKeyPath?: string;
}

export interface S3Definition {
  readonly type: 's3';
  readonly bucket: string;
  readonly prefix?: string;
  readonly region: string;
  readonly endpoint?: string;
  readonly forcePathStyle?: boolean;
  readonly allowInsecure?: boolean;
  /** Exactly one of credential (OS-protected vault) or awsProfile (the operator's AWS shared configuration). */
  readonly credential?: string;
  readonly awsProfile?: string;
}

interface GithubCommonDefinition {
  readonly type: 'github';
  readonly owner: string;
  readonly repo: string;
  readonly apiUrl?: string;
  readonly allowInsecure?: boolean;
  /** auto (default) uses GitHub CLI when installed and the HTTP API only when gh is absent. */
  readonly transport?: 'auto' | 'cli' | 'api';
  /** Optional with GitHub CLI (gh's own login is used otherwise); required for the HTTP API. */
  readonly credential?: string;
}

/** Branch deployer (the default): one non-force commit per sync to an existing branch, optionally under a prefix. */
export interface GithubBranchDefinition extends GithubCommonDefinition {
  readonly deploy?: 'branch';
  readonly branch: string;
  readonly prefix?: string;
}

/**
 * Release deployer: files are the assets of the one release identified by tag. Remote MCP creates that release only
 * when createRelease is set, and then as a draft unless draft is false; it never deletes releases or moves tags.
 */
export interface GithubReleaseDefinition extends GithubCommonDefinition {
  readonly deploy: 'release';
  readonly tag: string;
  readonly createRelease?: boolean;
  /** Only when creating: the branch or commit SHA a new tag points at (GitHub's default branch otherwise). */
  readonly target?: string;
  /** Only when creating: the release title (the tag otherwise). */
  readonly releaseName?: string;
  /** Only when creating: draft (default true) and prerelease (default false). */
  readonly draft?: boolean;
  readonly prerelease?: boolean;
}

export type GithubDefinition = GithubBranchDefinition | GithubReleaseDefinition;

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
  /** ISO 8601 expiry of temporary credentials; expired credentials are refused before contacting S3. */
  readonly expiration?: string;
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
  /**
   * Nonsecret description of the transport and authenticated identity (keyed digests, never secrets). A sync plan
   * records it at preview time and an apply refuses to run when it changed. Never returned through MCP.
   */
  readonly identity: string;
  readonly capabilities: {
    readonly conditionalWrites: boolean;
    readonly atomicBatch: boolean;
  };
  list(signal?: AbortSignal): Promise<RemoteListing>;
  /** Refuses, at preview time, a path this remote cannot store (for example a nested path as a release asset). */
  assertWritable?(path: string): void;
  read(path: string, signal?: AbortSignal): Promise<RemoteRead>;
  commit(changes: readonly RemoteWrite[], options: CommitOptions): Promise<CommitResult>;
  close(): Promise<void>;
}

/** Providers attach progress to errors; completed remote writes cannot always be rolled back. */
export interface PartialCommitError extends Error {
  readonly writtenPaths: readonly string[];
  readonly uncertainPath?: string;
}

/** Process-local policy for locating GitHub CLI; see remote/github-cli.ts. */
export interface GithubCliSettings {
  readonly configuredPath?: string;
  readonly untrustedDirectories: readonly string[];
}

/** What a connector needs besides the definition. Credentials are resolved late, per connection, and never cached. */
export interface ConnectContext {
  readonly limits: RemoteLimits;
  readonly credential: <T extends Credential['type']>(name: string, type: T) => Promise<Extract<Credential, { type: T }>>;
  readonly githubCli: GithubCliSettings;
  readonly signal?: AbortSignal;
}
