// A stand-in for the Windows PowerShell ACL checker, speaking its line protocol: one JSON request per stdin line,
// "id ok" or "id fail" per stdout line. Behaviour comes from argv[2]:
//   answer   answers every request: fail for a path containing "refused" or differing from FAKE_ACL_EXPECT
//   silent   reads requests and never answers, and never exits by itself
//   exit     exits at the first request
//   garbage  answers with a line that is not a verdict
//   wrong-id answers with another request's id
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'answer';
// A hung checker stays alive even after its input closes, until it is killed.
if (mode === 'silent') setInterval(() => undefined, 60_000);
const expected = process.env.FAKE_ACL_EXPECT;
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line) as { id: number; path: string; action: string };
  switch (mode) {
    case 'silent': return;
    case 'exit': process.exit(3);
    case 'garbage': process.stdout.write('WARNING: something unrelated\r\n'); return;
    case 'wrong-id': process.stdout.write(`${request.id + 1} ok\r\n`); return;
    default: {
      const refused = request.path.includes('refused') || (expected !== undefined && request.path !== expected)
        || !['protect', 'verify', 'ssh-key'].includes(request.action);
      // Windows PowerShell ends lines with CRLF.
      process.stdout.write(`${request.id} ${refused ? 'fail' : 'ok'}\r\n`);
    }
  }
});
