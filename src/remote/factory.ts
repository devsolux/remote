import { RemoteError } from '../errors.js';
import { connectFtp } from './ftp.js';
import { connectSftp } from './sftp.js';
import { connectS3 } from './s3.js';
import { connectGithub } from './github.js';
import type { ConnectContext, RemoteDefinition, RemoteFileSystem } from './types.js';

export type RemoteConnector = (definition: RemoteDefinition, context: ConnectContext) => Promise<RemoteFileSystem>;

/** Credentials are resolved here, immediately before a provider needs them, and only when its mode uses one. */
export const connectRemote: RemoteConnector = async (definition, context) => {
  switch (definition.type) {
    case 'ftp':
      return connectFtp(definition, await context.credential(definition.credential, 'ftp'), context.limits);
    case 'sftp': {
      const mode = definition.auth ?? 'credential';
      if (mode === 'credential' && definition.credential === undefined) throw new RemoteError('INVALID_CONFIG', 'SFTP credential authentication requires a credential reference.');
      return connectSftp(definition, mode === 'credential' ? await context.credential(definition.credential!, 'sftp') : undefined, context.limits);
    }
    case 's3':
      return connectS3(definition, definition.credential === undefined ? undefined : await context.credential(definition.credential, 's3'), context.limits);
    case 'github':
      return connectGithub(definition, definition.credential === undefined ? undefined : await context.credential(definition.credential, 'github'), context.limits, {
        cli: { untrustedDirectories: context.githubCli.untrustedDirectories, ...(context.githubCli.configuredPath === undefined ? {} : { configuredPath: context.githubCli.configuredPath }) },
        ...(context.signal ? { signal: context.signal } : {}),
      });
  }
  throw new RemoteError('INVALID_CONFIG', 'Remote type must be ftp, sftp, s3 or github.');
};
