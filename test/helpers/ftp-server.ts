import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';

// Test-only certificates and private key, generated for this loopback fixture.
// Valid 2020-01-01 through 2049-12-31; never used by the runtime or real accounts.
export const TEST_CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIBijCCATCgAwIBAgIUUVFEPTSciNBRUdX9KBVSjHgxa08wCgYIKoZIzj0EAwIw\nMTEvMC0GA1UEAwwmUmVtb3RlIE1DUCB0ZXN0IENBLCBub3QgZm9yIHByb2R1Y3Rp\nb24wHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMDAwMDAwWjAxMS8wLQYDVQQDDCZS\nZW1vdGUgTUNQIHRlc3QgQ0EsIG5vdCBmb3IgcHJvZHVjdGlvbjBZMBMGByqGSM49\nAgEGCCqGSM49AwEHA0IABH0gOW5+BWV5gGYWkfqI51I5N/tO7fHyRFas7CH7xKbd\nJb9O6yznIQ+JhdVVm+IZZBIbA2v4wQHZhNnJmYsmSb6jJjAkMBIGA1UdEwEB/wQI\nMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMCA0gAMEUCIE0juFEe\nharEqsqYCYhrSNENmtWarN5DaHFd0z3P3XclAiEA1qqM0L2bm3e6RciCdzSQGVsE\nk/q7mRuKtHujQVcSxXQ=\n-----END CERTIFICATE-----\n";
const TEST_CERT_PEM = "-----BEGIN CERTIFICATE-----\nMIIBlzCCAT6gAwIBAgIUd91owyA+6vb0Efv+IjTUeKWyoXAwCgYIKoZIzj0EAwIw\nMTEvMC0GA1UEAwwmUmVtb3RlIE1DUCB0ZXN0IENBLCBub3QgZm9yIHByb2R1Y3Rp\nb24wHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMDAwMDAwWjAUMRIwEAYDVQQDDAls\nb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ5QEW5mgHDKXQAe1Xi\nuXJsiLOI43XrELG+FSCMcw+nJTTIIes9nBt5YTZz2mCp/moCrosdnssZZ6+AFlhA\nWFn2o1EwTzAMBgNVHRMBAf8EAjAAMBoGA1UdEQQTMBGCCWxvY2FsaG9zdIcEfwAA\nATATBgNVHSUEDDAKBggrBgEFBQcDATAOBgNVHQ8BAf8EBAMCB4AwCgYIKoZIzj0E\nAwIDRwAwRAIgHpURtJO242VwAmdkBPU7ad01ZSA0Q9s3IR367ozn4DoCIDax522Q\nwxSBOXL6o10ptChxeHUBK+GyqV2oNz/UG2Kt\n-----END CERTIFICATE-----\n";
const WRONG_HOST_CERT_PEM = "-----BEGIN CERTIFICATE-----\nMIIBpDCCAUqgAwIBAgIUea3h/6vAcwaV7zyoV4mb6UOlT7UwCgYIKoZIzj0EAwIw\nMTEvMC0GA1UEAwwmUmVtb3RlIE1DUCB0ZXN0IENBLCBub3QgZm9yIHByb2R1Y3Rp\nb24wHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMDAwMDAwWjAdMRswGQYDVQQDDBJ3\ncm9uZy1ob3N0LmludmFsaWQwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ5QEW5\nmgHDKXQAe1XiuXJsiLOI43XrELG+FSCMcw+nJTTIIes9nBt5YTZz2mCp/moCrosd\nnssZZ6+AFlhAWFn2o1QwUjAMBgNVHRMBAf8EAjAAMB0GA1UdEQQWMBSCEndyb25n\nLWhvc3QuaW52YWxpZDATBgNVHSUEDDAKBggrBgEFBQcDATAOBgNVHQ8BAf8EBAMC\nB4AwCgYIKoZIzj0EAwIDSAAwRQIhAI7WpnGKtUNK59/FKoFU2l6V0HqQzOIkCZxs\n1xEFuisDAiB4EuxMFyj9oPV9qvsy0XMjPSBYx64pkAVCM5mYOb6c3A==\n-----END CERTIFICATE-----\n";
const TEST_KEY_PEM = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgxygM/W9+YpnmpuEK\n1/pFF49VSqvMZCpYXkaOJYRmAnqhRANCAAQ5QEW5mgHDKXQAe1XiuXJsiLOI43Xr\nELG+FSCMcw+nJTTIIes9nBt5YTZz2mCp/moCrosdnssZZ6+AFlhAWFn2\n-----END PRIVATE KEY-----\n";

export const FTP_ROOT = '/project folder';

export interface FtpTestServer {
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly commands: { name: string; argument: string; encrypted: boolean }[];
  readonly renames: { from: string; to: string; replaced: boolean }[];
  readonly stats: { logins: number; tlsLogins: number; plainData: number; tlsData: number };
  readonly failures: string[];
  put(relative: string, data: Buffer): void;
  get(relative: string): Buffer | undefined;
  paths(): string[];
  close(): Promise<void>;
}

/**
 * A loopback protocol peer, independent of basic-ftp and the production adapter.
 * Implements the exercised RFC 959 commands, RFC 3659 MLSD, EPSV/PASV, and
 * RFC 4217 explicit TLS with private data channels. Storage is an isolated map.
 * https://www.rfc-editor.org/rfc/rfc959
 * https://www.rfc-editor.org/rfc/rfc3659
 * https://www.rfc-editor.org/rfc/rfc4217
 */
export async function startFtpServer(options: { tls?: boolean; wrongHostname?: boolean; rejectEpsv?: boolean } = {}): Promise<FtpTestServer> {
  const username = 'fixture-user';
  const password = 'ftp-fixture-secret-' + randomUUID();
  const commands: FtpTestServer['commands'] = [];
  const renames: FtpTestServer['renames'] = [];
  const stats = { logins: 0, tlsLogins: 0, plainData: 0, tlsData: 0 };
  const failures: string[] = [];
  const files = new Map<string, Buffer>();
  const directories = new Set(['/', FTP_ROOT]);
  const modified = new Map<string, string>();
  let sequence = 0;
  const servers = new Set<Server>();
  const sockets = new Set<Socket>();
  const certificate = options.wrongHostname ? WRONG_HOST_CERT_PEM : TEST_CERT_PEM;
  const secureContext = createSecureContext({ key: TEST_KEY_PEM, cert: certificate, minVersion: 'TLSv1.2' });
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  };
  async function listen(server: Server): Promise<number> {
    servers.add(server);
    server.once('close', () => servers.delete(server));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    server.on('error', error => failures.push(error.message));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback FTP address');
    return address.port;
  }
  function store(absolute: string, data: Buffer): void {
    files.set(absolute, Buffer.from(data));
    modified.set(absolute, new Date(Date.UTC(2020, 0, 1, 0, 0, sequence++)).toISOString().replace(/\D/g, '').slice(0, 14));
  }
  function absoluteFile(relative: string): string {
    const absolute = path.posix.resolve(FTP_ROOT, relative);
    if (!absolute.startsWith(FTP_ROOT + '/') || /[\r\n\0]/u.test(absolute)) throw new Error('Unsafe fixture path');
    return absolute;
  }

  const controlServer = createServer(raw => {
    track(raw);
    let control: Socket = raw;
    let cwd = '/';
    let user = '';
    let authenticated = false;
    let binary = false;
    let privateData = false;
    let renameFrom: string | undefined;
    let pending = '';
    let queue = Promise.resolve();
    let passive: { server: Server; ready: Promise<Socket>; cancel: () => void } | undefined;
    const reply = (value: string) => { if (!control.destroyed) control.write(value + '\r\n'); };
    const canonical = (value: string) => path.posix.resolve(cwd, value || cwd);
    raw.once('close', () => { passive?.cancel(); });

    async function enterPassive(extended: boolean): Promise<void> {
      passive?.cancel();
      let accepted: Socket | undefined;
      let accept!: (socket: Socket) => void;
      let reject!: (error: Error) => void;
      const ready = new Promise<Socket>((resolve, fail) => {
        reject = fail;
        accept = socket => {
          accepted = socket;
          track(socket);
          if (socket instanceof TLSSocket) stats.tlsData++; else stats.plainData++;
          listener.close();
          resolve(socket);
        };
      });
      void ready.catch(() => undefined);
      const listener = privateData
        ? createTlsServer({ key: TEST_KEY_PEM, cert: certificate, minVersion: 'TLSv1.2' }, accept)
        : createServer(accept);
      if (privateData) {
        listener.on('connection', track);
        listener.on('tlsClientError', () => { /* Certificate rejection is tested deliberately. */ });
      }
      const port = await listen(listener);
      passive = { server: listener, ready, cancel: () => {
        listener.close(() => undefined);
        accepted?.destroy();
        reject(new Error('Passive fixture closed'));
      } };
      reply(extended ? '229 Entering Extended Passive Mode (|||' + port + '|)'
        : '227 Entering Passive Mode (127,0,0,1,' + Math.floor(port / 256) + ',' + (port % 256) + ')');
    }

    async function transfer(payload: Buffer | undefined, destination?: string): Promise<void> {
      const channel = passive;
      passive = undefined;
      if (!channel || !binary || (options.tls && !privateData)) {
        channel?.cancel();
        reply('425 Use passive binary mode with the required channel protection');
        return;
      }
      reply('150 Opening data connection');
      try {
        const socket = await channel.ready;
        if (payload !== undefined) {
          await new Promise<void>((resolve, reject) => {
            socket.once('error', reject);
            socket.end(payload, resolve);
          });
        } else {
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of socket) {
            const data = Buffer.from(chunk as Uint8Array);
            length += data.length;
            if (length > 1_048_576) throw new Error('Fixture upload limit exceeded');
            chunks.push(data);
          }
          store(destination!, Buffer.concat(chunks, length));
        }
        reply('226 Transfer complete');
      } catch (error) {
        channel.cancel();
        throw error;
      }
    }

    async function command(line: string): Promise<void> {
      const separator = line.indexOf(' ');
      const name = (separator < 0 ? line : line.slice(0, separator)).toUpperCase();
      const argument = separator < 0 ? '' : line.slice(separator + 1);
      commands.push({ name, argument: name === 'PASS' ? '<redacted>' : argument, encrypted: control instanceof TLSSocket });
      if (name === 'AUTH' && argument === 'TLS' && options.tls && !(control instanceof TLSSocket)) {
        const plain = control;
        plain.removeListener('data', receive);
        plain.pause();
        await new Promise<void>((resolve, reject) => plain.write('234 Ready for TLS\r\n', error => error ? reject(error) : resolve()));
        control = new TLSSocket(plain, { isServer: true, secureContext });
        track(control);
        control.setEncoding('utf8');
        control.on('data', receive);
        control.resume();
        return;
      }
      if (name === 'QUIT') { reply('221 Goodbye'); control.end(); return; }
      if (name === 'OPTS') { reply('200 Option accepted'); return; }
      if (name === 'FEAT') { reply('211-Features\r\n MLST type*;size*;modify*;\r\n UTF8\r\n211 End'); return; }
      if (name === 'USER') {
        if (options.tls && !(control instanceof TLSSocket)) { reply('534 TLS required'); return; }
        user = argument; reply('331 Password required'); return;
      }
      if (name === 'PASS') {
        authenticated = user === username && argument === password;
        if (authenticated) { stats.logins++; if (control instanceof TLSSocket) stats.tlsLogins++; }
        reply(authenticated ? '230 Logged in' : '530 Authentication failed');
        return;
      }
      if (!authenticated) { reply('530 Authenticate first'); return; }
      const target = canonical(argument);
      switch (name) {
        case 'TYPE': binary = argument === 'I'; reply(binary ? '200 Binary mode' : '504 Binary mode required'); break;
        case 'STRU': reply('200 File structure'); break;
        case 'PBSZ': reply(argument === '0' ? '200 Buffer size accepted' : '501 Buffer size must be zero'); break;
        case 'PROT':
          privateData = argument === 'P' && control instanceof TLSSocket;
          reply(privateData ? '200 Private data connections' : '536 Private TLS required');
          break;
        case 'PWD': reply('257 "' + cwd.replaceAll('"', '""') + '"'); break;
        case 'CWD':
          if (directories.has(target)) { cwd = target; reply('250 Directory changed'); }
          else reply('550 Directory not found');
          break;
        case 'EPSV':
          if (options.rejectEpsv) reply('502 EPSV unavailable'); else await enterPassive(true);
          break;
        case 'PASV': await enterPassive(false); break;
        case 'MLSD': {
          if (!directories.has(target)) { reply('550 Directory not found'); break; }
          const entries: string[] = [];
          for (const directory of directories) if (directory !== target && path.posix.dirname(directory) === target) {
            entries.push('type=dir;size=0;modify=20200101000000; ' + path.posix.basename(directory));
          }
          for (const [file, bytes] of files) if (path.posix.dirname(file) === target) {
            entries.push('type=file;size=' + bytes.length + ';modify=' + modified.get(file) + '; ' + path.posix.basename(file));
          }
          await transfer(Buffer.from(entries.sort().join('\r\n') + (entries.length ? '\r\n' : '')));
          break;
        }
        case 'RETR':
          if (!files.has(target)) reply('550 File not found'); else await transfer(files.get(target)!);
          break;
        case 'STOR':
          if (!directories.has(path.posix.dirname(target))) reply('550 Parent directory not found');
          else await transfer(undefined, target);
          break;
        case 'MKD':
          if (!directories.has(path.posix.dirname(target)) || files.has(target)) reply('550 Invalid parent');
          else { directories.add(target); reply('257 "' + target + '" created'); }
          break;
        case 'RNFR':
          if (!files.has(target)) reply('550 File not found');
          else { renameFrom = target; reply('350 Ready for destination'); }
          break;
        case 'RNTO':
          if (!renameFrom || !files.has(renameFrom) || !directories.has(path.posix.dirname(target))) reply('550 Invalid rename');
          else {
            renames.push({ from: renameFrom, to: target, replaced: files.has(target) });
            store(target, files.get(renameFrom)!);
            files.delete(renameFrom); modified.delete(renameFrom); renameFrom = undefined;
            reply('250 Rename complete');
          }
          break;
        case 'DELE': reply(files.delete(target) ? '250 File deleted' : '550 File not found'); break;
        default: reply('502 Command not implemented');
      }
    }
    function receive(chunk: string): void {
      pending += chunk;
      if (pending.length > 65_536) { control.destroy(); return; }
      for (;;) {
        const end = pending.indexOf('\r\n');
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        queue = queue.then(() => command(line)).catch(error => { failures.push(String(error)); reply('451 Fixture operation failed'); });
      }
    }
    raw.setEncoding('utf8');
    raw.on('data', receive);
    reply('220 Remote MCP loopback FTP fixture');
  });
  const port = await listen(controlServer);
  return {
    port, username, password, commands, renames, stats, failures,
    put(relative, data) {
      const absolute = absoluteFile(relative);
      let parent = path.posix.dirname(absolute);
      while (parent !== '/') { directories.add(parent); parent = path.posix.dirname(parent); }
      store(absolute, data);
    },
    get(relative) { const data = files.get(absoluteFile(relative)); return data === undefined ? undefined : Buffer.from(data); },
    paths() { return [...files.keys()].filter(name => name.startsWith(FTP_ROOT + '/')).map(name => name.slice(FTP_ROOT.length + 1)).sort(); },
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([...servers].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    },
  };
}

