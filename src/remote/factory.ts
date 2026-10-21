import { RemoteError } from '../errors.js';
import { connectFtp } from './ftp.js';
import { connectSftp } from './sftp.js';
import { connectS3 } from './s3.js';
import { connectGithub } from './github.js';
import type { Credential, RemoteDefinition, RemoteFileSystem, RemoteLimits } from './types.js';

export type RemoteConnector = (definition: RemoteDefinition, credential: Credential, limits: RemoteLimits) => Promise<RemoteFileSystem>;

export const connectRemote: RemoteConnector = async (definition, credential, limits) => {
  switch (definition.type) {
    case 'ftp':
      if (credential.type === 'ftp') return connectFtp(definition, credential, limits);
      break;
    case 'sftp':
      if (credential.type === 'sftp') return connectSftp(definition, credential, limits);
      break;
    case 's3':
      if (credential.type === 's3') return connectS3(definition, credential, limits);
      break;
    case 'github':
      if (credential.type === 'github') return connectGithub(definition, credential, limits);
      break;
  }
  throw new RemoteError('INVALID_CONFIG', 'The saved credential type does not match the configured remote.');
};
