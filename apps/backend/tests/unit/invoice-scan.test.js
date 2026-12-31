import { expect, it, vi } from 'vitest';
import { readInvoice } from '../../src/modules/purchases/scan-invoice.js';

const config = { AI_API_KEY: 'dummy', AI_MODEL: 'test', AI_BASE_URL: 'https://example.invalid' };
const photo = Buffer.from([255, 216, 255, 224]);
it('does not send invalid images or requests without a key', async () => {
  const request = vi.fn();
  await expect(readInvoice(photo, {}, request)).rejects.toMatchObject({ status: 503 });
  await expect(readInvoice(Buffer.from('text'), config, request)).rejects.toMatchObject({
    status: 400,
  });
  expect(request).not.toHaveBeenCalled();
});
it('returns typed invoice fields only and rejects empty scans', async () => {
  const draft = {
    supplier: 'Test',
    reference: 'INV-1',
    total: '200',
    items: [{ name: 'Brick', qty: '2', unitCost: '100' }],
  };
  const response = (data) => async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
  expect(await readInvoice(photo, config, response({ ...draft, post: true }))).toEqual(draft);
  await expect(readInvoice(photo, config, response({ ...draft, items: [] }))).rejects.toMatchObject(
    { status: 502 },
  );
});
