'use client';
import { Alert, Button, PageHead } from '@barakah/ui';
import Link from 'next/link';
import { PostingExceptions } from '@/components/posting-exceptions';
import { useSession } from '@/lib/session';

export default function PostingExceptionsPage() {
  const { can } = useSession();

  if (!can('accounting:journal:read')) {
    return <Alert tone="warning">You do not have permission to view posting exceptions.</Alert>;
  }

  return (
    <>
      <PageHead
        title="Posting Exceptions"
        sub="Failed automatic postings, replay conflicts, and unresolved accounting events requiring owner resolution or retry."
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Link href="/accounting/reconciliation">
              <Button small variant="secondary">
                Control reconciliations
              </Button>
            </Link>
            <Link href="/accounting/journal-entries">
              <Button small variant="secondary">
                Journal entries
              </Button>
            </Link>
          </div>
        }
      />

      <PostingExceptions showEmpty />
    </>
  );
}
