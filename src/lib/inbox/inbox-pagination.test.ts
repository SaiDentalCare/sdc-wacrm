import { expect, it } from 'vitest';
import { inboxCursorFilter, INBOX_PAGE_SIZE } from './conversations';

it('pages by activity plus ID, then pages null activity rows by ID', () => {
  const id = '00112233-4455-6677-8899-aabbccddeeff';
  const last_message_at = '2026-12-21T12:00:00.123456+00:00';
  expect(INBOX_PAGE_SIZE).toBe(50);
  expect(inboxCursorFilter({ id, last_message_at })).toBe(
    `last_message_at.lt.${last_message_at},and(last_message_at.eq.${last_message_at},id.lt.${id}),last_message_at.is.null`,
  );
  expect(inboxCursorFilter({ id, last_message_at: null })).toBe(`and(last_message_at.is.null,id.lt.${id})`);
  expect(() => inboxCursorFilter({ id, last_message_at: 'invalid' })).toThrow('Invalid inbox cursor');
});
