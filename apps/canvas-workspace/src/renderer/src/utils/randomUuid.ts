const HEX = Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(2, '0'));

function formatUuidV4(bytes: Uint8Array): string {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return (
    `${HEX[bytes[0]]}${HEX[bytes[1]]}${HEX[bytes[2]]}${HEX[bytes[3]]}-` +
    `${HEX[bytes[4]]}${HEX[bytes[5]]}-` +
    `${HEX[bytes[6]]}${HEX[bytes[7]]}-` +
    `${HEX[bytes[8]]}${HEX[bytes[9]]}-` +
    `${HEX[bytes[10]]}${HEX[bytes[11]]}${HEX[bytes[12]]}${HEX[bytes[13]]}${HEX[bytes[14]]}${HEX[bytes[15]]}`
  );
}

/**
 * Generates an RFC 4122 v4 UUID that works in both Secure Contexts and plain
 * HTTP origins (for example LAN IP share links where `crypto.randomUUID` is
 * unavailable in browsers).
 */
export function randomUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return formatUuidV4(bytes);
}
