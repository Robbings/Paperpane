import type { TransferRecord } from '@/contracts/transfer';

/** Only these durable keys can travel over WebDAV or be removed by a remote deletion. */
export const isSyncedMeta = (key: string) =>
  key === 'overview-template-v1' ||
  /^(transfer-version:|notes:v1:|translation:|ai-v1:|transcription:|element-copy:|formula-plan:|zotero-map:|zotero-note:|zotero-original:)/.test(key);

/** Renderable history may travel, but overview commands and legacy
 * signatures contain private prompts and the model service URL. */
export function redactResearch(row: TransferRecord) {
  const body = row.value as any;
  if (String(row.key).startsWith('translation:') && body?.profile && typeof body.profile === 'object')
    body.profile.endpointUrl = '';
  if (String(row.key).startsWith('ai-v1:') && body) {
    const clean = (cards: any) => {
      if (Array.isArray(cards)) for (const card of cards) if (card && typeof card === 'object') card.prompt = '';
    };
    clean(body.cards);
    if (Array.isArray(body.overviews)) for (const run of body.overviews) {
      if (!/^sha256:[a-f0-9]{64}$/.test(run.signature)) run.signature = '';
      clean(run.cards);
    }
  }
  return row;
}

/** Device-local concurrency tokens and file availability are not shared content. */
export function recordPayload(row: TransferRecord): TransferRecord {
  const value = redactResearch(structuredClone(row));
  delete value.revision;
  delete value.updatedAt;
  delete value.save;
  delete value.documentKey;
  if (value.file && typeof value.file === 'object') delete (value.file as TransferRecord).availability;
  if (value.value && typeof value.value === 'object') {
    const body = value.value as TransferRecord;
    delete body.revision;
    if (String(value.key).startsWith('notes:v1:') && body.version && typeof body.version === 'object') {
      delete (body.version as TransferRecord).revision;
      delete (body.version as TransferRecord).updatedAt;
    }
  }
  // ZIP/WebDAV serialize JSON. An absent optional field and an in-memory
  // `undefined` field must compare identically after that round trip.
  return JSON.parse(JSON.stringify(value)) as TransferRecord;
}
