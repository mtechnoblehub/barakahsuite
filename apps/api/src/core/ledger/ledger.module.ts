import { Module } from '@nestjs/common';
import { EntryUndoRegistry } from './entry-undo.js';
import { PostingEngine } from './posting.engine.js';

@Module({
  providers: [PostingEngine, EntryUndoRegistry],
  exports: [PostingEngine, EntryUndoRegistry],
})
export class LedgerModule {}
