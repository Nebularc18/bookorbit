import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { buildHardcoverMatchBasis } from '../../common/utils/hardcover-id.utils';
import { BookService } from '../book/book.service';
import {
  HardcoverAutoSyncSchedulerService,
  HARDCOVER_AUTO_SYNC_DEBOUNCE_MS,
  HARDCOVER_AUTO_SYNC_PROGRESS_DEBOUNCE_MS,
} from './hardcover-auto-sync-scheduler.service';
import { HardcoverBookMatchService } from './hardcover-book-match.service';
import { HardcoverClientService } from './hardcover-client.service';
import { HardcoverRepository } from './hardcover.repository';
import { HardcoverSettingsService } from './hardcover-settings.service';
import { HardcoverSyncService } from './hardcover-sync.service';

const mockRepo = {
  findBookState: vi.fn(),
  findBookStatesByBookIds: vi.fn(),
  upsertBookState: vi.fn(),
  setBookSyncOverride: vi.fn(),
  updateLastSyncedAt: vi.fn(),
  findSyncableBooks: vi.fn(),
  findSyncableBook: vi.fn(),
  findBookSyncData: vi.fn(),
  findCurrentReadingBooks: vi.fn(),
  findReadingAttempts: vi.fn(),
  findProgressSessions: vi.fn(),
  findUserTimeZone: vi.fn(),
  findClaimedHardcoverReadIds: vi.fn(),
  linkReadingAttempt: vi.fn(),
  unlinkReadingAttempt: vi.fn(),
};

const mockClient = {
  query: vi.fn(),
};

const mockMatchService = {
  matchBook: vi.fn(),
  listEditions: vi.fn(),
  findEditionForBook: vi.fn(),
};

const mockSettingsService = {
  getTokenForUser: vi.fn(),
  getSettings: vi.fn(),
};

const mockBookService = {
  setHardcoverEditionIdIfEmpty: vi.fn(),
};

function makeService() {
  return new HardcoverSyncService(mockRepo as any, mockClient as any, mockMatchService as any, mockSettingsService as any, mockBookService as any);
}

async function makeTestingService() {
  const module = await Test.createTestingModule({
    providers: [
      HardcoverSyncService,
      { provide: HardcoverRepository, useValue: mockRepo },
      { provide: HardcoverClientService, useValue: mockClient },
      { provide: HardcoverBookMatchService, useValue: mockMatchService },
      { provide: HardcoverSettingsService, useValue: mockSettingsService },
      { provide: BookService, useValue: mockBookService },
    ],
  }).compile();
  return module.get(HardcoverSyncService);
}

const defaultSettings = {
  tokenConfigured: true,
  enabled: true,
  effectiveEnabled: true,
  disabledReason: null,
  bookSyncMode: 'all_eligible',
  autoSyncOnStatusChange: true,
  autoSyncOnProgressUpdate: true,
  autoSyncOnRatingChange: true,
  privacySettingId: 3,
  excludedLibraryIds: [] as number[],
};

const readingBook = {
  bookId: 1,
  libraryId: 4,
  isbn13: '9781234567890',
  isbn10: null,
  title: 'Book One',
  authorName: 'Author One',
  hardcoverMetadataId: null,
  status: 'reading',
  startedAt: new Date('2024-01-01'),
  finishedAt: null,
  rating: null,
  progress: 42,
};

const missingRecord = { error: 'Record not found. Was it deleted?' };

describe('HardcoverSyncService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.query.mockReset();
    mockRepo.findBookState.mockResolvedValue(undefined);
    mockRepo.findBookStatesByBookIds.mockResolvedValue([]);
    mockRepo.findSyncableBooks.mockResolvedValue([]);
    mockRepo.findSyncableBook.mockResolvedValue(null);
    mockRepo.findBookSyncData.mockResolvedValue(null);
    mockRepo.findCurrentReadingBooks.mockResolvedValue([]);
    mockRepo.findReadingAttempts.mockResolvedValue([]);
    mockRepo.findProgressSessions.mockResolvedValue([]);
    mockRepo.findUserTimeZone.mockResolvedValue('UTC');
    mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([]);
    mockRepo.linkReadingAttempt.mockResolvedValue('linked');
    mockRepo.unlinkReadingAttempt.mockResolvedValue(true);
    mockRepo.upsertBookState.mockResolvedValue({});
    mockRepo.setBookSyncOverride.mockResolvedValue({});
    mockRepo.updateLastSyncedAt.mockResolvedValue(undefined);
    mockSettingsService.getSettings.mockResolvedValue(defaultSettings);
    mockBookService.setHardcoverEditionIdIfEmpty.mockResolvedValue(false);
  });

  describe('syncBook', () => {
    it('does nothing when no token', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue(null);
      await makeService().syncBook(1, 1);
      expect(mockRepo.findBookSyncData).not.toHaveBeenCalled();
    });

    it('does nothing when book not found', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(null);
      await makeService().syncBook(1, 1);
      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
    });

    it('does nothing for unread status', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, status: 'unread' });
      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');
      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
    });

    it('skips when the book is explicitly excluded', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ syncOverride: 'excluded', syncExcluded: true });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('skips a book whose library is excluded from sync', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockSettingsService.getSettings.mockResolvedValue({ ...defaultSettings, excludedLibraryIds: [4] });
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('reports the library exclusion and includes the book on its own when turned on', async () => {
      mockSettingsService.getSettings.mockResolvedValue({ ...defaultSettings, excludedLibraryIds: [4] });
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);

      await expect(makeService().getBookSyncState(1, 1)).resolves.toMatchObject({ syncEnabled: false, effectiveReason: 'library_excluded' });

      mockRepo.setBookSyncOverride.mockResolvedValue({ syncOverride: 'included', syncExcluded: false });
      await expect(makeService().updateBookSyncState(1, 1, { syncEnabled: true })).resolves.toMatchObject({
        syncEnabled: true,
        effectiveReason: null,
      });
      expect(mockRepo.setBookSyncOverride).toHaveBeenCalledWith(1, 1, 'included');
    });

    it('skips when selected-only mode has not included the book', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockSettingsService.getSettings.mockResolvedValue({ ...defaultSettings, bookSyncMode: 'selected_only' });
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('syncs when selected-only mode explicitly includes the book', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockSettingsService.getSettings.mockResolvedValue({ ...defaultSettings, bookSyncMode: 'selected_only' });
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ syncOverride: 'included', syncExcluded: false });
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'isbn' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [] })
        .mockResolvedValueOnce({ insert_user_book_read: { user_book_read: { id: 77 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockMatchService.matchBook).toHaveBeenCalledWith(1, 'tok', readingBook);
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverUserBookId: 55, hardcoverReadId: 77 }));
    });

    it('syncs audiobook progress in seconds and preserves half stars with rating-triggered sync disabled', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockSettingsService.getSettings.mockResolvedValue({ ...defaultSettings, autoSyncOnRatingChange: false });
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b', rating: 4.5 });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: null,
        editionAudioSeconds: 3600,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [] })
        .mockResolvedValueOnce({ insert_user_book_read: { user_book_read: { id: 77 }, error: null } });

      const scheduler = new HardcoverAutoSyncSchedulerService(
        mockSettingsService as unknown as HardcoverSettingsService,
        makeService(),
        mockRepo as unknown as HardcoverRepository,
      );
      vi.useFakeTimers();
      try {
        scheduler.requestSync({ userId: 1, bookId: 1, reason: 'rating' });
        await vi.advanceTimersByTimeAsync(HARDCOVER_AUTO_SYNC_DEBOUNCE_MS);
        expect(mockClient.query).not.toHaveBeenCalled();

        scheduler.requestSync({ userId: 1, bookId: 1, reason: 'progress' });
        await vi.advanceTimersByTimeAsync(HARDCOVER_AUTO_SYNC_PROGRESS_DEBOUNCE_MS);
      } finally {
        vi.useRealTimers();
      }

      expect(mockClient.query).toHaveBeenNthCalledWith(
        2,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBook'),
        expect.objectContaining({ object: expect.objectContaining({ rating: 4.5 }) }),
      );
      expect(mockClient.query).toHaveBeenNthCalledWith(
        4,
        1,
        'tok',
        expect.stringContaining('mutation InsertUserBookRead'),
        expect.objectContaining({
          object: expect.objectContaining({
            progress_seconds: 1512,
            edition_id: 20,
          }),
        }),
      );
      expect(mockClient.query.mock.calls[3]?.[3]?.object).not.toHaveProperty('progress_pages');
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({ lastSyncedProgress: 42, lastSyncedRating: 4.5, syncError: null }),
      );
    });

    it.each([
      { previousFormat: null, format: 'm4b', field: 'progress_seconds', value: 1512, editionId: 20 },
      { previousFormat: 'm4b', format: 'epub', field: 'progress_pages', value: 126, editionId: 21 },
    ])('syncs a switch to $format even at the same percentage', async ({ previousFormat, format, field, value, editionId }) => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format, primaryFormat: 'epub' });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverReadId: 77,
        lastSyncedAt: new Date(),
        lastSyncedStatus: 'reading',
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
        lastSyncedRating: null,
        lastSyncedProgress: 42,
        lastSyncedFormat: previousFormat,
      });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: editionId,
        editionPages: 300,
        editionAudioSeconds: 3600,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [{ id: 77, started_at: '2024-01-01', finished_at: null }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenNthCalledWith(4, 1, 'tok', expect.stringContaining('mutation UpdateUserBookRead'), {
        id: 77,
        object: { started_at: '2024-01-01', edition_id: editionId, [field]: value },
      });
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ lastSyncedProgress: 42, lastSyncedFormat: format }));
    });

    it.each([
      { format: 'm4b', field: 'progress_seconds', total: 3600 },
      { format: 'epub', field: 'progress_pages', total: 300 },
    ])('backdates delayed $format progress to the original session days', async ({ format, field, total }) => {
      const service = await makeTestingService();
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format, progress: 80 });
      mockRepo.findProgressSessions.mockResolvedValue(
        [20, 50, 80].map((endProgress, index) => ({
          id: index + 1,
          startedAt: new Date(`2024-01-0${index + 2}T19:00:00Z`),
          endedAt: new Date(`2024-01-0${index + 2}T20:00:00Z`),
          endProgress,
        })),
      );
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: 300,
        editionAudioSeconds: 3600,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [] })
        .mockResolvedValueOnce({ insert_user_book_read: { user_book_read: { id: 77 }, error: null } });
      for (let i = 0; i < 3; i++) {
        mockClient.query.mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });
      }

      await expect(service.syncBook(1, 1)).resolves.toBe('synced');

      const writes = mockClient.query.mock.calls.filter((call) => call[2].includes('mutation UpdateUserBookRead'));
      expect(writes.map((call) => call[3])).toEqual(
        [20, 50, 80].map((percent, index) => ({
          id: 77,
          object: { [field]: Math.round((total * percent) / 100), action_at: `2024-01-0${index + 2}T20:00:00.000Z` },
        })),
      );
      expect(mockClient.query.mock.calls[3]?.[3]?.object).not.toHaveProperty(field);
    });

    it.each([
      { timeZone: 'UTC', start: '2024-01-02T23:00:00Z', end: '2024-01-03T00:30:00Z', midnight: '2024-01-02T23:59:59.999Z', remote: 0 },
      { timeZone: 'Europe/Stockholm', start: '2024-01-02T22:00:00Z', end: '2024-01-02T23:30:00Z', midnight: '2024-01-02T22:59:59.999Z', remote: 0 },
      { timeZone: 'UTC', start: '2024-01-02T23:00:00Z', end: '2024-01-03T00:30:00Z', midnight: '2024-01-02T23:59:59.999Z', remote: 3600 },
    ])('splits overnight listening at midnight in $timeZone with remote progress $remote', async ({ timeZone, start, end, midnight, remote }) => {
      const service = await makeTestingService();
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findUserTimeZone.mockResolvedValue(timeZone);
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b', progress: 75 });
      mockRepo.findProgressSessions.mockResolvedValue([
        { id: 1, startedAt: new Date(start), endedAt: new Date(end), durationSeconds: 5400, progressDelta: 75, endProgress: 75 },
      ]);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, editionAudioSeconds: 7200, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [{ id: 77, started_at: '2024-01-01', finished_at: null, progress_seconds: remote }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });
      if (remote < 3600) {
        mockClient.query.mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });
      }

      await expect(service.syncBook(1, 1)).resolves.toBe('synced');

      const writes = mockClient.query.mock.calls.filter((call) => call[3]?.object?.progress_seconds != null);
      expect(writes.map((call) => call[3].object)).toEqual([
        ...(remote < 3600 ? [{ progress_seconds: 3600, action_at: midnight }] : []),
        { progress_seconds: 5400, action_at: new Date(end).toISOString() },
      ]);
    });

    it('resumes after a partially successful sync without replaying acknowledged progress', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, progress: 80 });
      mockRepo.findProgressSessions.mockResolvedValue(
        [20, 50, 80].map((endProgress, index) => ({
          id: index + 1,
          startedAt: new Date(`2024-01-0${index + 2}`),
          endedAt: new Date(`2024-01-0${index + 2}`),
          endProgress,
        })),
      );
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [{ id: 77, started_at: '2024-01-01', finished_at: null, progress_pages: 150 }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      const progressWrites = mockClient.query.mock.calls.filter((call) => call[3]?.object?.progress_pages != null);
      expect(progressWrites.map((call) => call[3].object)).toEqual([{ progress_pages: 240, action_at: '2024-01-04T00:00:00.000Z' }]);
    });

    it('sends dated progress before marking a delayed completed book as read', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, status: 'read', progress: 100, finishedAt: new Date('2024-01-04') });
      mockRepo.findProgressSessions.mockResolvedValue(
        [50, 100].map((endProgress, index) => ({
          id: index + 1,
          startedAt: new Date(`2024-01-0${index + 3}`),
          endedAt: new Date(`2024-01-0${index + 3}`),
          endProgress,
        })),
      );
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [{ id: 899, started_at: '2023-01-01', finished_at: null, progress_pages: 0 }],
        })
        .mockResolvedValueOnce({ insert_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query.mock.calls[1]?.[3]?.object.status_id).toBe(1);
      expect(mockClient.query.mock.calls[5]?.[3]?.object).toEqual({ progress_pages: 300, action_at: '2024-01-04T00:00:00.000Z' });
      expect(mockClient.query.mock.calls[6]?.[3]?.object).toEqual({ finished_at: '2024-01-04' });
      expect(mockClient.query.mock.calls[7]?.[3]?.object.status_id).toBe(3);
      const readWrites = mockClient.query.mock.calls.filter(([, , query]) => query.includes('mutation UpdateUserBookRead'));
      expect(readWrites.map(([, , , variables]) => variables.id)).toEqual([77, 77, 77]);
    });

    it('continues through session batches and isolates a reread from earlier attempts', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, progress: 80 });
      mockRepo.findReadingAttempts.mockResolvedValue([
        { id: 9, startedOn: '2024-01-01', endedOn: null, outcome: null, externalProvider: 'hardcover', externalId: '77' },
      ]);
      const firstBatch = Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        startedAt: new Date('2024-01-02'),
        endedAt: new Date('2024-01-02'),
        endProgress: 20,
      }));
      mockRepo.findProgressSessions
        .mockResolvedValueOnce(firstBatch)
        .mockResolvedValueOnce([{ id: 101, startedAt: new Date('2024-01-04'), endedAt: new Date('2024-01-04'), endProgress: 80 }]);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [{ id: 77, started_at: '2024-01-01', finished_at: null, progress_pages: 60 }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockRepo.findProgressSessions).toHaveBeenNthCalledWith(2, 1, 1, {
        attemptId: 9,
        startedOn: '2024-01-01',
        audio: false,
        cursor: { startedAt: firstBatch[99]!.startedAt, id: 100 },
      });
      const progressWrites = mockClient.query.mock.calls.filter((call) => call[3]?.object?.progress_pages != null);
      expect(progressWrites.map((call) => call[3])).toEqual([{ id: 77, object: { progress_pages: 240, action_at: '2024-01-04T00:00:00.000Z' } }]);
    });

    it('fails audiobook progress sync when the matched edition has no duration', async () => {
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b' });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: null,
        editionAudioSeconds: null,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ syncError: 'missing_edition_audio_seconds' }));
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('UserBookRead'), expect.anything());
      errorSpy.mockRestore();
    });

    it('fails when progress is present but the matched edition has no page count', async () => {
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: null, matchMethod: 'isbn' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 1,
          bookId: 1,
          hardcoverBookId: 10,
          matchMethod: 'isbn',
          syncError: 'missing_edition_pages',
        }),
      );

      errorSpy.mockRestore();
    });

    it('skips when the local sync snapshot has no changes', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 42,
        lastSyncedRating: null,
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
      });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it.each([
      { lastSyncedRating: 5, rating: 4.5 },
      { lastSyncedRating: 4.5, rating: 5 },
    ])('syncs a change from $lastSyncedRating to $rating when all other fields are unchanged', async ({ lastSyncedRating, rating }) => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, progress: null, startedAt: null, rating });
      mockRepo.findBookState.mockResolvedValue({
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: null,
        lastSyncedRating,
        lastSyncedStartedAt: null,
        lastSyncedFinishedAt: null,
      });
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenNthCalledWith(
        2,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBook'),
        expect.objectContaining({ object: expect.objectContaining({ rating }) }),
      );
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ lastSyncedRating: rating }));
    });

    it('re-checks the latest override before mutating Hardcover', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockSettingsService.getSettings.mockResolvedValue({ ...defaultSettings, bookSyncMode: 'selected_only' });
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValueOnce({ syncOverride: 'included', syncExcluded: false }).mockResolvedValueOnce({
        syncOverride: 'excluded',
        syncExcluded: true,
      });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('retries an unchanged snapshot when a Hardcover metadata id was added after a failed match', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const bookWithMetadataId = { ...readingBook, hardcoverMetadataId: 'fyrebirds' };
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(bookWithMetadataId);
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: null,
        syncError: 'no_match',
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 42,
        lastSyncedRating: null,
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
      });
      mockMatchService.matchBook.mockResolvedValue(null);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).toHaveBeenCalledWith(1, 'tok', bookWithMetadataId);
      warnSpy.mockRestore();
    });

    it('skips when an invalid Hardcover metadata id does not change the snapshot', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, hardcoverMetadataId: 'not-a-number' });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 42,
        lastSyncedRating: null,
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
      });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('does not treat a digit-prefixed Hardcover slug as a changed numeric book id', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, hardcoverMetadataId: '84-charing-cross-road' });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 277100,
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 42,
        lastSyncedRating: null,
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
      });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('re-syncs when a complete numeric Hardcover metadata id changes', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      const changedBook = { ...readingBook, hardcoverMetadataId: '84' };
      mockRepo.findBookSyncData.mockResolvedValue(changedBook);
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 277100,
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 42,
        lastSyncedRating: null,
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
      });
      mockMatchService.matchBook.mockResolvedValue(null);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');

      expect(mockMatchService.matchBook).toHaveBeenCalledWith(1, 'tok', changedBook);
      warnSpy.mockRestore();
    });

    it('stores no_match error when match fails', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockMatchService.matchBook.mockResolvedValue(null);
      mockRepo.findBookState.mockResolvedValue(null);
      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          syncError: 'no_match',
          lastSyncedAt: expect.any(Date),
          lastSyncedStatus: 'reading',
          lastSyncedProgress: 42,
          lastSyncedStartedAt: '2024-01-01',
        }),
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[hardcover.sync_book] [fail] userId=1 bookId=1'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('errorClass=MatchError error="no_match"'));
      warnSpy.mockRestore();
    });

    it('syncs book successfully', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(null);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'isbn' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [] })
        .mockResolvedValueOnce({ insert_user_book_read: { user_book_read: { id: 77 }, error: null } });
      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          hardcoverUserBookId: 55,
          hardcoverReadId: 77,
          lastSyncedStatus: 'reading',
        }),
      );
    });

    it('updates the active unfinished read when cached read id is stale', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 501 });
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [
            { id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null },
            { id: 501, started_at: '2024-01-01', finished_at: '2024-01-02', progress_pages: 12 },
          ],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 777 }, error: null } });

      await makeService().syncBook(1, 1);

      expect(mockClient.query).toHaveBeenNthCalledWith(
        4,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBookRead'),
        expect.objectContaining({ id: 777 }),
      );
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverReadId: 777 }));
    });

    it.each(['reading', 'read'] as const)('only updates the selected remote read when the book is %s', async (status) => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({
        ...readingBook,
        status,
        progress: status === 'read' ? 100 : 42,
        finishedAt: status === 'read' ? new Date('2024-01-04') : null,
      });
      mockRepo.findReadingAttempts.mockResolvedValue([
        {
          id: 2,
          startedOn: '2024-01-01',
          endedOn: status === 'read' ? '2024-01-04' : null,
          outcome: status === 'read' ? 'completed' : null,
          externalProvider: 'hardcover',
          externalId: '900',
        },
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([900]);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [
            { id: 900, started_at: '2024-01-01', finished_at: null, progress_pages: null },
            { id: 899, started_at: '2024-01-01', finished_at: null, progress_pages: null },
            { id: 898, started_at: '2023-01-01', finished_at: null, progress_pages: null },
          ],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 900 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      const readWrites = mockClient.query.mock.calls.filter(([, , query]) => query.includes('mutation UpdateUserBookRead'));
      expect(readWrites.map(([, , , variables]) => variables)).toEqual([
        {
          id: 900,
          object: {
            started_at: '2024-01-01',
            ...(status === 'read' ? { finished_at: '2024-01-04' } : {}),
            progress_pages: status === 'read' ? 300 : 126,
            edition_id: 20,
          },
        },
      ]);
    });

    it('syncs progress to a single open read when there is no local attempt', async () => {
      const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 900 });
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [
            { id: 900, started_at: '2024-01-01', finished_at: null, progress_pages: null },
            { id: 899, started_at: '2024-01-01', finished_at: null, progress_pages: null },
          ],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 900 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenNthCalledWith(
        4,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBookRead'),
        expect.objectContaining({ id: 900, object: expect.objectContaining({ progress_pages: 126 }) }),
      );
      expect(mockClient.query).toHaveBeenCalledTimes(4);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[hardcover.sync_progress] [end] userId=1 bookId=1'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('progress=42 progressPages=126 progressSeconds=null - progress sent to Hardcover'));
      logSpy.mockRestore();
    });

    it('does not fan primary progress out to an open read reserved by another attempt', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 900 });
      mockRepo.findReadingAttempts.mockResolvedValue([
        {
          id: 2,
          startedOn: '2024-01-01',
          endedOn: null,
          outcome: null,
          externalProvider: 'hardcover',
          externalId: '900',
        },
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([899, 900]);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [
            { id: 900, started_at: '2024-01-01', finished_at: null, progress_pages: null },
            { id: 899, started_at: '2023-01-01', finished_at: null, progress_pages: null },
          ],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 900 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(
        mockClient.query.mock.calls.some(
          ([, , query, variables]) =>
            typeof query === 'string' && query.includes('mutation UpdateUserBookRead') && (variables as { id?: number } | undefined)?.id === 899,
        ),
      ).toBe(false);
    });

    it('fails without inserting a read when Hardcover read discovery fails', async () => {
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } })
        .mockRejectedValueOnce(new Error('read discovery failed'));

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(mockClient.query.mock.calls.some(([, , query]) => typeof query === 'string' && query.includes('mutation InsertUserBookRead'))).toBe(
        false,
      );
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ syncError: 'read discovery failed' }));
      errorSpy.mockRestore();
    });

    it('stores error when edition pages are unavailable', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(null);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: null, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 55 }, error: null } });

      await makeService().syncBook(1, 1);

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ syncError: 'missing_edition_pages' }));
    });

    it('stores error on API failure without throwing', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: null, editionPages: 300, matchMethod: 'isbn' });
      mockClient.query.mockRejectedValue(new Error('timeout'));
      await makeService().syncBook(1, 1);
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ syncError: 'timeout' }));
    });

    it('skips books with no status mapping', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, status: 'invalid_status' });
      await makeService().syncBook(1, 1);
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          syncError: expect.stringContaining('no_status_mapping'),
          lastSyncedAt: expect.any(Date),
          lastSyncedStatus: 'invalid_status',
        }),
      );
    });
  });

  describe('syncAll', () => {
    it('returns existing run id if already running', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookState.mockReturnValue(new Promise(() => {})); // blocks runSyncAll
      const svc = makeService();
      const id1 = await svc.syncAll(1);
      const id2 = await svc.syncAll(1);
      expect(id1).toBe(id2);
      expect(mockRepo.findSyncableBooks).toHaveBeenCalledTimes(1);
    });

    it('creates in-memory run and returns run id', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([]);
      const id = await makeService().syncAll(1);
      expect(id).toBeGreaterThan(0);
    });

    it('returns 0 when no token', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue(null);
      const id = await makeService().syncAll(1);
      expect(id).toBe(0);
    });

    it('calls updateLastSyncedAt on successful completion', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([]);
      const svc = makeService();
      await svc.syncAll(1);
      await Promise.resolve(); // flush runSyncAll microtasks
      await Promise.resolve();
      expect(mockRepo.updateLastSyncedAt).toHaveBeenCalledWith(1, expect.any(Date));
    });

    it('skips excluded books during a running sync all', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookState.mockResolvedValue({ syncExcluded: true });

      const svc = makeService();
      await svc.syncAll(1);
      await Promise.resolve();
      await Promise.resolve();

      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
      expect(mockClient.query).not.toHaveBeenCalled();
      expect(mockRepo.updateLastSyncedAt).toHaveBeenCalledWith(1, expect.any(Date));
    });

    it('clears active sync and does not call updateLastSyncedAt when runSyncAll crashes', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookState.mockRejectedValue(new Error('DB crash'));
      const svc = makeService();
      await svc.syncAll(1);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(svc.getSyncStatus(1)).toBeNull();
      expect(mockRepo.updateLastSyncedAt).not.toHaveBeenCalled();
    });
  });

  describe('getSyncStatus', () => {
    it('returns null when no active run', () => {
      expect(makeService().getSyncStatus(1)).toBeNull();
    });

    it('returns status after syncAll is called', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookState.mockReturnValue(new Promise(() => {})); // blocks runSyncAll
      const svc = makeService();
      await svc.syncAll(1);
      const result = svc.getSyncStatus(1);
      expect(result).not.toBeNull();
      expect(result?.status).toBe('running');
    });

    it('deduplicates identical active sync status emissions', () => {
      const svc = makeService();
      const seen: Array<{ runId: number; syncedBooks: number; totalBooks: number; status: 'running' }> = [];
      const sub = svc.streamSyncStatus(1).subscribe((status) => {
        if (status) seen.push(status as { runId: number; syncedBooks: number; totalBooks: number; status: 'running' });
      });

      const status = { runId: 7, syncedBooks: 1, totalBooks: 4, status: 'running' as const };
      (svc as any).emitSyncStatus(1, status);
      (svc as any).emitSyncStatus(1, status);
      (svc as any).emitSyncStatus(1, { ...status });
      (svc as any).emitSyncStatus(1, { ...status, syncedBooks: 2 });

      expect(seen).toEqual([
        { runId: 7, syncedBooks: 1, totalBooks: 4, status: 'running' },
        { runId: 7, syncedBooks: 2, totalBooks: 4, status: 'running' },
      ]);
      sub.unsubscribe();
    });
  });

  describe('getSyncPendingSummary', () => {
    it('returns zero when user has no token', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue(null);
      const result = await makeService().getSyncPendingSummary(1);
      expect(result).toEqual({ totalBooks: 0, pendingBooks: 0 });
      expect(mockRepo.findSyncableBooks).not.toHaveBeenCalled();
    });

    it('counts only books with unsynced changes', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([
        { ...readingBook, bookId: 10, progress: 42 },
        { ...readingBook, bookId: 11, progress: 88 },
      ]);
      mockRepo.findBookStatesByBookIds.mockResolvedValue([
        {
          bookId: 10,
          lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
          lastSyncedStatus: 'reading',
          lastSyncedProgress: 42,
          lastSyncedRating: null,
          lastSyncedStartedAt: '2024-01-01',
          lastSyncedFinishedAt: null,
        },
        {
          bookId: 11,
          lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
          lastSyncedStatus: 'reading',
          lastSyncedProgress: 10,
          lastSyncedRating: null,
          lastSyncedStartedAt: '2024-01-01',
          lastSyncedFinishedAt: null,
        },
      ]);

      const result = await makeService().getSyncPendingSummary(1);
      expect(result).toEqual({ totalBooks: 2, pendingBooks: 1 });
      expect(mockRepo.findBookStatesByBookIds).toHaveBeenCalledWith(1, [10, 11]);
    });

    it('does not count excluded books as pending', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([
        { ...readingBook, bookId: 10, progress: 42 },
        { ...readingBook, bookId: 11, progress: 88 },
      ]);
      mockRepo.findBookStatesByBookIds.mockResolvedValue([
        { bookId: 10, syncExcluded: true },
        {
          bookId: 11,
          lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
          lastSyncedStatus: 'reading',
          lastSyncedProgress: 10,
          lastSyncedRating: null,
          lastSyncedStartedAt: '2024-01-01',
          lastSyncedFinishedAt: null,
        },
      ]);

      const result = await makeService().getSyncPendingSummary(1);

      expect(result).toEqual({ totalBooks: 1, pendingBooks: 1 });
    });
  });

  describe('book sync state', () => {
    it('returns a default state when no Hardcover state row exists', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);

      await expect(makeService().getBookSyncState(1, 42)).resolves.toEqual({
        bookId: 42,
        syncOverride: null,
        syncEnabled: true,
        canSyncNow: true,
        effectiveReason: null,
        lastSyncedAt: null,
        syncError: null,
      });
    });

    it('returns existing per-book sync state', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({
        syncOverride: 'excluded',
        syncExcluded: true,
        lastSyncedAt: new Date('2024-02-01T00:00:00Z'),
        syncError: 'timeout',
      });

      await expect(makeService().getBookSyncState(1, 42)).resolves.toEqual({
        bookId: 42,
        syncOverride: 'excluded',
        syncEnabled: false,
        canSyncNow: false,
        effectiveReason: 'excluded',
        lastSyncedAt: '2024-02-01T00:00:00.000Z',
        syncError: 'timeout',
      });
    });

    it('updates the per-book override from the current sync mode', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.setBookSyncOverride.mockResolvedValue({
        syncOverride: 'excluded',
        syncExcluded: true,
        lastSyncedAt: null,
        syncError: null,
      });

      await expect(makeService().updateBookSyncState(1, 42, { syncEnabled: false })).resolves.toEqual({
        bookId: 42,
        syncOverride: 'excluded',
        syncEnabled: false,
        canSyncNow: false,
        effectiveReason: 'excluded',
        lastSyncedAt: null,
        syncError: null,
      });
      expect(mockRepo.setBookSyncOverride).toHaveBeenCalledWith(1, 42, 'excluded');
    });

    it('triggers sync when per-book sync is enabled', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.setBookSyncOverride.mockResolvedValue({
        syncOverride: 'included',
        syncExcluded: false,
        lastSyncedAt: null,
        syncError: null,
      });

      const svc = makeService();
      const syncBookSpy = vi.spyOn(svc, 'syncBook').mockResolvedValue('synced');

      await expect(svc.updateBookSyncState(1, 42, { syncEnabled: true })).resolves.toEqual({
        bookId: 42,
        syncOverride: 'included',
        syncEnabled: true,
        canSyncNow: true,
        effectiveReason: null,
        lastSyncedAt: null,
        syncError: null,
      });

      expect(mockRepo.setBookSyncOverride).toHaveBeenCalledWith(1, 42, null);
      expect(syncBookSpy).toHaveBeenCalledWith(1, 42);
    });
  });

  describe('cancelSync', () => {
    it('does nothing if no active run', () => {
      makeService().cancelSync(1);
      expect(mockRepo.updateLastSyncedAt).not.toHaveBeenCalled();
    });

    it('clears active run when cancelled', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findSyncableBooks.mockResolvedValue([]);
      const svc = makeService();
      await svc.syncAll(1);
      svc.cancelSync(1);
      expect(svc.getSyncStatus(1)).toBeNull();
    });
  });

  describe('listLinkedBooks', () => {
    it('maps currently-reading books with their link state', async () => {
      mockRepo.findCurrentReadingBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookStatesByBookIds.mockResolvedValue([
        { bookId: 1, hardcoverBookId: 100, hardcoverEditionId: 200, matchMethod: 'isbn', matchError: null },
      ]);

      const result = await makeService().listLinkedBooks(1);

      expect(result).toEqual({
        truncated: false,
        books: [
          {
            bookId: 1,
            title: 'Book One',
            authorName: 'Author One',
            hardcoverBookId: 100,
            hardcoverEditionId: 200,
            matchMethod: 'isbn',
            matchError: null,
          },
        ],
      });
    });

    it('reports unlinked books without a matching state row', async () => {
      mockRepo.findCurrentReadingBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookStatesByBookIds.mockResolvedValue([]);

      const result = await makeService().listLinkedBooks(1);

      expect(result.books).toEqual([
        {
          bookId: 1,
          title: 'Book One',
          authorName: 'Author One',
          hardcoverBookId: null,
          hardcoverEditionId: null,
          matchMethod: null,
          matchError: null,
        },
      ]);
    });

    it('asks for one row past the cap so truncation can be detected', async () => {
      mockRepo.findCurrentReadingBooks.mockResolvedValue([readingBook]);
      mockRepo.findBookStatesByBookIds.mockResolvedValue([]);

      await makeService().listLinkedBooks(1);

      expect(mockRepo.findCurrentReadingBooks).toHaveBeenCalledWith(1, 201);
    });

    it('caps the list and reports truncation instead of dropping books silently', async () => {
      const rows = Array.from({ length: 201 }, (_, index) => ({ ...readingBook, bookId: index + 1 }));
      mockRepo.findCurrentReadingBooks.mockResolvedValue(rows);
      mockRepo.findBookStatesByBookIds.mockResolvedValue([]);

      const result = await makeService().listLinkedBooks(1);

      expect(result.books).toHaveLength(200);
      expect(result.truncated).toBe(true);
    });
  });

  describe('getEditions', () => {
    it('throws instead of reporting a disconnected account as an empty catalog', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue(null);
      await expect(makeService().getEditions(1, 1)).rejects.toThrow('Hardcover is not connected for this user');
      expect(mockMatchService.listEditions).not.toHaveBeenCalled();
    });

    it('throws instead of reporting an unmatched book as an empty catalog', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookState.mockResolvedValue({ hardcoverBookId: null });
      await expect(makeService().getEditions(1, 1)).rejects.toThrow('Book 1 is not matched to a Hardcover book yet');
      expect(mockMatchService.listEditions).not.toHaveBeenCalled();
    });

    it('lists editions for the matched hardcover book', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookState.mockResolvedValue({ hardcoverBookId: 100 });
      mockMatchService.listEditions.mockResolvedValue({ editions: [{ id: 200, format: 'Physical Book' }], truncated: false });

      const result = await makeService().getEditions(1, 1);

      expect(mockMatchService.listEditions).toHaveBeenCalledWith(1, 'tok', 100);
      expect(result).toEqual({ editions: [{ id: 200, format: 'Physical Book' }], truncated: false });
    });
  });

  describe('setEdition', () => {
    it.each(['single book', 'sync all'])('keeps a new manual edition after an older %s sync finishes', async (source) => {
      let state = { userId: 1, bookId: 1, hardcoverBookId: 10, hardcoverEditionId: 20, matchError: null, lastSyncedAt: null as Date | null };
      let releaseFirstMatch!: () => void;
      let signalFirstMatch!: () => void;
      const firstMatchStarted = new Promise<void>((resolve) => {
        signalFirstMatch = resolve;
      });
      const firstMatchBlocked = new Promise<void>((resolve) => {
        releaseFirstMatch = resolve;
      });

      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, startedAt: null, progress: null });
      mockRepo.findSyncableBooks.mockResolvedValue([{ ...readingBook, startedAt: null, progress: null }]);
      mockRepo.findBookState.mockImplementation(() => Promise.resolve(state));
      mockRepo.upsertBookState.mockImplementation((data) => {
        state = { ...state, ...data };
        return Promise.resolve(state);
      });
      mockMatchService.findEditionForBook.mockResolvedValue({ id: 30, format: 'Physical Book' });
      mockMatchService.matchBook.mockImplementationOnce(async () => {
        signalFirstMatch();
        await firstMatchBlocked;
        return { hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' };
      });
      mockMatchService.matchBook.mockImplementationOnce(() =>
        Promise.resolve({
          hardcoverBookId: 10,
          hardcoverEditionId: state.hardcoverEditionId,
          editionPages: 300,
          matchMethod: 'cached',
        }),
      );
      mockClient.query.mockResolvedValue({ insert_user_book: { user_book: { id: 55 } }, update_user_book: { error: null } });

      const service = await makeTestingService();
      if (source === 'single book') {
        const earlierSync = service.syncBook(1, 1);
        await firstMatchStarted;
        const choice = service.setEdition(1, 1, 30);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(mockMatchService.findEditionForBook).not.toHaveBeenCalled();
        releaseFirstMatch();
        await expect(earlierSync).resolves.toBe('synced');
        await expect(choice).resolves.toEqual({ success: true });
      } else {
        await service.syncAll(1);
        await firstMatchStarted;
        const choice = service.setEdition(1, 1, 30);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(mockMatchService.findEditionForBook).not.toHaveBeenCalled();
        releaseFirstMatch();
        await expect(choice).resolves.toEqual({ success: true });
      }

      expect(state.hardcoverEditionId).toBe(30);
      expect(mockMatchService.matchBook).toHaveBeenCalledTimes(2);
      const syncedEditions = mockClient.query.mock.calls
        .filter((call) => {
          const query = call[2] as string;
          return query.includes('mutation InsertUserBook(') || query.includes('mutation UpdateUserBook(');
        })
        .map((call) => call[3].object.edition_id);
      expect(syncedEditions).toEqual([20, 30]);
    });

    it('throws when the book has no matched hardcoverBookId', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookState.mockResolvedValue(null);

      await expect(makeService().setEdition(1, 1, 200)).rejects.toThrow('Book 1 is not matched to a Hardcover book yet');
      expect(mockRepo.upsertBookState).not.toHaveBeenCalled();
    });

    it('throws when there is no token to validate the edition against', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue(null);

      await expect(makeService().setEdition(1, 1, 200)).rejects.toThrow('Hardcover is not connected for this user');
      expect(mockRepo.upsertBookState).not.toHaveBeenCalled();
    });

    it('rejects an edition id that does not belong to the matched hardcover book', async () => {
      mockRepo.findBookState.mockResolvedValue({ hardcoverBookId: 100 });
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockMatchService.findEditionForBook.mockResolvedValue(null);

      await expect(makeService().setEdition(1, 1, 200)).rejects.toThrow('Edition 200 does not belong to the matched Hardcover book');
      expect(mockRepo.upsertBookState).not.toHaveBeenCalled();
    });

    it('validates against the book rather than the capped display window', async () => {
      mockRepo.findBookState.mockResolvedValue({ hardcoverBookId: 100 });
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockMatchService.findEditionForBook.mockResolvedValue({ id: 9999, format: 'Physical Book' });

      await expect(makeService().setEdition(1, 1, 9999)).resolves.toEqual({ success: true });
      expect(mockMatchService.findEditionForBook).toHaveBeenCalledWith(1, 'tok', 100, 9999);
      expect(mockMatchService.listEditions).not.toHaveBeenCalled();
    });

    it('sets the edition, forces a resync, and back-fills the shared metadata field', async () => {
      mockRepo.findBookState.mockResolvedValue({ hardcoverBookId: 100 });
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockMatchService.findEditionForBook.mockResolvedValue({ id: 200, format: 'Physical Book' });

      const result = await makeService().setEdition(1, 1, 200);

      expect(result).toEqual({ success: true });
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 1,
          bookId: 1,
          hardcoverBookId: 100,
          hardcoverEditionId: 200,
          matchMethod: 'manual',
          matchError: null,
          lastSyncedAt: null,
        }),
      );
      expect(mockBookService.setHardcoverEditionIdIfEmpty).toHaveBeenCalledWith(1, '200');
    });

    it('does not let a back-fill failure fail the edition pick', async () => {
      mockRepo.findBookState.mockResolvedValue({ hardcoverBookId: 100 });
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockMatchService.findEditionForBook.mockResolvedValue({ id: 200, format: 'Physical Book' });
      mockBookService.setHardcoverEditionIdIfEmpty.mockRejectedValue(new Error('boom'));

      await expect(makeService().setEdition(1, 1, 200)).resolves.toEqual({ success: true });
    });
  });
  describe('reading attempt to Hardcover read mapping', () => {
    type AttemptRow = {
      id: number;
      startedOn: string | null;
      endedOn: string | null;
      outcome: 'completed' | 'skimmed' | 'abandoned' | null;
      externalProvider: string | null;
      externalId: string | null;
    };

    function attempt(id: number, overrides: Partial<AttemptRow> = {}): AttemptRow {
      return { id, startedOn: null, endedOn: null, outcome: null, externalProvider: null, externalId: null, ...overrides };
    }

    function linked(id: number, readId: number, overrides: Partial<AttemptRow> = {}): AttemptRow {
      return attempt(id, { externalProvider: 'hardcover', externalId: String(readId), ...overrides });
    }

    const rereadingBook = { ...readingBook, status: 'rereading', startedAt: new Date('2024-02-01'), finishedAt: null };
    const match = { hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' };

    function arrange(reads: Array<{ id: number; started_at: string | null; finished_at: string | null; progress_pages: number | null }>) {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockMatchService.matchBook.mockResolvedValue(match);
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: reads });
    }

    function insertRead(id: number) {
      mockClient.query.mockResolvedValueOnce({ insert_user_book_read: { user_book_read: { id }, error: null } });
    }

    function updateRead(id: number) {
      mockClient.query.mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id }, error: null } });
    }

    function linkCalls() {
      return mockRepo.linkReadingAttempt.mock.calls as Array<[number, number, number]>;
    }

    it.each([null, '2024-01-01'])('sends the completed attempt dates with the shelf mutation (started %s)', async (startedOn) => {
      const endedOn = '2024-01-05';
      mockRepo.findBookSyncData.mockResolvedValue({
        ...readingBook,
        status: 'read',
        startedAt: startedOn ? new Date(startedOn) : null,
        finishedAt: new Date(endedOn),
        progress: null,
      });
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn, endedOn, outcome: 'completed' })]);
      arrange([
        { id: 78, started_at: null, finished_at: '2024-02-01', progress_pages: null },
        { id: 77, started_at: startedOn, finished_at: endedOn, progress_pages: null },
      ]);
      updateRead(77);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      const fields = { status_id: 3, privacy_setting_id: 3, edition_id: 20, user_date: endedOn, ...(startedOn && { user_start_date: startedOn }) };
      expect(mockClient.query.mock.calls[1]?.[3]).toEqual({ id: 55, object: fields });
      expect(linkCalls()).toEqual([[1, 2, 77]]);
      expect(mockClient.query).toHaveBeenNthCalledWith(
        4,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBookRead'),
        expect.objectContaining({ id: 77 }),
      );
      expect(mockClient.query).toHaveBeenCalledTimes(4);
    });

    it("gives a reread its own read instead of stamping the finished attempt's id onto it", async () => {
      mockRepo.findBookSyncData.mockResolvedValue(rereadingBook);
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 555 });
      mockRepo.findReadingAttempts.mockResolvedValue([
        linked(1, 555, { startedOn: '2024-01-01', endedOn: '2024-01-05', outcome: 'completed' }),
        attempt(2, { startedOn: '2024-02-01' }),
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([555]);
      arrange([{ id: 555, started_at: '2024-01-01', finished_at: '2024-01-05', progress_pages: 300 }]);
      insertRead(556);
      updateRead(555);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(linkCalls()).toEqual([[1, 2, 556]]);
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverReadId: 556, syncError: null }));
    });

    it('keeps the finished attempt on its original read rather than merging the two', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(rereadingBook);
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 555 });
      mockRepo.findReadingAttempts.mockResolvedValue([
        linked(1, 555, { startedOn: '2024-01-01', endedOn: '2024-01-05', outcome: 'completed' }),
        attempt(2, { startedOn: '2024-02-01' }),
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([555]);
      arrange([{ id: 555, started_at: '2024-01-01', finished_at: '2024-01-05', progress_pages: 300 }]);
      insertRead(556);
      updateRead(555);

      await makeService().syncBook(1, 1);

      expect(mockClient.query).toHaveBeenNthCalledWith(
        5,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBookRead'),
        expect.objectContaining({ id: 555 }),
      );
      expect(linkCalls().some(([, attemptId]) => attemptId === 1)).toBe(false);
    });

    it.each([
      { format: 'epub', progress: { progress_pages: 126 } },
      { format: 'm4b', progress: { progress_seconds: 1512 } },
    ])('sends $format progress only to the linked read when the cache points to an unclaimed open read', async ({ format, progress }) => {
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format });
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 900 });
      mockRepo.findReadingAttempts.mockResolvedValue([linked(1, 777, { startedOn: '2024-01-01' })]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([777]);
      arrange([
        { id: 900, started_at: '2024-01-01', finished_at: null, progress_pages: null },
        { id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null },
      ]);
      mockMatchService.matchBook.mockResolvedValue({ ...match, editionAudioSeconds: 3600 });
      updateRead(777);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      const readUpdates = mockClient.query.mock.calls.filter(([, , query]) => query.includes('mutation UpdateUserBookRead'));
      expect(readUpdates.map(([, , , variables]) => variables)).toEqual([
        { id: 777, object: { started_at: '2024-01-01', edition_id: 20, ...progress } },
      ]);
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverReadId: 777 }));
    });

    it('leaves a read reserved by a soft-deleted attempt alone', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([555]);
      arrange([{ id: 555, started_at: '2024-01-01', finished_at: null, progress_pages: null }]);
      insertRead(601);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(linkCalls()).toEqual([[1, 2, 601]]);
    });

    it('adopts an unclaimed matching read instead of creating a duplicate', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      arrange([{ id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null }]);
      updateRead(777);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(linkCalls()).toEqual([[1, 2, 777]]);
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation InsertUserBookRead'), expect.anything());
    });

    it('replaces a deleted linked read and syncs the audiobook dates and progress', async () => {
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b' });
      mockRepo.findReadingAttempts.mockResolvedValue([linked(2, 555, { startedOn: '2024-01-01' })]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([555]);
      arrange([]);
      mockMatchService.matchBook.mockResolvedValue({ ...match, editionAudioSeconds: 10000 });
      mockClient.query.mockResolvedValueOnce({ user_book_reads: [] }).mockResolvedValueOnce({ update_user_book_read: missingRecord });
      insertRead(556);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockRepo.unlinkReadingAttempt).toHaveBeenCalledExactlyOnceWith(1, 2, 555);
      expect(linkCalls()).toEqual([[1, 2, 556]]);
      expect(mockClient.query).toHaveBeenLastCalledWith(1, 'tok', expect.stringContaining('mutation InsertUserBookRead'), {
        userBookId: 55,
        object: { started_at: '2024-01-01', progress_seconds: 4200, edition_id: 20 },
      });
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverReadId: 556, syncError: null }));
    });

    it('adopts another matching read when the first disappears after discovery', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      arrange([
        { id: 778, started_at: '2024-01-01', finished_at: null, progress_pages: null },
        { id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null },
      ]);
      mockClient.query.mockResolvedValueOnce({ update_user_book_read: missingRecord });
      updateRead(777);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockRepo.unlinkReadingAttempt).toHaveBeenCalledExactlyOnceWith(1, 2, 778);
      expect(linkCalls()).toEqual([
        [1, 2, 778],
        [1, 2, 777],
      ]);
      expect(mockClient.query).toHaveBeenLastCalledWith(
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBookRead'),
        expect.objectContaining({ id: 777 }),
      );
    });

    it('claims a candidate locally before editing it on Hardcover', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      arrange([{ id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null }]);
      const order: string[] = [];
      mockRepo.linkReadingAttempt.mockImplementation(() => {
        order.push('link');
        return Promise.resolve('linked');
      });
      mockClient.query.mockImplementationOnce(() => {
        order.push('remote-write');
        return Promise.resolve({ update_user_book_read: { user_book_read: { id: 777 }, error: null } });
      });

      await makeService().syncBook(1, 1);

      expect(order).toEqual(['link', 'remote-write']);
    });

    it('gives competing unlinked attempts distinct reads', async () => {
      mockRepo.findBookSyncData.mockResolvedValue({ ...rereadingBook, startedAt: new Date('2024-03-01') });
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([
        attempt(1, { startedOn: '2024-01-01', endedOn: '2024-01-05', outcome: 'completed' }),
        attempt(2, { startedOn: '2024-01-01', endedOn: '2024-01-05', outcome: 'completed' }),
        attempt(3, { startedOn: '2024-03-01' }),
      ]);
      arrange([{ id: 700, started_at: '2024-01-01', finished_at: '2024-01-05', progress_pages: 300 }]);
      insertRead(800);
      updateRead(700);
      insertRead(801);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      const readIds = linkCalls().map(([, , readId]) => readId);
      expect(readIds).toEqual([800, 700, 801]);
      expect(new Set(readIds).size).toBe(readIds.length);
    });

    it('writes no link when every attempt already owns its read, so repeat syncs do not churn', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ hardcoverReadId: 777 });
      mockRepo.findReadingAttempts.mockResolvedValue([
        linked(1, 700, { startedOn: '2023-05-01', endedOn: '2023-05-09', outcome: 'completed' }),
        linked(2, 777, { startedOn: '2024-01-01' }),
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([700, 777]);
      arrange([
        { id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null },
        { id: 700, started_at: '2023-05-01', finished_at: '2023-05-09', progress_pages: 300 },
      ]);
      updateRead(777);
      updateRead(700);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockRepo.linkReadingAttempt).not.toHaveBeenCalled();
    });

    it('reselects another read when a claim loses the race', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      mockRepo.linkReadingAttempt.mockResolvedValueOnce('conflict').mockResolvedValueOnce('linked');
      arrange([
        { id: 778, started_at: '2024-01-01', finished_at: null, progress_pages: null },
        { id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null },
      ]);
      updateRead(777);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(linkCalls()).toEqual([
        [1, 2, 778],
        [1, 2, 777],
      ]);
      expect(mockClient.query).toHaveBeenNthCalledWith(
        4,
        1,
        'tok',
        expect.stringContaining('mutation UpdateUserBookRead'),
        expect.objectContaining({ id: 777 }),
      );
    });

    it('creates a fresh read once reselection is exhausted rather than sharing one', async () => {
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      mockRepo.linkReadingAttempt.mockResolvedValueOnce('conflict').mockResolvedValueOnce('conflict').mockResolvedValueOnce('conflict');
      arrange([
        { id: 778, started_at: '2024-01-01', finished_at: null, progress_pages: null },
        { id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null },
        { id: 776, started_at: '2024-01-01', finished_at: null, progress_pages: null },
      ]);
      insertRead(900);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenNthCalledWith(4, 1, 'tok', expect.stringContaining('mutation InsertUserBookRead'), expect.anything());
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverReadId: 900 }));
    });

    it('fails the sync instead of recording success when a brand new read cannot be claimed', async () => {
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      mockRepo.linkReadingAttempt.mockResolvedValue('conflict');
      arrange([]);
      insertRead(900);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ syncError: 'read_link_conflict' }));
      expect(mockRepo.upsertBookState).not.toHaveBeenCalledWith(expect.objectContaining({ syncError: null }));
      errorSpy.mockRestore();
    });

    it('logs the driver cause so a constraint failure names its constraint', async () => {
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockRepo.findReadingAttempts.mockResolvedValue([attempt(2, { startedOn: '2024-01-01' })]);
      mockRepo.linkReadingAttempt.mockRejectedValue(
        Object.assign(new Error('Failed query: update "reading_attempts"'), {
          cause: { code: '23505', constraint: 'reading_attempts_external_uidx', message: 'duplicate key value' },
        }),
      );
      arrange([{ id: 777, started_at: '2024-01-01', finished_at: null, progress_pages: null }]);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('cause="23505 reading_attempts_external_uidx duplicate key value"'));
      errorSpy.mockRestore();
    });

    describe('a linked read filed under another Hardcover book', () => {
      const FOREIGN_READ = 7159741;
      const FOREIGN_USER_BOOK = 19544253;

      function owner(userBookId: number | null) {
        mockClient.query.mockResolvedValueOnce({ user_book_reads: userBookId == null ? [] : [{ id: FOREIGN_READ, user_book_id: userBookId }] });
      }

      it('is released, and the attempt gets a read on this book instead of a rejected edit', async () => {
        const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        mockRepo.findBookSyncData.mockResolvedValue(readingBook);
        mockRepo.findReadingAttempts.mockResolvedValue([linked(1, FOREIGN_READ, { startedOn: '2024-01-01' })]);
        mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([FOREIGN_READ]);
        arrange([]);
        owner(FOREIGN_USER_BOOK);
        insertRead(601);

        await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

        expect(mockClient.query).toHaveBeenNthCalledWith(4, 1, 'tok', expect.stringContaining('query FindUserBookReadOwner'), { id: FOREIGN_READ });
        expect(mockRepo.unlinkReadingAttempt).toHaveBeenCalledWith(1, 1, FOREIGN_READ);
        expect(linkCalls()).toEqual([[1, 1, 601]]);
        expect(mockClient.query).not.toHaveBeenCalledWith(
          1,
          'tok',
          expect.stringContaining('mutation UpdateUserBookRead'),
          expect.objectContaining({ id: FOREIGN_READ }),
        );
        expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverReadId: 601, syncError: null }));
        expect(logSpy).toHaveBeenCalledWith(
          expect.stringContaining(`[hardcover.read_unlink] [end] userId=1 attemptId=1 hardcoverReadId=${FOREIGN_READ}`),
        );
        logSpy.mockRestore();
      });

      it('is kept when Hardcover files it under this book, past the fetched window', async () => {
        mockRepo.findBookSyncData.mockResolvedValue(readingBook);
        mockRepo.findReadingAttempts.mockResolvedValue([linked(1, FOREIGN_READ, { startedOn: '2024-01-01' })]);
        mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([FOREIGN_READ]);
        arrange([]);
        owner(55);
        updateRead(FOREIGN_READ);

        await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

        expect(mockRepo.unlinkReadingAttempt).not.toHaveBeenCalled();
        expect(mockClient.query).toHaveBeenNthCalledWith(
          5,
          1,
          'tok',
          expect.stringContaining('mutation UpdateUserBookRead'),
          expect.objectContaining({ id: FOREIGN_READ }),
        );
      });

      it('is kept when Hardcover cannot place it', async () => {
        mockRepo.findBookSyncData.mockResolvedValue(readingBook);
        mockRepo.findReadingAttempts.mockResolvedValue([linked(1, FOREIGN_READ, { startedOn: '2024-01-01' })]);
        mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([FOREIGN_READ]);
        arrange([]);
        owner(null);
        updateRead(FOREIGN_READ);

        await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

        expect(mockRepo.unlinkReadingAttempt).not.toHaveBeenCalled();
      });

      it('is kept when the owner lookup fails', async () => {
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        mockRepo.findBookSyncData.mockResolvedValue(readingBook);
        mockRepo.findReadingAttempts.mockResolvedValue([linked(1, FOREIGN_READ, { startedOn: '2024-01-01' })]);
        mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([FOREIGN_READ]);
        arrange([]);
        mockClient.query.mockRejectedValueOnce(new Error('Hardcover unavailable'));
        updateRead(FOREIGN_READ);

        await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

        expect(mockRepo.unlinkReadingAttempt).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`[hardcover.read_owner] [fail] userId=1 hardcoverReadId=${FOREIGN_READ}`));
        warnSpy.mockRestore();
      });
    });
  });

  describe('after the match moves to another Hardcover book', () => {
    const wantToRead = { ...readingBook, status: 'want_to_read', startedAt: null, progress: null };
    const staleState = { hardcoverBookId: 1554702, hardcoverUserBookId: 19544253, hardcoverReadId: 7159741 };

    function arrangeWantToRead(match: Record<string, unknown>) {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(wantToRead);
      mockRepo.findBookState.mockResolvedValue(staleState);
      mockMatchService.matchBook.mockResolvedValue(match);
      if (match.replacedHardcoverBookId != null) {
        mockClient.query
          .mockResolvedValueOnce({ me: { user_books: [] } })
          .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 19544262 }, error: null } });
      } else {
        mockClient.query.mockResolvedValueOnce({ update_user_book: { user_book: { id: 19544262 }, error: null } });
      }
    }

    it("does not carry the old book's read id over", async () => {
      arrangeWantToRead({
        hardcoverBookId: 2973670,
        hardcoverEditionId: 33314466,
        editionPages: 321,
        matchMethod: 'metadata_id',
        replacedHardcoverBookId: 1554702,
      });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({ hardcoverBookId: 2973670, hardcoverUserBookId: 19544262, hardcoverReadId: null, syncError: null }),
      );
    });

    it('keeps the read id while the match stays on the same book', async () => {
      arrangeWantToRead({ hardcoverBookId: 1554702, hardcoverEditionId: 31616496, editionPages: 217, matchMethod: 'cached' });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(expect.objectContaining({ hardcoverBookId: 1554702, hardcoverReadId: 7159741 }));
    });
  });

  describe('change detection', () => {
    const syncedState = {
      hardcoverBookId: 10,
      hardcoverReadId: 700,
      lastSyncedAt: new Date('2026-08-21T10:00:00Z'),
      lastSyncedStatus: 'reading',
      lastSyncedProgress: 42,
      lastSyncedRating: null,
      lastSyncedStartedAt: '2024-01-01',
      lastSyncedFinishedAt: null,
    };

    it('skips a book whose watched fields all match the last sync', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, attemptsUpdatedAt: new Date('2026-08-21T09:00:00Z') });
      mockRepo.findBookState.mockResolvedValue(syncedState);

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');
      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
    });

    it('re-syncs when only the attempt history changed', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, attemptsUpdatedAt: new Date('2026-08-21T11:00:00Z') });
      mockRepo.findBookState.mockResolvedValue(syncedState);
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 55, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } })
        .mockResolvedValueOnce({ user_book_reads: [{ id: 700, started_at: '2024-01-01', finished_at: null, progress_pages: 120 }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 700 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');
    });

    it('re-syncs a settled link whose identifiers changed, even with nothing else to send', async () => {
      const before = { ...readingBook, hardcoverMetadataId: 'hell-be-ok-growing-gorgeous-boys-into-good-men' };
      const corrected = { ...readingBook, hardcoverMetadataId: 'ok-amen', isbn13: '9789146223856' };
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(corrected);
      mockRepo.findBookState.mockResolvedValue({ ...syncedState, matchBasis: buildHardcoverMatchBasis(before) });
      mockMatchService.matchBook.mockResolvedValue(null);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await makeService().syncBook(1, 1);

      expect(mockMatchService.matchBook).toHaveBeenCalledWith(1, 'tok', corrected);
      warnSpy.mockRestore();
    });

    it('skips a settled link whose identifiers are unchanged', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({ ...syncedState, matchBasis: buildHardcoverMatchBasis(readingBook) });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');
      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
    });

    it('stops re-syncing a numeric Hardcover ID once a check settled it without moving the link', async () => {
      const unresolvable = { ...readingBook, hardcoverMetadataId: '84' };
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(unresolvable);
      mockRepo.findBookState.mockResolvedValue({ ...syncedState, hardcoverBookId: 277100, matchBasis: buildHardcoverMatchBasis(unresolvable) });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');
      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
    });

    it('does not queue every older link for a re-sync because no basis was recorded for it', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, isbn13: '9789146223856', hardcoverMetadataId: 'ok-amen' });
      mockRepo.findBookState.mockResolvedValue({ ...syncedState, matchBasis: null });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('skipped');
      expect(mockMatchService.matchBook).not.toHaveBeenCalled();
    });

    it('treats a book with a retryable syncError as having pending changes even when fields match lastSynced', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({
        ...syncedState,
        syncError: 'Hardcover API error: 503',
        retryCount: 1,
      });

      const state = await makeService().getBookSyncState(1, 1);
      expect(state.canSyncNow).toBe(true);
    });
  });

  describe('failed sync retry scheduling and API call reduction', () => {
    it('schedules a retry when update_user_book fails while finishing a book', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({
        ...readingBook,
        status: 'read',
        progress: 100,
        finishedAt: new Date('2026-11-25'),
      });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        hardcoverUserBookId: 55,
        hardcoverReadId: 77,
        lastSyncedAt: new Date('2026-11-24T10:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 80,
      });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: 300,
        matchMethod: 'cached',
      });
      mockClient.query.mockRejectedValueOnce(new Error('Hardcover rate limit exceeded'));

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 1,
          bookId: 1,
          syncError: 'Hardcover rate limit exceeded',
          retryCount: 1,
          nextRetryAt: expect.any(Date),
        }),
      );
    });

    it('increments retryCount on retry sweep failures and clears retry state on success', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, status: 'read', progress: null, startedAt: null, finishedAt: null });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        hardcoverUserBookId: 55,
        syncError: 'Hardcover API error: 500',
        retryCount: 2,
      });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: 300,
        matchMethod: 'cached',
      });
      mockClient.query.mockRejectedValueOnce(new Error('Hardcover API error: 500'));

      await expect(makeService().syncBook(1, 1, { isRetry: true })).resolves.toBe('failed');
      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          syncError: 'Hardcover API error: 500',
          retryCount: 3,
          nextRetryAt: expect.any(Date),
        }),
      );

      mockClient.query.mockResolvedValueOnce({ update_user_book: { user_book: { id: 55 }, error: null } });
      await expect(makeService().syncBook(1, 1, { isRetry: true })).resolves.toBe('synced');
      expect(mockRepo.upsertBookState).toHaveBeenLastCalledWith(
        expect.objectContaining({
          syncError: null,
          retryCount: 0,
          nextRetryAt: null,
        }),
      );
    });

    it('records a retryable failure instead of no_match when matchBook throws on an upstream error', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, status: 'read' });
      mockRepo.findBookState.mockResolvedValue(undefined);
      mockMatchService.matchBook.mockRejectedValueOnce(new Error('Hardcover book match lookup failed'));

      await expect(makeService().syncBook(1, 1)).resolves.toBe('failed');

      expect(mockRepo.upsertBookState).toHaveBeenCalledWith(
        expect.objectContaining({
          syncError: 'Hardcover book match lookup failed',
          retryCount: 1,
          nextRetryAt: expect.any(Date),
        }),
      );
    });

    it('reuses cached hardcoverUserBookId and skips update_user_book on progress-only syncs', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, progress: 55 });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        hardcoverUserBookId: 55,
        hardcoverReadId: 77,
        lastSyncedAt: new Date('2026-11-24T10:00:00Z'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 42,
        lastSyncedRating: null,
        lastSyncedStartedAt: '2024-01-01',
        lastSyncedFinishedAt: null,
        syncError: null,
      });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: 300,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({ user_book_reads: [{ id: 77, started_at: '2024-01-01', finished_at: null, progress_pages: 126 }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      // Only findUserBookReads + updateUserBookRead should run (no insert_user_book, no find_user_book, no update_user_book).
      expect(mockClient.query).toHaveBeenCalledTimes(2);
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('InsertUserBook'), expect.anything());
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('UpdateUserBook('), expect.anything());
    });

    it.each(['status update', 'progress-only sync'])('refreshes a missing library entry during a %s', async (operation) => {
      const progressOnly = operation === 'progress-only sync';
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue(readingBook);
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        hardcoverUserBookId: 55,
        lastSyncedAt: new Date('2024-01-01'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: 15,
        lastSyncedRating: null,
        syncError: progressOnly ? null : missingRecord.error,
      });
      mockMatchService.matchBook.mockResolvedValue({ hardcoverBookId: 10, hardcoverEditionId: 20, editionPages: 300, matchMethod: 'cached' });
      if (progressOnly) {
        mockClient.query.mockResolvedValueOnce({ user_book_reads: [] }).mockResolvedValueOnce({ insert_user_book_read: missingRecord });
        mockClient.query.mockResolvedValueOnce({ me: { user_books: [] } }).mockResolvedValueOnce({ insert_user_book: { user_book: { id: 56 } } });
      } else {
        mockClient.query.mockResolvedValueOnce({ user_book_reads: [] }).mockResolvedValueOnce({ update_user_book: missingRecord });
        mockClient.query
          .mockResolvedValueOnce({ me: { user_books: [{ id: 56, status_id: 2 }] } })
          .mockResolvedValueOnce({ update_user_book: { user_book: { id: 56 } } });
      }
      mockClient.query
        .mockResolvedValueOnce({ user_book_reads: [{ id: 77, started_at: '2024-01-01', finished_at: null, progress_pages: 45 }] })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 } } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenLastCalledWith(1, 'tok', expect.stringContaining('mutation UpdateUserBookRead'), {
        id: 77,
        object: { started_at: '2024-01-01', progress_pages: 126, edition_id: 20 },
      });
      expect(mockRepo.upsertBookState).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ hardcoverUserBookId: 56, hardcoverReadId: 77, syncError: null, nextRetryAt: null }),
      );
    });

    it('reuses an existing Hardcover library entry without re-inserting or re-sending Currently Reading status', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b', startedAt: new Date('2026-12-08'), progress: 35 });
      mockRepo.findBookState.mockResolvedValue(null);
      mockRepo.findReadingAttempts.mockResolvedValue([
        { id: 2, startedOn: '2026-12-08', endedOn: null, outcome: null, externalProvider: 'hardcover', externalId: '77' },
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([77]);
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: null,
        editionAudioSeconds: 32220,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [{ id: 56, status_id: 2 }] } })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 56 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [{ id: 77, started_at: '2026-12-08', finished_at: null, progress_pages: 0, progress_seconds: 11198 }],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation InsertUserBook('), expect.anything());
      expect(mockClient.query).toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation UpdateUserBook('), {
        id: 56,
        object: { privacy_setting_id: 3, edition_id: 20 },
      });
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation InsertUserBookRead'), expect.anything());
    });

    it('sends user_start_date when creating a Currently Reading entry and adopts an auto-created empty read instead of duplicating it', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b', startedAt: new Date('2026-12-08'), progress: 35 });
      mockRepo.findBookState.mockResolvedValue(null);
      mockRepo.findReadingAttempts.mockResolvedValue([
        { id: 2, startedOn: '2026-12-08', endedOn: null, outcome: null, externalProvider: null, externalId: null },
      ]);
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: null,
        editionAudioSeconds: 32220,
        matchMethod: 'isbn',
      });
      mockClient.query
        .mockResolvedValueOnce({ me: { user_books: [] } })
        .mockResolvedValueOnce({ insert_user_book: { user_book: { id: 56 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [{ id: 91, started_at: '2026-12-11', finished_at: null, progress_pages: 0, progress_seconds: 0 }],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 91 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation InsertUserBook('), {
        object: { book_id: 10, status_id: 2, privacy_setting_id: 3, edition_id: 20, user_start_date: '2026-12-08' },
      });
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation InsertUserBookRead'), expect.anything());
      expect(mockClient.query).toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation UpdateUserBookRead'), {
        id: 91,
        object: { started_at: '2026-12-08', progress_seconds: 11277, edition_id: 20 },
      });
      expect(mockRepo.linkReadingAttempt).toHaveBeenCalledWith(1, 2, 91);
    });

    it('deletes an unused auto-created empty read when transitioning to Currently Reading with an existing linked read', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, format: 'm4b', startedAt: new Date('2026-12-08'), progress: 35 });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        hardcoverUserBookId: 56,
        lastSyncedAt: new Date('2026-12-08'),
        lastSyncedStatus: 'want_to_read',
        lastSyncedProgress: null,
        lastSyncedRating: null,
      });
      mockRepo.findReadingAttempts.mockResolvedValue([
        { id: 2, startedOn: '2026-12-08', endedOn: null, outcome: null, externalProvider: 'hardcover', externalId: '77' },
      ]);
      mockRepo.findClaimedHardcoverReadIds.mockResolvedValue([77]);
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: null,
        editionAudioSeconds: 32220,
        matchMethod: 'cached',
      });
      mockClient.query
        .mockResolvedValueOnce({
          user_book_reads: [{ id: 77, started_at: '2026-12-08', finished_at: null, progress_pages: 0, progress_seconds: 11198 }],
        })
        .mockResolvedValueOnce({ update_user_book: { user_book: { id: 56 }, error: null } })
        .mockResolvedValueOnce({
          user_book_reads: [
            { id: 92, started_at: '2026-12-11', finished_at: null, progress_pages: 0, progress_seconds: 0 },
            { id: 77, started_at: '2026-12-08', finished_at: null, progress_pages: 0, progress_seconds: 11198 },
          ],
        })
        .mockResolvedValueOnce({ update_user_book_read: { user_book_read: { id: 77 }, error: null } })
        .mockResolvedValueOnce({ delete_user_book_read: { id: 92, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation DeleteUserBookRead'), { id: 92 });
      expect(mockClient.query).not.toHaveBeenCalledWith(1, 'tok', expect.stringContaining('mutation DeleteUserBookRead'), { id: 77 });
    });

    it('omits status_id when only rating changes on an already-synced Currently Reading book', async () => {
      mockSettingsService.getTokenForUser.mockResolvedValue('tok');
      mockRepo.findBookSyncData.mockResolvedValue({ ...readingBook, progress: null, startedAt: null, rating: 4.5 });
      mockRepo.findBookState.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        hardcoverUserBookId: 56,
        lastSyncedAt: new Date('2026-12-08'),
        lastSyncedStatus: 'reading',
        lastSyncedProgress: null,
        lastSyncedRating: 4,
      });
      mockMatchService.matchBook.mockResolvedValue({
        hardcoverBookId: 10,
        hardcoverEditionId: 20,
        editionPages: 300,
        matchMethod: 'cached',
      });
      mockClient.query.mockResolvedValueOnce({ update_user_book: { user_book: { id: 56 }, error: null } });

      await expect(makeService().syncBook(1, 1)).resolves.toBe('synced');

      expect(mockClient.query).toHaveBeenCalledExactlyOnceWith(1, 'tok', expect.stringContaining('mutation UpdateUserBook('), {
        id: 56,
        object: { privacy_setting_id: 3, edition_id: 20, rating: 4.5 },
      });
    });
  });
});
