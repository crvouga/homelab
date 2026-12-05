import { mkdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import writeFileAtomic from 'write-file-atomic';

export async function atomicWriteFile(
  path: string,
  content: string | Uint8Array
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(
    path,
    typeof content === 'string' ? content : Buffer.from(content),
    { mode: 0o600 }
  );
}

export function atomicWriteFileSync(
  path: string,
  content: string | Uint8Array
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic.sync(
    path,
    typeof content === 'string' ? content : Buffer.from(content),
    { mode: 0o600 }
  );
}
