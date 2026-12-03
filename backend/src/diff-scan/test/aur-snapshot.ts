import { gzipSync } from 'node:zlib';

const TAR_BLOCK_BYTES = 512;

function tarHeader(path: string, size: number): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK_BYTES);
  const put = (offset: number, value: string) => header.set(new TextEncoder().encode(value), offset);
  put(0, path);
  put(100, '0000644\0');
  put(124, `${size.toString(8).padStart(11, '0')}\0`);
  put(148, ' '.repeat(8));
  put(156, '0');
  put(257, 'ustar\u000000');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(148, `${checksum.toString(8).padStart(6, '0')}\0 `);

  return header;
}

/**
 * AUR cgit snapshot response: a gzipped tarball with every file below `<packageBase>/`.
 */
export function snapshotResponse(packageBase: string, files: Record<string, string | Uint8Array>): Response {
  const blocks = Object.entries(files).flatMap(([path, content]) => {
    const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const padding = new Uint8Array((TAR_BLOCK_BYTES - (body.length % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES);

    return [tarHeader(`${packageBase}/${path}`, body.length), body, padding];
  });
  return new Response(gzipSync(Buffer.concat([...blocks, new Uint8Array(2 * TAR_BLOCK_BYTES)])));
}
