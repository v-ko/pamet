// jsdom lacks TextEncoder/TextDecoder/structuredClone, which browsers and Node have
import { TextDecoder, TextEncoder } from 'util';

if (typeof globalThis.TextEncoder === 'undefined') {
  Object.assign(globalThis, { TextEncoder });
}
if (typeof globalThis.TextDecoder === 'undefined') {
  Object.assign(globalThis, { TextDecoder });
}
if (typeof globalThis.structuredClone === 'undefined') {
  Object.assign(globalThis, {
    structuredClone: <T>(value: T): T => JSON.parse(JSON.stringify(value)),
  });
}
