/** UTF-8 bytes of a string inside its JSON encoding, without the quotes. */
const body = (value: string) => Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
const high = (code: number) => code >= 0xd800 && code <= 0xdbff;
const low = (code: number) => code >= 0xdc00 && code <= 0xdfff;

export const endsWithHighSurrogate = (value: string) => value.length > 0 && high(value.charCodeAt(value.length - 1));

/**
 * What appending `value` adds to the JSON encoding of a string. JSON escapes a lone surrogate as six
 * bytes, so a pair split across the join was counted as twelve and is four once it is whole.
 */
export function appendedJsonBytes(openPair: boolean, value: string) {
  return body(value) - (openPair && value.length > 0 && low(value.charCodeAt(0)) ? 8 : 0);
}
