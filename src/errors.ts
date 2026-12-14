export type ErrorCode =
  | 'INVALID_CONFIG' | 'INVALID_ARGUMENT' | 'ACCESS_DENIED' | 'NOT_FOUND'
  | 'CONFLICT' | 'LIMIT_EXCEEDED' | 'NOT_SUPPORTED' | 'PROCESS_ERROR'
  | 'CANCELLED' | 'IO_ERROR' | 'INTERNAL_ERROR';

export class RemoteError extends Error {
  constructor(public readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'RemoteError';
  }
}

export class SyncError extends RemoteError {
  constructor(code: ErrorCode, message: string, public readonly progress: {
    readonly completed_paths: readonly string[];
    readonly completed_paths_truncated?: true;
    readonly files_changed?: number;
    readonly uncertain_path?: string;
    readonly baseline_saved: boolean;
  }) { super(code, message); }
}

export function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code) : undefined;
}

export function publicError(error: unknown): { code: ErrorCode; message: string; progress?: SyncError['progress'] } {
  if (error instanceof SyncError) return { code: error.code, message: error.message, progress: error.progress };
  if (error instanceof RemoteError) return { code: error.code, message: error.message };
  // util.parseArgs names only the offending option or argument, which the operator typed.
  if (error instanceof Error && errorCode(error)?.startsWith('ERR_PARSE_ARGS_')) {
    return { code: 'INVALID_ARGUMENT', message: `${error.message} Run remote-mcp --help for usage.` };
  }
  switch (errorCode(error)) {
    case 'ENOENT': return { code: 'NOT_FOUND', message: 'The requested file or directory does not exist.' };
    case 'EACCES':
    case 'EPERM': return { code: 'ACCESS_DENIED', message: 'The operating system denied this operation.' };
    case 'EEXIST': return { code: 'CONFLICT', message: 'The destination already exists.' };
    case 'EISDIR':
    case 'ENOTDIR': return { code: 'INVALID_ARGUMENT', message: 'The path has the wrong file type for this operation.' };
    case 'ENOSPC': return { code: 'IO_ERROR', message: 'The filesystem has insufficient free space.' };
    default: return { code: 'INTERNAL_ERROR', message: 'The operation failed. No internal details are exposed.' };
  }
}

/** Error class and system code only, for operator logs: messages and stacks may echo provider responses or secrets. */
export function diagnostic(error: unknown): string {
  const code = errorCode(error);
  const name = error instanceof Error ? error.name : typeof error;
  return code === undefined ? name : `${name} ${code}`;
}

/** AbortSignal.timeout() aborts with a TimeoutError reason; a missed deadline is a timeout, not a cancellation. */
export function abortError(signal: AbortSignal | undefined, cancelled: string): RemoteError {
  return (signal?.reason as { name?: unknown } | undefined)?.name === 'TimeoutError'
    ? new RemoteError('IO_ERROR', 'The operation exceeded remoteTimeoutMs, which bounds each complete remote status, preview or apply. Raise it for large projects, then retry.')
    : new RemoteError('CANCELLED', cancelled);
}

export function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal, 'The operation was cancelled.');
}
