import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import { argon2id } from 'hash-wasm';

// A single-use worker keeps the memory-hard derivation off the settings thread.
// This fixed profile is part of the v1 format, never taken from a remote file.
export default defineUnlistedScript(() => {
  self.onmessage = async ({ data: { password, salt } }) => {
    try {
      const bytes = await argon2id({ password, salt, parallelism: 4, iterations: 3,
        memorySize: 65536, hashLength: 32, outputType: 'binary' });
      self.postMessage(bytes, { transfer: [bytes.buffer] });
    } catch { self.postMessage(null); }
  };
});
