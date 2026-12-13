import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Menjalankan server PostgreSQL asli dari binary yang dibundel npm, tanpa Docker.
 * Sengaja bukan SQLite/PGlite: keduanya tidak punya row lock antar koneksi, jadi
 * tes race condition di atasnya akan selalu hijau tanpa membuktikan apa pun.
 * Data bersifat sementara dan dihapus saat proses berhenti.
 */
export async function startEmbeddedPostgres({ durable = false } = {}): Promise<{ url: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const log: string[] = [];
  try {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const server = new EmbeddedPostgres({
      databaseDir: await mkdtemp(join(tmpdir(), 'mgmi-pg-')),
      port,
      user: 'postgres',
      password: 'postgres',
      persistent: false, // foldernya dihapus saat berhenti, termasuk lewat Ctrl+C
      initdbFlags: ['--encoding=UTF8', '--locale=C'],
      // Tanpa fsync lebih cepat, dan aman karena datanya memang sekali pakai. Uji beban memakai
      // durable: di sana biaya menulis ke disk justru bagian dari yang diukur.
      postgresFlags: ['-c', `fsync=${durable ? 'on' : 'off'}`, '-c', 'max_connections=200', '-c', 'listen_addresses=127.0.0.1'],
      onLog: (message) => log.push(String(message)),
      onError: (message) => log.push(String(message)),
    });
    await server.initialise();
    await server.start();
    await server.createDatabase('mgmi');
    return { url: `postgres://postgres:postgres@127.0.0.1:${port}/mgmi`, stop: () => server.stop() };
  } catch (error) {
    throw new Error(
      `PostgreSQL bawaan tidak bisa dijalankan di mesin ini. Isi DATABASE_URL, atau pakai "docker compose up".\n${log.slice(-10).join('')}`,
      { cause: error },
    );
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}
